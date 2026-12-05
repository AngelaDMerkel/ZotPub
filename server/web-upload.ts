import { apiPrefix, libraryRoute, localLibrary } from './library-scope.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants, lstatSync, realpathSync, statSync, unlinkSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { open } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { isManagedFileReferenced, currentStamp, existingManagedFile, fileStamp, queueFileRemoval, syncDirectory } from './managed-files.ts';
import { ensureAttachmentOwner, RequestError, transaction } from './library.ts';
import { writeItemRecord } from './library-writer.ts';
import { currentIndex } from './web-read.ts';
import { ensureWebVersions, objectVersion, setWebFileHash, webVersion } from './web-versions.ts';

const maxBytes = 128 * 1024 * 1024;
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
  if (!/^files\/[a-f0-9-]+\.(pdf|part)$/.test(name)) fail(500, 'Invalid managed upload path.');
  const root = realpathSync(dataDir);
  if (realpathSync(join(root, 'files')) !== join(root, 'files')) fail(500, 'Invalid attachment directory.');
  return join(root, name);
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
  // An unmigrated legacy attachment still has the ZIP itself as its only physical file.
  if (index.files.get(key)?.pdfMember) fail(415, 'Restore the readable PDF before replacing its contents.');
  if (!data) fail(404, 'Attachment item not found.');
  if (
    data.itemType !== 'attachment' || !['imported_file', 'imported_url'].includes(data.linkMode) ||
    data.deleted
  ) fail(400, 'Expected an active stored attachment.');
  if (data.contentType && data.contentType !== 'application/pdf') {
    fail(415, 'Only PDF uploads are supported.');
  }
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
async function inspectPdf(path: string, signal: AbortSignal, requireSignature: boolean) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) fail(415, 'Expected a regular PDF file.');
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

