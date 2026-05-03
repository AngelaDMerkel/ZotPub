import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, linkSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { open } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { existingManagedFile } from './managed-files.ts';
import { RequestError, transaction } from './library.ts';
import { objectVersion, webVersion } from './web-versions.ts';

const maxBytes = 128 * 1024 * 1024;
const configured = new WeakSet<DatabaseSync>();
const active = new Set<string>();
type Upload = {
  token: string;
  item: string;
  filename: string;
  md5: string;
  bytes: number;
  mtime: number;
  path: string;
  previous: string | null;
  phase: string;
  expires: number;
  version: number | null;
};
export const uploadContentPath =
  /^\/zapi\/users\/1\/items\/([A-Za-z0-9_-]{1,128})\/file\/content\/([a-f0-9]{64})$/;
const fileRoute = /^\/users\/1\/items\/([A-Za-z0-9_-]{1,128})\/file$/;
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
function initialize(db: DatabaseSync) {
  if (configured.has(db)) return;
  db.exec(
    `CREATE TABLE IF NOT EXISTS web_uploads(token TEXT PRIMARY KEY,item TEXT NOT NULL, filename TEXT NOT NULL,
    md5 TEXT NOT NULL, bytes INTEGER NOT NULL, mtime INTEGER NOT NULL, path TEXT NOT NULL UNIQUE, previous TEXT,
    phase TEXT NOT NULL, expires INTEGER NOT NULL, version INTEGER);
    CREATE TABLE IF NOT EXISTS web_upload_parts(path TEXT PRIMARY KEY,expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS web_uploads_expiry ON web_uploads(expires);
    CREATE TABLE IF NOT EXISTS web_file_hashes(item TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
      path TEXT NOT NULL, md5 TEXT NOT NULL);`,
  );
  configured.add(db);
}
function cleanup(db: DatabaseSync, dataDir: string) {
  for (const row of db.prepare('SELECT path FROM web_upload_parts WHERE expires<unixepoch()').all()) {
    discard(pathFor(dataDir, String(row.path)));
    db.prepare('DELETE FROM web_upload_parts WHERE path=?').run(row.path);
  }
  for (const row of db.prepare('SELECT token,path,phase FROM web_uploads WHERE expires<unixepoch()').all()) {
    if (active.has(String(row.token))) continue;
    if (row.phase !== 'committed' && !db.prepare('SELECT 1 FROM attachments WHERE path=?').get(row.path)) {
      discard(pathFor(dataDir, String(row.path)));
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
  const row = db.prepare('SELECT data FROM items WHERE id=?').get(key);
  if (!row) fail(404, 'Attachment item not found.');
  const data = JSON.parse(String(row.data));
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
    `SELECT a.path,a.name,h.md5,o.name AS original FROM attachments a
     LEFT JOIN web_file_hashes h ON h.item=a.id AND h.path=a.path
     LEFT JOIN pdf_naming_originals o ON o.id=a.id WHERE a.id=?`,
  ).get(id);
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
  db.prepare(
    `UPDATE items SET data=json_set(data,'$.filename',?,'$.contentType','application/pdf','$.md5',?,'$.mtime',?,'$.dateModified',?), updated=?,version=version+1 WHERE id=?`,
  ).run(file.filename, file.md5, file.mtime, now, now, id);
}
function finish(db: DatabaseSync, dataDir: string, key: string, token: string, req: Request) {
  const upload = claim(db, key, token);
  if (upload.phase === 'committed') return reply(db, 204, undefined, upload.version!);
  const item = target(db, key);
  const existing = stored(db, key);
  precondition(req, existing);
  if ((existing?.path ?? null) !== upload.previous) fail(412, 'The attachment changed during upload.');
  if (upload.phase !== 'ready' || !existsSync(pathFor(dataDir, upload.path))) {
    fail(409, 'Upload the file contents first.');
  }
  const parent = item.parentItem || key;
  if (!db.prepare('SELECT 1 FROM items WHERE id=?').get(parent)) fail(409, 'Attachment parent was removed.');
  db.prepare(`INSERT INTO attachments(id,item_id,name,mime,path) VALUES(?,?,?,'application/pdf',?)
   ON CONFLICT(id) DO UPDATE SET name=excluded.name,mime=excluded.mime,path=excluded.path,item_id=excluded.item_id`)
    .run(key, parent, upload.filename, upload.path);
  if (existing) db.prepare('INSERT OR IGNORE INTO web_pending_unlinks VALUES(?)').run(existing.path);
  db.prepare(
    'INSERT INTO web_file_hashes VALUES(?,?,?) ON CONFLICT(item) DO UPDATE SET path=excluded.path,md5=excluded.md5',
  ).run(key, upload.path, upload.md5);
  metadata(db, key, upload);
  const version = objectVersion(db, 'items', key);
  db.prepare("UPDATE web_uploads SET phase='committed',version=? WHERE token=?").run(version, token);
  return reply(db, 204, undefined, version);
}

/** Authenticated registration and finalization. The gateway bounds this URL-encoded body to 8 KiB. */
export async function webUpload(
  req: Request,
  db: DatabaseSync,
  dataDir: string,
  afterWrite?: () => Promise<void>,
) {
  const match = fileRoute.exec(new URL(req.url).pathname);
  if (!match || req.method !== 'POST') return;
  if (!req.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) {
    fail(415, 'Send an upload form.');
  }
  initialize(db);
  const key = match[1], body = await req.text();
  if (Buffer.byteLength(body) > 8192) fail(413, 'Upload form is too large.');
  const form = new URLSearchParams(body);
  const result = transaction(db, () => {
    cleanup(db, dataDir);
    if (form.has('upload')) return finish(db, dataDir, key, form.get('upload')!, req);
    target(db, key);
    const existing = stored(db, key);
    precondition(req, existing);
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
      "SELECT token FROM web_uploads WHERE item=? AND filename=? AND md5=? AND bytes=? AND mtime=? AND previous IS ? AND phase!='committed' LIMIT 1",
    ).get(key, filename, md5, bytes, mtime, previous);
    const token = same ? String(same.token) : randomBytes(32).toString('hex');
    if (!same) {
      const count = Number(
        db.prepare("SELECT count(*) n FROM web_uploads WHERE phase!='committed'").get()!.n,
      );
      if (count >= 64) fail(429, 'Too many pending uploads.');
      db.prepare("INSERT INTO web_uploads VALUES(?,?,?,?,?,?,?,?,'pending',unixepoch()+3600,NULL)").run(
        token,
        key,
        filename,
        md5,
        bytes,
        mtime,
        'files/' + randomUUID() + '.pdf',
        previous,
      );
    }
    const path = '/zapi/users/1/items/' + key + '/file/content/' + token;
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
  const path = pathFor(dataDir, task.path);
  const verified = task.phase === 'ready';
  const temp = 'files/' + randomUUID() + '.part';
  const tempPath = pathFor(dataDir, temp);
  if (!verified) db.prepare('INSERT INTO web_upload_parts VALUES(?,unixepoch()+3600)').run(temp);
  active.add(token);
  let handle;
  try {
    if (!verified) handle = await open(tempPath, 'wx', 0o600);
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
      await handle.close();
      handle = undefined;
      transaction(db, () => {
        const current = claim(db, key, token);
        if (current.phase !== 'pending') return;
        // Atomic across concurrent uploaders and a restart between linking and recording 'ready'.
        try {
          linkSync(tempPath, path);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        }
        db.prepare("UPDATE web_uploads SET phase='ready' WHERE token=?").run(token);
      });
    }
    return reply(db, 201);
  } finally {
    active.delete(token);
    await handle?.close();
    if (!verified) {
      discard(tempPath);
      db.prepare('DELETE FROM web_upload_parts WHERE path=?').run(temp);
    }
  }
}
