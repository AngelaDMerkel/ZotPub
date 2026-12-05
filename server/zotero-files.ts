import { bundlePayload, discardBundleStage, extractBundle, inspectBundle, MissingCompanionError, inspectMissingFiles, restoreMissingFiles, pdfBundle, placeCompanions, queueBundleRemoval, remoteBundleTree, type BundleDigest, type ExtractedBundle, type PdfBundle, type MissingFiles } from './pdf-bundle.ts';
import { createHash, randomUUID } from 'node:crypto';
import {
  type BigIntStats,
  constants,
  createReadStream,
  createWriteStream,
  existsSync,
  linkSync,
  lstatSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { copyFile, type FileHandle, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { currentStamp, existingManagedFile, fileIdentity, fileStamp, isManagedFileReferenced, queueFileRemoval, retryFileCleanup, syncDirectory } from './managed-files.ts';
import { ensureAttachmentOwner, RetryMergeError, transaction } from './library.ts';
import { initializeFileCopies, planFileCopy } from './zotero-file-copies.ts';
import { currentIndex } from './web-read.ts';
import { objectVersion, setWebFileHash } from './web-versions.ts';
import { hasPendingFileWrites } from './strict-duplicates.ts';
import {
  CloudError,
  validKey,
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
export class PreservedFileCopies extends LocalSyncChange {}
class PendingBrowserUpload extends RetryMergeError {}
class RecoveryNeedsBackup extends Error {}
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
function isSnapshot(contentType: unknown, filename: string) {
  return contentType === 'text/html' || contentType === 'application/xhtml+xml' || /\.(?:x?html?|xht)$/i.test(filename);
}

export function hasVerifiedFileReceipts(db: DatabaseSync) {
  return db.prepare(
    "SELECT count(*) AS n FROM pragma_table_info('zotero_sync_files') WHERE name IN ('format','version')",
  ).get()!.n === 2;
}

function stageSchema(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS zotero_sync_parts(path TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS zotero_sync_part_owners(
      path TEXT PRIMARY KEY REFERENCES zotero_sync_parts(path) ON DELETE CASCADE, identity TEXT, proof TEXT);
    CREATE TABLE IF NOT EXISTS zotero_sync_bundle_stages(path TEXT PRIMARY KEY);`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('zotero_sync_part_owners') WHERE name='proof'").get()) {
    db.exec('ALTER TABLE zotero_sync_part_owners ADD COLUMN proof TEXT');
  }
}

function schema(db: DatabaseSync) {
  stageSchema(db);
  initializeFileCopies(db);
  db.exec(
    `CREATE TABLE IF NOT EXISTS zotero_sync_files(key TEXT PRIMARY KEY,md5 TEXT NOT NULL,sha TEXT NOT NULL,mtime INTEGER,format TEXT,version INTEGER,archiveMD5 TEXT,archiveRevision INTEGER);
    CREATE TABLE IF NOT EXISTS zotero_sync_digests(key TEXT PRIMARY KEY,stamp TEXT NOT NULL,md5 TEXT NOT NULL,sha TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS zotero_sync_primary_hashes(key TEXT PRIMARY KEY,sha TEXT NOT NULL,member TEXT NOT NULL,md5 TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS zotero_sync_member_hashes(
      id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,source TEXT NOT NULL,member TEXT NOT NULL,
      observed TEXT NOT NULL,agreed TEXT,PRIMARY KEY(id,member));
    CREATE INDEX IF NOT EXISTS zotero_sync_digest_md5 ON zotero_sync_digests(md5);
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
async function digest(db: DatabaseSync, key: string, file: string, signal: AbortSignal, cache = true) {
  const handle = await openManaged(file);
  try {
    const info = await handle.stat({ bigint: true }), stamp = fileStamp(info);
    const old = cache && db.prepare('SELECT md5,sha FROM zotero_sync_digests WHERE key=? AND stamp=?').get(key, stamp);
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
    if (cache) db.prepare('INSERT OR REPLACE INTO zotero_sync_digests VALUES(?,?,?,?)').run(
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
function partIdentity(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}
function pinName(part: string) {
  const uuid = /^files\/([0-9a-f-]{36})\.(?:zip|sync)$/.exec(part)?.[1];
  return uuid && 'files/.sync-proof-' + uuid;
}

function pinPart(db: DatabaseSync, root: string, part: string, proof: string, original: BigIntStats) {
  const source = existingManagedFile(root, part);
  if (currentStamp(source) !== fileStamp(original)) throw new LocalSyncChange('The staged attachment changed.');
  const receipt = db.prepare('UPDATE zotero_sync_part_owners SET identity=?,proof=? WHERE path=?');
  // A reserved path is not evidence. Only a link verified against the created
  // file can identify it by comparing the two names on a different mount.
  receipt.run(null, proof, part);
  try {
    linkSync(source, join(root, proof));
  } catch (error) {
    if (!['EPERM','ENOTSUP','EOPNOTSUPP','ENOSYS','EMLINK'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
    receipt.run(partIdentity(original), null, part);
    return fileStamp(original);
  }
  const pinned = lstatSync(existingManagedFile(root, proof), {bigint:true});
  if (fileIdentity(pinned) !== fileIdentity(original) || currentStamp(source) !== fileStamp(pinned)) {
    throw new LocalSyncChange('The staged attachment changed during registration.');
  }
  syncDirectory(join(root, 'files'));
  receipt.run(partIdentity(pinned), proof, part);
  return fileStamp(pinned);
}

function discardPart(db: DatabaseSync, root: string, path: string): string | undefined {
  const owner = db.prepare(`SELECT o.identity,o.proof FROM zotero_sync_parts p
    LEFT JOIN zotero_sync_part_owners o USING(path) WHERE p.path=?`).get(path);
  if (!owner) return;
  const proof = owner.proof === null ? undefined : String(owner.proof);
  const warning = 'Unverified cloud staging file ' + path + (proof ? ' (proof ' + proof + ')' : '') +
    '. Check the preserved paths before retrying.';
  if (!/^files\/[^/\\\x00-\x1f]+$/.test(path) || proof && proof !== pinName(path)) return warning;
  let after: string | undefined, before: string | undefined;
  try {
    const dir = join(realpathSync(root), 'files');
    if (realpathSync(dir) !== dir) return warning;
    const partPath = join(dir, basename(path)), proofPath = proof && join(dir, basename(proof));
    const raw = lstatSync(partPath, {bigint:true, throwIfNoEntry:false});
    const pin = proofPath ? lstatSync(proofPath, {bigint:true, throwIfNoEntry:false}) : undefined;
    if (raw && !raw.isFile() || pin && !pin.isFile()) return warning;
    const paired = !!raw && !!pin && !!owner.identity && raw.ino !== 0n && raw.ino === pin.ino && raw.dev === pin.dev;
    if (raw && pin && !paired) return warning;
    const live = isManagedFileReferenced(db, path);
    if (raw && !live && !paired && owner.identity !== partIdentity(raw) && owner.identity !== fileStamp(raw)) return warning;
    if (pin && !raw && !(String(owner.identity) + ':').startsWith(partIdentity(pin) + ':')) return warning;
    if (pin && proof && proofPath && !isManagedFileReferenced(db, proof)) {
      if (currentStamp(proofPath) !== fileStamp(pin)) return warning;
      unlinkSync(proofPath);
    }
    if (raw) {
      const current = lstatSync(partPath, {bigint:true});
      // Unlinking the private proof updates ctime. It does not change bytes.
      if (fileIdentity(current) !== fileIdentity(raw)) return warning;
      if (!live) unlinkSync(partPath);
      else if (pin) {
        before = fileStamp(raw);
        after = fileStamp(current);
      }
    }
    if (pin || raw && !live) syncDirectory(dir);
  } catch (err) {
    return warning + ' ' + (err as Error).message;
  }
  if (before && after) db.prepare(`UPDATE zotero_sync_digests SET stamp=? WHERE stamp=?
    AND key IN (SELECT id FROM attachments WHERE path=?)`).run(after, before, path);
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
  own: (identity: string) => void,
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
    own(partIdentity(lstatSync(dest, {bigint:true})));
    const copy = await digest(db, id, dest, signal, false);
    if (copy.sha === c.sha && copy.md5 === md5) return copy;
    if (currentStamp(dest) !== copy.stamp) throw new LocalSyncChange('The staged attachment changed.');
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
type InspectedFile = StoredContent & { sha?: string; redirect?: Response; bodyPath?: string; singlePath?: string };
const isArchive = (format?: string | null) => format === 'archive' || format === 'working' || format === 'wrapped';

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

// A new wire checksum may represent a recompression of the same working files.
// Retain the bounded, verified body for this pass in case it is also needed for a pull.
async function cacheRemoteFile(
  client: ZoteroClient, row: RemoteObject, storage: InspectedFile, scratch: string,
) {
  if (storage.bodyPath) return storage.bodyPath;
  const path = join(scratch, 'remote');
  const source = storage.redirect ? { response: storage.redirect, ...storage } : await storageFile(client, row);
  if (source.compressed !== storage.compressed || source.md5 && source.md5 !== storage.md5) {
    await source.response.body?.cancel();
    throw new CloudError(412, 'The online attachment changed.');
  }
  const hash = createHash('md5'), strong = createHash('sha256');
  let bytes = 0;
  await pipeline(await fileBody(client, source.response, row.key), new Transform({
    transform(chunk, _, done) {
      bytes += chunk.length;
      if (bytes > fileLimit) return done(new Error('Attachment exceeds the 1 GiB transfer limit.'));
      hash.update(chunk);
      strong.update(chunk);
      done(null, chunk);
    },
  }), createWriteStream(path, {flags:'wx', mode:0o600}), { signal: client.signal });
  if (hash.digest('hex') !== storage.md5) throw new Error('Attachment checksum mismatch for ' + row.key + '.');
  storage.sha = strong.digest('hex');
  storage.bodyPath = path;
  return path;
}

async function inspectRemoteBundle(
  client: ZoteroClient, row: RemoteObject, storage: InspectedFile, filename: string,
  primary: string, scratch: string,
) {
  const path = await cacheRemoteFile(client, row, storage, scratch);
  let pkg;
  try { pkg = await snapshot(path, filename, client.signal); }
  catch (error) {
    if (filename === primary || client.signal.aborted) throw error;
    pkg = await snapshot(path, primary, client.signal);
  }
  if (pkg.md5 !== row.data.md5) throw new Error('Primary checksum mismatch for ' + row.key + '.');
  const logical = dirname(pkg.primary) === dirname(primary) && basename(pkg.primary) === filename ? primary : pkg.primary;
  const contents = await remoteBundleTree(path, pkg.primary, logical, client.signal);
  return { ...contents, primary: pkg.primary, primarySHA: contents.hashes[logical] };
}

type WorkingBundle = Extract<PdfBundle, {kind:'working'}>;

function memberHashes(db: DatabaseSync, bundle: WorkingBundle) {
  const rows = db.prepare('SELECT member,observed,agreed FROM zotero_sync_member_hashes WHERE id=? AND source=?')
    .all(bundle.id, bundle.source_sha256);
  return new Map(rows.map(row => [String(row.member).normalize(), row]));
}

// Keep evidence of measured NAS edits even when an upload is refused or interrupted.
// Intake hashes describe the initial working directory, which can outlive many later edits.
function observeMembers(db: DatabaseSync, bundle: WorkingBundle, hashes: Map<string,string>) {
  const save = db.prepare(`INSERT INTO zotero_sync_member_hashes VALUES(?,?,?,?,NULL)
    ON CONFLICT(id,member) DO UPDATE SET observed=excluded.observed,source=excluded.source,
    agreed=CASE WHEN source=excluded.source THEN agreed END
    WHERE source<>excluded.source OR observed<>excluded.observed`);
  transaction(db, () => {
    for (const [member, sha] of hashes) save.run(bundle.id,bundle.source_sha256,member,sha);
  });
}

async function verifyRecoveryAccess(client: ZoteroClient, row: RemoteObject, storage: InspectedFile) {
  // A signed URL can keep working after a key loses access or an attachment is
  // trashed. Recheck the API scope, the storage object, and the active ancestry.
  await client.identify(client.userID);
  if (!client.filesEnabled) throw new Error('The paired Zotero key cannot read this file.');
  const current = await inspectIfStored(client,row);
  if (!current || current.compressed !== storage.compressed || current.md5 !== storage.md5) {
    throw new Error('The verified Zotero Storage object changed.');
  }
  let key = row.key, libraryVersion: string | null = null;
  const seen = new Set<string>();
  while (key) {
    if (!validKey(key) || seen.has(key)) throw new Error('The attachment has invalid online ancestry.');
    // The single-item endpoint's version header belongs to that item. A
    // filtered list supplies the shared library revision across ancestry reads.
    const response = await client.request('/items?includeTrashed=1&itemKey=' + key);
    const version = response.headers.get('Last-Modified-Version');
    const rows = await response.json();
    const item = Array.isArray(rows) && rows.length === 1 ? rows[0] : undefined;
    if (!version || libraryVersion !== null && version !== libraryVersion ||
        item?.key !== key || item.data?.key !== key || item.data.deleted ||
        key === row.key && (item.version !== row.version || item.data.md5 !== row.data.md5)) {
      throw new CloudError(412, 'The online attachment or its parent changed while restoring files.');
    }
    seen.add(key);
    libraryVersion = version;
    key = item.data.parentItem;
  }
}

async function recoverMissingFiles(db: DatabaseSync, dir: string, client: ZoteroClient, row: RemoteObject,
  plan: MissingFiles, bundle: PdfBundle | undefined, knownHash: unknown, previous: FileReceipt | undefined,
  verify: () => void) {
  let paths = plan.missing.map(m => m.path);
  const cached = db.prepare('SELECT md5,sha FROM zotero_sync_digests WHERE key=?').get(plan.key);
  const mismatch = () => new Error('The last verified checksums do not match.');
  let scratch: string | undefined;
  try {
    verify();
    if (!previous || !(previous.format === 'plain' || isArchive(previous.format)) ||
        !/^[a-f0-9]{64}$/.test(previous.sha) || !/^[a-f0-9]{32}$/.test(row.data.md5)) throw mismatch();
    const storage = await inspectIfStored(client,row);
    if (!storage) throw new Error('The paired Zotero library has no stored file.');
    scratch = await mkdtemp(join(tmpdir(), 'zotpub-repair-'));
    const path = await cacheRemoteFile(client,row,storage,scratch);
    const logical = plan.primaryMember || fileName(row.data.filename);
    const opaqueArchive = !bundle && previous.format === 'archive';
    let archive: Awaited<ReturnType<typeof inspectRemoteBundle>> | undefined;
    if (storage.compressed && !opaqueArchive) {
      if (!logical) throw mismatch();
      archive = await inspectRemoteBundle(client,row,storage,fileName(row.data.filename) || basename(logical),logical,scratch);
    }
    const primarySHA = archive ? archive.primarySHA : storage.sha!;
    const companionHashes = new Map(archive?.companions.map(name => [name.normalize(), archive.hashes[name]]));
    const working = bundle?.kind === 'working' ? bundle : undefined;
    const baseline = working && previous.sha === working.source_sha256 ? working.source_tree : previous.sha;
    const candidateTree = archive?.tree ?? (working && createHash('sha256')
      .update(working.primary_path + '\0' + primarySHA + '\n').digest('hex'));
    const observed = working && memberHashes(db,working);
    const intake = new Map(working?.members.map(m => [m.member.normalize(),m.sha256]));
    const verified = plan.missing.filter(({member}) => {
      if (member === null && knownHash && knownHash !== previous.md5) return false;
      if (working) {
        const name = (member ?? working.primary_path).normalize();
        const sha = member === null ? primarySHA : companionHashes.get(name);
        if (!sha) return false;
        const observation = observed!.get(name);
        const seen = observation?.observed ?? intake.get(name);
        if (seen !== undefined && seen !== sha) return false;
        // Older receipts only measured the whole tree. An observed divergence
        // cannot be assigned to a lost companion without a per-member receipt.
        if (!observation && cached && cached.sha !== baseline && (member !== null || cached.md5 !== previous.md5)) return false;
        if (member === null && !observation && !knownHash && working.source_tree !== baseline) return false;
        const agreed = observation?.agreed ?? (working.source_tree === baseline ? intake.get(name) : undefined);
        return candidateTree === baseline || agreed === sha;
      }
      if (bundle?.kind === 'legacy') {
        if (member === '') return storage.compressed && storage.sha === bundle.sha256;
        // Earlier PDF receipts hashed the primary and its original raw ZIP as
        // two named entries. Rebuild that proof using the proposed primary.
        const tree = createHash('sha256').update('\0' + bundle.sha256 + '\n')
          .update(bundle.primary_path + '\0' + primarySHA + '\n').digest('hex');
        return (!cached || cached.md5 === previous.md5) && (tree === previous.sha ||
          !!archive && storage.sha === bundle.sha256 && storage.sha === previous.sha);
      }
      return previous.format !== 'working' && primarySHA === previous.sha && (!cached || cached.sha === primarySHA);
    }).map(m => m.path);
    if (verified.length) {
      verify();
      await restoreMissingFiles(db,dir,plan,{path,md5:storage.md5,sha256:storage.sha,archivePrimary:archive?.primary,paths:verified},
        client.signal,verify,() => verifyRecoveryAccess(client,row,storage));
    }
    if (verified.length !== paths.length) {
      const restored = new Set(verified);
      paths = paths.filter(path => !restored.has(path));
      throw mismatch();
    }
  } catch (error) {
    if (client.signal.aborted || error instanceof RetryMergeError || error instanceof LocalSyncChange ||
        error instanceof CloudError && [412,429].includes(error.status)) throw error;
    throw new RecoveryNeedsBackup('Restore ' + paths.join(', ') + ' from a NAS backup. ' +
      (error instanceof Error ? error.message : 'No verified Zotero Storage copy is accessible.'));
  } finally {
    if (scratch) await rm(scratch,{recursive:true,force:true});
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
  replaced: { primary?: string; members?: ReadonlyMap<string, string> },
  inspected?: InspectedFile,
  options: { beforeReplace?: () => Promise<void>; copy?: ReturnType<typeof planFileCopy>; preserveLegacyArchive?: boolean } = {},
) {
  const source = inspected?.bodyPath ? { ...inspected, response: new Response() } : inspected?.redirect
    ? { ...inspected, response: inspected.redirect }
    : await storageFile(client, row);
  const response = source.response;
  if (
    inspected && (inspected.compressed !== source.compressed || source.md5 && inspected.md5 !== source.md5)
  ) {
    await response.body?.cancel();
    throw new CloudError(412, 'The online attachment changed.');
  }
  const single = inspected?.singlePath;
  const expected = single ? row.data.md5 : inspected?.md5 || source.md5;
  const compressed = source.compressed && !single;
  const part = 'files/' + randomUUID() + (compressed ? '.zip' : '.sync');
  const proof = pinName(part)!;
  transaction(db, () => {
    verify();
    db.prepare('INSERT INTO zotero_sync_parts VALUES(?)').run(part);
    db.prepare('INSERT INTO zotero_sync_part_owners(path,proof) VALUES(?,?)').run(part, proof);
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
  const snapshotFile = isSnapshot(row.data.contentType, filename);
  const pdf = row.data.contentType === 'application/pdf' || !row.data.contentType && /\.pdf$/i.test(filename);
  const contentType = String(row.data.contentType || (pdf ? 'application/pdf' : snapshotFile ? 'text/html' : 'application/octet-stream'));
  // An unmigrated local archive may be impossible to represent on this volume.
  // Preserve its original bytes when forking a conflict. Cloud downloads use working files.
  const keepArchive = options.preserveLegacyArchive === true;
  let primaryPart: string | undefined, stage: string | undefined, extracted: ExtractedBundle | undefined;
  let incoming: Awaited<ReturnType<typeof inspectBundle>> | undefined;
  try {
    const own = (identity: string) => db.prepare('UPDATE zotero_sync_part_owners SET identity=? WHERE path=?').run(identity, part);
    const reused = compressed ? undefined : await reuseFile(db, dir, id, row.data.md5, dest, client.signal, own);
    let verifiedStamp: string;
    let pkg: { primary: string; md5: string } | null = null;
    let strong = reused?.sha, archiveMD5: string | null = single ? inspected!.md5 : null;
    if (reused) {
      verifiedStamp = pinPart(db, dir, part, proof, reused.info);
      await response.body?.cancel();
    } else {
      const out = await open(dest, 'wx', 0o600);
      try {
        pinPart(db, dir, part, proof, await out.stat({bigint:true}));
        await pipeline(
          inspected?.bodyPath ? createReadStream(single || inspected.bodyPath) : await fileBody(client, response, id),
          check, createWriteStream(dest, {fd:out.fd, autoClose:false}), { signal: client.signal },
        );
        verifiedStamp = fileStamp(await out.stat({bigint:true}));
      } finally {
        await out.close();
      }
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
    }
    if (options.copy && inspected?.sha !== strong) throw new Error('The staged NAS copy failed SHA-256 verification.');
    own(verifiedStamp);
    if (currentStamp(dest) !== verifiedStamp) throw new LocalSyncChange('The staged download changed.');
    if (pkg && !keepArchive) {
      const token = randomUUID();
      primaryPart = pdf ? 'files/import-pdf-' + token + '.pdf' : 'files/import-attachment-' + token;
      stage = 'files/companions/' + token;
      transaction(db, () => {
        verify();
        db.prepare('INSERT INTO zotero_sync_bundle_stages VALUES(?)').run(stage!);
      });
      extracted = await extractBundle(dest, pkg.primary, join(realpathSync(dir), primaryPart), dir, id, stage, client.signal);
      incoming = await inspectBundle(dir, join(dir, primaryPart), { ...extracted, directory: undefined, kind: 'working', id }, client.signal);
      if (extracted.source_sha256 !== strong || extracted.source_md5 !== archiveMD5 ||
          incoming.tree !== extracted.source_tree || incoming.primaryMd5 !== row.data.md5) {
        throw new Error('Extracted attachment checksum mismatch.');
      }
    }
    for (const path of primaryPart ? [part,primaryPart] : [part]) {
      const handle = await openManaged(join(dir,path));
      try { await handle.sync(); } finally { await handle.close(); }
    }
    syncDirectory(join(dir,'files'));
    // Both local and incoming bytes have been verified. A conflicted original can
    // now be changed once its independently editable NAS copy has committed.
    await options.beforeReplace?.();
    transaction(db, () => {
      verify();
      options.copy?.create();
      const before = db.prepare('SELECT path FROM attachments WHERE id=?').get(id);
      if (!ensureAttachmentOwner(db, String(parent))) {
        throw new Error('Attachment owner changed.');
      }
      if (before) {
        if (replaced.primary) queueFileRemoval(db, dir, String(before.path), replaced.primary);
        queueBundleRemoval(db, dir, id, replaced.members ?? new Map());
        db.prepare('DELETE FROM zotero_sync_member_hashes WHERE id=?').run(id);
        db.prepare('DELETE FROM zotero_pdf_working WHERE id=?').run(id);
        db.prepare('DELETE FROM zotero_pdf_bundles WHERE id=?').run(id);
      }
      db.prepare(`INSERT INTO attachments(id,item_id,name,mime,path) VALUES(?,?,?,?,?) ON CONFLICT(id)
        DO UPDATE SET item_id=excluded.item_id,name=excluded.name,mime=excluded.mime,path=excluded.path`)
        .run(
          id,
          parent,
          compressed && !primaryPart ? (options.copy?.name || filename) + '.zip' : options.copy?.name || filename,
          compressed && !primaryPart ? 'application/zip' : contentType,
          primaryPart ?? part,
        );
      if (pkg) {
        db.prepare('INSERT OR REPLACE INTO zotero_sync_snapshot_names VALUES(?,?,?)').run(
          id,
          options.copy?.name || filename,
          contentType,
        );
        db.prepare('INSERT OR REPLACE INTO zotero_sync_primary_hashes VALUES(?,?,?,?)').run(
          id,
          strong!,
          pkg.primary,
          pkg.md5,
        );
        if (extracted) {
          const { primary_path, source_sha256, source_md5, source_tree, members } = extracted;
          db.prepare('INSERT INTO zotero_pdf_working(id,primary_path,source_sha256,source_md5,source_tree) VALUES(?,?,?,?,?)')
            .run(id, primary_path, source_sha256, source_md5, source_tree);
          db.prepare('INSERT INTO zotero_pdf_directories VALUES(?,?) ON CONFLICT(id) DO NOTHING').run(id, extracted.directory!);
          const insert = db.prepare('INSERT INTO zotero_pdf_members(id,member,path,sha256) VALUES(?,?,?,?)');
          for (const m of members) insert.run(id, m.member, m.path, m.sha256);
          const receipt = db.prepare('INSERT INTO zotero_sync_member_hashes VALUES(?,?,?,?,?)');
          for (const [member,sha] of incoming!.hashes!) receipt.run(id,source_sha256,member,sha,options.copy ? null : sha);
          db.prepare('DELETE FROM zotero_zip_formats WHERE id=?').run(id);
        } else {
          db.prepare('INSERT OR REPLACE INTO zotero_zip_formats VALUES(?,?,?)').run(
            id, pkg.primary, contentType,
          );
        }
      } else {
        db.prepare('DELETE FROM zotero_zip_formats WHERE id=?').run(id);
        db.prepare('DELETE FROM zotero_sync_snapshot_names WHERE id=?').run(id);
      }
      // Zotero's item MD5 identifies the primary document, including in a snapshot ZIP.
      setWebFileHash(db, id, primaryPart ?? part, row.data.md5);
      if (currentStamp(dest) !== verifiedStamp) throw new LocalSyncChange('The staged download changed.');
      incoming?.verify();
      if (!incoming) db.prepare('INSERT OR REPLACE INTO zotero_sync_digests VALUES(?,?,?,?)')
        .run(id, verifiedStamp, compressed ? archiveMD5 : row.data.md5, strong!);
      // Keep the raw file and its proof journaled until post-commit cleanup.
      if (options.copy) options.copy.record(incoming?.tree ?? strong!);
      else db.prepare(
        'INSERT OR REPLACE INTO zotero_sync_files(key,md5,sha,mtime,format,version,archiveMD5,archiveRevision) VALUES(?,?,?,?,?,?,?,?)',
      ).run(
        row.key,
        row.data.md5,
        incoming?.tree ?? strong!,
        Number(row.data.mtime) || null,
        extracted ? 'working' : compressed ? 'archive' : single ? 'wrapped' : 'plain',
        row.version,
        archiveMD5,
        archiveMD5 ? libraryVersion : null,
      );
      published();
    });
  } finally {
    const partWarning = transaction(db, () => discardPart(db, dir, part));
    let stageWarning: string | undefined;
    if (stage) {
      stageWarning = await discardBundleStage(dir, stage);
      if (!stageWarning) db.prepare('DELETE FROM zotero_sync_bundle_stages WHERE path=?').run(stage);
    }
    if (partWarning || stageWarning) throw new Error([partWarning, stageWarning].filter(Boolean).join(' '));
  }
  retryFileCleanup(db, dir);
  if (extracted && primaryPart && incoming) {
    // Dropping the staging hardlinks changes ctimes. Verify the bytes once more
    // before caching these stamps for future cloud deletion/first-review checks.
    if (extracted.pendingPlacement) {
      await placeCompanions(dir, id);
    }
    const verified = await inspectBundle(dir, join(dir, primaryPart), pdfBundle(db, id, dir)!, client.signal);
    db.prepare('INSERT OR REPLACE INTO zotero_sync_digests VALUES(?,?,?,?)')
      .run(id, verified.stamp, verified.primaryMd5, verified.tree);
  }
}

export function activeAttachment(items: ReadonlyMap<string, { data: Fields }>, key: string, blocked?: Set<string>) {
  const item = items.get(key)?.data;
  if (
    item?.itemType !== 'attachment' ||
    !['imported_file', 'imported_url', 'embedded_image'].includes(item.linkMode)
  ) return false;
  const seen = new Set<string>();
  while (key) {
    const data = items.get(key)?.data;
    if (!data || data.deleted || blocked?.has(key) || seen.has(key)) return false;
    seen.add(key);
    key = data.parentItem;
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

async function cleanSyncStages(db: DatabaseSync, dir: string, guarded: (action: () => void) => void) {
  const warnings: string[] = [];
  let stages: string[] = [];
  guarded(() => {
    for (const row of db.prepare('SELECT path FROM zotero_sync_parts').all()) {
      const warning = discardPart(db, dir, String(row.path));
      if (warning) warnings.push(warning);
    }
    stages = db.prepare('SELECT path FROM zotero_sync_bundle_stages').all().map(row => String(row.path));
  });
  for (const stage of stages) {
    // The Python worker checks registrations under its own SQLite write lock.
    const warning = await discardBundleStage(dir, stage);
    if (warning) warnings.push(warning);
    else guarded(() => db.prepare('DELETE FROM zotero_sync_bundle_stages WHERE path=?').run(stage));
  }
  return warnings;
}

/** Recover registered staging even when cloud sync is disabled. A live lease
 * leaves the journals untouched and the caller can retry after it expires.
 * Unverifiable paths stay journaled for the next start or file-sync pass. */
export async function recoverSyncParts(db: DatabaseSync, dir: string): Promise<boolean> {
  const pending = ['zotero_sync_parts', 'zotero_sync_bundle_stages'].some(table =>
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) &&
    db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get());
  if (!pending) return true;
  const owner = 'recovery-' + randomUUID();
  const acquired = transaction(db, () => {
    db.exec('CREATE TABLE IF NOT EXISTS zotero_sync_lease(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,expires INTEGER NOT NULL)');
    const claim = db.prepare(`INSERT INTO zotero_sync_lease VALUES(1,?,unixepoch()+60)
      ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires=excluded.expires WHERE expires<=unixepoch()`).run(owner);
    if (claim.changes) stageSchema(db);
    return !!claim.changes;
  });
  if (!acquired) return false;
  try {
    const warnings = await cleanSyncStages(db, dir, action => transaction(db, () => {
      if (!db.prepare('SELECT 1 FROM zotero_sync_lease WHERE id=1 AND owner=?').get(owner)) {
        throw new LocalSyncChange('Another worker took over staged file recovery.');
      }
      action();
      db.prepare('UPDATE zotero_sync_lease SET expires=unixepoch()+60 WHERE id=1 AND owner=?').run(owner);
    }));
    for (const warning of warnings) console.warn(warning);
    return true;
  } finally {
    db.prepare('DELETE FROM zotero_sync_lease WHERE id=1 AND owner=?').run(owner);
  }
}

async function preserveManagedVersion(db: DatabaseSync, dir: string, client: ZoteroClient, keys: SyncKeys,
  id: string, revision: LocalRevision, libraryVersion: number, guard: () => void, requested?: string) {
  const item = currentIndex(db).items.get(id);
  const stored = db.prepare('SELECT path,name,mime FROM attachments WHERE id=?').get(id);
  if (!item || !stored) throw new Error('The NAS attachment is unavailable for preservation.');
  const file = existingManagedFile(dir,String(stored.path)), version = item.version;
  const bundle = pdfBundle(db,id,dir);
  const prepared = bundle && await inspectBundle(dir,file,bundle,client.signal);
  const raw = prepared ? undefined : await digest(db,id,file,client.signal);
  const sha = prepared?.tree || raw!.sha;
  const pkg = bundle ? {primaryPath:bundle.primary_path, contentType:stored.mime}
    : db.prepare('SELECT primaryPath,contentType FROM zotero_zip_formats WHERE id=?').get(id);
  const localHash = prepared?.primaryMd5 || (pkg?.primaryPath
    ? await primaryHash(db,id,file,sha,String(pkg.primaryPath),client.signal)
    : raw!.md5);
  const verify = () => {
    guard();
    prepared?.verify();
    if (objectVersion(db,'items',id) !== version || currentStamp(file) !== (prepared?.primaryStamp || raw!.stamp) ||
      hasPendingFileWrites(db,[id])) throw new LocalSyncChange('The NAS file changed while preserving its version.');
  };
  verify();
  const logical = db.prepare('SELECT filename FROM zotero_sync_snapshot_names WHERE id=?').get(id);
  const label = logical?.filename || (pkg?.primaryPath ? basename(String(pkg.primaryPath)) : stored.name);
  const copy = planFileCopy(db,keys,id,sha,item.data,String(label),requested);
  const existing = db.prepare('SELECT path FROM attachments WHERE id=?').get(copy.sibling);
  if (existing) {
    // An interrupted original download can have an already committed NAS sibling.
    const path = existingManagedFile(dir,String(existing.path)), saved = pdfBundle(db,copy.sibling,dir);
    const prior = saved ? (await inspectBundle(dir,path,saved,client.signal)).tree
      : (await digest(db,copy.sibling,path,client.signal)).sha;
    if (prior !== (copy.savedSHA || sha)) throw new Error('The saved NAS version has changed. Both attachments were retained.');
    verify();
    if (requested) transaction(db, () => { copy.record(prior); revision.published(); });
    return false;
  }
  if (copy.savedSHA) throw new Error('The saved NAS version is unavailable. The original was retained.');
  const name = pkg?.primaryPath ? basename(String(pkg.primaryPath)) : String(stored.name);
  let payload: Awaited<ReturnType<typeof bundlePayload>> | undefined;
  try {
    if (bundle) payload = await bundlePayload(dir,file,bundle,client.signal);
    verify();
    const row = {key:copy.sibling, version:0, data:{...copy.data,md5:localHash,filename:name,
      contentType:pkg?.contentType || stored.mime,mtime:Number(lstatSync(file).mtimeMs)}};
    await download(client, db, dir, copy.sibling, row, name, copy.parent, verify, revision.published,
      pkg?.primaryPath ? String(pkg.primaryPath) : undefined, libraryVersion, {},
      {compressed:!!pkg?.primaryPath,md5:payload?.md5 || raw!.md5,sha:payload?.sha256 || raw!.sha,bodyPath:payload?.path || file}, {copy, preserveLegacyArchive: !bundle && !!pkg?.primaryPath});
    return true;
  } finally {
    await payload?.close();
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
    revision.check();
    schema(db);
    const problems = await cleanSyncStages(db, dir, revision.recordReceipt);
    const localItems = currentIndex(db).items;
    const files = client.filesEnabled ? [...remote.items.values()].filter((row) => activeAttachment(remote.items, row.key, held)) : [];
    let quota = false, pendingUploads = 0, createdCopies = false;
    const readOnly = client.config.groupID && client.filesWritable === false;
    for (const fork of db.prepare('SELECT source,sibling FROM zotero_sync_attachment_forks').all()) {
      if (readOnly) {
        problems.push('Group file access permits downloads only. The NAS attachment was retained: ' + fork.source);
        continue;
      }
      try {
        createdCopies = await preserveManagedVersion(db, dir, client, keys, String(fork.source), revision,
          libraryVersion, revision.check, String(fork.sibling)) || createdCopies;
      } catch (error) {
        if (client.signal.aborted || error instanceof LocalSyncChange || error instanceof RetryMergeError) throw error;
        problems.push(fork.source + ': ' + (error instanceof Error ? error.message : 'Could not preserve local attachment.'));
      }
    }
    for (const [i, row] of files.entries()) {
      if (!client.filesEnabled) break; // The paired key may have lost access during a recovery.
      revision.check();
      const id = keys.local('items', row.key);
      const entity = localItems.get(id);
      if (!entity || !activeAttachment(localItems, id)) continue;
      const version = entity.version;
      if (objectVersion(db, 'items', id) !== version) {
        throw new LocalSyncChange('NAS attachment changed while preparing transfers.');
      }
      // Retain the original until a requested metadata sibling has its own bytes.
      if (db.prepare('SELECT 1 FROM zotero_sync_attachment_forks WHERE source=?').get(id)) continue;
      let remoteScratch: string | undefined;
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
        const bundle = pdfBundle(db, id, dir);
        const previous = db.prepare('SELECT * FROM zotero_sync_files WHERE key=?').get(row.key) as
          | FileReceipt
          | undefined;
        const cached = bundle && db.prepare('SELECT stamp,md5,sha FROM zotero_sync_digests WHERE key=?').get(id) as BundleDigest | undefined;
        let prepared: Awaited<ReturnType<typeof inspectBundle>> | undefined;
        if (bundle && file) {
          try { prepared = await inspectBundle(dir,file,bundle,client.signal,cached); }
          catch (error) {
            if (!(error instanceof MissingCompanionError)) throw error;
          }
        }
        if (stored && (!file || bundle && !prepared)) {
          const missing = await inspectMissingFiles(db,dir,id,client.signal);
          if (!missing) throw new LocalSyncChange('The unavailable attachment paths changed during inspection.');
          const verifyRecord = () => {
            revision.check();
            if (hasPendingFileWrites(db,[id])) throw new PendingBrowserUpload('Waiting for a Web Library file replacement.');
            if (objectVersion(db,'items',id) !== version) throw new LocalSyncChange('The NAS attachment changed.');
          };
          report('Restoring missing files',i,files.length);
          await recoverMissingFiles(db,dir,client,row,missing,bundle,stored.knownHash,previous,verifyRecord);
          file = existingManagedFile(dir,String(stored.path));
          if (bundle) prepared = await inspectBundle(dir,file,bundle,client.signal);
        }
        if (bundle?.kind === 'working' && prepared?.hashes) observeMembers(db,bundle,prepared.hashes);
        const info = file && prepared
          ? { info: lstatSync(file, {bigint:true}), stamp: prepared.primaryStamp, md5: prepared.primaryMd5, sha: prepared.tree }
          : file ? await digest(db, id, file, client.signal) : null;
        if (prepared && prepared.stamp !== cached?.stamp) db.prepare('INSERT OR REPLACE INTO zotero_sync_digests VALUES(?,?,?,?)')
          .run(id, prepared.stamp, prepared.primaryMd5, prepared.tree);
        const pkg = bundle ? { primaryPath: bundle.primary_path, contentType: entity.data.contentType }
          : db.prepare('SELECT primaryPath,contentType FROM zotero_zip_formats WHERE id=?').get(id);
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
        // Old receipts store the source ZIP digest. The verified intake manifest
        // identifies its equivalent logical contents even after either local file was edited.
        const baseline = bundle?.kind === 'working' && previous?.sha === bundle.source_sha256
          ? bundle.source_tree : previous?.sha;
        const localChanged = !!previous && baseline !== info?.sha;
        const time = Number(row.data.mtime) || null;
        const timeChanged = !!previous && previous.mtime !== time;
        const save = (mtime: number | null, version: number | null, archiveMD5: string | null) => {
          db.prepare(
            'INSERT OR REPLACE INTO zotero_sync_files(key,md5,sha,mtime,format,version,archiveMD5,archiveRevision) VALUES(?,?,?,?,?,?,?,?)',
          ).run(
            row.key,
            localHash!,
            info!.sha,
            mtime,
            !archiveMD5 ? 'plain' : bundle ? 'working' : pkg?.primaryPath ? 'archive' : 'wrapped',
            version,
            archiveMD5,
            archiveMD5 ? libraryVersion : null,
          );
          if (bundle?.kind === 'working') db.prepare(
            'UPDATE zotero_sync_member_hashes SET agreed=observed WHERE id=? AND source=? AND agreed IS NOT observed',
          ).run(id,bundle.source_sha256);
        };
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
        const archive = !!pkg?.primaryPath || isArchive(previous?.format);
        const pdf = row.data.contentType === 'application/pdf' || /\.pdf$/i.test(filename);
        const ordinary = !pkg?.primaryPath && (!pdf || !!file);

        // A storage registration advances the library revision even if the primary
        // file metadata is identical. A manual check also revalidates the archive.
        const cachedArchive = previous?.archiveMD5 && previous.archiveRevision === libraryVersion &&
          previous.version === row.version && previous.md5 === remoteHash && !timeChanged && !localChanged;
        let storage: InspectedFile | null | undefined;
        if (
          remoteHash &&
          (archive ? manual || !cachedArchive : !equalHash && (ordinary || file && (!previous || localChanged)) ||
            (equalHash || previous?.md5 === remoteHash) &&
              (previous?.format !== 'plain' || timeChanged || previous.version !== row.version))
        ) {
          report('Checking files', i, files.length);
          const legacySHA = !!pkg?.primaryPath && localChanged && !previous?.archiveMD5 &&
            previous?.format !== 'plain' && previous?.md5 === remoteHash && previous?.format !== 'working';
          storage = await inspectIfStored(client, row, legacySHA);
          verify();
          if (storage === null && (!file || !equalHash)) {
            throw new Error('Zotero Storage has no file and the NAS copy cannot verify the online checksum.');
          }
        }
        const missingStorage = storage === null;
        const compressed = storage === undefined ? isArchive(previous?.format) : !!storage?.compressed;
        const remoteArchiveMD5 = storage
          ? (storage.compressed ? storage.md5 : null)
          : previous?.archiveMD5 ?? null;
        const matchesLegacy = !!storage?.sha && storage.sha === previous?.sha;
        let remoteTree: string | undefined, remoteMembers: string[] | undefined, remoteHashes: Record<string,string> | undefined;
        if (bundle?.kind === 'working' && compressed && remoteArchiveMD5) {
          if (remoteArchiveMD5 === bundle.source_md5 && (!previous || previous.archiveMD5 === remoteArchiveMD5 || !storage)) {
            remoteTree = bundle.source_tree;
          }
          else if (previous?.format === 'working' && previous.archiveMD5 === remoteArchiveMD5) remoteTree = previous.sha;
          else if (storage) {
            remoteScratch = await mkdtemp(join(tmpdir(), 'zotpub-remote-'));
            ({ tree: remoteTree, companions: remoteMembers, hashes: remoteHashes } =
              await inspectRemoteBundle(client, row, storage, filename, bundle.primary_path, remoteScratch));
            verify();
          }
        }
        // An enclosing ZIP is transport metadata when its only member is the
        // document. Recompression alone does not change the common contents.
        let wrapped = compressed && previous?.format === 'wrapped' && previous.md5 === remoteHash && previous.archiveMD5 === remoteArchiveMD5;
        if (ordinary && compressed && storage && (!wrapped || !file)) {
          remoteScratch = await mkdtemp(join(tmpdir(), 'zotpub-remote-'));
          const archivePath = await cacheRemoteFile(client, row, storage, remoteScratch);
          const output = join(remoteScratch, 'document');
          const result = JSON.parse((await execute('python3', [snapshotScript, '--single', archivePath, filename, output],
            { signal: client.signal, env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1' } })).stdout);
          if (result.md5 !== remoteHash) throw new Error('Primary checksum mismatch for ' + row.key + '.');
          wrapped = result.single;
          if (wrapped) storage.singlePath = output;
          verify();
        }
        const hasCompanions = bundle?.kind === 'working' ? bundle.members.length !== 0 : !!bundle;
        const previousMulti = isArchive(previous?.format) && previous?.format !== 'wrapped' &&
          !(bundle?.kind === 'working' && !hasCompanions);
        const remoteChanged = !!previous && (previous.md5 !== remoteHash ||
          (compressed && !wrapped
            ? previous.archiveMD5 !== remoteArchiveMD5 && !matchesLegacy && (!remoteTree || remoteTree !== baseline)
            : previousMulti));
        const unchanged = previous && !localChanged && !remoteChanged;
        const sameArchive = bundle?.kind === 'working' ? remoteTree === info?.sha
          : bundle ? remoteArchiveMD5 === prepared?.archiveMd5 && localHash === bundle.primary_md5
          : remoteArchiveMD5 === info?.md5;
        const equalContents = !missingStorage && equalHash &&
          (pkg?.primaryPath ? compressed ? sameArchive || unchanged : !!bundle && !hasCompanions : !compressed || wrapped);
        const expand = equalHash && !pkg?.primaryPath && compressed && !wrapped && !isArchive(previous?.format);
        const preserveLocal = async () => {
          createdCopies = await preserveManagedVersion(db, dir, client, keys, id, revision, libraryVersion, verify) || createdCopies;
        };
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
          // Replacing a file cannot silently remove registered companions, including
          // the case where a ZIP still contains some of its former members.
          const names = remoteMembers && new Set(remoteMembers.map(name => name.normalize('NFC')));
          const discardsCompanions = hasCompanions && (!compressed || remoteChanged && !!names &&
            bundle?.kind === 'working' && bundle.members.some(m => !names.has(m.member.normalize('NFC'))));
          if (discardsCompanions && !missingStorage && previous?.md5 === remoteHash && bundle?.kind === 'working') {
            const observed = memberHashes(db,bundle);
            const intake = new Map(bundle.members.map(m => [m.member.normalize(),m.sha256]));
            const onlyOmissions = !compressed || !!remoteMembers && !!remoteHashes && remoteMembers.every(member => {
              const name = member.normalize();
              const agreed = observed.get(name)?.agreed ?? (baseline === bundle.source_tree ? intake.get(name) : undefined);
              return agreed !== undefined && remoteHashes![member] === agreed;
            });
            if (onlyOmissions) {
              const missing = bundle.members.filter(m => !names?.has(m.member.normalize())).map(m => m.member);
              throw new Error('The online package omits registered companions: ' + missing.join(', ') +
                '. The NAS files and their recorded paths were retained.');
            }
          }
          const both = !missingStorage && !expand && file && remoteHash &&
            (!previous || (localChanged && remoteChanged) || discardsCompanions);
          const pull = !missingStorage && (expand || !file || both ||
            (remoteHash && previous && !localChanged));
          if (readOnly && (both || !pull)) {
            problems.push('Group file access permits downloads only. The NAS attachment was retained: ' + row.key);
            continue;
          }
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
              { primary: info?.stamp, members: prepared && new Map(prepared.members.map(m => [m.path, m.stamp])) },
              storage ?? undefined,
              {beforeReplace: both ? preserveLocal : undefined},
            );
          } else {
            if (quota) continue;
            report('Uploading files', i, files.length);
            if (Number(info!.info.size) > fileLimit) throw new Error('Attachment exceeds 1 GiB: ' + id);
            const mtime = Number(info!.info.mtimeMs);
            let temp: string | undefined, accepted: Response, sentArchiveMD5: string | null = null;
            let payload: Awaited<ReturnType<typeof bundlePayload>> | undefined;
            try {
              let source = file!,
                stat = info!.info,
                stamp = info!.stamp,
                sha = info!.sha,
                archiveMD5 = info!.md5;
              if (bundle) {
                payload = await bundlePayload(dir, file!, bundle, client.signal, filename);
                verify();
                source = payload.path;
                sha = payload.sha256;
                archiveMD5 = payload.md5;
                stat = lstatSync(source, { bigint: true });
                stamp = fileStamp(stat);
              }
              if (bundle?.kind !== 'working' && pkg?.primaryPath && basename(String(pkg.primaryPath)) !== filename) {
                temp = await mkdtemp(join(tmpdir(), 'zotpub-snapshot-'));
                source = join(temp, 'upload.zip');
                const packaged = await execute('python3', [
                  snapshotScript,
                  payload?.path ?? file!,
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
              if (Number(stat.size) > fileLimit) throw new Error('Attachment exceeds 1 GiB: ' + id);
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
              await payload?.close();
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
        if (!downloaded && stored && localHash && stored.knownHash !== localHash) {
          transaction(db, () => {
            verify();
            setWebFileHash(db, id, String(stored.path), localHash);
            revision.published();
          });
        }
        db.prepare('DELETE FROM zotero_sync_file_conflicts WHERE key=?').run(row.key);
        db.prepare('DELETE FROM zotero_sync_local_annotations WHERE source=?').run(id);
      } catch (err) {
        if (err instanceof PendingBrowserUpload) {
          pendingUploads++;
          continue;
        }
        if (
          err instanceof LocalSyncChange || err instanceof RetryMergeError || client.signal.aborted ||
          err instanceof CloudError && [401, 412, 429].includes(err.status)
        ) {
          throw err;
        }
        if (err instanceof CloudError && err.status === 413) quota = true;
        const problem = row.key + ': ' + (err instanceof Error ? err.message : 'Attachment transfer failed.');
        if (err instanceof RecoveryNeedsBackup) problems.unshift(problem);
        else problems.push(problem);
      } finally {
        if (remoteScratch) await rm(remoteScratch, { recursive: true, force: true });
      }
    }
    revision.check();
    if (!problems.length && pendingUploads) {
      throw new RetryMergeError('Waiting for ' + pendingUploads + ' Web Library file replacement(s).');
    }
    if (problems.length) {
      throw new Error(problems[0] + (problems.length > 1 ? ' (' + problems.length + ' file issues)' : ''));
    }
    if (createdCopies) throw new PreservedFileCopies('Uploading preserved attachment versions.');
  };
}
