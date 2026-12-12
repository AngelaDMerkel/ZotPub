import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, createReadStream, fstatSync, openSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { archivedMemberReader } from './archived-member.ts';
import { RequestError } from './library.ts';
import type { LibraryRuntime } from './library-runtime.ts';
import { filePrefix, localLibrary } from './library-scope.ts';
import { currentStamp, existingManagedFile, fileStamp } from './managed-files.ts';
import { bundlePayload, pdfBundle } from './pdf-bundle.ts';
import { currentIndex } from './web-read.ts';

const snapshotResources: Record<string, string> = {
  '.css': 'text/css', '.png': 'image/png', '.gif': 'image/gif', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
};
const raster = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);
const secret = randomBytes(32);
const sign = (path: string, expires: string, md5: string) => createHmac('sha256', secret)
  .update(JSON.stringify([path, expires, md5])).digest('hex');

/** Native storage clients follow the redirect without their API credentials. */
export function downloadGrant(url: URL) {
  const until = url.searchParams.get('expires') || '', md5 = url.searchParams.get('md5') || '';
  const token = url.searchParams.get('grant') || '';
  if (!/^[0-9a-f]{64}$/.test(token) || !/^[0-9a-f]{32}$/.test(md5) || !/^\d+$/.test(until) || Number(until) <= Date.now()) return;
  return timingSafeEqual(Buffer.from(token), Buffer.from(sign(url.pathname, until, md5))) ? md5 : undefined;
}

const readOnly = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export function openPrimary({db, dataDir}: Pick<LibraryRuntime,'db'|'dataDir'>, key: string) {
  // A naming worker may move a file between the catalog lookup and open().
  for (let attempt = 0; attempt < 2; attempt++) {
    const index = currentIndex(db), stored = index.files.get(key), item = index.items.get(key);
    if (!stored || !item) throw new RequestError(404, 'Attachment not found.');
    try {
      const path = existingManagedFile(dataDir, stored.path), fd = openSync(path, readOnly);
      if (currentIndex(db).files.get(key)?.path === stored.path) return {stored, item, path, fd};
      closeSync(fd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || currentIndex(db).files.get(key)?.path === stored.path) throw error;
    }
  }
  throw new RequestError(409, 'Attachment moved. Retry the download.');
}