async function verifyReplacement(db: DatabaseSync, dir: string, key: string, signal: AbortSignal) {
  const previous = stored(db, key);
  if (!previous) return;
  target(db, key);
  const relative = String(previous.path);
  try {
    const path = existingManagedFile(dir, relative);
    const { md5, stamp } = await inspectPdf(path, signal, previous.mime !== 'application/pdf');
    const check = (current: ReturnType<typeof stored>) => {
      if (current?.path !== relative || currentStamp(path) !== stamp) fail(412, 'The attachment has changed.');
      return stamp;
    };
    if (md5 !== previous.md5) {
      transaction(db, () => {
        check(stored(db, key));
        setWebFileHash(db, key, relative, md5);
      });
    }
    return check;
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
    const file = await inspectPdf(path, signal, true);
    if (file.bytes === upload.bytes && file.md5 === upload.md5) return file.stamp;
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
function metadata(db: DatabaseSync, id: string, file: { filename: string; md5: string; mtime: number }) {
  const now = new Date().toISOString();
  const patch = { filename: file.filename, contentType: 'application/pdf', md5: file.md5,
    mtime: file.mtime, dateModified: now };
  const row = db.prepare('SELECT data FROM items WHERE id=?').get(id);
  if (row) writeItemRecord(db, id, { ...JSON.parse(String(row.data)), ...patch }, now, false);
  const overlay = db.prepare('SELECT data FROM web_file_data WHERE key=?').get(id);
  if (overlay || !row) {
    const data = { ...JSON.parse(String(overlay?.data || '{}')), ...patch };
    db.prepare('INSERT INTO library_file_metadata_write VALUES(?,?)').run(id, JSON.stringify(data));
  }
}
function finish(
  db: DatabaseSync, dataDir: string, key: string, upload: Upload,
  parent: string, existing: ReturnType<typeof stored>, incomingStamp?: string, verifiedStamp?: string,
) {
  if ((existing?.path ?? null) !== upload.previous || (existing?.md5 ?? null) !== upload.previous_md5) {
    fail(412, 'The attachment changed during upload.');
  }
  if (upload.phase !== 'ready') fail(409, 'Upload the file contents first.');
  if (!incomingStamp || currentStamp(pathFor(dataDir, upload.path)) !== incomingStamp) {
    // Preserve unexpected bytes. The next transfer supplies a fresh private path.
    db.prepare("UPDATE web_uploads SET phase='pending',path=? WHERE token=?").run('files/' + randomUUID() + '.pdf', upload.token);
    return reply(db, 409, { error: 'Staged PDF changed. Upload its contents again.' });
  }
  // Byte replacement preserves the existing attachment owner, including older file-only rows.
  // New payloads can belong to a note that still lives in its parent's legacy JSON.
  const owner = existing ? String(existing.item_id) : parent;
  if (!ensureAttachmentOwner(db, owner)) fail(409, 'Attachment parent was removed.');
  db.prepare("INSERT INTO library_file_write VALUES(?,?,?,'application/pdf',?,?)")
    .run(key, owner, upload.filename, upload.path, Number(!existing));
  if (existing) {
    queueFileRemoval(db, dataDir, String(existing.path), verifiedStamp);
    // The naming worker may place the new bytes back at the original year/name.
    // A Desktop checksum receipt for the replaced primary must not authenticate the new file.
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_directory_files'").get()) {
      db.prepare('DELETE FROM zotero_directory_files WHERE id=?').run(key);
    }
  }
  setWebFileHash(db, key, upload.path, upload.md5);
  metadata(db, key, upload);
  const version = objectVersion(db, 'items', key);
  db.prepare("UPDATE web_uploads SET phase='committed',version=? WHERE token=?").run(version, upload.token);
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
  const key = match[1], body = await req.text();
  if (Buffer.byteLength(body) > 8192) fail(413, 'Upload form is too large.');
  const form = new URLSearchParams(body);
  const uploadKey = form.get('upload');
  const matchHash = req.headers.has('if-match');
  const pending = uploadKey === null ? undefined : claim(db, key, uploadKey);
  const incomingStamp = pending?.phase === 'ready' ? await stagedRevision(dataDir, pending, req.signal) : undefined;
  const needsHash = matchHash || (req.headers.get('if-none-match') === '*' && stored(db, key)?.md5 === null);
  const checkFile = needsHash && pending?.phase !== 'committed'
    ? await verifyReplacement(db, dataDir, key, req.signal)
    : undefined;
  const result = transaction(db, () => {
    cleanup(db, dataDir);
    const upload = uploadKey === null ? undefined : claim(db, key, uploadKey);
    if (upload?.phase === 'committed') return reply(db, 204, undefined, upload.version!);
    if (upload && pending?.path !== upload.path) fail(409, 'The staged PDF changed. Retry registration.');
    const item = target(db, key);
    const existing = stored(db, key);
    if (matchHash && !checkFile) fail(412, 'The attachment has changed.');
    const stamp = checkFile?.(existing);
    precondition(req, existing);
    if (upload) return finish(db, dataDir, key, upload, item.parentItem || key, existing, incomingStamp, stamp);
    const filename = form.get('filename') || '', md5 = (form.get('md5') || '').toLowerCase();
    const bytes = Number(form.get('filesize')), mtime = Number(form.get('mtime'));
    if (form.has('zipMD5') || form.has('zipFilename')) fail(415, 'ZIP uploads are unsupported.');
    if (
      !filename.trim() || /[\x00-\x1f/\\]/.test(filename) || Buffer.byteLength(filename) > 255 ||
      !/^[a-f0-9]{32}$/.test(md5) ||
      !form.has('mtime') || !Number.isSafeInteger(mtime) || mtime < 0 || !Number.isSafeInteger(bytes) ||
      bytes <= 0
    ) fail(400, 'Invalid file metadata.');
    if (bytes > maxBytes) fail(413, 'PDF exceeds the 128 MiB limit.');
    if (existing?.md5 === md5) {
      if (statSync(existingManagedFile(dataDir, String(existing.path))).size !== bytes) {
        fail(400, 'Registered byte count differs from the existing file.');
      }
      // A duplicate registration may use the historical filename. Keep the already
      // published path; a distinct, explicit rename should use the requested basename.
      if (filename !== existing.original && filename !== existing.name) {
        db.prepare('UPDATE pdf_naming_originals SET name=? WHERE id=?').run(filename, key);
        db.prepare(`INSERT INTO pdf_naming_queue(id,enabled) VALUES(?,0)
          ON CONFLICT(id) DO UPDATE SET enabled=0,existing=0`).run(key);
      }
      metadata(db, key, { filename: String(existing.name), md5, mtime });
      return reply(db, 200, { exists: 1 });
    }
    const previous = existing?.path ?? null;
    const same = db.prepare(
      "SELECT token FROM web_uploads WHERE item=? AND filename=? AND md5=? AND bytes=? AND mtime=? AND previous IS ? AND previous_md5 IS ? AND phase!='committed' LIMIT 1",
    ).get(key, filename, md5, bytes, mtime, previous, existing?.md5 ?? null);
    const token = same ? String(same.token) : randomBytes(32).toString('hex');
    if (!same) {
      const count = Number(
        db.prepare("SELECT count(*) n FROM web_uploads WHERE phase!='committed'").get()!.n,
      );
      if (count >= 64) fail(429, 'Too many pending uploads.');
      db.prepare(`INSERT INTO web_uploads(token,item,filename,md5,bytes,mtime,path,previous,previous_md5,phase,expires)
        VALUES(?,?,?,?,?,?,?,?,?,'pending',unixepoch()+3600)`).run(
        token,
        key,
        filename,
        md5,
        bytes,
        mtime,
        'files/' + randomUUID() + '.pdf',
        previous,
        existing?.md5 ?? null,
      );
    }
    const path = '/zapi' + apiPrefix(localLibrary(db)) + '/items/' + key + '/file/content/' + token;
    const url = req.headers.has('origin') ? path : new URL(path, req.url).href;
    return reply(db, 200, { url, contentType: 'application/pdf', prefix: '', suffix: '', uploadKey: token });
  });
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
  const task = claim(db, key, token);
  if (task.phase === 'committed') fail(409, 'Upload is already registered.');
  const length = req.headers['content-length'];
  if (length !== undefined && Number(length) !== task.bytes) fail(400, 'Incorrect upload length.');
  if (active.has(token)) fail(409, 'Upload already in progress.');
  const verified = task.phase === 'ready';
  const temp = 'files/' + randomUUID() + '.pdf';
  let identity: string | null = null, published = false;
  const tempPath = pathFor(dataDir, temp);
  if (!verified) db.prepare('INSERT INTO web_upload_parts(path,expires) VALUES(?,unixepoch()+3600)').run(temp);
  active.set(token, temp);
  let handle;
  try {
    if (!verified) {
      handle = await open(tempPath, 'wx', 0o600);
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
    if (seen !== task.bytes || hash.digest('hex') !== task.md5 || header.toString('ascii') !== '%PDF-') {
      fail(400, 'Uploaded PDF does not match the registration.');
    }
    if (handle) {
      await handle.sync();
      syncDirectory(join(dataDir, 'files'));
      const revision = fileStamp(await handle.stat({bigint:true}));
      await handle.close();
      handle = undefined;
      published = transaction(db, () => {
        const current = claim(db, key, token);
        if (current.phase !== 'pending') return false;
        if (currentStamp(tempPath) !== revision) fail(409, 'Staged PDF changed. Retry the upload.');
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
      discardPart(tempPath, identity);
      db.prepare('DELETE FROM web_upload_parts WHERE path=?').run(temp);
    }
  }
}
