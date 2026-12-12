import { openBoundLibrary } from './bind-library.ts';
import { verifySQLiteStorage } from './sqlite-storage.ts';
import { linkedPDFLimit } from './linked-pdfs.ts';
import { attachmentDownloads, downloadGrant } from './attachment-download.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collections,
  createCollection,
  listItems,
  libraryMount,
  openLibrary,
  readItem,
  RequestError,
  saveItem,
  verifyLibraryMount,
} from './library.ts';
import { connector, connectorHeaders, initializeConnector, serverName } from './connector.ts';
import { citationFileLimit, CitationTranslationError, translateCitationText } from './citation-translation.ts';

import { readBody, readJsonObject } from './http-body.ts';
import { staticAsset, webPolicy } from './http-assets.ts';
import { createParentCitation, previewParentCitation } from './parent-citation.ts';
import { previewPDFCitation, applyPDFCitation } from './pdf-citation.ts';
import { shell } from './web-shell.ts';
import { groupLibraries } from './group-libraries.ts';
import { libraryRuntime } from './library-runtime.ts';
import { retryFileCleanup } from './managed-files.ts';
import { createDirectoryImports } from './directory-import.ts';
import { webRead } from './web-read.ts';
import { webVersion } from './web-versions.ts';
import { webWrite } from './web-write.ts';
import { syncConfig } from './zotero-client.ts';
import { previewDuplicates } from './strict-duplicates.ts';
import { mergeItems, previewMerge } from './item-merge.ts';
import { uploadContentPath, webUpload, webUploadContent } from './web-upload.ts';

