import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Use the same two SQLite implementations as the server and Desktop worker.
// Opening a second connection can look successful on an unsafe share even
// though closing it removes the first connection's WAL and shared memory.
const peer = `
import sqlite3, sys
db = sqlite3.connect(sys.argv[1], timeout=0)
try:
    if db.execute('SELECT n FROM probe').fetchone() != (int(sys.argv[2]),):
        sys.exit(78)
    if sys.argv[2] == '1':
        try:
            db.execute('BEGIN IMMEDIATE')
        except sqlite3.OperationalError as exc:
            if getattr(exc, 'sqlite_errorcode', None) != sqlite3.SQLITE_BUSY:
                raise
        else:
            sys.exit(78)
    else:
        db.execute('UPDATE probe SET n=3')
        db.commit()
finally:
    db.close()
`;

export class UnsafeStorage extends Error {
  constructor() {
    super('SQLite locking failed at LIBRARY_DATA. Stop all writers and verify a backup before moving the library to local Linux storage or a Docker-managed volume. See DEPLOY.md.');
  }
}

export function verifySQLiteStorage(root: string) {
  const dir = mkdtempSync(join(root,'.zotpub-storage-check-'));
  const path = join(dir,'check.sqlite');
  const identities = () => [path+'-wal',path+'-shm'].map(p=>{
    const s = lstatSync(p,{bigint:true,throwIfNoEntry:false});
    if (!s?.isFile()) throw new UnsafeStorage();
    return s.dev + '/' + s.ino;
  }).join(',');
  const checkProcess = (value:number) => {
    const identity = identities();
    const result = spawnSync('python3',['-B','-c',peer,path,String(value)],{timeout:10000,encoding:'utf8'});
    if (result.error) throw result.error;
    if (result.status === 78 || identities() !== identity) throw new UnsafeStorage();
    if (result.status !== 0) throw new Error('Could not check SQLite storage: '+result.stderr.trim());
  };
  try {
    const db = new DatabaseSync(path);
    try {
      if (db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') throw new UnsafeStorage();
      db.exec('CREATE TABLE probe(n INTEGER); INSERT INTO probe VALUES(1); BEGIN IMMEDIATE; UPDATE probe SET n=2');
      checkProcess(1);
      db.exec('COMMIT');
      checkProcess(2);
      if (db.prepare('SELECT n FROM probe').get()?.n !== 3) throw new UnsafeStorage();
    } finally { db.close(); }
    const reopened = new DatabaseSync(path,{readOnly:true});
    try {
      if (reopened.prepare('SELECT n FROM probe').get()?.n !== 3) throw new UnsafeStorage();
    } finally { reopened.close(); }
  } finally { rmSync(dir,{recursive:true,force:true}); }
}

if (import.meta.main) {
  try {
    verifySQLiteStorage(process.argv[2] || process.env.APP_DATA || '/data');
    console.log('SQLite cross-process locking and readback passed.');
  } catch (err) {
    if (!(err instanceof UnsafeStorage)) throw err;
    console.error(err.message);
    process.exitCode = 78;
  }
}
