import { apiPrefix, libraryRoute, localLibrary } from './library-scope.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants, lstatSync, realpathSync, statSync, unlinkSync, type BigIntStats } from 'node:fs';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { bundleFiles, discardBundleStage, inspectBundle, pdfBundle, placeCompanions, queueBundleRemoval, type ExtractedBundle } from './pdf-bundle.ts';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { open } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { isManagedFileReferenced, currentStamp, existingManagedFile, fileStamp, queueFileRemoval, retryFileCleanup, syncDirectory } from './managed-files.ts';
import { RequestError, transaction, verifyLibraryMount } from './catalog-storage.ts';
import { ensureAttachmentOwner, writeItemRecord } from './library-writer.ts';
import { currentIndex } from './catalog.ts';
import { ensureWebVersions, objectVersion, setWebFileHash, webVersion } from './web-versions.ts';

const maxBytes = 128 * 1024 * 1024;
const run = promisify(execFile);
const bundleScript = fileURLToPath(new URL('../scripts/pdf_bundle.py', import.meta.url));
const configured = new WeakSet<DatabaseSync>();
const active = new Map<string, string>();
type Upload = {
  token: string;
  item: string;
  filename: string;
  md5: string;
  bytes: number;
  mtime: number;
  path: string;
  previous: string | null;
  previous_md5: string | null;
  ready_stamp: string | null;
  mime: string;
  archive_md5: string | null;
  previous_bundle: string | null;
  phase: string;
  expires: number;
  version: number | null;
};
export const uploadContentPath =
  /^\/zapi\/users\/1\/items\/([A-Za-z0-9_-]{1,128})\/file\/content\/([a-f0-9]{64})$/;
const fileRoute = /^\/items\/([A-Za-z0-9_-]{1,128})\/file$/;
function fail(status: number, message: string): never {
  throw new RequestError(status, message);
}
function pathFor(dataDir: string, name: string) {
  if (!/^files\/[a-f0-9-]+\.(pdf|part|sync)$/.test(name)) fail(500, 'Invalid managed upload path.');
  const root = realpathSync(dataDir);
  if (realpathSync(join(root, 'files')) !== join(root, 'files')) fail(500, 'Invalid attachment directory.');
  return join(root, name);
}
function privatePath(pdf: boolean) {
  return 'files/' + randomUUID() + (pdf ? '.pdf' : '.sync');
}
function pdfType(media: string) {
  return media.split(';', 1)[0].trim().toLowerCase() === 'application/pdf';
}
function plainPdf(upload: Upload) {
  return pdfType(upload.mime) && !upload.archive_md5;
}
function hasTable(db: DatabaseSync, name: string) {
  return !!db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(name);
}
function discard(path: string) {
  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}
