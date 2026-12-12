import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { downloadPublicPDF, validPDF } from './public-pdf.ts';
export { linkedPDFLimit, validPDF } from './public-pdf.ts';
import { attachmentBasename, withStoredCapture } from './connector.ts';
import { key as newKey, RequestError, verifyLibraryMount } from './library.ts';
import { retireReplacedAttachment } from './item-merge.ts';
import { itemWrite } from './library-writer.ts';
import { checkMountedImport, checkSourceUploads } from './strict-duplicates.ts';
import { setWebFileHash, webVersion } from './web-versions.ts';

type Link = { key: string; data: string; updated: string; version: number };
export type PDFJob = { key: string; url: string; token: string };
const selection = `SELECT i.id AS key,i.data,i.updated,coalesce(v.version,1) AS version FROM items i
  LEFT JOIN web_versions v ON v.kind='items' AND v.key=i.id
  LEFT JOIN items p ON p.id=i.data->>'$.parentItem'
  WHERE i.data->>'$.itemType'='attachment' AND i.data->>'$.linkMode'='linked_url'
    AND NOT coalesce(i.data->>'$.deleted',0) AND NOT coalesce(p.data->>'$.deleted',0)
    AND (coalesce(i.data->>'$.parentItem','') IN ('',0) OR p.id IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id=i.id)
    AND NOT EXISTS (SELECT 1 FROM linked_pdf_replacements r WHERE r.item=i.id AND r.url=i.data->>'$.url'
      AND r.parent=coalesce(nullif(i.data->>'$.parentItem',0),''))`;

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

function filename(title: unknown, url: string, supplied?: string) {
  const provided = attachmentBasename(supplied);
  if (provided) return provided;
  let last = new URL(url).pathname.split('/').pop() || '';
  try { last = decodeURIComponent(last); } catch { /* retain encoded name */ }
  for (const name of [title,last]) {
    if (typeof name === 'string' && /\.pdf$/i.test(name) && !/[/\\:\x00-\x1f\x7f]/.test(name) && Buffer.byteLength(name) <= 255) return name;
  }
  return 'Full Text.pdf';
}

// Inside withStoredCapture's transaction, after rechecking the intended parent.
export function storeDownloadedPDF(db: DatabaseSync, dir: string, stage: () => string, bytes: Buffer,
  metadata: Record<string,any>, suppliedName?: string, collections: string[] = []) {
  const id = newKey(db), name = filename(metadata.title,metadata.url,suppliedName);
  const path = stage();
  if (!readFileSync(join(dir,path)).equals(bytes)) throw new Error('Stored PDF failed readback.');
  const tags = (metadata.tags || []).map((tag: unknown) => typeof tag === 'string' ? {tag} : tag);
  itemWrite(db,id,{...metadata, tags, collections, filename:name, contentType:'application/pdf', linkMode:'imported_url'},false,undefined);
  db.prepare('INSERT INTO library_file_write VALUES(?,?,?,?,?,1)').run(id,metadata.parentItem || id,name,'application/pdf',path);
  setWebFileHash(db,id,path,createHash('md5').update(bytes).digest('hex'));
  return id;
}

