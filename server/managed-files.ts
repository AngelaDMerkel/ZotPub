import { closeSync, constants, fsyncSync, openSync, readFileSync, lstatSync, realpathSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { RequestError, RetryMergeError, transaction } from './catalog-storage.ts';

const activeUploads = readFileSync(new URL('./active-file-uploads.sql', import.meta.url), 'utf8');

export function pendingFileItems(db:DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='web_uploads'").get()) return [];
  return db.prepare(activeUploads).all().map(row=>String(row.item));
}

export function hasPendingFileWrites(db: DatabaseSync, ids: string[]) {
  if (!ids.length || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='web_uploads'").get()) return false;
  return !!db.prepare(`SELECT 1 FROM (${activeUploads}) WHERE item IN (SELECT value FROM json_each(?)) LIMIT 1`).get(JSON.stringify(ids));
}

export function hasPendingSourceUploads(db: DatabaseSync, keys: string[]) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='web_uploads'").get()) return false;
  return !!db.prepare(`SELECT 1 FROM (${activeUploads}) u
    WHERE coalesce((SELECT owner FROM web_attachment_owners WHERE id=u.item),
                   (SELECT data->>'$.parentItem' FROM items WHERE id=u.item)) IN (SELECT value FROM json_each(?)) LIMIT 1`).get(JSON.stringify(keys));
}

/** Persist a new filename before committing the SQLite row that refers to it. */
export function syncDirectory(directory: string) {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Resolve an existing managed file, including legacy names and readable year folders. */
export function existingManagedFile(root: string, relative: string): string {
  const parts = relative.split('/');
  if (
    parts[0] !== 'files' || parts.length < 2 ||
    parts.some((part) => !part || part === '.' || part === '..' || /[\\\x00-\x1f]/.test(part))
  ) {
    throw new RequestError(403, 'Invalid attachment path.');
  }
  const path = join(realpathSync(root), ...parts);
  if (realpathSync(path) !== path || !lstatSync(path).isFile()) {
    throw new RequestError(403, 'Invalid attachment path.');
  }
  return path;
}

export function fileIdentity(s: BigIntStats) {
  return [s.dev, s.ino, s.birthtimeNs, s.size, s.mtimeNs].join(':');
}

export function fileStamp(info: BigIntStats) {
  return fileIdentity(info) + ':' + info.ctimeNs;
}
export function currentStamp(file: string) {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return info && fileStamp(info);
}

function matchesIdentity(info: BigIntStats, receipt: string) {
  // Python records the portable POSIX fields when it retires a verified migration source.
  if (receipt.startsWith('stat1:')) {
    return receipt === ['stat1', info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
  }
  return receipt === fileIdentity(info) || receipt === fileStamp(info);
}

/** Call inside the transaction that replaces or removes the attachment. */
export function queueFileRemoval(db: DatabaseSync, root: string, relative: string, expected?: string) {
  let info: BigIntStats;
  try {
    info = lstatSync(existingManagedFile(root, relative), { bigint: true });
  } catch {
    if (expected) throw new RetryMergeError('The duplicate attachment changed. Review the merge again.');
    // Missing, inaccessible or unmanaged file. Preserve any future occupant of this path.
    return;
  }
  if (expected && !matchesIdentity(info, expected)) throw new RetryMergeError('The attachment changed. Retry the operation.');
  const receipt = expected ?? fileIdentity(info);
  db.prepare('INSERT OR IGNORE INTO web_pending_unlinks(path) VALUES(?)').run(relative);
  db.prepare('INSERT OR REPLACE INTO web_unlink_identities(path,identity) VALUES(?,?)').run(
    relative,
    receipt,
  );
}

export function isManagedFileReferenced(db: DatabaseSync, relative: string) {
  return !!db.prepare(`SELECT 1 FROM attachments WHERE path=?
    UNION ALL SELECT 1 FROM zotero_pdf_bundles WHERE path=?
    UNION ALL SELECT 1 FROM zotero_pdf_members WHERE path=? LIMIT 1`).get(relative, relative, relative);
}

function pruneCompanionDirectories(db: DatabaseSync, root: string, relative: string) {
  if (!relative.startsWith('files/companions/')) return;
  const base = join(realpathSync(root), 'files', 'companions');
  for (let dir = dirname(join(realpathSync(root), relative)); dir.startsWith(base + sep); dir = dirname(dir)) {
    try {
      if (realpathSync(dir) !== dir || db.prepare('SELECT 1 FROM zotero_pdf_directories WHERE path=?')
        .get(dir.slice(realpathSync(root).length + 1))) return;
      rmdirSync(dir); // Only remove an empty directory. A user's other files stay in place.
    } catch {
      return;
    }
  }
}

/** Metadata removal commits first. A busy or inaccessible file stays queued for retry. */
export function cleanDeletedFiles(db: DatabaseSync, root: string) {
  if (!db.prepare('SELECT 1 FROM web_pending_unlinks LIMIT 1').get()) return;
  transaction(db, () => {
    for (
      const row of db.prepare(
        'SELECT path,identity FROM web_pending_unlinks LEFT JOIN web_unlink_identities USING(path)',
      ).all()
    ) {
      const path = String(row.path);
      if (row.identity && !isManagedFileReferenced(db, path)) {
        try {
          const file = existingManagedFile(root, path);
          if (matchesIdentity(lstatSync(file, { bigint: true }), String(row.identity))) {
            unlinkSync(file);
            pruneCompanionDirectories(db, root, path);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof RequestError)) {
            continue;
          }
        }
      }
      db.prepare('DELETE FROM web_pending_unlinks WHERE path=?').run(path);
    }
  });
}

/** Cleanup is retryable. An already-committed library write must return its success. */
export function retryFileCleanup(db: DatabaseSync, root: string) {
  try {
    cleanDeletedFiles(db, root);
  } catch {
    console.warn('Managed file cleanup is pending; a later write or restart will retry.');
  }
}
