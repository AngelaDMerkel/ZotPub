import { lstatSync, realpathSync, unlinkSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { RequestError, RetryMergeError, transaction } from './library.ts';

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

function identity(path: string) {
  return fileIdentity(lstatSync(path, { bigint: true }));
}

/** Call inside the transaction that replaces or removes the attachment. */
export function queueFileRemoval(db: DatabaseSync, root: string, relative: string, expected?: string) {
  let receipt: string;
  try {
    receipt = identity(existingManagedFile(root, relative));
  } catch {
    if (expected) throw new RetryMergeError('The duplicate attachment changed. Review the merge again.');
    // Missing, inaccessible or unmanaged file. Preserve any future occupant of this path.
    return;
  }
  if (expected && receipt !== expected) throw new RetryMergeError('The duplicate attachment changed. Review the merge again.');
  db.prepare('INSERT OR IGNORE INTO web_pending_unlinks(path) VALUES(?)').run(relative);
  db.prepare('INSERT OR REPLACE INTO web_unlink_identities(path,identity) VALUES(?,?)').run(
    relative,
    receipt,
  );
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
      if (row.identity && !db.prepare('SELECT 1 FROM attachments WHERE path=?').get(path)) {
        try {
          const file = existingManagedFile(root, path);
          if (identity(file) === row.identity) unlinkSync(file);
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