export function linkedPDFs(db: DatabaseSync, dir: string, afterWrite: () => Promise<void>,
  canWrite = () => true, authorize = async () => true, interval = 5000,
  download: (url: string, signal: AbortSignal) => Promise<{bytes: Buffer; filename?: string}> = downloadPublicPDF) {
  db.exec(`CREATE TABLE IF NOT EXISTS linked_pdf_attempts(
    item TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE, token TEXT NOT NULL, retry INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS linked_pdf_replacements(item TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
      url TEXT NOT NULL, parent TEXT NOT NULL, stored TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS linked_pdf_items ON items(id) WHERE data->>'$.itemType'='attachment' AND data->>'$.linkMode'='linked_url'`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('linked_pdf_attempts') WHERE name='failures'").get())
    db.exec('ALTER TABLE linked_pdf_attempts ADD COLUMN failures INTEGER NOT NULL DEFAULT 0');
  const identity = String(db.prepare('SELECT localUserKey FROM zotpub_catalog_identity WHERE id=1').get()!.localUserKey);
  const setting = db.prepare("SELECT data FROM web_settings WHERE key='nasDownloadLinkedPDFs'");
  const enabled = () => setting.get()?.data === 'true';
  const one = db.prepare(selection + ' AND i.id=?');
  const links = db.prepare(selection + ' ORDER BY i.id');
  const retry = db.prepare('SELECT retry,failures FROM linked_pdf_attempts WHERE item=? AND token=?');
  const controller = new AbortController();
  let running: Promise<void> | undefined;
  let checkedVersion = -1, nextScan = 0;
  function selected(key: string) {
    if (!enabled() || !canWrite()) return;
    const row = one.get(key) as Link | undefined;
    return row && jobFor(row,identity);
  }
  function awaitingPublicAttempt(key:string) {
    const job = selected(key);
    return !!job && Number(retry.get(key,job.token)?.retry || 0) <= Date.now();
  }
  function jobs() {
    if (!enabled() || !canWrite()) return [];
    const result: PDFJob[] = [];
    for (const row of links.iterate() as Iterable<Link>) {
      const job = jobFor(row,identity);
      if (job) result.push(job);
    }
    return result;
  }
  function publicJobs() {
    const version = webVersion(db), now = Date.now();
    if (version === checkedVersion && now < nextScan) return [];
    const result: PDFJob[] = [];
    checkedVersion = version;
    nextScan = Infinity;
    for (const row of links.iterate() as Iterable<Link>) {
      const job = jobFor(row,identity);
      if (!job) continue;
      const at = Number(retry.get(job.key,job.token)?.retry || 0);
      if (at > now) { nextScan = Math.min(nextScan,at); continue; }
      result.push(job);
      if (result.length === 4) { nextScan = 0; break; }
    }
    return result;
  }
  function replace(key: string, token: string, bytes: Buffer, suppliedName?: string) {
    if (!validPDF(bytes)) throw new RequestError(422,'The download is not a complete PDF.');
    return withStoredCapture(db, dir, bytes, '.pdf', createHash('sha256').update(bytes).digest('hex'), stage => {
      if (!enabled() || !canWrite() || controller.signal.aborted) throw new RequestError(409,'Linked PDF downloads are paused.');
      checkMountedImport(dir);
      const row = one.get(key) as Link | undefined;
      const job = row && jobFor(row,identity);
      if (!row || !job || job.token !== token) throw new RequestError(409,'The linked attachment changed.');
      const original = JSON.parse(row.data);
      if (original.parentItem) checkSourceUploads(db,[original.parentItem]);
      const { key:_key, version:_version, dateModified:_modified, collections:_collections,
        notes, annotations, ...metadata } = original;
      const collections = original.parentItem ? [] : db.prepare('SELECT collection_id FROM memberships WHERE item_id=?')
        .all(key).map(r => String(r.collection_id));
      const id = storeDownloadedPDF(db,dir,stage,bytes,metadata,suppliedName,collections);
      retireReplacedAttachment(db,{key,data:original,updated:row.updated},id,new Date().toISOString());
      db.prepare('INSERT OR REPLACE INTO linked_pdf_replacements VALUES(?,?,?,?)')
        .run(key,original.url,original.parentItem || '',id);
      db.prepare('DELETE FROM linked_pdf_attempts WHERE item=?').run(key);
      return id;
    });
  }
  async function tick() {
    if (!enabled()) return;
    verifyLibraryMount(db,dir);
    const batch = publicJobs();
    if (batch.length && !canWrite() && !await authorize()) { nextScan = Date.now()+60000; return; }
    for (const job of batch) {
      if (!enabled() || !canWrite() || controller.signal.aborted) { nextScan = 0; break; }
      try {
        const file = await download(job.url,controller.signal);
        if (!await authorize()) { nextScan = Date.now()+60000; return; }
        replace(job.key,job.token,file.bytes,file.filename);
        await afterWrite();
      } catch {
        if (controller.signal.aborted) return;
        // Browser-assisted downloads remain eligible while anonymous attempts back off.
        const failures = Number(retry.get(job.key,job.token)?.failures || 0)+1;
        const at = Date.now()+Math.min(24,2**(failures-1))*3600000;
        nextScan = Math.min(nextScan,at);
        if (one.get(job.key)) db.prepare('INSERT OR REPLACE INTO linked_pdf_attempts(item,token,retry,failures) VALUES(?,?,?,?)')
          .run(job.key,job.token,at,failures);
      }
    }
  }
  const timer = setInterval(() => {
    if (!running) running = tick().catch(() => {
      nextScan = 0;
      console.warn('Linked PDF scan deferred.');
    }).finally(() => { running = undefined; });
  },interval);
  timer.unref();
  return { jobs, selected, replace, awaitingPublicAttempt, async close() { clearInterval(timer); controller.abort(); await running; } };
}
