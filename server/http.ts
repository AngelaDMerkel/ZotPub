import { openBoundLibrary } from './bind-library.ts';
import { isDeepStrictEqual } from 'node:util';
import { bundlePayload, migratePdfBundles, pdfBundle } from './pdf-bundle.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, createReadStream, fstatSync, openSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { archivedPdfReader } from './archived-pdf.ts';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import {
  collections,
  createCollection,
  listItems,
  openLibrary,
  readItem,
  RequestError,
  saveItem,
} from './library.ts';
import { connector, connectorHeaders, initializeConnector, serverName } from './connector.ts';
import { citationFileLimit, CitationTranslationError, translateCitationText } from './citation-translation.ts';

import { readBody, readJsonObject } from './http-body.ts';
import { staticAsset, webPolicy } from './http-assets.ts';
import { shell } from './web-shell.ts';
import { createPdfNaming } from './pdf-naming.ts';
import { currentStamp, existingManagedFile, fileStamp, retryFileCleanup } from './managed-files.ts';
import { changeFeed } from './changes.ts';
import { createDesktopExports } from './desktop-export.ts';
import { createDirectoryImports } from './directory-import.ts';
import { webRead } from './web-read.ts';
import { webVersion } from './web-versions.ts';
import { webWrite } from './web-write.ts';
import { syncConfig } from './zotero-client.ts';
import { createZoteroSync } from './zotero-sync.ts';
import { attachmentSync, recoverSyncParts } from './zotero-files.ts';
import { automaticMerges } from './automatic-merge.ts';
import { previewDuplicates } from './strict-duplicates.ts';
import { mergeItems } from './item-merge.ts';
import { uploadContentPath, webUpload, webUploadContent } from './web-upload.ts';

const dataDir = resolve(process.env.APP_DATA || './data');
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const token = process.env.LIBRARY_TOKEN ||
  (process.env.TOKEN_FILE && readFileSync(process.env.TOKEN_FILE, 'utf8').trim());
if (!token || token.length < 32) {
  throw new Error('Configure a randomly generated LIBRARY_TOKEN or TOKEN_FILE of at least 32 characters.');
}
const username = process.env.LIBRARY_USERNAME || 'library';
if (username.includes(':')) throw new Error('LIBRARY_USERNAME cannot contain a colon.');
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest();
const tokenDigest = digest(token);
const browserLoginDigest = digest(username + ':' + (process.env.LIBRARY_PASSWORD || token));
const db = process.argv.includes('--require-library-directory') ? openBoundLibrary(dataDir) : openLibrary(dataDir);
initializeConnector(db);
const configuredOrigin = process.env.APP_ORIGIN ? new URL(process.env.APP_ORIGIN).origin : undefined;
const events = changeFeed(db);
retryFileCleanup(db, dataDir);
let stopping = false;
let recoveryTimer: NodeJS.Timeout | undefined;
let recoveryActive: Promise<void> | undefined;
async function recoverInterruptedTransfers() {
  try {
    if (await recoverSyncParts(db, dataDir)) return;
  } catch (error) {
    console.warn('Staged transfer recovery pending:', (error as Error).message.slice(0, 400));
  }
  if (!stopping) {
    recoveryTimer = setTimeout(() => { recoveryActive = recoverInterruptedTransfers(); }, 60_000);
    recoveryTimer.unref();
  }
}
await recoverInterruptedTransfers();
const naming = await createPdfNaming(db, dataDir);
// Also recover any interrupted staging or pending unlinks from the previous start.
try { await migratePdfBundles(dataDir); }
catch (error) { console.warn('PDF bundle migration pending:', (error as Error).message.slice(0, 400)); }
retryFileCleanup(db, dataDir);
await naming.flush();
const autoMerge = automaticMerges(db, dataDir, async () => {
  retryFileCleanup(db, dataDir);
  await naming.flush();
});
const zoteroSync = createZoteroSync(db, dataDir, syncConfig(), {
  files: attachmentSync(db, dataDir), afterWrite: async () => { retryFileCleanup(db, dataDir); await naming.flush(); },
});
const dedupSetting = db.prepare("SELECT data FROM web_settings WHERE key='nasDeduplicateImports'");
const directoryImports = createDirectoryImports(dataDir, {
  getRenameSourceFiles: naming.enabled,
  getDeduplicateImports: () => dedupSetting.get()?.data !== 'false',
});
const desktopExports = await createDesktopExports(dataDir);
const maxSize = 128 * 1024 * 1024;

