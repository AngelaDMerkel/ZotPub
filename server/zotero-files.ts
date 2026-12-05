import { bundlePayload, pdfBundle, queueBundleRemoval, splitBundle } from './pdf-bundle.ts';
import { createHash, randomUUID } from 'node:crypto';
import {
  type BigIntStats,
  constants,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { copyFile, type FileHandle, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { currentStamp, existingManagedFile, fileStamp, queueFileRemoval, syncDirectory } from './managed-files.ts';
import { ensureAttachmentOwner, RetryMergeError, transaction } from './library.ts';
import { currentIndex } from './web-read.ts';
import { objectVersion, setWebFileHash } from './web-versions.ts';
import { hasPendingFileWrites } from './strict-duplicates.ts';
import {
  CloudError,
  type Fields,
  type Progress,
  type RemoteLibrary,
  type RemoteObject,
  type ZoteroClient,
} from './zotero-client.ts';
import { LocalSyncChange, type SyncKeys } from './zotero-data.ts';
import type { LocalRevision } from './zotero-sync.ts';

const execute = promisify(execFile);
const snapshotScript = fileURLToPath(new URL('../scripts/sync_snapshot.py', import.meta.url));
const fileLimit = 1024 ** 3;
class PendingBrowserUpload extends RetryMergeError {}
export { currentStamp } from './managed-files.ts';
async function openManaged(file: string) {
  try {
    return await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new LocalSyncChange('The NAS file moved before it could be read.');
    }
    throw error;
  }
}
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
export function hasVerifiedFileReceipts(db: DatabaseSync) {
  return db.prepare(
    "SELECT count(*) AS n FROM pragma_table_info('zotero_sync_files') WHERE name IN ('format','version')",
  ).get()!.n === 2;
}

function schema(db: DatabaseSync) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS zotero_sync_files(key TEXT PRIMARY KEY,md5 TEXT NOT NULL,sha TEXT NOT NULL,mtime INTEGER,format TEXT,version INTEGER,archiveMD5 TEXT,archiveRevision INTEGER);
    CREATE TABLE IF NOT EXISTS zotero_sync_digests(key TEXT PRIMARY KEY,stamp TEXT NOT NULL,md5 TEXT NOT NULL,sha TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS zotero_sync_primary_hashes(key TEXT PRIMARY KEY,sha TEXT NOT NULL,member TEXT NOT NULL,md5 TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS zotero_sync_digest_md5 ON zotero_sync_digests(md5);
    CREATE TABLE IF NOT EXISTS zotero_sync_parts(path TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS zotero_sync_file_conflicts(key TEXT PRIMARY KEY,local TEXT,remote TEXT,choice TEXT);
    CREATE TABLE IF NOT EXISTS zotero_zip_formats(id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,primaryPath TEXT,contentType TEXT);`,
  );
  if (!db.prepare("SELECT 1 FROM pragma_table_info('zotero_sync_files') WHERE name='format'").get()) {
    db.exec('ALTER TABLE zotero_sync_files ADD COLUMN format TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('zotero_sync_files') WHERE name='version'").get()) {
    db.exec('ALTER TABLE zotero_sync_files ADD COLUMN version INTEGER');
  }
  for (const [name, type] of [['archiveMD5', 'TEXT'], ['archiveRevision', 'INTEGER']]) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('zotero_sync_files') WHERE name=?").get(name)) {
      db.exec('ALTER TABLE zotero_sync_files ADD COLUMN ' + name + ' ' + type);
    }
  }
}
async function digest(db: DatabaseSync, key: string, file: string, signal: AbortSignal) {
  const handle = await openManaged(file);
  try {
    const info = await handle.stat({ bigint: true }), stamp = fileStamp(info);
    const old = db.prepare('SELECT md5,sha FROM zotero_sync_digests WHERE key=? AND stamp=?').get(key, stamp);
    if (old) return { stamp, info, md5: String(old.md5), sha: String(old.sha) };
    const md5 = createHash('md5'), sha = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
      md5.update(chunk);
      sha.update(chunk);
    }
    if (currentStamp(file) !== stamp || fileStamp(await handle.stat({ bigint: true })) !== stamp) {
      throw new LocalSyncChange('The NAS file changed while hashing ' + key + '.');
    }
    const result = { info, stamp, md5: md5.digest('hex'), sha: sha.digest('hex') };
    db.prepare('INSERT OR REPLACE INTO zotero_sync_digests VALUES(?,?,?,?)').run(
      key,
      stamp,
      result.md5,
      result.sha,
    );
    return result;
  } finally {
    await handle.close();
  }
}
function discardPart(db: DatabaseSync, dir: string, path: string) {
  if (!db.prepare('SELECT 1 FROM attachments WHERE path=? UNION ALL SELECT 1 FROM zotero_pdf_bundles WHERE path=?').get(path,path) && existsSync(join(dir, path))) {
    unlinkSync(existingManagedFile(dir, path));
  }
  db.prepare('DELETE FROM zotero_sync_parts WHERE path=?').run(path);
}
async function primaryHash(
  db: DatabaseSync,
  id: string,
  file: string,
  sha: string,
  member: string,
  signal: AbortSignal,
) {
  const cached = db.prepare('SELECT md5 FROM zotero_sync_primary_hashes WHERE key=? AND sha=? AND member=?')
    .get(id, sha, member);
  if (cached) return String(cached.md5);
  const result = await snapshot(file, member, signal);
  db.prepare('INSERT OR REPLACE INTO zotero_sync_primary_hashes VALUES(?,?,?,?)').run(
    id,
    sha,
    member,
    result.md5,
  );
  return result.md5;
}
async function* uploadBody(
  handle: FileHandle,
  size: number,
  sha: string,
  prefix: Buffer,
  suffix: Buffer,
  signal: AbortSignal,
) {
  const hash = createHash('sha256');
  yield prefix;
  for (let offset = 0; offset < size;) {
    signal.throwIfAborted();
    const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, size - offset));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) throw new LocalSyncChange('The NAS file changed during upload.');
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);
    yield chunk;
    offset += bytesRead;
  }
  if (hash.digest('hex') !== sha) throw new LocalSyncChange('The NAS file changed during upload.');
  yield suffix;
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
  stamp: string,
  sha: string,
  verify: () => void,
  expected?: StoredContent | null,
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
  async function beforePublish() {
    verify();
    if (expected === undefined) return;
    const current = await inspectIfStored(client, row);
    if (current?.compressed !== expected?.compressed || current?.md5 !== expected?.md5) {
      throw new CloudError(412, 'The online attachment changed.');
    }
    verify();
  }
  verify();
  // Pin the file we hashed before releasing control to the network. Naming and
  // imports can move it and can give its former path to a different document.
  const handle = await openManaged(file);
  try {
    if (fileStamp(await handle.stat({ bigint: true })) !== stamp) {
      throw new LocalSyncChange('The NAS file changed before upload.');
    }
    await beforePublish();
    const authorization = await client.request(path, { method: 'POST', headers, body: auth });
    const data = await authorization.json();
    if (data.exists === 1) return authorization;
    if (
      typeof data.prefix !== 'string' || typeof data.suffix !== 'string' ||
      typeof data.uploadKey !== 'string' || typeof data.contentType !== 'string'
    ) {
      throw new Error('Invalid storage upload authorization.');
    }
    verify();
    const prefix = Buffer.from(data.prefix), suffix = Buffer.from(data.suffix);
    const signal = AbortSignal.any([client.signal, AbortSignal.timeout(600000)]);
    const options: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      duplex: 'half',
      headers: {
        'Content-Type': data.contentType,
        'Content-Length': String(prefix.length + bytes + suffix.length),
      },
      body: Readable.toWeb(
        Readable.from(uploadBody(handle, bytes, sha, prefix, suffix, signal)),
      ) as ReadableStream<Uint8Array>,
      redirect: 'error',
      signal,
    };
    const response = await client.fetcher(storageURL(data.url), options).catch((error) => {
      verify();
      if (error.cause instanceof LocalSyncChange) throw error.cause;
      throw error;
    });
    if (!response.ok) throw new Error('Zotero Storage upload failed (HTTP ' + response.status + ').');
    await response.body?.cancel();
    await beforePublish();
    return await client.request(path, {
      method: 'POST',
      headers,
      body: new URLSearchParams({ upload: data.uploadKey }),
    });
  } finally {
    await handle.close();
  }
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
    if (currentStamp(source) !== c.stamp) continue;
    if (lstatSync(source).size > fileLimit) continue;
    await copyFile(source, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    const copy = await digest(db, id, dest, signal);
    if (copy.sha === c.sha && copy.md5 === md5) return copy.sha;
    unlinkSync(dest);
  }
}

type FileReceipt = {
  md5: string;
  sha: string;
  mtime: number | null;
  format: string | null;
  version: number | null;
  archiveMD5: string | null;
  archiveRevision: number | null;
};
type StoredContent = { compressed: boolean; md5: string };
type InspectedFile = StoredContent & { sha?: string; redirect?: Response };

async function storageFile(client: ZoteroClient, row: RemoteObject) {
  const response = await client.request('/items/' + row.key + '/file', {}, true);
  const compressed = ['1', 'yes', 'true'].includes(
    (response.headers.get('Zotero-File-Compressed') || '').toLowerCase(),
  );
  const reported = response.headers.get('Zotero-File-MD5')?.toLowerCase();
  if (reported && (!/^[a-f0-9]{32}$/.test(reported) || !compressed && reported !== row.data.md5)) {
    await response.body?.cancel();
    throw new CloudError(412, 'The online attachment changed.');
  }
  // Zotero Storage reports the ZIP's checksum here; item.md5 belongs to the primary member.
  const archiveMD5 = reported && reported !== row.data.md5 ? reported : null;
  const md5 = compressed ? archiveMD5 : String(row.data.md5);
  return { response, compressed, md5 };
}

async function fileBody(client: ZoteroClient, response: Response, key: string) {
  if (response.status >= 300) {
    const url = storageURL(response.headers.get('Location') || '');
    await response.body?.cancel();
    response = await client.fetcher(url, {
      redirect: 'error',
      signal: AbortSignal.any([client.signal, AbortSignal.timeout(600000)]),
    });
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Could not download attachment ' + key + '.');
  }
  return Readable.fromWeb(response.body as any);
}

async function inspectFile(
  client: ZoteroClient,
  row: RemoteObject,
  legacySHA = false,
): Promise<InspectedFile> {
  const { response, compressed, md5 } = await storageFile(client, row);
  if (md5 && !(compressed && legacySHA)) {
    await response.body?.cancel();
    return { compressed, md5, redirect: response.status >= 300 ? response : undefined };
  }
  // Older receipts have only the local SHA-256, and a proxy can omit the ZIP checksum.
  // In either case pin the comparison to the bounded stream of actual bytes.
  const hash = createHash('md5'), strong = legacySHA ? createHash('sha256') : undefined;
  let size = 0;
  for await (const chunk of await fileBody(client, response, row.key)) {
    size += chunk.length;
    if (size > fileLimit) throw new Error('Attachment exceeds the 1 GiB transfer limit.');
    hash.update(chunk);
    strong?.update(chunk);
  }
  const measured = hash.digest('hex');
  if (md5 && md5 !== measured) throw new CloudError(412, 'The online attachment changed.');
  return { compressed, md5: measured, sha: strong?.digest('hex') };
}

async function inspectIfStored(client: ZoteroClient, row: RemoteObject, legacySHA = false) {
  try {
    return await inspectFile(client, row, legacySHA);
  } catch (error) {
    if (!(error instanceof CloudError && error.status === 404)) throw error;
    // WebDAV can set the item's checksum without creating a Zotero Storage object.
    // Distinguish that case from a deletion or a newer attachment revision.
    const current = await (await client.request('/items/' + row.key)).json();
    if (current.key !== row.key || current.version !== row.version || current.data?.md5 !== row.data.md5) {
      throw new CloudError(412, 'The online attachment changed.');
    }
    return null;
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
  published: () => void,
  priorMember: string | undefined,
  libraryVersion: number,
  replaced: { primary?: string; archive?: string },
  inspected?: InspectedFile,
) {
  const source = inspected?.redirect
    ? { ...inspected, response: inspected.redirect }
    : await storageFile(client, row);
  const response = source.response;
  if (
    inspected && (inspected.compressed !== source.compressed || source.md5 && inspected.md5 !== source.md5)
  ) {
    await response.body?.cancel();
    throw new CloudError(412, 'The online attachment changed.');
  }
  const expected = inspected?.md5 || source.md5;
  const compressed = source.compressed;
  const part = 'files/' + randomUUID() + (compressed ? '.zip' : '.sync');
  transaction(db, () => {
    verify();
    db.prepare('INSERT INTO zotero_sync_parts VALUES(?)').run(part);
  });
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
  let pdfPart: string | undefined;
  try {
    const reused = compressed ? undefined : await reuseFile(db, dir, id, row.data.md5, dest, client.signal);
    let pkg: { primary: string; md5: string } | null = null;
    let strong = reused, archiveMD5: string | null = null;
    if (reused) await response.body?.cancel();
    else {
      await pipeline(
        await fileBody(client, response, id),
        check,
        createWriteStream(dest, { flags: 'wx', mode: 0o600 }),
        { signal: client.signal },
      );
      if (compressed) {
        try {
          pkg = await snapshot(dest, filename, client.signal);
        } catch (error) {
          if (!priorMember || priorMember === filename || client.signal.aborted) throw error;
          pkg = await snapshot(dest, priorMember, client.signal);
        }
      }
      const hash = md5.digest('hex');
      strong = sha.digest('hex');
      if ((expected && hash !== expected) || (pkg?.md5 || hash) !== row.data.md5) {
        throw new Error('Attachment checksum mismatch for ' + id + '.');
      }
      if (compressed) archiveMD5 = hash;
      db.prepare('INSERT OR REPLACE INTO zotero_sync_digests VALUES(?,?,?,?)').run(
        id,
        fileStamp(lstatSync(dest, { bigint: true })),
        hash,
        strong,
      );
    }
    if (pkg && (row.data.contentType === 'application/pdf' || (!row.data.contentType && /\.pdf$/i.test(pkg.primary)))) {
      pdfPart = 'files/' + randomUUID() + '.pdf';
      transaction(db, () => {
        verify();
        db.prepare('INSERT INTO zotero_sync_parts VALUES(?)').run(pdfPart!);
      });
      const extracted = await splitBundle(dest, pkg.primary, join(dir, pdfPart), client.signal);
      if (extracted.md5 !== row.data.md5) throw new Error('Extracted PDF checksum mismatch.');
    }
    for (const path of pdfPart ? [part,pdfPart] : [part]) {
      const handle = await openManaged(join(dir,path));
      try { await handle.sync(); } finally { await handle.close(); }
    }
    syncDirectory(join(dir,'files'));
    transaction(db, () => {
      verify();
      const before = db.prepare('SELECT path FROM attachments WHERE id=?').get(id);
      if (!ensureAttachmentOwner(db, String(parent))) {
        throw new Error('Attachment owner changed.');
      }
      if (before) {
        if (replaced.primary) queueFileRemoval(db, dir, String(before.path), replaced.primary);
        if (replaced.archive) queueBundleRemoval(db, dir, id, replaced.archive);
        db.prepare('DELETE FROM zotero_pdf_bundles WHERE id=?').run(id);
      }
      db.prepare(`INSERT INTO attachments(id,item_id,name,mime,path) VALUES(?,?,?,?,?) ON CONFLICT(id)
        DO UPDATE SET item_id=excluded.item_id,name=excluded.name,mime=excluded.mime,path=excluded.path`)
        .run(
          id,
          parent,
          compressed && !pdfPart ? filename + '.zip' : filename,
          pdfPart ? 'application/pdf' : compressed ? 'application/zip' : String(row.data.contentType || 'application/octet-stream'),
          pdfPart ?? part,
        );
      if (pkg) {
        db.prepare('INSERT OR REPLACE INTO zotero_sync_snapshot_names VALUES(?,?,?)').run(
          id,
          filename,
          String(row.data.contentType || 'text/html'),
        );
        db.prepare('INSERT OR REPLACE INTO zotero_sync_primary_hashes VALUES(?,?,?,?)').run(
          id,
          strong!,
          pkg.primary,
          pkg.md5,
        );
        if (pdfPart) {
          db.prepare('INSERT INTO zotero_pdf_bundles VALUES(?,?,?,?,?)').run(id,pkg.primary,part,strong!,pkg.md5);
          db.prepare('DELETE FROM zotero_zip_formats WHERE id=?').run(id);
        } else {
          db.prepare('INSERT OR REPLACE INTO zotero_zip_formats VALUES(?,?,?)').run(
            id, pkg.primary, String(row.data.contentType || 'text/html'),
          );
        }
      } else {
        db.prepare('DELETE FROM zotero_zip_formats WHERE id=?').run(id);
        db.prepare('DELETE FROM zotero_sync_snapshot_names WHERE id=?').run(id);
      }
      if (pdfPart || !compressed && row.data.contentType === 'application/pdf') {
        setWebFileHash(db, id, pdfPart ?? part, row.data.md5);
      } else db.prepare('DELETE FROM web_file_hashes WHERE item=?').run(id);
      db.prepare('DELETE FROM zotero_sync_parts WHERE path=?').run(part);
      db.prepare(
        'INSERT OR REPLACE INTO zotero_sync_files(key,md5,sha,mtime,format,version,archiveMD5,archiveRevision) VALUES(?,?,?,?,?,?,?,?)',
      ).run(
        row.key,
        row.data.md5,
        strong!,
        Number(row.data.mtime) || null,
        compressed ? 'archive' : 'plain',
        row.version,
        archiveMD5,
        compressed ? libraryVersion : null,
      );
      published();
    });
  } finally {
    transaction(db, () => {
      discardPart(db, dir, part);
      if (pdfPart) discardPart(db, dir, pdfPart);
    });
  }
}

function activeAttachment(items: ReadonlyMap<string, { data: Fields }>, key: string, blocked?: Set<string>) {
  const item = items.get(key)?.data;
  if (
    item?.itemType !== 'attachment' ||
    !['imported_file', 'imported_url', 'embedded_image'].includes(item.linkMode)
  ) return false;
  const seen = new Set<string>();
  while (key) {
    if (items.get(key)?.data.deleted || blocked?.has(key) || seen.has(key)) return false;
    seen.add(key);
    key = items.get(key)?.data.parentItem;
  }
  return true;
}

export function pruneFileConflicts(db: DatabaseSync, remote: RemoteLibrary, keys: SyncKeys) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_sync_file_conflicts'").get()) return;
  const conflicts = db.prepare('SELECT key FROM zotero_sync_file_conflicts').all();
  if (!conflicts.length) return;
  const localItems = currentIndex(db).items;
  // A metadata hold can temporarily postpone a real file conflict. Retire
  // the choice only when one copy is gone, trashed or no longer a stored file.
  for (const conflict of conflicts) {
    const key = String(conflict.key);
    if (!activeAttachment(remote.items, key) || !activeAttachment(localItems, keys.local('items', key))) {
      db.prepare('DELETE FROM zotero_sync_file_conflicts WHERE key=?').run(key);
    }
  }
}

export function attachmentSync(db: DatabaseSync, dir: string) {
  return async (
    client: ZoteroClient,
    remote: RemoteLibrary,
    keys: SyncKeys,
    held: Set<string>,
    report: Progress,
    revision: LocalRevision,
    libraryVersion: number,
    manual: boolean,
  ) => {
    if (!client.config.files) return;
    revision.check();
    schema(db);
    revision.recordReceipt(() => {
      for (const row of db.prepare('SELECT path FROM zotero_sync_parts').all()) {
        discardPart(db, dir, String(row.path));
      }
    });
    const localItems = currentIndex(db).items;
    const files = [...remote.items.values()].filter((row) => activeAttachment(remote.items, row.key, held));
    const problems: string[] = [];
    let quota = false, pendingUploads = 0;
    for (const [i, row] of files.entries()) {
      revision.check();
      const id = keys.local('items', row.key);
      const entity = localItems.get(id);
      if (!entity || !activeAttachment(localItems, id)) continue;
      const version = entity.version;
      if (objectVersion(db, 'items', id) !== version) {
        throw new LocalSyncChange('NAS attachment changed while preparing transfers.');
      }
      let prepared: Awaited<ReturnType<typeof bundlePayload>> | undefined;
      try {
        const stored = db.prepare(
          'SELECT a.path,a.name,h.md5 AS knownHash FROM attachments a LEFT JOIN web_file_hashes h ON h.item=a.id AND h.path=a.path WHERE a.id=?',
        ).get(id);
        let file: string | undefined;
        try {
          if (stored) file = existingManagedFile(dir, String(stored.path));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        const bundle = pdfBundle(db,id);
        if (bundle) {
          if (!file) throw new Error('The primary PDF is missing for ' + id);
          prepared = await bundlePayload(dir, file, bundle, client.signal);
          file = prepared.path;
        }
        const info = file ? await digest(db, id, file, client.signal) : null;
        const pkg = bundle ? { primaryPath: bundle.primary_path } : db.prepare('SELECT primaryPath FROM zotero_zip_formats WHERE id=?').get(id);
        const filename = fileName(row.data.filename) ||
          (pkg?.primaryPath ? fileName(basename(String(pkg.primaryPath))) : null) || fileName(stored?.name);
        if (!filename) {
          if (file || row.data.md5) problems.push('Missing filename for ' + id);
          continue;
        }
        const localHash = prepared ? prepared.primaryMd5 : file && pkg?.primaryPath
          ? await primaryHash(db, id, file, info!.sha, String(pkg.primaryPath), client.signal)
          : info?.md5;
        const remoteHash = typeof row.data.md5 === 'string' && /^[a-f0-9]{32}$/.test(row.data.md5)
          ? row.data.md5
          : null;
        const previous = db.prepare('SELECT * FROM zotero_sync_files WHERE key=?').get(row.key) as
          | FileReceipt
          | undefined;
        const localChanged = !!previous && previous.sha !== info?.sha;
        const time = Number(row.data.mtime) || null;
        const timeChanged = !!previous && previous.mtime !== time;
        const save = (mtime: number | null, version: number | null, archiveMD5: string | null) =>
          db.prepare(
            'INSERT OR REPLACE INTO zotero_sync_files(key,md5,sha,mtime,format,version,archiveMD5,archiveRevision) VALUES(?,?,?,?,?,?,?,?)',
          ).run(
            row.key,
            localHash!,
            info!.sha,
            mtime,
            pkg?.primaryPath ? 'archive' : 'plain',
            version,
            archiveMD5,
            archiveMD5 ? libraryVersion : null,
          );
        const verify = () => {
          revision.check();
          prepared?.verify();
          if (hasPendingFileWrites(db, [id])) {
            throw new PendingBrowserUpload('Waiting for a Web Library file replacement.');
          }
          if (
            objectVersion(db, 'items', id) !== version ||
            (!file && stored && existsSync(join(dir, String(stored.path)))) ||
            file && currentStamp(file) !== info!.stamp
          ) throw new LocalSyncChange('Attachment changed on the NAS.');
        };
        verify();
        const equalHash = !!localHash && localHash === remoteHash;
        const archive = !!pkg?.primaryPath || previous?.format === 'archive';
        // A storage registration advances the library revision even if the primary
        // file metadata is identical. A manual check also revalidates the archive.
        const cachedArchive = previous?.archiveMD5 && previous.archiveRevision === libraryVersion &&
          previous.version === row.version && previous.md5 === remoteHash && !timeChanged && !localChanged;
        let storage: InspectedFile | null | undefined;
        if (
          remoteHash &&
          (archive ? manual || !cachedArchive : file && !equalHash && (!previous || localChanged) ||
            (equalHash || previous?.md5 === remoteHash) &&
              (previous?.format !== 'plain' || timeChanged || previous.version !== row.version))
        ) {
          report('Checking files', i, files.length);
          const legacySHA = !!pkg?.primaryPath && localChanged && !previous?.archiveMD5 &&
            previous?.format !== 'plain' && previous?.md5 === remoteHash;
          storage = await inspectIfStored(client, row, legacySHA);
          verify();
          if (storage === null && (!file || !equalHash)) {
            throw new Error('Zotero Storage has no file and the NAS copy cannot verify the online checksum.');
          }
        }
        const missingStorage = storage === null;
        const compressed = storage === undefined ? previous?.format === 'archive' : !!storage?.compressed;
        const remoteArchiveMD5 = storage
          ? (storage.compressed ? storage.md5 : null)
          : previous?.archiveMD5 ?? null;
        const matchesLegacy = !!storage?.sha && storage.sha === previous?.sha;
        const remoteChanged = !!previous && (previous.md5 !== remoteHash ||
          (compressed
            ? previous.archiveMD5 !== remoteArchiveMD5 && !matchesLegacy
            : previous.format === 'archive'));
        const equalContents = !missingStorage && equalHash &&
          (pkg?.primaryPath
            ? compressed && (remoteArchiveMD5 === info?.md5 || previous && !localChanged && !remoteChanged)
            : !compressed);
        const expand = equalHash && !pkg?.primaryPath && compressed && previous?.format !== 'archive';
        let downloaded = false;
        if (equalContents) {
          if (
            !previous?.format || previous.md5 !== localHash || previous.sha !== info!.sha ||
            timeChanged || previous.version !== row.version || previous.archiveMD5 !== remoteArchiveMD5 ||
            remoteArchiveMD5 && previous.archiveRevision !== libraryVersion
          ) {
            save(time, row.version, remoteArchiveMD5);
          }
        } else if (!file && !remoteHash) {
          db.prepare('DELETE FROM zotero_sync_file_conflicts WHERE key=?').run(row.key);
          continue;
        } else {
          // A plain online replacement cannot implicitly discard the NAS companions.
          const discardsCompanions = bundle && !compressed;
          const both = !missingStorage && !expand && file && remoteHash &&
            (!previous || (localChanged && remoteChanged) || discardsCompanions);
          let choice;
          if (both) {
            db.prepare(
              `INSERT INTO zotero_sync_file_conflicts VALUES(?,?,?,NULL) ON CONFLICT(key) DO UPDATE SET
              choice=CASE WHEN local=excluded.local AND remote=excluded.remote THEN choice END,local=excluded.local,remote=excluded.remote`,
            )
              .run(
                row.key,
                info!.sha,
                remoteHash + '@' + row.version + '/' + (row.data.mtime || 0) +
                  (remoteArchiveMD5 ? '/' + remoteArchiveMD5 : ''),
              );
            choice = db.prepare('SELECT choice FROM zotero_sync_file_conflicts WHERE key=?').get(row.key)
              ?.choice;
            if (!choice) {
              problems.push('Different attachment contents for ' + row.key);
              continue;
            }
          }
          const pull = !missingStorage && (expand || !file || choice === 'remote' ||
            (!choice && remoteHash && previous?.sha === info?.sha));
          if (pull) {
            downloaded = true;
            report('Downloading files', i, files.length);
            await download(
              client,
              db,
              dir,
              id,
              row,
              filename,
              entity.data.parentItem || id,
              verify,
              revision.published,
              pkg?.primaryPath ? String(pkg.primaryPath) : undefined,
              libraryVersion,
              { primary: prepared?.primaryStamp ?? info?.stamp, archive: prepared?.archiveStamp },
              storage ?? undefined,
            );
          } else {
            if (quota) continue;
            report('Uploading files', i, files.length);
            if (Number(info!.info.size) > fileLimit) throw new Error('Attachment exceeds 1 GiB: ' + id);
            const mtime = bundle ? Math.trunc(lstatSync(existingManagedFile(dir,String(stored!.path))).mtimeMs) : Number(info!.info.mtimeMs);
            let temp: string | undefined, accepted: Response, sentArchiveMD5: string | null = null;
            try {
              let source = file!,
                stat = info!.info,
                stamp = info!.stamp,
                sha = info!.sha,
                archiveMD5 = info!.md5;
              if (pkg?.primaryPath && basename(String(pkg.primaryPath)) !== filename) {
                temp = await mkdtemp(join(tmpdir(), 'zotpub-snapshot-'));
                source = join(temp, 'upload.zip');
                const packaged = await execute('python3', [
                  snapshotScript,
                  file!,
                  String(pkg.primaryPath),
                  filename,
                  source,
                ], {
                  signal: client.signal,
                  env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1' },
                });
                verify();
                const hashes = JSON.parse(packaged.stdout);
                sha = hashes.sha;
                archiveMD5 = hashes.md5;
                stat = lstatSync(source, { bigint: true });
                stamp = fileStamp(stat);
                if (Number(stat.size) > fileLimit) throw new Error('Snapshot upload exceeds 1 GiB.');
              }
              sentArchiveMD5 = pkg?.primaryPath ? archiveMD5 : null;
              accepted = await upload(
                client,
                row,
                source,
                filename,
                localHash!,
                Number(stat.size),
                mtime,
                sentArchiveMD5 ?? undefined,
                stamp,
                sha,
                verify,
                storage,
              );
            } finally {
              if (temp) await rm(temp, { recursive: true, force: true });
            }
            // The server accepted these exact bytes, even if a replacement or
            // rename arrived while the registration response was in flight.
            const header = accepted.headers.get('Last-Modified-Version') ||
              accepted.headers.get('Zotero-Library-Version');
            const acceptedVersion = header && /^\d+$/.test(header) && Number.isSafeInteger(Number(header))
              ? Number(header)
              : null;
            revision.recordReceipt(() => save(mtime, acceptedVersion, sentArchiveMD5));
            verify();
          }
        }
        const verifiedPdfHash = bundle ? prepared?.primaryMd5 : !pkg?.primaryPath ? info?.md5 : null;
        if (!downloaded && stored && verifiedPdfHash && stored.knownHash !== verifiedPdfHash &&
            entity.data.contentType === 'application/pdf') {
          transaction(db, () => {
            verify();
            setWebFileHash(db, id, String(stored.path), verifiedPdfHash);
            revision.published();
          });
        }
        db.prepare('DELETE FROM zotero_sync_file_conflicts WHERE key=?').run(row.key);
      } catch (err) {
        if (err instanceof PendingBrowserUpload) {
          pendingUploads++;
          continue;
        }
        if (
          err instanceof LocalSyncChange || err instanceof RetryMergeError || client.signal.aborted ||
          err instanceof CloudError && [401, 403, 412, 429].includes(err.status)
        ) {
          throw err;
        }
        if (err instanceof CloudError && err.status === 413) quota = true;
        problems.push(row.key + ': ' + (err instanceof Error ? err.message : 'Attachment transfer failed.'));
      } finally {
        await prepared?.close();
      }
    }
    revision.check();
    if (!problems.length && pendingUploads) {
      throw new RetryMergeError('Waiting for ' + pendingUploads + ' Web Library file replacement(s).');
    }
    if (problems.length) {
      throw new Error(problems[0] + (problems.length > 1 ? ' (' + problems.length + ' file issues)' : ''));
    }
  };
}
