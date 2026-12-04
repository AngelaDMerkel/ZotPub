import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  openAsBlob,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { existingManagedFile, fileIdentity, queueFileRemoval } from './managed-files.ts';
import { ensureAttachmentOwner, transaction } from './library.ts';
import { checkMountedImport } from './strict-duplicates.ts';
import { currentIndex } from './web-read.ts';
import { objectVersion } from './web-versions.ts';
import {
  CloudError,
  type Progress,
  type RemoteLibrary,
  type RemoteObject,
  type ZoteroClient,
} from './zotero-client.ts';
import type { SyncKeys } from './zotero-data.ts';

const execute = promisify(execFile);
const snapshotScript = fileURLToPath(new URL('../scripts/sync_snapshot.py', import.meta.url));
const fileLimit = 1024 ** 3;
async function snapshot(
  file: string,
  name: string,
  signal: AbortSignal,
): Promise<{ primary: string; md5: string }> {
  const result = await execute('python3', [snapshotScript, file, name], {
    signal,
    env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1' },
  });
  return JSON.parse(result.stdout);
}
function storageURL(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Invalid Zotero Storage destination.');
  }
  return url;
}
function fileName(value: unknown) {
  return typeof value === 'string' && value !== '.' && value !== '..' && !/[/\\\x00-\x1f]/.test(value) &&
      value.length > 0
    ? value
    : null;
}
function schema(db: DatabaseSync) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS zotero_sync_files(key TEXT PRIMARY KEY,md5 TEXT NOT NULL,sha TEXT NOT NULL,mtime INTEGER);
    CREATE TABLE IF NOT EXISTS zotero_sync_digests(key TEXT PRIMARY KEY,stamp TEXT NOT NULL,md5 TEXT NOT NULL,sha TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS zotero_sync_digest_md5 ON zotero_sync_digests(md5);
    CREATE TABLE IF NOT EXISTS zotero_sync_parts(path TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS zotero_sync_file_conflicts(key TEXT PRIMARY KEY,local TEXT,remote TEXT,choice TEXT);
    CREATE TABLE IF NOT EXISTS zotero_zip_formats(id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,primaryPath TEXT,contentType TEXT);`,
  );
}
async function digest(db: DatabaseSync, key: string, file: string, signal: AbortSignal) {
  const info = lstatSync(file, { bigint: true }), stamp = fileIdentity(info);
  const old = db.prepare('SELECT md5,sha FROM zotero_sync_digests WHERE key=? AND stamp=?').get(key, stamp);
  if (old) return { stamp, info, md5: String(old.md5), sha: String(old.sha) };
  const md5 = createHash('md5'), sha = createHash('sha256');
  for await (const bytes of createReadStream(file, { signal })) {
    md5.update(bytes);
    sha.update(bytes);
  }
  if (fileIdentity(lstatSync(file, { bigint: true })) !== stamp) {
    throw new Error('Attachment changed while hashing ' + key + '.');
  }
  const result = { info, stamp, md5: md5.digest('hex'), sha: sha.digest('hex') };
  db.prepare('INSERT OR REPLACE INTO zotero_sync_digests VALUES(?,?,?,?)').run(
    key,
    stamp,
    result.md5,
    result.sha,
  );
  return result;
}
function cleanParts(db: DatabaseSync, dir: string) {
  for (const row of db.prepare('SELECT path FROM zotero_sync_parts').all()) {
    const path = String(row.path);
    if (!db.prepare('SELECT 1 FROM attachments WHERE path=?').get(path) && existsSync(join(dir, path))) {
      unlinkSync(existingManagedFile(dir, path));
    }
    db.prepare('DELETE FROM zotero_sync_parts WHERE path=?').run(path);
  }
}
async function upload(
  client: ZoteroClient,
  row: RemoteObject,
  file: string,
  filename: string,
  hash: string,
  bytes: number,
  mtime: number,
  zipHash: string | undefined,
  verify: () => void,
) {
  const path = '/items/' + row.key + '/file';
  const headers: Record<string, string> = row.data.md5
    ? { 'If-Match': row.data.md5 }
    : { 'If-None-Match': '*' };
  const auth = new URLSearchParams({ md5: hash, filename, filesize: String(bytes), mtime: String(mtime) });
  if (zipHash) {
    auth.set('zipMD5', zipHash);
    auth.set('zipFilename', row.key + '.zip');
  }
  verify();
  const data = await (await client.request(path, { method: 'POST', headers, body: auth })).json();
  if (data.exists === 1) return;
  if (
    typeof data.prefix !== 'string' || typeof data.suffix !== 'string' ||
    typeof data.uploadKey !== 'string' || typeof data.contentType !== 'string'
  ) throw new Error('Invalid storage upload authorization.');
  const body = new Blob([data.prefix, await openAsBlob(file), data.suffix]);
  const response = await client.fetcher(storageURL(data.url), {
    method: 'POST',
    headers: { 'Content-Type': data.contentType },
    body,
    redirect: 'error',
    signal: AbortSignal.any([client.signal, AbortSignal.timeout(600000)]),
  });
  if (!response.ok) throw new Error('Zotero Storage upload failed (HTTP ' + response.status + ').');
  await response.body?.cancel();
  verify();
  await client.request(path, {
    method: 'POST',
    headers,
    body: new URLSearchParams({ upload: data.uploadKey }),
  });
}

// Keep independent attachment paths. A filesystem that supports cloning can also
// share their disk blocks until either document is edited.
async function reuseFile(
  db: DatabaseSync,
  dir: string,
  id: string,
  md5: string,
  dest: string,
  signal: AbortSignal,
) {
  const candidates = db.prepare(
    `SELECT a.path,d.sha,d.stamp FROM zotero_sync_digests d JOIN attachments a ON a.id=d.key
    WHERE d.md5=? AND d.key!=?`,
  ).all(md5, id);
  if (new Set(candidates.map((c) => c.sha)).size !== 1) return;
  for (const c of candidates) {
    let source;
    try {
      source = existingManagedFile(dir, String(c.path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (fileIdentity(lstatSync(source, { bigint: true })) !== c.stamp) continue;
    await copyFile(source, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    const copy = await digest(db, id, dest, signal);
    if (copy.sha === c.sha && copy.md5 === md5) return copy.sha;
    unlinkSync(dest);
  }
}

async function download(
  client: ZoteroClient,
  db: DatabaseSync,
  dir: string,
  id: string,
  row: RemoteObject,
  filename: string,
  parent: string,
  verify: () => void,
) {
  let response = await client.request('/items/' + row.key + '/file', {}, true);
  const reported = response.headers.get('Zotero-File-MD5');
  if (reported && reported !== row.data.md5) {
    await response.body?.cancel();
    throw new CloudError(412, 'The online attachment changed.');
  }
  const compressed = ['1', 'yes', 'true'].includes(
    (response.headers.get('Zotero-File-Compressed') || '').toLowerCase(),
  );
  const part = 'files/' + randomUUID() + (compressed ? '.zip' : '.sync');
  db.prepare('INSERT INTO zotero_sync_parts VALUES(?)').run(part);
  if (realpathSync(join(realpathSync(dir), 'files')) !== join(realpathSync(dir), 'files')) {
    throw new Error('Invalid attachment storage directory.');
  }
  const dest = join(dir, part), md5 = createHash('md5'), sha = createHash('sha256');
  let bytes = 0;
  const check = new Transform({
    transform(chunk, _, done) {
      bytes += chunk.length;
      if (bytes > fileLimit) {
        done(new Error('Attachment exceeds the 1 GiB transfer limit.'));
        return;
      }
      md5.update(chunk);
      sha.update(chunk);
      done(null, chunk);
    },
  });
  try {
    const reused = compressed ? undefined : await reuseFile(db, dir, id, row.data.md5, dest, client.signal);
    let pkg: { primary: string; md5: string } | null = null;
    let strong = reused;
    if (reused) await response.body?.cancel();
    else {
      if (response.status >= 300) {
        const url = storageURL(response.headers.get('Location') || '');
        await response.body?.cancel();
        response = await client.fetcher(url, {
          redirect: 'error',
          signal: AbortSignal.any([client.signal, AbortSignal.timeout(600000)]),
        });
      }
      if (!response.ok || !response.body) throw new Error('Could not download attachment ' + id + '.');
      await pipeline(
        Readable.fromWeb(response.body as any),
        check,
        createWriteStream(dest, { flags: 'wx', mode: 0o600 }),
        { signal: client.signal },
      );
      pkg = compressed ? await snapshot(dest, filename, client.signal) : null;
      const hash = md5.digest('hex');
      strong = sha.digest('hex');
      if ((pkg?.md5 || hash) !== row.data.md5) {
        throw new Error('Attachment checksum mismatch for ' + id + '.');
      }
      db.prepare('INSERT OR REPLACE INTO zotero_sync_digests VALUES(?,?,?,?)').run(
        id,
        fileIdentity(lstatSync(dest, { bigint: true })),
        hash,
        strong,
      );
    }
    transaction(db, () => {
      verify();
      const before = db.prepare('SELECT path FROM attachments WHERE id=?').get(id);
      if (!ensureAttachmentOwner(db, String(parent))) {
        throw new Error('Attachment owner changed.');
      }
      if (before) queueFileRemoval(db, dir, String(before.path));
      db.prepare(`INSERT INTO attachments(id,item_id,name,mime,path) VALUES(?,?,?,?,?) ON CONFLICT(id)
        DO UPDATE SET item_id=excluded.item_id,name=excluded.name,mime=excluded.mime,path=excluded.path`)
        .run(
          id,
          parent,
          compressed ? filename + '.zip' : filename,
          compressed ? 'application/zip' : String(row.data.contentType || 'application/octet-stream'),
          part,
        );
      if (pkg) {
        db.prepare('INSERT OR REPLACE INTO zotero_zip_formats VALUES(?,?,?)').run(
          id,
          pkg.primary,
          String(row.data.contentType || 'text/html'),
        );
      } else db.prepare('DELETE FROM zotero_zip_formats WHERE id=?').run(id);
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='web_file_hashes'").get()) {
        db.prepare('DELETE FROM web_file_hashes WHERE item=?').run(id);
      }
      db.prepare('DELETE FROM zotero_sync_parts WHERE path=?').run(part);
      db.prepare('INSERT OR REPLACE INTO zotero_sync_files VALUES(?,?,?,?)').run(
        row.key,
        row.data.md5,
        strong!,
        Number(row.data.mtime) || null,
      );
    });
  } finally {
    cleanParts(db, dir);
  }
}

export function attachmentSync(db: DatabaseSync, dir: string) {
  return async (
    client: ZoteroClient,
    remote: RemoteLibrary,
    keys: SyncKeys,
    held: Set<string>,
    report: Progress,
  ) => {
    if (!client.config.files) return;
    schema(db);
    cleanParts(db, dir);
    const files = [...remote.items.values()].filter((row) => {
      if (
        row.data.itemType !== 'attachment' ||
        !['imported_file', 'imported_url', 'embedded_image'].includes(row.data.linkMode)
      ) return false;
      const seen = new Set<string>();
      let owner: RemoteObject | undefined = row;
      while (owner) {
        if (owner.data.deleted || held.has(owner.key) || seen.has(owner.key)) return false;
        seen.add(owner.key);
        owner = remote.items.get(owner.data.parentItem);
      }
      return true;
    });
    const localItems = currentIndex(db).items;
    const problems: string[] = [];
    let quota = false;
    for (const [i, row] of files.entries()) {
      client.signal.throwIfAborted();
      const id = keys.local('items', row.key);
      const entity = localItems.get(id);
      if (!entity || entity.data.deleted) continue;
      const version = entity.version;
      if (objectVersion(db, 'items', id) !== version) {
        throw new CloudError(412, 'NAS attachment changed while preparing transfers.');
      }
      const stored = db.prepare('SELECT path,name FROM attachments WHERE id=?').get(id);
      let file: string | undefined;
      try {
        if (stored) file = existingManagedFile(dir, String(stored.path));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      const info = file ? await digest(db, id, file, client.signal) : null;
      const pkg = db.prepare('SELECT primaryPath FROM zotero_zip_formats WHERE id=?').get(id);
      let filename = fileName(row.data.filename) || fileName(stored?.name);
      if (pkg?.primaryPath) filename = fileName(basename(String(pkg.primaryPath)));
      if (!filename) {
        if (file || row.data.md5) problems.push('Missing filename for ' + id);
        continue;
      }
      const localHash = file && pkg?.primaryPath
        ? (await snapshot(file, String(pkg.primaryPath), client.signal)).md5
        : info?.md5;
      const remoteHash = typeof row.data.md5 === 'string' && /^[a-f0-9]{32}$/.test(row.data.md5)
        ? row.data.md5
        : null;
      const previous = db.prepare('SELECT * FROM zotero_sync_files WHERE key=?').get(row.key);
      const localChanged = !!previous && previous.sha !== info?.sha;
      const remoteChanged = !!previous && (previous.md5 !== remoteHash ||
        (pkg?.primaryPath && previous.mtime !== null && Number(row.data.mtime) !== previous.mtime));
      const save = (mtime: number | null) =>
        db.prepare('INSERT OR REPLACE INTO zotero_sync_files VALUES(?,?,?,?)').run(
          row.key,
          localHash!,
          info!.sha,
          mtime,
        );
      const verify = () => {
        client.signal.throwIfAborted();
        checkMountedImport(dir);
        if (
          objectVersion(db, 'items', id) !== version ||
          (!file && stored && existsSync(join(dir, String(stored.path)))) ||
          file && fileIdentity(lstatSync(file, { bigint: true })) !== info!.stamp
        ) throw new CloudError(412, 'Attachment changed on the NAS.');
      };
      try {
        if (
          localHash && localHash === remoteHash &&
          (!pkg?.primaryPath || previous && !localChanged && !remoteChanged)
        ) {
          verify();
          save(Number(row.data.mtime) || null);
        } else if (!file && !remoteHash) continue;
        else {
          const both = file && remoteHash && (!previous || (localChanged && remoteChanged));
          let choice;
          if (both) {
            db.prepare(
              `INSERT INTO zotero_sync_file_conflicts VALUES(?,?,?,NULL) ON CONFLICT(key) DO UPDATE SET
              choice=CASE WHEN local=excluded.local AND remote=excluded.remote THEN choice END,local=excluded.local,remote=excluded.remote`,
            )
              .run(row.key, info!.sha, remoteHash);
            choice = db.prepare('SELECT choice FROM zotero_sync_file_conflicts WHERE key=?').get(row.key)
              ?.choice;
            if (!choice) {
              problems.push('Different attachment contents for ' + row.key);
              continue;
            }
          }
          const pull = !file || choice === 'remote' || (!choice && remoteHash && previous?.sha === info?.sha);
          if (pull) {
            report('Downloading files', i, files.length);
            await download(client, db, dir, id, row, filename, entity.data.parentItem || id, verify);
          } else {
            if (quota) continue;
            report('Uploading files', i, files.length);
            if (Number(info!.info.size) > fileLimit) throw new Error('Attachment exceeds 1 GiB: ' + id);
            const mtime = Number(info!.info.mtimeMs);
            await upload(
              client,
              row,
              file!,
              filename,
              localHash!,
              Number(info!.info.size),
              mtime,
              pkg?.primaryPath ? info!.md5 : undefined,
              verify,
            );
            verify();
            save(mtime);
          }
        }
        db.prepare('DELETE FROM zotero_sync_file_conflicts WHERE key=?').run(row.key);
      } catch (err) {
        if (client.signal.aborted || err instanceof CloudError && [401, 403, 412, 429].includes(err.status)) {
          throw err;
        }
        if (err instanceof CloudError && err.status === 413) quota = true;
        problems.push(err instanceof Error ? err.message : 'Attachment transfer failed.');
      }
    }
    if (problems.length) {
      throw new Error(problems[0] + (problems.length > 1 ? ' (' + problems.length + ' file issues)' : ''));
    }
  };
}