function isAuthorized(value: string | undefined, connectorOnly: boolean) {
  if (value?.startsWith('Bearer ')) return timingSafeEqual(digest(value.slice(7)), tokenDigest);
  if (!connectorOnly && value?.startsWith('Basic ')) {
    const login = Buffer.from(value.slice(6), 'base64');
    return timingSafeEqual(digest(login), browserLoginDigest);
  }
  return false;
}
async function toWebRequest(req: IncomingMessage, url: URL, limit: number, signal?: AbortSignal) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(key, value);
  }
  const method = req.method || 'GET';
  const body = method === 'GET' || method === 'HEAD' ? undefined : new Uint8Array(await readBody(req, limit));
  return new Request(url, { method, headers, body, signal });
}
async function sendWebResponse(res: ServerResponse, response: Response, method: string) {
  for (const [key, value] of response.headers) res.setHeader(key, value);
  res.writeHead(response.status);
  res.end(method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()));
}
function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}
async function translateCitationFile(req: IncomingMessage, res: ServerResponse) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'text/plain') {
    throw new RequestError(415, 'Send the citation file as plain text.');
  }
  const client = new AbortController();
  res.once('close', () => client.abort());
  const body = await readBody(req, citationFileLimit);
  try {
    const records = await translateCitationText(new TextDecoder().decode(body), client.signal);
    return json(res, 200, records);
  } catch (error) {
    if (!(error instanceof CitationTranslationError)) throw error;
    // The native Web Library recognizes an empty array and this exact plain-text error.
    if (error.code === 'NO_CITATIONS_FOUND') return json(res, 200, []);
    if (error.code === 'UNRECOGNIZED_CITATION_FILE') {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('No suitable translators found');
      return;
    }
    throw new RequestError(error.code === 'OBJECT_REQUIRED' ? 502 : error.status, error.code);
  }
}
const pdfReader = archivedPdfReader();
function openAttachment(id: string) {
  const hasArchives = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_zip_formats'").get();
  const lookup = db.prepare(`SELECT a.name,a.mime,a.path, ${hasArchives ? 'z.primaryPath' : 'NULL'} AS pdfMember
    FROM attachments a
    ${hasArchives ? `LEFT JOIN zotero_zip_formats z ON z.id=a.id AND z.contentType='application/pdf'
      AND a.mime='application/zip'` : ''} WHERE a.id=?`);
  for (let attempt = 0; attempt < 2; attempt++) {
    const row = lookup.get(id);
    if (!row) throw new RequestError(404, 'Attachment not found.');
    try {
      const path = existingManagedFile(dataDir, String(row.path));
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      if (lookup.get(id)?.path === row.path) return { fd, row, path };
      closeSync(fd);
      if (attempt === 1) throw new RequestError(409, 'Attachment moved. Retry the download.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // The naming worker can publish a new DB path between lookup and open.
      if (attempt > 0 || lookup.get(id)?.path === row.path) {
        throw new RequestError(404, 'Attachment file is missing.');
      }
    }
  }
  throw new RequestError(404, 'Attachment file is missing.');
}
async function attachment(req: IncomingMessage, res: ServerResponse, id: string, archive: boolean) {
  const { fd: stored, row, path } = openAttachment(id);
  let fd = stored;
  const bundle = archive ? pdfBundle(db, id, dataDir) : undefined;
  if (bundle) {
    // The reader uses the managed plain PDF. An explicit archive download also
    // includes the companions, even after a browser or filesystem PDF edit.
    const original = fileStamp(fstatSync(stored, { bigint: true }));
    closeSync(stored);
    const client = new AbortController();
    const abort = () => client.abort();
    res.once('close', abort);
    try {
      const prepared = await bundlePayload(dataDir, path, bundle, client.signal, String(row.name));
      try {
        prepared.verify();
        const owner = db.prepare('SELECT path FROM attachments WHERE id=?').get(id);
        const current = pdfBundle(db, id, dataDir);
        if (currentStamp(path) !== original || owner?.path !== row.path || !isDeepStrictEqual(current, bundle)) {
          throw new RequestError(409, 'Attachment changed. Retry the download.');
        }
        fd = openSync(prepared.path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try { prepared.verify(); } catch (error) { closeSync(fd); throw error; }
      } finally {
        await prepared.close();
      }
    } finally {
      res.off('close', abort);
    }
    row.mime = 'application/zip';
    row.name += '.zip';
  } else if (row.pdfMember && !archive) {
    try {
      fd = await pdfReader.open(stored, String(row.pdfMember));
    } finally {
      closeSync(stored);
    }
    row.mime = 'application/pdf';
    row.name = basename(String(row.pdfMember));
  }
  if (res.destroyed) {
    closeSync(fd);
    return;
  }
  const size = fstatSync(fd).size;
  // The native note editor displays imported raster images from this endpoint.
  const mime = String(row.mime);
  const raster = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp'].includes(
    mime,
  );
  const inline = raster || mime === 'application/pdf';
  if (raster) res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.setHeader('Content-Type', inline ? mime : 'application/octet-stream');
  const filename = encodeURIComponent(String(row.name)).replace(/'/g, '%27');
  res.setHeader('Content-Disposition', (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + filename);
  res.setHeader('Accept-Ranges', 'bytes');
  let start = 0, end = size - 1;
  if (req.headers.range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (match && (match[1] || match[2])) {
      if (match[1]) {
        start = Number(match[1]);
        if (match[2]) end = Math.min(end, Number(match[2]));
      } else start = Math.max(0, size - Number(match[2]));
    } else start = size;
    if (start > end || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      res.setHeader('Content-Range', 'bytes */' + size);
      closeSync(fd);
      res.writeHead(416);
      res.end();
      return;
    }
    res.statusCode = 206;
    res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
  }
  res.setHeader('Content-Length', Math.max(0, end - start + 1));
  if (req.method === 'HEAD' || size === 0) {
    closeSync(fd);
    res.end();
    return;
  }
  return pipeline(createReadStream(path, { fd, start, end, autoClose: true }), res);
}
const server = createServer(async (req, res) => {
  res.setHeader('Server', serverName);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', webPolicy());
  try {
    const url = new URL(req.url || '/', 'http://library.internal');
    const path = url.pathname, method = req.method || 'GET', isConnector = path.startsWith('/connector/');
    if (path === '/health' && method === 'GET') {
      db.prepare('SELECT 1').get();
      return json(res, 200, { status: 'ok' });
    }
    if (isConnector) {
      for (const [name, value] of Object.entries(connectorHeaders)) res.setHeader(name, value);
    }
    // A stock Zotero client sends only the item-scoped upload capability with its file bytes.
    const contentMatch = method === 'POST' && uploadContentPath.exec(path);
    const suppliedOrigin = req.headers.origin;
    const matchesOrigin = configuredOrigin
      ? suppliedOrigin === configuredOrigin
      : ['http://' + req.headers.host, 'https://' + req.headers.host].includes(suppliedOrigin || '');
    if (contentMatch) {
      if (suppliedOrigin && !matchesOrigin) {
        throw new RequestError(403, 'Request origin does not match this library.');
      }
      const upload = await webUploadContent(req, db, dataDir, contentMatch[1], contentMatch[2]);
      for (const [name, value] of upload.headers) res.setHeader(name, value);
      res.writeHead(upload.status);
      res.end();
      return;
    }
    if (!isAuthorized(req.headers.authorization, isConnector)) {
      if (!isConnector) res.setHeader('WWW-Authenticate', 'Basic realm="Research library", charset="UTF-8"');
      return json(res, 401, { error: 'Library credentials required.' });
    }
    if (!['GET', 'HEAD'].includes(method) && !req.headers.authorization?.startsWith('Bearer ')) {
      if (!matchesOrigin) {
        throw new RequestError(403, 'Request origin does not match this library.');
      }
    }
    if (path === '/import' && method === 'POST') return await translateCitationFile(req, res);
    if (zoteroSync && path === '/api/zotero-sync') {
      if (method === 'PUT') {
        const body = await readJsonObject(req, 4096);
        if (typeof body.enabled !== 'boolean') throw new RequestError(400, 'Expected a boolean sync setting.');
        zoteroSync.enable(body.enabled);
      } else if (method === 'POST') {
        const body=req.headers['content-type']?.startsWith('application/json')?await readJsonObject(req,4096):{};
        if(body.reviewToken!==undefined&&typeof body.reviewToken!=='string')throw new RequestError(400,'Invalid review token.');
        zoteroSync.run(body.reviewToken as string|undefined);
      }
      else if (method !== 'GET') throw new RequestError(405, 'Use GET, PUT or POST.');
      return json(res, 200, zoteroSync.status);
    }
    if (path === '/api/desktop-exports' || path.startsWith('/api/desktop-exports/')) {
      await desktopExports.handle(req, res, path);
      return;
    }
    if (path === '/api/settings/rename-source-files') {
      if (method === 'GET') return json(res, 200, { enabled: naming.enabled() });
      if (method !== 'PUT') throw new RequestError(405, 'Use GET or PUT.');
      const setting = await readJsonObject(req, 4096);
      if (Object.keys(setting).length !== 1 || typeof setting.enabled !== 'boolean') {
        throw new RequestError(400, 'Expected a boolean enabled setting.');
      }
      return json(res, 200, await naming.set(setting.enabled));
    }
    if (path.startsWith('/api/directory-imports') && await directoryImports.handle(req, res, path)) return;
    if (isConnector) {
      const limit = path === '/connector/import' ? citationFileLimit : maxSize;
      const client = new AbortController();
      res.once('close', () => client.abort());
      const result = await connector(await toWebRequest(req, url, limit, client.signal), db, dataDir);
      if (
        result.ok && method === 'POST' &&
        (path === '/connector/saveAttachment' || path === '/connector/saveStandaloneAttachment' || path === '/connector/saveSingleFile')
      ) await naming.flush();
      return await sendWebResponse(res, result, method);
    }
    const origin = new URL(configuredOrigin || 'http://' + (req.headers.host || 'localhost'));
    if (path.startsWith('/zapi/')) {
      const normalized = new URL(path.slice(5) + url.search, origin);
      const limit = /^\/users\/1\/items\/[\w-]+\/file$/.test(normalized.pathname) ? 8192 : 8 * 1024 * 1024;
      const apiReq = await toWebRequest(req, normalized, limit);
      let result;
      if (method === 'GET' || method === 'HEAD') result = await webRead(apiReq, db, dataDir);
      else {
        const registration = await webUpload(apiReq, db, dataDir, async () => {
          retryFileCleanup(db, dataDir);
          await naming.flush();
        });
        result = registration ?? await webWrite(apiReq, db, dataDir);
      }
      if (!result) throw new RequestError(501, 'This Web API operation is unavailable in this release.');
      return await sendWebResponse(res, result, method);
    }
    if (path === '/api/changes' && method === 'GET') {
      events.add(res);
      return;
    }
    if (method === 'GET' || method === 'HEAD') {
      if (await staticAsset(res, method, publicDir, path)) return;
      if (path === '/' || path === '/mylibrary' || path === '/library' || path.startsWith('/library/')) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(method === 'HEAD' ? undefined : shell(origin, Boolean(zoteroSync)));
        return;
      }
    }
    const file = /^\/files\/([^/]+)(\/archive)?$/.exec(path);
    if (file && ['GET', 'HEAD'].includes(method)) {
      await attachment(req, res, file[1], !!file[2]);
      return;
    }
    if (path === '/api/collections' && method === 'GET') return json(res, 200, collections(db));
    if (path === '/api/items' && method === 'GET') return json(res, 200, listItems(db, url.searchParams));
    if (path === '/api/duplicates/preview' && method === 'GET') {
      const client = new AbortController();
      res.once('close', () => client.abort());
      res.setTimeout(0);
      return json(res, 200, await previewDuplicates(db, dataDir, client.signal));
    }
    if (method === 'POST' && (path === '/api/items/merge' || path === '/api/duplicates/apply')) {
      const mode = path === '/api/duplicates/apply' ? 'strict' : 'manual';
      const merged = await mergeItems(db, await readJsonObject(req, 65536), dataDir, mode);
      retryFileCleanup(db, dataDir);
      await naming.flush();
      return json(res, 200, { ...merged, version: webVersion(db) });
    }
    const item = /^\/api\/items\/([^/]+)$/.exec(path);
    if (item && method === 'GET') return json(res, 200, readItem(db, item[1]));
    if (
      (method === 'POST' && ['/api/collections', '/api/items'].includes(path)) || (item && method === 'PATCH')
    ) {
      const input = await readJsonObject(req, 1048576);
      if (path === '/api/collections') return json(res, 201, createCollection(db, input));
      return json(res, item ? 200 : 201, saveItem(db, input, item?.[1]));
    }
    throw new RequestError(404, 'Route not found.');
  } catch (err) {
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return;
    }
    const known = err instanceof RequestError;
    if (!known) console.error('Library request failed', err instanceof Error ? err.name : 'Error');
    json(res, known ? err.status : 500, { error: known ? err.message : 'Library request failed.' });
  }
});
// A large library file can take longer than three minutes over a tailnet link.
server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.timeout = 180_000;
const port = Number(process.env.PORT || 8080);
server.listen(
  port,
  process.env.BIND_HOST || '127.0.0.1',
  () => console.log(serverName + ' ready on port ' + (server.address() as { port: number }).port),
);
function stop() {
  if (stopping) return;
  stopping = true;
  clearTimeout(recoveryTimer);
  desktopExports.close().catch(error => {
    console.error('Desktop export cleanup failed', error);
    process.exitCode = 1;
  });
  directoryImports.close();
  events.close();
  // Allow archive and worker cleanup to drain after the last HTTP connection closes.
  const drained = Promise.all([autoMerge.close(), zoteroSync?.close(), recoveryActive]);
  server.close(() => Promise.all([drained, pdfReader.close()]).then(() => db.close()));
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
