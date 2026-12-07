import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { withStoredCapture } from './connector.ts';
import { key as newKey, RequestError } from './library.ts';
import { retireReplacedAttachment } from './item-merge.ts';
import { itemWrite } from './library-writer.ts';
import { checkMountedImport } from './strict-duplicates.ts';
import { setWebFileHash } from './web-versions.ts';

export const linkedPDFLimit = 128 * 1024 * 1024;
type Link = { key: string; data: string; updated: string; version: number };
export type PDFJob = { key: string; url: string; token: string };
const execute = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/fetch_linked_pdf.py', import.meta.url));
const selection = `SELECT i.id AS key,i.data,i.updated,coalesce(v.version,1) AS version FROM items i
  LEFT JOIN web_versions v ON v.kind='items' AND v.key=i.id
  LEFT JOIN items p ON p.id=i.data->>'$.parentItem'
  WHERE i.data->>'$.itemType'='attachment' AND i.data->>'$.linkMode'='linked_url'
    AND NOT coalesce(i.data->>'$.deleted',0) AND NOT coalesce(p.data->>'$.deleted',0)
    AND (coalesce(i.data->>'$.parentItem','') IN ('',0) OR p.id IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id=i.id)
    AND NOT EXISTS (SELECT 1 FROM linked_pdf_replacements r WHERE r.item=i.id AND r.url=i.data->>'$.url'
      AND r.parent=coalesce(i.data->>'$.parentItem',''))`;

