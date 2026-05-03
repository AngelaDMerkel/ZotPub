import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { RequestError } from './library.ts';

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

/** Metadata removal commits first. A busy or inaccessible file stays queued for retry. */
export function cleanDeletedFiles(db: DatabaseSync, root: string) {
  if (!db.prepare('SELECT 1 FROM web_pending_unlinks LIMIT 1').get()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of db.prepare('SELECT path FROM web_pending_unlinks LIMIT 100').all()) {
      const path = String(row.path);
      if (!db.prepare('SELECT 1 FROM attachments WHERE path=?').get(path)) {
        try {
          unlinkSync(existingManagedFile(root, path));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue;
        }
      }
      db.prepare('DELETE FROM web_pending_unlinks WHERE path=?').run(path);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
