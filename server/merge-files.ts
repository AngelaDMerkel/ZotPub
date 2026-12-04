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

type FileRow = { id: string; path: string; owner: string };
type Candidate = FileRow & { absolute: string; stamp: string; identity: string };

function filesFor(db: DatabaseSync, keys: string[]): FileRow[] {
  // Order by selected source (keeper first), then by original attachment order.
  return db.prepare(`SELECT a.id,a.path,a.owner FROM json_each(?) s JOIN web_attachment_owners a ON a.owner=s.value
    JOIN attachments stored ON stored.id=a.id WHERE a.deleted=0 ORDER BY s.key,stored.rowid`)
    .all(JSON.stringify(keys)) as FileRow[];
}

function stamp(s: BigIntStats) {
  return [s.dev, s.ino, s.birthtimeNs, s.size, s.mtimeNs, s.ctimeNs].join(':');
}

function changed(): never {
  throw new RetryMergeError('An attachment changed during comparison. Review the merge again.');
}

async function digest(file: Candidate, buffer: Buffer, signal?: AbortSignal) {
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
      group.push({ ...row, absolute, stamp: stamp(info), identity: fileIdentity(info) });
      sizes.set(info.size, group);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      // No verified bytes: preserve the attachment as a separate record.
    }
  }
  const duplicates: Candidate[][] = [];
  const buffer = Buffer.allocUnsafe(256 * 1024);
  for (const candidates of sizes.values()) {
    if (candidates.length < 2) continue;
    const byHash = new Map<string, Candidate[]>();
    for (const file of candidates) {
      const cached = cache?.current.get(file.absolute) ?? cache?.previous.get(file.absolute);
      const hash = cached?.stamp === file.stamp ? cached.hash : await digest(file, buffer, signal).catch((err) => {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') changed();
        throw err;
      });
      cache?.current.set(file.absolute, { stamp: file.stamp, hash });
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
        current.some((r, i) => r.id !== rows[i].id || r.path !== rows[i].path || r.owner !== rows[i].owner)
      ) changed();
      for (const group of sizes.values()) {
        for (const file of group) {
          try {
            const absolute = existingManagedFile(root, file.path);
            if (stamp(statSync(absolute, { bigint: true })) !== file.stamp) changed();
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