function jobFor(link: Link, library: string): PDFJob | undefined {
  const data = JSON.parse(link.data);
  let url: URL;
  try { url = new URL(data.url); } catch { return; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
  const mime = String(data.contentType || '').split(';')[0].trim().toLowerCase();
  if (!['application/pdf','application/x-pdf'].includes(mime) && !((!mime || mime === 'application/octet-stream') &&
      (/\.pdf$/i.test(String(data.title)) || /\.pdf$|\/pdf(?:direct)?\//i.test(url.pathname)))) return;
  const token = createHash('sha256').update(JSON.stringify([library,link.key,link.version,link.data])).digest('hex');
  return {key:link.key,url:url.href,token};
}

function filename(title: unknown, url: string) {
  let last = new URL(url).pathname.split('/').pop() || '';
  try { last = decodeURIComponent(last); } catch { /* retain encoded name */ }
  for (const name of [title,last]) {
    if (typeof name === 'string' && /\.pdf$/i.test(name) && !/[/\\:\x00-\x1f\x7f]/.test(name) && Buffer.byteLength(name) <= 255) return name;
  }
  return 'Full Text.pdf';
}

export function validPDF(bytes: Buffer) {
  if (bytes.length < 20 || bytes.length > linkedPDFLimit || !/^\s*%PDF-\d\.\d/.test(bytes.toString('latin1',0,64))) return false;
  const end = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(bytes.toString('latin1',Math.max(0,bytes.length-2048)));
  return !!end && Number(end[1]) > 0 && Number(end[1]) < bytes.length;
}

export function linkedPDFs(db: DatabaseSync, dir: string, afterWrite: () => Promise<void>,
  canWrite = () => true, authorize = async () => true, interval = 5000,
  download = async (url: string, signal: AbortSignal) =>
    (await execute('python3',[script,url], {encoding:'buffer',maxBuffer:linkedPDFLimit,timeout:45000,signal})).stdout) {
  db.exec(`CREATE TABLE IF NOT EXISTS linked_pdf_attempts(
    item TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE, token TEXT NOT NULL, retry INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS linked_pdf_replacements(item TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
      url TEXT NOT NULL, parent TEXT NOT NULL, stored TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS linked_pdf_items ON items(id) WHERE data->>'$.itemType'='attachment' AND data->>'$.linkMode'='linked_url'`);
  const identity = String(db.prepare('SELECT localUserKey FROM zotpub_catalog_identity WHERE id=1').get()!.localUserKey);
  const setting = db.prepare("SELECT data FROM web_settings WHERE key='nasDownloadLinkedPDFs'");
  const enabled = () => setting.get()?.data === 'true';
  const one = db.prepare(selection + ' AND i.id=?');
  const links = db.prepare(selection + ' ORDER BY i.id');
  const retry = db.prepare('SELECT retry FROM linked_pdf_attempts WHERE item=? AND token=?');
  const controller = new AbortController();
  let running: Promise<void> | undefined;
  function jobs(publicOnly = false, limit = Infinity) {
    const result: PDFJob[] = [];
    if (!enabled() || !canWrite()) return result;
    for (const row of links.iterate() as Iterable<Link>) {
      const job = jobFor(row,identity);
      if (job && !(publicOnly && Number(retry.get(job.key,job.token)?.retry) > Date.now())) result.push(job);
      if (result.length >= limit) break;
    }
    return result;
  }
  function replace(key: string, token: string, bytes: Buffer) {
    if (!validPDF(bytes)) throw new RequestError(422,'The download is not a complete PDF.');
    return withStoredCapture(db, dir, bytes, '.pdf', createHash('sha256').update(bytes).digest('hex'), stage => {
      if (!enabled() || !canWrite() || controller.signal.aborted) throw new RequestError(409,'Linked PDF downloads are paused.');
      checkMountedImport(dir);
      const row = one.get(key) as Link | undefined;
      const job = row && jobFor(row,identity);
      if (!row || !job || job.token !== token) throw new RequestError(409,'The linked attachment changed.');
      const original = JSON.parse(row.data);
      const id = newKey(db), name = filename(original.title,job.url);
      const { key:_key, version:_version, dateModified:_modified, collections:_collections,
        notes, annotations, ...metadata } = original;
      const collections = original.parentItem ? [] : db.prepare('SELECT collection_id FROM memberships WHERE item_id=?')
        .all(key).map(r => String(r.collection_id));
      const path = stage();
      if (!readFileSync(join(dir,path)).equals(bytes)) throw new Error('Stored PDF failed readback.');
      const tags = (metadata.tags || []).map((tag: unknown) => typeof tag === 'string' ? {tag} : tag);
      itemWrite(db,id,{...metadata, tags, collections, filename:name, contentType:'application/pdf', linkMode:'imported_url'},false,undefined);
      db.prepare('INSERT INTO library_file_write VALUES(?,?,?,?,?,1)').run(id,original.parentItem || id,name,'application/pdf',path);
      setWebFileHash(db,id,path,createHash('md5').update(bytes).digest('hex'));
      retireReplacedAttachment(db,{key,data:original,updated:row.updated},id,new Date().toISOString());
      db.prepare('INSERT OR REPLACE INTO linked_pdf_replacements VALUES(?,?,?,?)')
        .run(key,original.url,original.parentItem || '',id);
      db.prepare('DELETE FROM linked_pdf_attempts WHERE item=?').run(key);
      return id;
    });
  }
  async function tick() {
    for (const job of jobs(true,4)) {
      if (!enabled() || !canWrite() || controller.signal.aborted) break;
      try {
        const bytes = await download(job.url,controller.signal);
        if (!await authorize()) return;
        replace(job.key,job.token,bytes);
        await afterWrite();
      } catch {
        if (controller.signal.aborted) return;
        // Browser-assisted downloads remain eligible while anonymous attempts back off.
        if (one.get(job.key)) db.prepare('INSERT OR REPLACE INTO linked_pdf_attempts VALUES(?,?,?)')
          .run(job.key,job.token,Date.now()+6*60*60*1000);
      }
    }
  }
  const timer = setInterval(() => {
    if (!running) running = tick().catch(() => console.warn('Linked PDF scan deferred.')).finally(() => { running = undefined; });
  },interval);
  timer.unref();
  return { jobs, replace, async close() { clearInterval(timer); controller.abort(); await running; } };
}
