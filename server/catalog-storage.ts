import { DatabaseSync } from 'node:sqlite';
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export class RequestError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// File/transfer conditions can clear without changing the library clock.
export class RetryMergeError extends RequestError {
  constructor(message: string) { super(409, message); }
}

// A long-lived SQLite connection can still read the old inode after a NAS remount.
const mounts = new WeakMap<DatabaseSync, string[]>();
export function libraryMount(db: DatabaseSync) {
  const mount = mounts.get(db);
  if (!mount) throw new Error('Cannot verify the open library mount.');
  return mount;
}
function mountIdentity(path: string, directory: boolean) {
  const s = lstatSync(path, { bigint: true });
  if (directory ? !s.isDirectory() : !s.isFile()) throw new Error('Invalid managed library mount.');
  return [s.dev, s.ino].join(':');
}

export function verifyLibraryMount(db: DatabaseSync, root: string) {
  const expected = libraryMount(db);
  try {
    if (mountIdentity(root, true) === expected[0] && mountIdentity(join(root, 'files'), true) === expected[1]
        && mountIdentity(join(root, 'library.sqlite'), false) === expected[2]) return;
  } catch { /* Detached and replaced directories both require the original mount. */ }
  throw new RequestError(503, 'The library storage is unavailable. Restore the configured mount and retry.');
}

export function openLibrary(root: string) {
  mkdirSync(join(root, 'files'), { recursive: true });
  const mount = [mountIdentity(root, true), mountIdentity(join(root, 'files'), true)];
  const db = new DatabaseSync(join(root, 'library.sqlite'));
  mounts.set(db, [...mount, mountIdentity(join(root, 'library.sqlite'), false)]);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS collections (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, parent_id TEXT REFERENCES collections(id)
    );
    CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)), updated TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS memberships (
      item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
      PRIMARY KEY(item_id,collection_id)
    );
    CREATE INDEX IF NOT EXISTS by_collection ON memberships(collection_id,item_id);
    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      name TEXT NOT NULL, mime TEXT NOT NULL, path TEXT NOT NULL UNIQUE
    );
    CREATE INDEX IF NOT EXISTS by_parent ON attachments(item_id);
  `);
  return db;
}

export function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