export function attachmentDownloads() {
  const reader = archivedMemberReader();
  const checksums = new Map<string, string>();
  async function checksum(fd: number, signal: AbortSignal) {
    const stamp = fileStamp(fstatSync(fd, {bigint: true}));
    const cached = checksums.get(stamp);
    if (cached) return cached;
    const hash = createHash('md5');
    for await (const chunk of createReadStream('', {fd, start: 0, autoClose: false, signal})) hash.update(chunk);
    if (stamp !== fileStamp(fstatSync(fd, {bigint: true}))) throw new RequestError(409, 'Attachment changed during download.');
    const md5 = hash.digest('hex');
    if (checksums.size >= 128) checksums.delete(checksums.keys().next().value!);
    checksums.set(stamp, md5);
    return md5;
  }

  async function serve(req: IncomingMessage, res: ServerResponse, library: LibraryRuntime, id: string,
    options: { archive?: boolean; member?: string; redirect?: URL; expectedMD5?: string } = {}) {
    const {db, dataDir} = library;
    const { member, redirect, expectedMD5 } = options;
    const transfer = options.archive || redirect;
    const controller = new AbortController(), abort = () => controller.abort();
    res.once('close', abort);
    let fd: number | undefined;
    try {
      const {stored, item, path, fd: opened} = openPrimary(library, id);
      fd = opened;
      const bundle = (transfer || member) ? pdfBundle(db, id, dataDir) : undefined;
      const compressed = !!(stored.archiveMember || bundle);
      let name = String(item.data.filename || stored.name), mime = String(item.data.contentType || stored.mime);
      let resource = false;
      const primary = stored.archiveMember || bundle?.primary_path;
      if (member !== undefined && (mime !== 'text/html' || !primary || !member ||
        member.split('/').some(s => !s || s === '.' || s === '..' || /[\\\x00-\x1f]/.test(s)))) {
        throw new RequestError(404, 'Snapshot resource not found.');
      }
      const disk = fstatSync(fd, {bigint: true});
      let md5: string | undefined, primaryMD5: string | undefined;
      if (transfer && bundle) {
        const prepared = await bundlePayload(dataDir, path, bundle, controller.signal, name);
        try {
          prepared.verify();
          if (currentStamp(path) !== fileStamp(disk) || currentIndex(db).files.get(id)?.path !== stored.path ||
            !isDeepStrictEqual(pdfBundle(db, id, dataDir), bundle)) throw new RequestError(409, 'Attachment changed. Retry the download.');
          const archive = openSync(prepared.path, constants.O_RDONLY | constants.O_NOFOLLOW);
          closeSync(fd);
          fd = archive;
          md5 = prepared.md5;
          primaryMD5 = prepared.primaryMd5;
        } finally { await prepared.close(); }
      } else if (!transfer && stored.archiveMember) {
        const entry = await reader.open(fd, member || stored.archiveMember);
        closeSync(fd);
        fd = entry;
      } else if (member && member !== primary) {
        const companion = bundle?.kind === 'working' && bundle.members.find(m => m.member === member);
        if (!companion) throw new RequestError(404, 'Snapshot resource not found.');
        const entry = openSync(existingManagedFile(dataDir, companion.path), readOnly);
        closeSync(fd);
        fd = entry;
      }
      if (transfer && compressed) {
        mime = 'application/zip';
        name += '.zip';
      } else if (member && member !== primary) {
        name = basename(member);
        mime = snapshotResources[extname(name).toLowerCase()] || 'application/octet-stream';
        resource = mime !== 'application/octet-stream';
      }

      const size = fstatSync(fd).size;
      if (redirect || expectedMD5) {
        md5 ??= await checksum(fd, controller.signal);
        if (expectedMD5 && expectedMD5 !== md5) throw new RequestError(412, 'The requested file revision has changed.');
        if (redirect) {
          const target = new URL(filePrefix(localLibrary(db)) + encodeURIComponent(id) + (compressed ? '/archive' : ''), redirect);
          const until = String(Date.now() + 60_000);
          target.searchParams.set('expires', until);
          target.searchParams.set('md5', md5);
          target.searchParams.set('grant', sign(target.pathname, until, md5));
          const useMetadataTime = Number.isSafeInteger(item.data.mtime) && item.data.mtime >= 0 &&
            (stored.archiveMember || item.data.md5 === (primaryMD5 || md5));
          res.writeHead(302, {
            Location: target.href, 'Zotero-API-Version': '3', 'Last-Modified-Version': String(item.version),
            'Zotero-File-Modification-Time': String(useMetadataTime ? item.data.mtime : disk.mtimeMs),
            'Zotero-File-Compressed': compressed ? 'Yes' : 'No', 'Zotero-File-Size': size, 'Zotero-File-MD5': md5,
          });
          res.end();
          return;
        }
        res.setHeader('ETag', '"' + md5 + '"');
      }
      const inline = !expectedMD5 && (resource || raster.has(mime) || mime === 'application/pdf');
      if (mime !== 'application/pdf' || !inline) res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
      res.setHeader('Content-Type', inline ? mime : 'application/octet-stream');
      res.setHeader('Content-Disposition', (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(name).replace(/'/g, '%27'));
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
          res.writeHead(416);
          res.end();
          return;
        }
        res.statusCode = 206;
        res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
      }
      res.setHeader('Content-Length', Math.max(0, end - start + 1));
      if (req.method === 'HEAD' || size === 0) { res.end(); return; }
      const stream = createReadStream('', {fd, start, end, autoClose: true});
      fd = undefined;
      await pipeline(stream, res);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new RequestError(404, 'Attachment file is missing. File sync can restore a verified online copy. If none is available, restore the file from your NAS backup.');
      throw err;
    } finally {
      if (fd !== undefined) closeSync(fd);
      res.off('close', abort);
    }
  }
  return {serve, close: reader.close};
}