function partIdentity(info: BigIntStats) {
  // Size and times change while receiving a part. Its creation identity remains stable.
  return [info.dev, info.ino, info.birthtimeNs].join(':');
}
function discardPart(path: string, identity: string | null) {
  const info = lstatSync(path, {bigint: true, throwIfNoEntry: false});
  if (info && identity && partIdentity(info) === identity) discard(path);
}
function initialize(db: DatabaseSync) {
  if (configured.has(db)) return;
  ensureWebVersions(db);
  db.exec(
    `CREATE TABLE IF NOT EXISTS web_uploads(token TEXT PRIMARY KEY,item TEXT NOT NULL, filename TEXT NOT NULL,
    md5 TEXT NOT NULL, bytes INTEGER NOT NULL, mtime INTEGER NOT NULL, path TEXT NOT NULL UNIQUE, previous TEXT,
    phase TEXT NOT NULL, expires INTEGER NOT NULL, version INTEGER);
    CREATE TABLE IF NOT EXISTS web_upload_parts(path TEXT PRIMARY KEY,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS web_upload_bundle_stages(path TEXT PRIMARY KEY,expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS web_uploads_expiry ON web_uploads(expires);`,
  );
  transaction(db, () => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('web_uploads') WHERE name='previous_md5'").get()) {
      db.exec(`ALTER TABLE web_uploads ADD COLUMN previous_md5 TEXT;
        UPDATE web_uploads SET previous_md5=(SELECT h.md5 FROM web_file_hashes h
          WHERE h.item=web_uploads.item AND h.path=web_uploads.previous) WHERE phase!='committed'`);
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('web_upload_parts') WHERE name='identity'").get()) {
      db.exec('ALTER TABLE web_upload_parts ADD COLUMN identity TEXT');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('web_uploads') WHERE name='ready_stamp'").get()) {
      db.exec('ALTER TABLE web_uploads ADD COLUMN ready_stamp TEXT');
    }
  });
  transaction(db, () => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('web_uploads') WHERE name='mime'").get()) db.exec(`ALTER TABLE web_uploads ADD COLUMN mime TEXT NOT NULL DEFAULT 'application/pdf';
      ALTER TABLE web_uploads ADD COLUMN archive_md5 TEXT;
      ALTER TABLE web_uploads ADD COLUMN previous_bundle TEXT;`);
  });
  configured.add(db);
}
function cleanup(db: DatabaseSync, dataDir: string) {
  const activeParts = new Set(active.values());
  for (const row of db.prepare('SELECT path,identity FROM web_upload_parts WHERE expires<unixepoch()').all()) {
    if (activeParts.has(String(row.path))) continue;
    discardPart(pathFor(dataDir, String(row.path)), row.identity as string | null);
    db.prepare('DELETE FROM web_upload_parts WHERE path=?').run(row.path);
  }
  for (const row of db.prepare('SELECT token,path,phase,ready_stamp FROM web_uploads WHERE expires<unixepoch()').all()) {
    if (active.has(String(row.token))) continue;
    if (row.phase === 'ready' && row.ready_stamp) {
      const path = pathFor(dataDir, String(row.path));
      const registered = isManagedFileReferenced(db, String(row.path));
      if (!registered && currentStamp(path) === row.ready_stamp) discard(path);
    }
    db.prepare('DELETE FROM web_uploads WHERE token=?').run(row.token);
  }
}
function claim(db: DatabaseSync, id: string, token: string): Upload {
  const row = db.prepare('SELECT * FROM web_uploads WHERE token=? AND item=? AND expires>=unixepoch()').get(
    token,
    id,
  );
  if (!row) fail(404, 'Upload authorization expired or unknown.');
  return row as unknown as Upload;
}
function target(db: DatabaseSync, key: string) {
  const index = currentIndex(db), data = index.items.get(key)?.data;
  if (!data) fail(404, 'Attachment item not found.');
  if (
    data.itemType !== 'attachment' || !['imported_file', 'imported_url', 'embedded_image'].includes(data.linkMode) ||
    data.deleted
  ) fail(400, 'Expected an active stored attachment.');
  return data;
}
function stored(db: DatabaseSync, id: string) {
  return db.prepare(
    `SELECT a.path,a.name,a.mime,a.item_id,h.md5,o.name AS original FROM attachments a
     LEFT JOIN web_file_hashes h ON h.item=a.id AND h.path=a.path
     LEFT JOIN pdf_naming_originals o ON o.id=a.id WHERE a.id=?`,
  ).get(id);
}
// Read outside the writer transaction and compare the captured inode revision again when publishing.
async function inspectFile(path: string, signal: AbortSignal, requireSignature: boolean) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) fail(415, 'Expected a regular attachment file.');
    if (requireSignature) {
      const signature = Buffer.alloc(5);
      await handle.read(signature, 0, signature.length, 0);
      if (!signature.equals(Buffer.from('%PDF-'))) fail(415, 'The existing file is not a plain PDF.');
    }
    const hash = createHash('md5');
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) hash.update(chunk);
    return { md5: hash.digest('hex'), stamp: fileStamp(info), bytes: Number(info.size) };
  } finally {
    await handle.close();
  }
}

export function storedArchive(db: DatabaseSync, key: string) {
  if (!hasTable(db, 'zotero_zip_formats')) return;
  return db.prepare(
    `SELECT z.primaryPath FROM zotero_zip_formats z JOIN attachments a USING(id)
     WHERE z.id=? AND z.primaryPath IS NOT NULL AND a.mime='application/zip'`).get(key)?.primaryPath as string | undefined;
}

async function archiveInfo<T>(dir: string, key: string, path: string, filename: string, signal: AbortSignal, stage?: string, pdf = false) {
  try {
    const { stdout } = await run('python3', [bundleScript, '--web-upload', dir, key, path, filename,
      ...(stage ? ['--stage-dir', stage] : []), ...(pdf ? ['--validate-pdf'] : [])], {
      signal, maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1' },
    });
    return JSON.parse(stdout) as T;
  } catch (err) {
    if (signal.aborted || (err as NodeJS.ErrnoException).code === 'ENOENT') throw err;
    fail(422, 'The attachment package or its primary file could not be verified.');
  }
}

type Archived = { primary: string; size: number; md5: string; archive_sha256: string; companions: string[] };

export function measureArchivedFile(dir: string, key: string, path: string, member: string, signal: AbortSignal) {
  return archiveInfo<Archived>(dir, key, path, member, signal);
}

async function verifyReplacement(db: DatabaseSync, dir: string, key: string, signal: AbortSignal, incomingArchive: boolean) {
  const previous = stored(db, key);
  if (!previous) return;
  target(db, key);
  const relative = String(previous.path);
  try {
    const path = existingManagedFile(dir, relative);
    const stamp = currentStamp(path);
    const member = storedArchive(db, key);
    const archive = member ? await measureArchivedFile(dir, key, relative, member, signal) : undefined;
    const file = archive || await inspectFile(path, signal, false);
    const md5 = file.md5;
    const bundle = incomingArchive ? pdfBundle(db, key, dir) : undefined;
    const members = bundle ? bundleFiles(dir, path, bundle) : undefined;
    const bundleStamp = archive?.archive_sha256 || members?.stamp || null;
    const check = (current: ReturnType<typeof stored>) => {
      if (current?.path !== relative || existingManagedFile(dir, relative) !== path || currentStamp(path) !== stamp || storedArchive(db, key) !== member) {
        fail(412, 'The attachment has changed.');
      }
      if (incomingArchive) {
        const current = pdfBundle(db, key, dir);
        if ((current ? bundleFiles(dir, path, current).stamp : undefined) !== members?.stamp) {
          fail(412, 'The attachment companions have changed.');
        }
      }
      return stamp;
    };
    if (md5 !== previous.md5) {
      transaction(db, () => {
        check(stored(db, key));
        setWebFileHash(db, key, relative, md5);
      });
    }
    return { check, relative, archive, bundle, bundleStamp, members };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') fail(412, 'The attachment has changed.');
    throw error;
  }
}

async function stagedRevision(dir: string, upload: Upload, signal: AbortSignal) {
  const path = pathFor(dir, upload.path);
  try {
    const info = lstatSync(path, {throwIfNoEntry: false});
    if (!info?.isFile() || info.size !== upload.bytes) return;
    const file = await inspectFile(path, signal, plainPdf(upload));
    if ((!upload.ready_stamp || file.stamp === upload.ready_stamp) && file.bytes === upload.bytes &&
        file.md5 === (upload.archive_md5 || upload.md5)) return file.stamp;
  } catch (error) {
    if (!(error instanceof RequestError && error.status === 415)
        && !['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
  }
}
function precondition(req: Request, previous: ReturnType<typeof stored>) {
  const match = req.headers.get('if-match')?.replace(/^"|"$/g, '').toLowerCase();
  const none = req.headers.get('if-none-match');
  if (match && !none) { if (match !== previous?.md5) fail(412, 'The attachment has changed.'); }
  else if (none === '*' && !match) { if (previous) fail(412, 'The attachment already exists.'); }
  else fail(428, 'Specify If-Match or If-None-Match.');
}
function reply(db: DatabaseSync, status: number, data?: unknown, revision = webVersion(db)) {
  return new Response(data === undefined ? null : JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Zotero-API-Version': '3',
      'Last-Modified-Version': String(revision),
      'Cache-Control': 'no-store',
    },
  });
}
function metadata(db: DatabaseSync, id: string, file: { filename: string; mime: string; md5: string; mtime: number }) {
  const now = new Date().toISOString();
  const patch = { filename: file.filename, contentType: file.mime, md5: file.md5,
    mtime: file.mtime, dateModified: now };
  const row = db.prepare('SELECT data FROM items WHERE id=?').get(id);
  if (row) writeItemRecord(db, id, { ...JSON.parse(String(row.data)), ...patch }, now, false);
  const overlay = db.prepare('SELECT data FROM web_file_data WHERE key=?').get(id);
  if (overlay || !row) {
    const data = { ...JSON.parse(String(overlay?.data || '{}')), ...patch };
    db.prepare('INSERT INTO library_file_metadata_write VALUES(?,?)').run(id, JSON.stringify(data));
  }
}
type Prior = Awaited<ReturnType<typeof verifyReplacement>>;
type Package = { path: string; data: ExtractedBundle; verify: () => void };
async function preparePackage(dir: string, upload: Upload, stage: string, signal: AbortSignal, prior: Prior) {
  const pdf = pdfType(upload.mime);
  const uuid = stage.split('/').pop()!;

  // A raw replacement of an old opaque snapshot still owns all of its original companions.
  const legacy = !upload.archive_md5 && prior?.archive;
  const data = await archiveInfo<ExtractedBundle>(dir, upload.item, legacy ? prior.relative : upload.path,
    legacy ? legacy.primary : upload.filename, signal, stage, pdf && !legacy);
  if (legacy ? data.source_sha256 !== legacy.archive_sha256 || data.md5 !== legacy.md5 :
      data.md5 !== upload.md5 || data.source_md5 !== upload.archive_md5) {
    fail(400, 'Attachment package checksums differ from the registration.');
  }
  const path = pdf && !legacy ? 'files/import-pdf-' + uuid + '.pdf' : 'files/import-attachment-' + uuid;
  const info = await inspectBundle(dir, existingManagedFile(dir, path),
    { ...data, directory: undefined, kind: 'working', id: upload.item }, signal);
  if (info.tree !== data.source_tree || info.primaryMd5 !== data.md5) fail(409, 'The staged attachment package changed.');

  // An attachment update is not a deletion of its existing members. Desktop
  // sends a precondition for the primary; independently edited members also
  // need a content comparison before any replacement can commit.
  const changes = new Map(data.members.map(m => [m.member.normalize(), m.sha256]));
  const oldBundle = prior?.bundle;
  let required = prior?.archive?.companions ?? [];
  if (oldBundle?.kind === 'working') required = oldBundle.members.map(m => m.member);
  else if (oldBundle?.kind === 'legacy') {
    const priorArchive = await archiveInfo<Archived>(dir, upload.item, oldBundle.path, oldBundle.primary_path, signal);
    if (priorArchive.archive_sha256 !== oldBundle.sha256) fail(412, 'The original companion archive has changed.');
    required = priorArchive.companions;
  }
  const omitted = required.find(name => !changes.has(name.normalize()));
  if (omitted) fail(412, 'The replacement omits the existing companion ' + omitted + '.');
  if (prior?.bundle?.kind === 'working') {
    const previous = new Map(prior.members!.members.map(m => [m.member, m]));
    for (const member of prior.bundle.members) {
      const current = previous.get(member.member)!;
      const handle = await open(current.absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (fileStamp(await handle.stat({bigint:true})) !== current.stamp) fail(412, 'A companion file has changed.');
        const sha = createHash('sha256');
        for await (const chunk of handle.createReadStream({autoClose:false,signal})) sha.update(chunk);
        const actual = sha.digest('hex');
        if (actual !== member.sha256 && changes.get(member.member.normalize()) !== actual) {
          fail(412, 'The replacement would overwrite a locally edited companion.');
        }
      } finally { await handle.close(); }
    }
  }
  return { path: legacy ? upload.path : path, data, verify: info.verify };
}
async function retireStage(db: DatabaseSync, dir: string, stage: string) {
  const warning = await discardBundleStage(dir, stage);
  if (!warning) db.prepare('DELETE FROM web_upload_bundle_stages WHERE path=?').run(stage);
  else console.warn(warning);
}

function finish(
  db: DatabaseSync, dataDir: string, key: string, upload: Upload,
  parent: string, existing: ReturnType<typeof stored>, incomingStamp: string | undefined, prior: Prior, prepared?: Package,
) {
  if ((existing?.path ?? null) !== upload.previous || (existing?.md5 ?? null) !== upload.previous_md5 ||
      (prior?.bundleStamp ?? null) !== upload.previous_bundle) {
    fail(412, 'The attachment changed during upload.');
  }
  if (upload.phase !== 'ready') fail(409, 'Upload the file contents first.');
  if (!incomingStamp || currentStamp(pathFor(dataDir, upload.path)) !== incomingStamp) {
    // Preserve unexpected bytes. The next transfer supplies a fresh private path.
    db.prepare("UPDATE web_uploads SET phase='pending',path=? WHERE token=?").run(privatePath(plainPdf(upload)), upload.token);
    return reply(db, 409, { error: 'Staged attachment changed. Upload its contents again.' });
  }
  // Byte replacement preserves the existing attachment owner, including older file-only rows.
  // New payloads can belong to a note that still lives in its parent's legacy JSON.
  const owner = existing ? String(existing.item_id) : parent;
  if (!ensureAttachmentOwner(db, owner)) fail(409, 'Attachment parent was removed.');
  if ((upload.archive_md5 || prior?.archive) && !prepared) fail(409, 'Retry the attachment package registration.');
  const verifiedStamp = prior?.check(existing);
  prepared?.verify();
  const path = prepared?.path || upload.path;
  db.prepare("INSERT INTO library_file_write VALUES(?,?,?,?,?,?)")
    .run(key, owner, upload.filename, upload.mime, path, Number(!existing));
  if (existing) {
    queueFileRemoval(db, dataDir, String(existing.path), verifiedStamp);
    if (prepared) {
      queueBundleRemoval(db, dataDir, key, new Map(prior?.members?.members.map(m => [m.path, m.stamp])));
      db.prepare('DELETE FROM zotero_pdf_working WHERE id=?').run(key);
      db.prepare('DELETE FROM zotero_pdf_bundles WHERE id=?').run(key);
    }
    if (hasTable(db,'zotero_zip_formats')) db.prepare('DELETE FROM zotero_zip_formats WHERE id=?').run(key);
    if (hasTable(db,'zotero_sync_snapshot_names')) db.prepare('DELETE FROM zotero_sync_snapshot_names WHERE id=?').run(key);
    // The naming worker may place the new bytes back at the original year/name.
    // A Desktop checksum receipt for the replaced primary must not authenticate the new file.
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_directory_files'").get()) {
      db.prepare('DELETE FROM zotero_directory_files WHERE id=?').run(key);
    }
  }
  if (prepared) {
    const b = prepared.data;
    db.prepare('INSERT INTO zotero_pdf_working VALUES(?,?,?,?,?)').run(key, b.primary_path, b.source_sha256, b.source_md5, b.source_tree);
    db.prepare('INSERT INTO zotero_pdf_directories VALUES(?,?) ON CONFLICT(id) DO NOTHING').run(key, b.directory!);
    const member = db.prepare('INSERT INTO zotero_pdf_members VALUES(?,?,?,?)');
    for (const m of b.members) member.run(key, m.member, m.path, m.sha256);
    if (path !== upload.path) queueFileRemoval(db, dataDir, upload.path, incomingStamp);
  }
  setWebFileHash(db, key, path, upload.md5);
  metadata(db, key, upload);
  const version = objectVersion(db, 'items', key);
  db.prepare("UPDATE web_uploads SET phase='committed',version=?,path=? WHERE token=?").run(version, path, upload.token);
  return reply(db, 204, undefined, version);
}

/** Authenticated registration and finalization. The gateway bounds this URL-encoded body to 8 KiB. */
export async function webUpload(
  req: Request,
  db: DatabaseSync,
  dataDir: string,
  afterWrite?: () => Promise<void>,
) {
  const match = fileRoute.exec(libraryRoute(db, new URL(req.url).pathname) ?? '');
  if (!match || req.method !== 'POST') return;
  if (!req.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) {
    fail(415, 'Send an upload form.');
  }
  initialize(db);
  const key = match[1];
  try {
    return await registerUpload(req, db, dataDir, key, afterWrite);
  } catch (err) {
    // Desktop uses this object version to fetch the conflicting attachment and offer reconciliation.
    if (err instanceof RequestError && err.status === 412 && stored(db, key)) {
      return reply(db, 412, { error: err.message }, objectVersion(db, 'items', key));
    }
    throw err;
  }
}

async function registerUpload(req: Request, db: DatabaseSync, dataDir: string, key: string, afterWrite?: () => Promise<void>) {
  const body = await req.text();
  if (Buffer.byteLength(body) > 8192) fail(413, 'Upload form is too large.');
  const form = new URLSearchParams(body);
  const uploadKey = form.get('upload');
  const matchHash = req.headers.has('if-match');
  const pending = uploadKey === null ? undefined : claim(db, key, uploadKey);
  const incomingStamp = pending?.phase === 'ready' ? await stagedRevision(dataDir, pending, req.signal) : undefined;
  const needsHash = matchHash || (req.headers.get('if-none-match') === '*' && stored(db, key)?.md5 === null);
  const archive = pending ? !!pending.archive_md5 : form.has('zipMD5');
  const prior = needsHash && pending?.phase !== 'committed'
    ? await verifyReplacement(db, dataDir, key, req.signal, archive)
    : undefined;
  const activeStages = new Set(active.values());
  for (const row of db.prepare('SELECT path FROM web_upload_bundle_stages WHERE expires<unixepoch()').all()) {
    if (activeStages.has(String(row.path))) continue;
    await retireStage(db, dataDir, String(row.path));
  }
  const stage = pending && (pending.archive_md5 || prior?.archive) && incomingStamp ? 'files/companions/' + randomUUID() : undefined;
  if (stage) {
    if (active.has(pending!.token)) fail(409, 'Attachment package registration in progress.');
    const existing = stored(db, key);
    prior?.check(existing);
    precondition(req, existing);
    if ((prior?.bundleStamp ?? null) !== pending!.previous_bundle) fail(412, 'The attachment changed during upload.');
    db.prepare('INSERT INTO web_upload_bundle_stages VALUES(?,unixepoch()+3600)').run(stage);
    active.set(pending!.token, stage);
  }
  let result: Response;
  try {
    const prepared = stage ? await preparePackage(dataDir, pending!, stage, req.signal, prior) : undefined;
    result = transaction(db, () => {
      verifyLibraryMount(db, dataDir);
      cleanup(db, dataDir);
      const upload = uploadKey === null ? undefined : claim(db, key, uploadKey);
      if (upload?.phase === 'committed') return reply(db, 204, undefined, upload.version!);
      if (upload && pending?.path !== upload.path) fail(409, 'The staged attachment changed. Retry registration.');
      const item = target(db, key);
      const existing = stored(db, key);
      if (matchHash && !prior) fail(412, 'The attachment has changed.');
      prior?.check(existing);
      precondition(req, existing);
      if (upload) {
        if (item.contentType && item.contentType !== upload.mime) fail(412, 'The attachment content type changed during upload.');
        return finish(db, dataDir, key, upload, item.parentItem || key, existing, incomingStamp, prior, prepared);
      }
      const filename = form.get('filename') || '', md5 = (form.get('md5') || '').toLowerCase();
      const bytes = Number(form.get('filesize')), mtime = Number(form.get('mtime'));
      const archiveMD5 = form.get('zipMD5')?.toLowerCase() ?? null;
      const validName = (name: string | null) => !!name?.trim() && name !== '.' && name !== '..' &&
        !/[\x00-\x1f/\\]/.test(name) && Buffer.byteLength(name) <= 255;
      if (!validName(filename) || !/^[a-f0-9]{32}$/.test(md5) ||
        !/^\d+$/.test(form.get('mtime') || '') || !Number.isSafeInteger(mtime) ||
        !/^\d+$/.test(form.get('filesize') || '') || !Number.isSafeInteger(bytes) ||
        (archiveMD5 !== null || form.has('zipFilename')) && (!/^[a-f0-9]{32}$/.test(archiveMD5 || '') || !validName(form.get('zipFilename')))
      ) fail(400, 'Invalid file metadata.');
      if (bytes > maxBytes) fail(413, 'Attachment exceeds the 128 MiB limit.');
      const media = String(item.contentType || form.get('contentType') || existing?.mime ||
        (/\.pdf$/i.test(filename) ? 'application/pdf' : 'application/octet-stream'));
      if (/[^\x20-\x7e]/.test(media) || media.length > 255) fail(400, 'Invalid content type.');
      if (!archiveMD5 && existing?.md5 === md5 && (prior?.archive || existing.mime === media)) {
        if ((prior?.archive?.size ?? statSync(existingManagedFile(dataDir, String(existing.path))).size) !== bytes) {
          fail(400, 'Registered byte count differs from the existing file.');
        }
        // A duplicate registration may use the historical filename. Keep the already
        // published path; a distinct, explicit rename should use the requested basename.
        if (filename !== existing.original && filename !== existing.name) {
          db.prepare('UPDATE pdf_naming_originals SET name=? WHERE id=?').run(filename, key);
          db.prepare(`INSERT INTO pdf_naming_queue(id,enabled) VALUES(?,0)
            ON CONFLICT(id) DO UPDATE SET enabled=0,existing=0`).run(key);
        }
        metadata(db, key, { filename: prior?.archive ? String(item.filename || filename) : String(existing.name), mime: media, md5, mtime });
        return reply(db, 200, { exists: 1 });
      }
      const previous = existing?.path ?? null;
      const same = db.prepare(
        "SELECT token FROM web_uploads WHERE item=? AND filename=? AND md5=? AND bytes=? AND mtime=? AND previous IS ? AND previous_md5 IS ? AND mime=? AND archive_md5 IS ? AND previous_bundle IS ? AND phase!='committed' LIMIT 1",
      ).get(key, filename, md5, bytes, mtime, previous, existing?.md5 ?? null, media, archiveMD5, prior?.bundleStamp ?? null);
      const token = same ? String(same.token) : randomBytes(32).toString('hex');
      if (!same) {
        const count = Number(
          db.prepare("SELECT count(*) n FROM web_uploads WHERE phase!='committed'").get()!.n,
        );
        if (count >= 64) fail(429, 'Too many pending uploads.');
        db.prepare(`INSERT INTO web_uploads(token,item,filename,md5,bytes,mtime,path,previous,previous_md5,mime,archive_md5,previous_bundle,phase,expires)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'pending',unixepoch()+3600)`).run(
          token,
          key,
          filename,
          md5,
          bytes,
          mtime,
          privatePath(pdfType(media) && !archiveMD5),
          previous,
          existing?.md5 ?? null, media, archiveMD5, prior?.bundleStamp ?? null,
        );
      }
      const path = '/zapi' + apiPrefix(localLibrary(db)) + '/items/' + key + '/file/content/' + token;
      const url = req.headers.has('origin') ? path : new URL(path, req.url).href;
      return reply(db, 200, { url, contentType: archiveMD5 ? 'application/zip' : media, prefix: '', suffix: '', uploadKey: token });
    });
    if (result.status === 204 && prepared?.data.pendingPlacement) {
      retryFileCleanup(db, dataDir);
      try { await placeCompanions(dataDir, key); }
      catch {
        // The committed manifest still points to readable files. Startup resumes their placement.
        console.warn('Attachment companions awaiting placement:', key);
      }
    }
  } finally {
    if (stage) {
      active.delete(pending!.token);
      try { await retireStage(db, dataDir, stage); }
      catch { console.warn('Attachment staging cleanup is pending:', key); }
    }
  }
  if (afterWrite) {
    await afterWrite();
    // Placement can change the published filename in a second transaction.
    // The saved upload receipt keeps the final response stable across retries.
    if (result.status === 204 && form.has('upload')) {
      const upload = claim(db, key, form.get('upload')!);
      result.headers.set('Last-Modified-Version', String(upload.version));
    }
  }
  return result;
}

/** Validate the item-bound capability and declared length before reading a byte. */
export async function webUploadContent(
  req: IncomingMessage,
  db: DatabaseSync,
  dataDir: string,
  key: string,
  token: string,
) {
  initialize(db);
  verifyLibraryMount(db, dataDir);
  const task = claim(db, key, token);
  if (task.phase === 'committed') fail(409, 'Upload is already registered.');
  const length = req.headers['content-length'];
  if (length !== undefined && Number(length) !== task.bytes) fail(400, 'Incorrect upload length.');
  if (active.has(token)) fail(409, 'Upload already in progress.');
  const verified = task.phase === 'ready';
  const temp = privatePath(plainPdf(task));
  let identity: string | null = null, published = false;
  const tempPath = pathFor(dataDir, temp);
  if (!verified) db.prepare('INSERT INTO web_upload_parts(path,expires) VALUES(?,unixepoch()+3600)').run(temp);
  active.set(token, temp);
  let handle;
  try {
    if (!verified) {
      handle = await open(tempPath, 'wx', 0o600);
      existingManagedFile(dataDir, temp);
      identity = partIdentity(await handle.stat({bigint:true}));
      db.prepare('UPDATE web_upload_parts SET identity=? WHERE path=?').run(identity, temp);
    }
    const hash = createHash('md5');
    let seen = 0, header = Buffer.alloc(0);
    // Leave the HTTP socket usable for a 4xx response after rejecting an oversized chunk.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const bytes = Buffer.from(chunk);
      seen += bytes.length;
      if (seen > task.bytes) fail(413, 'Upload exceeds its declared size.');
      if (header.length < 5) header = Buffer.concat([header, bytes.subarray(0, 5 - header.length)]);
      hash.update(bytes);
      if (handle) await handle.writeFile(bytes);
    }
    if (seen !== task.bytes || hash.digest('hex') !== (task.archive_md5 || task.md5) ||
        plainPdf(task) && !header.equals(Buffer.from('%PDF-'))) {
      fail(400, 'Uploaded file does not match the registration.');
    }
    if (handle) {
      verifyLibraryMount(db, dataDir);
      await handle.sync();
      syncDirectory(join(dataDir, 'files'));
      const revision = fileStamp(await handle.stat({bigint:true}));
      await handle.close();
      handle = undefined;
      published = transaction(db, () => {
        const current = claim(db, key, token);
        if (current.phase !== 'pending') return false;
        if (currentStamp(pathFor(dataDir, temp)) !== revision) fail(409, 'Staged attachment changed. Retry the upload.');
        // Transfer the staged path and its cleanup receipt atomically.
        db.prepare("UPDATE web_uploads SET phase='ready',path=?,ready_stamp=? WHERE token=?")
          .run(temp, revision, token);
        db.prepare('DELETE FROM web_upload_parts WHERE path=?').run(temp);
        return true;
      });
    }
    return reply(db, 201);
  } finally {
    active.delete(token);
    await handle?.close();
    if (!verified && !published) {
      discardPart(pathFor(dataDir, temp), identity);
      db.prepare('DELETE FROM web_upload_parts WHERE path=?').run(temp);
    }
  }
}