const personalDir = resolve(process.env.APP_DATA || './data');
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
function openServerLibrary() {
  if (process.argv.includes('--require-library-directory')) return openBoundLibrary(personalDir);
  mkdirSync(personalDir,{recursive:true});
  verifySQLiteStorage(personalDir);
  return openLibrary(personalDir);
}
const catalog = openServerLibrary();
initializeConnector(catalog);
const configuredOrigin = process.env.APP_ORIGIN ? new URL(process.env.APP_ORIGIN).origin : undefined;
const config = syncConfig(), groups = groupLibraries(catalog,personalDir,config);
const personal = await libraryRuntime(catalog,personalDir,config,{
  onVerifiedGroups:groups.verified, inheritedGroups:groups.inheritedGroups,
});
const dedupSetting = catalog.prepare("SELECT data FROM web_settings WHERE key='nasDeduplicateImports'");
const directoryImports = createDirectoryImports(personalDir, {
  getRenameSourceFiles: personal.naming.enabled,
  getDeduplicateImports: () => dedupSetting.get()?.data !== 'false',
  getVerifiedGroups: groups.verifiedImport,
  libraryMount: libraryMount(catalog),
});
let stopping = false;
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
async function translateWebInput(req: IncomingMessage, res: ServerResponse, operation: 'import' | 'search') {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'text/plain') {
    throw new RequestError(415, operation === 'search' ? 'Send the identifier as plain text.' : 'Send the citation file as plain text.');
  }
  const client = new AbortController();
  res.once('close', () => client.abort());
  const body = await readBody(req, operation === 'search' ? 4096 : citationFileLimit);
  try {
    const records = await translateCitationText(new TextDecoder().decode(body), client.signal, operation);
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
const downloads = attachmentDownloads();
const server = createServer(async (req, res) => {
  res.setHeader('Server', serverName);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', webPolicy());
  try {
    const url = new URL(req.url || '/', 'http://library.internal');
    let path = url.pathname;
    const method = req.method || 'GET', isConnector = path.startsWith('/connector/');
    if (path === '/health' && method === 'GET') {
      verifyLibraryMount(catalog, personalDir);
      catalog.prepare('SELECT 1').get();
      return json(res, 200, { status: 'ok' });
    }
    if (isConnector) {
      for (const [name, value] of Object.entries(connectorHeaders)) res.setHeader(name, value);
    }
    // A stock Zotero client sends only the item-scoped upload capability with its file bytes.
    const groupPath = /^\/(?:zapi\/)?groups\/([1-9][0-9]*)(?=\/|$)/.exec(path);
    const groupID = groupPath && Number(groupPath[1]);
    if ((/^\/(?:zapi\/)?groups(?:\/|$)/.test(path) && !groupPath) || groupID && !Number.isSafeInteger(groupID)) {
      throw new RequestError(404,'Unknown group library.');
    }
    const scopedPath = groupPath && !path.startsWith('/zapi/') ? path.slice(groupPath[0].length) || '/' : path;
    const contentMatch = method === 'POST' && path.startsWith('/zapi/') && (groupPath ? uploadContentPath.exec(path.replace(groupPath[0],'/zapi/users/1')) : uploadContentPath.exec(path));
    const suppliedOrigin = req.headers.origin;
    const matchesOrigin = configuredOrigin
      ? suppliedOrigin === configuredOrigin
      : ['http://' + req.headers.host, 'https://' + req.headers.host].includes(suppliedOrigin || '');
    if (contentMatch) {
      if (suppliedOrigin && !matchesOrigin) {
        throw new RequestError(403, 'Request origin does not match this library.');
      }
      if (groupID && !groups.uploadAuthorized(groupID,contentMatch[1],contentMatch[2])) throw new RequestError(404,'Upload not found.');
      const {db,dataDir} = groupID ? await groups.require(groupID,'filesWrite',res) : personal;
      const upload = await webUploadContent(req, db, dataDir, contentMatch[1], contentMatch[2]);
      for (const [name, value] of upload.headers) res.setHeader(name, value);
      res.writeHead(upload.status);
      res.end();
      return;
    }
    const read = method === 'GET' || method === 'HEAD';
    const fileGrant = read && /^\/files\/[^/]+(?:\/archive)?$/.test(scopedPath) ? downloadGrant(url) : undefined;
    const apiKey = req.headers['zotero-api-key'];
    const keyAuthorized = path.startsWith('/zapi/') && typeof apiKey === 'string' && timingSafeEqual(digest(apiKey), tokenDigest);
    if (!fileGrant && !keyAuthorized && !isAuthorized(req.headers.authorization, isConnector)) {
      if (!isConnector) res.setHeader('WWW-Authenticate', 'Basic realm="Research library", charset="UTF-8"');
      return json(res, 401, { error: 'Library credentials required.' });
    }
    if (!read && !keyAuthorized && !req.headers.authorization?.startsWith('Bearer ')) {
      if (!matchesOrigin) {
        throw new RequestError(403, 'Request origin does not match this library.');
      }
    }
    if (read && (path === '/zapi/users/1/groups' || groupPath && path === groupPath[0] && path.startsWith('/zapi/'))) {
      const entries = await groups.list();
      if (groupID) {
        const group = entries.find(e => e.group.id === groupID);
        if (!group) throw new RequestError(404,'Group library not found.');
        return json(res,200,group.object);
      }
      const start = Number(url.searchParams.get('start') || 0), limit = Number(url.searchParams.get('limit') || 100);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(limit) || start < 0 || limit < 1) throw new RequestError(400,'Invalid group pagination.');
      res.setHeader('Total-Results',entries.length);
      res.setHeader('Last-Modified-Version', Math.max(0,...entries.map(e => e.group.version)));
      return json(res,200,url.searchParams.get('format') === 'versions'
        ? Object.fromEntries(entries.map(e => [e.group.id,e.group.version])) : entries.slice(start,start+Math.min(limit,100)).map(e => e.object));
    }
    if (read && /^\/zapi\/keys(?:\/[^/]+)?\/?$/.test(path)) {
      const entries = await groups.list();
      return json(res,200,{key:'nas',userID:1,username:'library',displayName:'My Library',
        access:{user:{library:true,write:true,notes:true,files:true},groups:Object.fromEntries(entries.map(({group,writable}) =>
          [group.id,{library:true,write:writable,files:group.permissions.filesRead}]))}});
    }
    const exportRequest = scopedPath === '/api/desktop-exports' || scopedPath.startsWith('/api/desktop-exports/');
    const citationPDF = /^\/api\/items\/([\w-]+)\/(pdf-citation|citation)$/.exec(scopedPath);
    const fileRequest = (read && !!citationPDF) || scopedPath.startsWith('/files/') || /\/items\/[^/]+\/file(?:\/|$)/.test(scopedPath);
    const parentPreview = scopedPath === '/api/items/parent-citation/preview';
    const need = scopedPath.startsWith('/api/linked-pdfs/') ? 'filesWrite' : exportRequest || parentPreview ? 'filesRead' : fileRequest ? (read ? 'filesRead' : 'filesWrite') : read ? 'read' : 'write';
    const library = groupID ? await groups.require(groupID,need,res) : personal;
    const {db,dataDir,naming,events,desktopExports,zoteroSync} = library;
    verifyLibraryMount(db, dataDir);
    // Native group pages and group helper APIs share a URL prefix. Only the
    // explicit helper namespace and managed-file paths enter the per-library router.
    if (groupID && !path.startsWith('/zapi/')) {
      if (scopedPath.startsWith('/api/') || scopedPath.startsWith('/files/')) path = scopedPath;
      else if (read) {
        res.setHeader('Content-Type','text/html; charset=utf-8');
        res.end(method === 'HEAD' ? undefined : shell(new URL(configuredOrigin || 'http://' + req.headers.host),!!zoteroSync));
        return;
      } else throw new RequestError(404,'Unknown group operation.');
    }
    if (method === 'POST' && (path === '/import' || path === '/search')) {
      return await translateWebInput(req, res, path === '/search' ? 'search' : 'import');
    }
    const articles = req.headers['x-zotpub-article-pdf'] === '1';
    if (method === 'GET' && path === '/connector/linkedPDFs') {
      const jobs = [...personal.pdfLinks.jobs(), ...(articles ? personal.citations.articleJobs() : [])];
      return json(res,200,jobs.map(job=>({...job,group:0})));
    }
    const linkedPDF = /^\/api\/linked-pdfs\/([A-Za-z0-9_-]{1,128})$/.exec(path);
    if (groupID && method === 'GET' && linkedPDF) {
      const job = library.pdfLinks.selected(linkedPDF[1]) || (articles && library.citations.articleJobs(linkedPDF[1])[0]);
      if (job) return json(res,200,job);
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === 'POST' && linkedPDF) {
      const token = req.headers['if-match'];
      if (typeof token !== 'string' || !/^"[a-f0-9]{64}"$/.test(token)) throw new RequestError(428,'A linked PDF revision is required.');
      const bytes = await readBody(req,linkedPDFLimit);
      if (groupID) await groups.require(groupID,'filesWrite');
      let filename;
      const supplied = req.headers['x-zotpub-filename'];
      if (typeof supplied === 'string') {
        try { filename = decodeURIComponent(supplied); } catch { /* fall back to the link metadata */ }
      }
      const key = articles
        ? await library.citations.acceptArticle(linkedPDF[1],token.slice(1,-1),bytes,filename)
        : library.pdfLinks.replace(linkedPDF[1],token.slice(1,-1),bytes,filename);
      await naming.flush();
      return json(res,201,{key});
    }
    if (zoteroSync && path === '/api/zotero-sync') {
      if (method === 'PUT') {
        const body = await readJsonObject(req, 4096);
        if (typeof body.enabled !== 'boolean') throw new RequestError(400, 'Expected a boolean sync setting.');
        if (groupID) groups.enable(groupID,body.enabled);
        else { zoteroSync.enable(body.enabled); groups.updateOpened(); }
      } else if (method === 'POST') {
        const body=req.headers['content-type']?.startsWith('application/json')?await readJsonObject(req,4096):{};
        if(body.reviewToken!==undefined&&typeof body.reviewToken!=='string')throw new RequestError(400,'Invalid review token.');
        zoteroSync.run(body.reviewToken as string|undefined);
      }
      else if (method !== 'GET') throw new RequestError(405, 'Use GET, PUT or POST.');
      return json(res, 200, groupID ? groups.status(groupID) : zoteroSync.status);
    }
    if (path === '/api/desktop-exports' || path.startsWith('/api/desktop-exports/')) {
      await desktopExports.handle(req, res, groupID ? url.pathname : path);
      return;
    }
    if (method === 'POST' && parentPreview) {
      const body = await readJsonObject(req,1048576);
      if (body.prepared === true) return json(res,200,library.metadataReview.openParents(body.keys));
      const client = new AbortController();
      res.once('close', () => client.abort());
      return json(res,200,await previewParentCitation(library,body.keys,client.signal));
    }
    if (method === 'POST' && path === '/api/items/parent-citation') {
      const body = await readJsonObject(req,65536);
      if (groupID) await groups.require(groupID,'write');
      const result = createParentCitation(library,body);
      await naming.flush();
      return json(res,201,{...result, version:webVersion(db)});
    }
    if (citationPDF) {
      if (method === 'GET') {
        if (citationPDF[2] === 'citation' && url.searchParams.get('prepared') === '1')
          return json(res,200,library.metadataReview.openFields(citationPDF[1],url.searchParams.get('source')));
        const client = new AbortController();
        res.once('close', () => client.abort());
        res.setHeader('Cache-Control','no-store');
        return json(res,200,await previewPDFCitation(library,citationPDF[1],client.signal,citationPDF[2] === 'citation'));
      }
      if (method !== 'POST') throw new RequestError(405,'Use GET or POST.');
      const body = await readJsonObject(req,8192);
      if (groupID) await groups.require(groupID,'write');
      const version = applyPDFCitation(library,citationPDF[1],body.token,body.fields,body.choices,citationPDF[2] === 'citation');
      await naming.flush();
      return json(res,200,{version});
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
    if (!groupID && path.startsWith('/api/directory-imports') && await directoryImports.handle(req, res, path)) return;
    if (isConnector) {
      const limit = path === '/connector/import' ? citationFileLimit : maxSize;
      const client = new AbortController();
      res.once('close', () => client.abort());
      const request = await toWebRequest(req, url, limit, client.signal);
      const before = webVersion(db);
      const result = await connector(request, db, dataDir);
      if (result.ok && method === 'POST' && webVersion(db) !== before) await naming.flush();
      return await sendWebResponse(res, result, method);
    }
    const origin = new URL(configuredOrigin || 'http://' + (req.headers.host || 'localhost'));
    if (path.startsWith('/zapi/')) {
      const normalized = new URL(path.slice(5) + url.search, origin);
      const download = /^\/(?:users\/1|groups\/[0-9]+)\/items\/([\w-]+)\/file\/?$/.exec(normalized.pathname);
      if (read) {
        const items = /^\/(?:users\/1|groups\/\d+)\/items\/([^/]+)(?:\/file(?:\/|$)|\/?$)/.exec(normalized.pathname);
        const single = items && !['top','trash'].includes(items[1]) ? items[1] : undefined;
        if (single || /^\/(?:users\/1|groups\/\d+)\/(?:items|collections|deleted)(?:\/|$)/.test(normalized.pathname)) {
          const immediate = normalized.searchParams.has('since') || normalized.searchParams.get('format') === 'versions'
            || normalized.searchParams.has('itemKey') || req.headers['if-modified-since-version'] !== undefined
            || req.headers['if-none-match'] !== undefined;
          await library.revisions.refresh(single, immediate);
        }
      }
      if (read && download) {
        await downloads.serve(req, res, library, download[1], {redirect: origin});
        return;
      }
      const limit = /^\/(?:users\/1|groups\/[0-9]+)\/items\/[\w-]+\/file$/.test(normalized.pathname) ? 8192 : 8 * 1024 * 1024;
      const client = new AbortController();
      res.once('close', () => client.abort());
      const apiReq = await toWebRequest(req, normalized, limit, client.signal);
      let result;
      if (method === 'GET' || method === 'HEAD') result = await webRead(apiReq, db, dataDir, library.metadataReview);
      else {
        const registration = await webUpload(apiReq, db, dataDir, async () => {
          retryFileCleanup(db, dataDir);
          await naming.flush();
        });
        result = registration ?? await webWrite(apiReq, db, dataDir);
        // Return the write transaction's receipt. The filename worker commits
        // its own revisions, which clients can read starting at that receipt.
        if (!registration && result?.ok) await naming.flush();
      }
      if (!result) throw new RequestError(501, 'This Web API operation is unavailable in this release.');
      return await sendWebResponse(res, result, method);
    }
    if (path === '/api/metadata-review/status' && method === 'GET') {
      return json(res,200,library.metadataReview.status());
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
    const file = /^\/files\/([^/]+)(?:\/(archive)|\/snapshot\/(.+))?$/.exec(path);
    if (file && ['GET', 'HEAD'].includes(method)) {
      let member: string | undefined;
      if (file[3]) {
        try { member = decodeURIComponent(file[3]); } catch { throw new RequestError(400, 'Invalid snapshot member.'); }
      }
      await downloads.serve(req, res, library, file[1], {archive: !!file[2], member, expectedMD5: fileGrant || undefined});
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
    if (method === 'POST' && path === '/api/items/merge/preview') {
      const client = new AbortController();
      res.once('close',()=>client.abort());
      const input = await readJsonObject(req,65536);
      return json(res,200,await previewMerge(db,input,dataDir,client.signal));
    }
    if (method === 'POST' && (path === '/api/items/merge' || path === '/api/duplicates/apply')) {
      const mode = path === '/api/duplicates/apply' ? 'strict' : 'manual';
      const authorize = groupID ? async () => (await groups.require(groupID,'write')).db === db : undefined;
      const merged = await mergeItems(db, await readJsonObject(req, 65536), dataDir, mode,undefined,authorize);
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
      const saved = saveItem(db, input, item?.[1]);
      await naming.flush();
      return json(res, item ? 200 : 201, saved);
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
  directoryImports.close();
  personal.events.close();
  const draining = Promise.all([groups.close(),personal.close()]);
  server.close(() => Promise.all([draining,downloads.close()]).then(() => { groups.closeDatabases(); catalog.close(); }));

}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
