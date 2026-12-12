import { bundleFiles, pdfBundle } from './pdf-bundle.ts';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { existingManagedFile, fileStamp } from './managed-files.ts';
import { hasVerifiedFileReceipts } from './zotero-files.ts';
import { currentIndex } from './web-read.ts';
import type { Data, SyncKeys } from './zotero-data.ts';
import type { RemoteLibrary } from './zotero-client.ts';
import type { WebKind } from './web-versions.ts';

type Change = {
  kind: WebKind;
  key: string;
  next: Data;
  conflict?: string;
  localStorage?: Data;
  remoteStorage?: Data;
};
export function estimateTransfers(
  db: DatabaseSync,
  dir: string,
  keys: SyncKeys,
  remote: RemoteLibrary,
  entries: Change[],
) {
  const index = currentIndex(db), metadata = new Map([...remote.items].map(([key, row]) => [key, row.data]));
  const blocked = new Set<string>();
  for (const e of entries) {
    if (e.kind !== 'items') continue;
    if (e.conflict) blocked.add(e.key);
    if (e.next) metadata.set(e.key, { ...e.next, ...e.remoteStorage });
    else metadata.delete(e.key);
  }
  let downloads = 0, uploads = 0, bytes = 0;
  const signature = createHash('sha256');
  const digestTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_sync_digests'").get();
  const digest = digestTable
    ? db.prepare('SELECT md5,sha FROM zotero_sync_digests WHERE key=? AND stamp=?')
    : null;
  const packaged = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_zip_formats'").get()
    ? db.prepare('SELECT 1 FROM zotero_zip_formats WHERE id=? AND primaryPath IS NOT NULL')
    : null;
  const libraryVersion = db.prepare('SELECT version FROM zotero_sync_checkpoint WHERE user=?').get(keys.user)?.version;
  const verified = hasVerifiedFileReceipts(db)
    ? db.prepare(
      "SELECT * FROM zotero_sync_files WHERE key=? AND md5=? AND mtime IS ? AND version=?",
    )
    : null;
  // Conflict copies will receive their source's bytes after confirmation.
  // The reservation keys are provisional, so sign these by source identity.
  const forks = new Map(db.prepare('SELECT source,sibling FROM zotero_sync_attachment_forks').all().map(row =>
    [keys.cloud('items', String(row.sibling)), String(row.source)]));
  const proofKey = (key: string) => forks.has(key) ? 'copy/' + forks.get(key) : key;
  for (const key of [...metadata.keys()].sort((a,b) => proofKey(a).localeCompare(proofKey(b)))) {
    const item = metadata.get(key)!;
    if (
      item.itemType !== 'attachment' ||
      !['imported_url', 'imported_file', 'embedded_image'].includes(item.linkMode)
    ) continue;
    let ancestor = key;
    const seen = new Set<string>();
    while (ancestor && !seen.has(ancestor) && !blocked.has(ancestor) && !metadata.get(ancestor)?.deleted) {
      seen.add(ancestor);
      ancestor = metadata.get(ancestor)?.parentItem;
    }
    if (ancestor) continue;
    const id = forks.get(key) ?? keys.local('items', key), file = index.files.get(id), r = remote.items.get(key)?.data;
    if (!file && !r?.md5) continue;
    let stat;
    if (file) {
      try {
        stat = lstatSync(existingManagedFile(dir, file.path), { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          // Transfer preparation will report this file individually. A repaired
          // path changes the signature and requires a fresh first-sync estimate.
          signature.update(JSON.stringify([proofKey(key), 'inaccessible', r?.md5, r?.mtime]));
          continue;
        }
      }
    }
    const bundle = pdfBundle(db, id, dir);
    let stamp = stat ? fileStamp(stat) : '';
    let transferSize = Number(stat?.size ?? 0);
    if (bundle && file && stat) {
      try {
        const files = bundleFiles(dir, existingManagedFile(dir, file.path), bundle);
        stamp = files.stamp;
        transferSize = files.bytes;
      } catch {
        stamp += '/unavailable';
      }
    }
    signature.update(JSON.stringify([proofKey(key), stamp, r?.md5, r?.mtime]));
    if (!stat) {
      if (r?.md5) downloads++;
      continue;
    }
    const known = digest?.get(id, stamp), receipt = r?.md5
      ? verified?.get(key, r.md5, Number(r.mtime) || null, remote.items.get(key)!.version)
      : undefined;
    if (known && receipt && known.md5 === r?.md5 && known.sha === receipt.sha &&
      (bundle ? receipt.format === 'working' && receipt.archiveRevision === libraryVersion
        : !packaged?.get(id) && receipt.format === 'plain')) continue;
    uploads++;
    bytes += transferSize;
    if (r?.md5) downloads++;
  }
  return { downloads, uploads, bytes, signature: signature.digest('hex') };
}
