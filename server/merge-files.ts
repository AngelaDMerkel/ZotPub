import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { type BigIntStats, constants, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { RetryMergeError } from './library.ts';
import { existingManagedFile, fileIdentity } from './managed-files.ts';

// Keep only files examined during the current/preceding worker pass. A hit saves
// the byte read; ownership, metadata and stamps are still verified at commit.
type DigestPass = Map<string, { stamp: string; hash: string }>;
export type FileDigests = { previous: DigestPass; current: DigestPass };

type FileRow = { id: string; path: string; owner: string; archive: string | null; archiveHash: string | null; member: string | null };
type PinnedFile = { absolute: string; stamp: string };
type Candidate = FileRow & PinnedFile & { identity: string; companion?: PinnedFile };

function filesFor(db: DatabaseSync, keys: string[]): FileRow[] {
  // Order by selected source (keeper first), then by original attachment order.
  return db.prepare(`SELECT a.id,a.path,a.owner,b.path AS archive,b.sha256 AS archiveHash,b.primary_path AS member
    FROM json_each(?) s JOIN web_attachment_owners a ON a.owner=s.value JOIN attachments stored ON stored.id=a.id
    LEFT JOIN zotero_pdf_bundles b ON b.id=a.id WHERE a.deleted=0 ORDER BY s.key,stored.rowid`)
    .all(JSON.stringify(keys)) as FileRow[];
}

function stamp(s: BigIntStats) {
  return [s.dev, s.ino, s.birthtimeNs, s.size, s.mtimeNs, s.ctimeNs].join(':');
}

function changed(): never {
  throw new RetryMergeError('An attachment changed during comparison. Review the merge again.');
}

async function digest(file: PinnedFile, buffer: Buffer, signal?: AbortSignal) {
  const handle = await open(file.absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (stamp(await handle.stat({ bigint: true })) !== file.stamp) changed();
    const hash = createHash('sha256');
    let bytesRead;
    do {
      signal?.throwIfAborted();
      ({ bytesRead } = await handle.read(buffer));
      hash.update(buffer.subarray(0, bytesRead));
    } while (bytesRead);
    if (stamp(await handle.stat({ bigint: true })) !== file.stamp) changed();
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

// Read bytes before taking the SQLite write lock. A changed file or selection
// invalidates the comparison before any metadata or filesystem cleanup commits.
export async function compareMergeFiles(db: DatabaseSync, root: string, keys: string[], signal?: AbortSignal, cache?: FileDigests) {
  const rows = filesFor(db, keys);
  const sizes = new Map<bigint, Candidate[]>();
  for (const row of rows) {
    try {
      const absolute = existingManagedFile(root, row.path);
      const info = statSync(absolute, { bigint: true });
      const group = sizes.get(info.size) || [];
      let companion;
      if (row.archive) {
        const path = existingManagedFile(root, row.archive);
        companion = { absolute: path, stamp: stamp(statSync(path, { bigint: true })) };
      }
      group.push({ ...row, absolute, stamp: stamp(info), identity: fileIdentity(info), companion });
      sizes.set(info.size, group);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      // No verified bytes: preserve the attachment as a separate record.
    }
  }
  const duplicates: Candidate[][] = [];
  const buffer = Buffer.allocUnsafe(256 * 1024);
  async function verifiedHash(file: PinnedFile) {
    const cached = cache?.current.get(file.absolute) ?? cache?.previous.get(file.absolute);
    const hash = cached?.stamp === file.stamp ? cached.hash : await digest(file, buffer, signal).catch((err) => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') changed();
      throw err;
    });
    cache?.current.set(file.absolute, { stamp: file.stamp, hash });
    return hash;
  }
  for (const candidates of sizes.values()) {
    if (candidates.length < 2) continue;
    const byHash = new Map<string, Candidate[]>();
    for (const file of candidates) {
      // Equal primary PDFs may belong to different multi-file attachments.
      // Only coalesce a bundle when both its bytes and its verified original archive agree.
      let hash = await verifiedHash(file);
      if (file.companion) {
        const secondary = await verifiedHash(file.companion);
        if (secondary !== file.archiveHash) continue;
        hash += '/' + secondary + '/' + file.member;
      }
      const group = byHash.get(hash) || [];
      group.push(file);
      byHash.set(hash, group);
    }
    duplicates.push(...[...byHash.values()].filter((group) => group.length > 1));
  }
  return {
    duplicates,
    verify() {
      const current = filesFor(db, keys);
      if (
        current.length !== rows.length ||
        current.some((r, i) => r.id !== rows[i].id || r.path !== rows[i].path || r.owner !== rows[i].owner ||
          r.archive !== rows[i].archive || r.archiveHash !== rows[i].archiveHash || r.member !== rows[i].member)
      ) changed();
      for (const group of sizes.values()) {
        for (const file of group) {
          try {
            const absolute = existingManagedFile(root, file.path);
            if (stamp(statSync(absolute, { bigint: true })) !== file.stamp) changed();
            if (file.archive && file.companion) {
              const archive = existingManagedFile(root, file.archive);
              if (stamp(statSync(archive, { bigint: true })) !== file.companion.stamp) changed();
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') changed();
            throw err;
          }
        }
      }
    },
  };
}

export function attachmentCopies(db: DatabaseSync, files: { id: string }[], fallbackUpdated = '') {
  const lookup = db.prepare(`SELECT a.name,a.mime,a.item_id,i.data AS base,i.updated,f.data AS overlay FROM attachments a
    LEFT JOIN items i ON i.id=a.id LEFT JOIN web_file_data f ON f.key=a.id WHERE a.id=?`);
  return files.map(file => {
    const row = lookup.get(file.id);
    if (!row) changed();
    return {
      key: file.id, updated: String(row.updated || fallbackUpdated), hasItem: !!row.base,
      data: { title: row.name, ...(row.base ? {} : {
        itemType: 'attachment', filename: row.name, contentType: row.mime, linkMode: 'imported_file', parentItem: row.item_id,
      }), ...JSON.parse(String(row.base || '{}')), ...JSON.parse(String(row.overlay || '{}')) },
    };
  });
}
