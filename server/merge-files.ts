import { apiPrefix, localLibrary } from './library-scope.ts';
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { constants, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { pdfBundle } from './pdf-bundle.ts';
import { RetryMergeError } from './library.ts';
import { existingManagedFile, fileStamp } from './managed-files.ts';

// Keep only files examined during the current/preceding worker pass. A hit saves
// the byte read; ownership, metadata and stamps are still verified at commit.
type DigestPass = Map<string, { stamp: string; hash: string }>;
export type FileDigests = { previous: DigestPass; current: DigestPass };

type Member = { name: string; path: string };
type FileRow = {
  id: string;
  path: string;
  owner: string;
  primary: string | null;
  legacyHash: string | null;
  members: Member[];
  related: string[];
  preserved: boolean;
};
type PinnedFile = { absolute: string; stamp: string };
type Candidate = FileRow & PinnedFile & {
  pinned: (Member & PinnedFile)[];
  memberStamps?: Map<string, string>;
};

function filesFor(db: DatabaseSync, keys: string[], root: string): FileRow[] {
  for (const { id } of db.prepare(`SELECT w.id FROM json_each(?) s JOIN web_attachment_owners a ON a.owner=s.value
      JOIN zotero_pdf_working w ON w.id=a.id WHERE a.deleted=0`).all(JSON.stringify(keys))) {
    pdfBundle(db, String(id), root);
  }
  // One snapshot covers each source, its attachments, and all registered companion paths.
  const rows = db.prepare(`SELECT a.id,a.path,a.owner,coalesce(w.primary_path,b.primary_path) AS primaryMember,
    w.id AS workingID,b.path AS legacyPath,b.sha256 AS legacyHash,m.member,m.path AS memberPath,
    EXISTS(SELECT 1 FROM zotero_sync_preserved_items p WHERE p.key=a.id) AS preserved,
    coalesce(overlay.data->'$."relations"."dc:relation"',metadata.data->'$."relations"."dc:relation"') AS related
    FROM json_each(?) s JOIN web_attachment_owners a ON a.owner=s.value
    JOIN attachments stored ON stored.id=a.id
    LEFT JOIN items metadata ON metadata.id=a.id LEFT JOIN web_file_data overlay ON overlay.key=a.id
    LEFT JOIN zotero_pdf_working w ON w.id=a.id LEFT JOIN zotero_pdf_members m ON m.id=w.id
    LEFT JOIN zotero_pdf_bundles b ON b.id=a.id WHERE a.deleted=0
    ORDER BY s.key,stored.rowid,m.member`).iterate(JSON.stringify(keys));
  const files = new Map<string, FileRow>();
  for (const r of rows) {
    if (r.workingID !== null && r.legacyPath !== null) changed();
    const id = String(r.id);
    let file = files.get(id);
    if (!file) {
      file = {
        id, path: String(r.path), owner: String(r.owner),
        primary: r.primaryMember === null ? null : String(r.primaryMember),
        legacyHash: r.legacyHash === null ? null : String(r.legacyHash), members: [],
        preserved: !!r.preserved,
        related: [JSON.parse(String(r.related ?? '[]'))].flat().filter(uri => typeof uri === 'string'),
      };
      if (r.legacyPath !== null) file.members.push({ name: '', path: String(r.legacyPath) });
      files.set(id, file);
    }
    if (r.member !== null) file.members.push({ name: String(r.member), path: String(r.memberPath) });
  }
  return [...files.values()];
}

// Related copies can represent deliberately separate editions with the same content.
export function unrelatedCopies<T extends { id: string; related: string[] }>(db: DatabaseSync, group: T[]): T[] {
  const prefix = '://zotero.org' + apiPrefix(localLibrary(db)) + '/items/';
  const ids = new Set(group.map(file => file.id));
  const separate = new Set<string>();
  for (const file of group) {
    for (const uri of file.related) {
      const target = uri.replace(/^https?/, '');
      if (!target.startsWith(prefix)) continue;
      const key = target.slice(prefix.length);
      if (key !== file.id && ids.has(key)) { separate.add(file.id); separate.add(key); }
    }
  }
  return group.filter(file => !separate.has(file.id));
}

function changed(): never {
  throw new RetryMergeError('An attachment changed during comparison. Review the merge again.');
}

async function digest(file: PinnedFile, buffer: Buffer, signal?: AbortSignal) {
  const handle = await open(file.absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (fileStamp(await handle.stat({ bigint: true })) !== file.stamp) changed();
    const hash = createHash('sha256');
    let bytesRead;
    do {
      signal?.throwIfAborted();
      ({ bytesRead } = await handle.read(buffer));
      hash.update(buffer.subarray(0, bytesRead));
    } while (bytesRead);
    if (fileStamp(await handle.stat({ bigint: true })) !== file.stamp) changed();
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

// Read bytes before taking the SQLite write lock. A changed file or selection
// invalidates the comparison before any metadata or filesystem cleanup commits.
export async function compareMergeFiles(db: DatabaseSync, root: string, keys: string[], signal?: AbortSignal, cache?: FileDigests, requireComplete = false) {
  const rows = filesFor(db, keys, root);
  const sizes = new Map<bigint, Candidate[]>();
  for (const row of rows) {
    if (row.preserved && !requireComplete) continue;
    try {
      const absolute = existingManagedFile(root, row.path);
      const info = statSync(absolute, { bigint: true });
      const group = sizes.get(info.size) || [];
      const pinned = row.members.map(member => {
        const absolute = existingManagedFile(root, member.path);
        return { ...member, absolute, stamp: fileStamp(statSync(absolute, { bigint: true })) };
      });
      group.push({
        ...row, absolute, stamp: fileStamp(info), pinned,
        memberStamps: row.primary === null ? undefined : new Map(pinned.map(m => [m.path, m.stamp])),
      });
      sizes.set(info.size, group);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      if (requireComplete) throw new RetryMergeError('A registered attachment file is missing.');
      // A manual merge preserves the attachment as a separate record.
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
  for (const sameSize of sizes.values()) {
    const candidates = sameSize.filter(file => !file.preserved);
    if (candidates.length < 2) continue;
    const byHash = new Map<string, Candidate[]>();
    for (const file of candidates) {
      // A matching primary is insufficient. Compare the exact logical paths and the
      // current bytes of every companion. ZIP encoding and physical placement are irrelevant.
      const primaryHash = await verifiedHash(file);
      let hash = primaryHash;
      if (file.legacyHash !== null) {
        const archiveHash = await verifiedHash(file.pinned[0]);
        if (archiveHash !== file.legacyHash) continue;
        hash = JSON.stringify(['legacy', file.primary, primaryHash, archiveHash]);
      } else if (file.primary !== null) {
        const members = [];
        for (const member of file.pinned) members.push([member.name, await verifiedHash(member)]);
        hash = JSON.stringify(['working', posix.dirname(file.primary), primaryHash, members]);
      }
      const group = byHash.get(hash) || [];
      group.push(file);
      byHash.set(hash, group);
    }
    for (const group of byHash.values()) {
      if (group.length < 2) continue;
      const eligible = unrelatedCopies(db, group);
      if (eligible.length > 1) duplicates.push(eligible);
    }
  }
  return {
    duplicates,
    verify() {
      if (!isDeepStrictEqual(filesFor(db, keys, root), rows)) changed();
      this.verifyBytes();
    },
    // The merge changes ownership and Trash state, so only the pinned
    // physical files can be compared again just before committing.
    verifyBytes() {
      for (const group of sizes.values()) {
        for (const file of group) {
          try {
            const absolute = existingManagedFile(root, file.path);
            if (fileStamp(statSync(absolute, { bigint: true })) !== file.stamp) changed();
            for (const member of file.pinned) {
              const path = existingManagedFile(root, member.path);
              if (fileStamp(statSync(path, { bigint: true })) !== member.stamp) changed();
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
