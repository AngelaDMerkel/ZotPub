import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { cachedTranslator, prepareMetadata } from './automatic-metadata.ts';
import { articleIdentifier } from './article-identifier.ts';
import { matchesTitle, workIdentifiers } from './citation-evidence.ts';
import { withStoredCapture } from './connector.ts';
import { isSource, normalizedDOI, sourceTitle } from './duplicate-matching.ts';
import { libraryTransaction, RequestError, verifyLibraryMount } from './library.ts';
import { storeDownloadedPDF } from './linked-pdfs.ts';
import { hasPendingFileWrites, hasPendingSourceUploads } from './managed-files.ts';
import { isStoredPDF, isStoredSnapshot, needsMetadata } from './metadata-review.ts';
import { parseCitationFile } from './pdf-citation.ts';
import { findOpenAccessPDF, validPDF } from './public-pdf.ts';
import { checkMountedImport } from './strict-duplicates.ts';
import { currentIndex } from './web-read.ts';
import { objectVersion, webVersion } from './web-versions.ts';

type Job = {task:'parent'|'fields'|'pdf'; key:string; token:string; file?:string};
type Index = ReturnType<typeof currentIndex>;
const hour = 3600000;

// Work from the catalog. A registered PDF, even if offline, is a recovery
// case. A trashed copy is not an invitation to download the file again.
function candidates(index:Index, metadata:boolean, downloads:boolean) {
  const parents:Job[] = [], fields:Job[] = [], pdfs:Job[] = [];
  const withFile = new Set<string>();
  for (const {key,version,data} of index.items.values()) {
    if (data.deleted || data.parentItem) continue;
    const children = (index.children.get(key) || []).map(k=>index.items.get(k)!);
    const documents = children.filter(c=>!c.data.deleted && index.files.has(c.key));
    const pdf = documents.find(c=>isStoredPDF(c.data));
    if (data.itemType === 'attachment' && metadata) {
      const file = index.files.has(key) && isStoredPDF(data) ? key : pdf?.key;
      if (file && data.linkMode !== 'embedded_image') {
        parents.push({task:'parent',key,file,token:JSON.stringify([version,file,index.items.get(file)!.version])});
      }
      continue;
    }
    if (!isSource(data)) continue;
    const doi = normalizedDOI(data.DOI);
    if (metadata && (needsMetadata(data) || data.itemType === 'journalArticle' && (!doi || !data.volume || !data.pages))) {
      const doc = pdf || documents.find(c=>isStoredSnapshot(c.data));
      if (doc || Object.keys(workIdentifiers(data)).length || articleIdentifier(data.url))
        fields.push({task:'fields',key,file:doc?.key,token:JSON.stringify([version,doc?.key,doc?.version])});
    }
    if (!downloads || !doi) continue;
    if (children.some(c=>c.data.itemType === 'attachment' && isStoredPDF(c.data))) {
      if (pdf) withFile.add(doi);
      continue;
    }
    pdfs.push({task:'pdf',key,token:doi});
  }
  // A library may have several captures of a work. Leave an existing copy
  // attached to its own record until the citation merger resolves ownership.
  return [...parents,...pdfs.filter(job=>!withFile.has(job.token)),...fields];
}

type Options = {interval?:number; resolvePDF?:typeof findOpenAccessPDF; pendingLink?:(key:string)=>boolean};
export function automaticCitations(db:DatabaseSync, dataDir:string, finish:()=>Promise<void>,
  canWrite=()=>true, authorize=async()=>true, options:Options={}) {
  const {interval=5000,resolvePDF=findOpenAccessPDF,pendingLink} = options;
  db.exec(`CREATE TABLE IF NOT EXISTS nas_citation_attempts(
    task TEXT, item TEXT, token TEXT NOT NULL, failures INTEGER NOT NULL, retry INTEGER NOT NULL,
    PRIMARY KEY(task,item));
    CREATE TABLE IF NOT EXISTS nas_filled_fields(
      item TEXT REFERENCES items(id) ON DELETE CASCADE, field TEXT, PRIMARY KEY(item,field));`);
  const setting = db.prepare("SELECT data FROM web_settings WHERE key=?");
  const metadata = ()=>setting.get('nasRetrieveMetadata')?.data === 'true';
  const downloads = ()=>setting.get('nasDownloadLinkedPDFs')?.data === 'true';
  const read = db.prepare('SELECT token,failures,retry FROM nas_citation_attempts WHERE task=? AND item=?');
  const save = db.prepare('INSERT OR REPLACE INTO nas_citation_attempts VALUES(?,?,?,?,?)');
  const protectedItem = db.prepare('SELECT 1 FROM zotero_sync_preserved_items WHERE key=?');
  const translate = cachedTranslator();
  const controller = new AbortController(), {signal} = controller;
  let revision = -1, next = 0, running:Promise<void>|undefined;

  function backoff(task:string,key:string,token:string) {
    const previous = read.get(task,key);
    const failures = previous?.token === token ? Number(previous.failures)+1 : 1;
    const retry = Date.now()+Math.min(24,2**(failures-1))*hour;
    save.run(task,key,token,failures,retry);
    next = Math.min(next,retry);
  }
  function due(job:Job) {
    const prior = read.get(job.task,job.key);
    // A user may have detached or deleted a previously supplied attachment.
    if (prior?.retry === -1 && (job.task === 'parent' || prior.token === job.token)) return false;
    const at = Math.max(prior?.token === job.token ? Number(prior.retry) : 0,
      job.task === 'pdf' ? Number(read.get('doi',job.token)?.retry || 0) : 0);
    if (at <= Date.now()) return true;
    next = Math.min(next,at);
    return false;
  }
  function allowed(job:Job) {
    if (signal.aborted || !canWrite() || !(job.task === 'pdf' ? downloads() : metadata()) ||
        protectedItem.get(job.key) || job.file && protectedItem.get(job.file)) return false;
    verifyLibraryMount(db,dataDir);
    checkMountedImport(dataDir);
    // A preceding job may have spent seconds waiting for a provider. Do not
    // start another lookup with a now deleted, moved or edited input.
    const index = currentIndex(db), item = index.items.get(job.key);
    if (!item || item.data.deleted || item.data.parentItem) return false;
    if (job.task==='pdf') {
      if (!isSource(item.data) || normalizedDOI(item.data.DOI)!==job.token) return false;
    } else if (job.token!==JSON.stringify([item.version,job.file,job.file && index.items.get(job.file)?.version])) return false;
    // Connector capture has its own DOI resolver and browser fallback. Give
    // the original session time to publish its attachment and filing first.
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='connector_items'").get() &&
        db.prepare(`SELECT 1 FROM connector_items c JOIN connector_sessions s ON s.id=c.session_id
          WHERE c.item_id=? AND s.created>unixepoch()-120 LIMIT 1`).get(job.key)) return false;
    if (job.task==='pdf' && pendingLink) {
      if (index.children.get(job.key)?.some(id=>index.items.get(id)?.data.linkMode==='linked_url' && pendingLink(id))) return false;
    }
    return !hasPendingSourceUploads(db,[job.key]) && !hasPendingFileWrites(db,[job.key,job.file || job.key]);
  }

  async function download(job:Job) {
    const before = currentIndex(db).items.get(job.key)!;
    const file = await resolvePDF(job.token,signal);
    if (!file || !validPDF(file.bytes)) return false;
    const title = sourceTitle(before.data);
    const evidence = await parseCitationFile(file.bytes, String(title || ''),signal);
    const found = normalizedDOI(evidence.fields.DOI);
    if (found && found !== job.token) return false;
    const sameTitle = matchesTitle(title,evidence.fields.title);
    if (!sameTitle && (!found || title && evidence.fields.title)) return false;
    if (!await authorize() || signal.aborted) throw new RequestError(409,'PDF download paused.');
    return withStoredCapture(db,dataDir,file.bytes,'.pdf',createHash('sha256').update(file.bytes).digest('hex'),stage=>{
      const index = currentIndex(db);
      if (!allowed(job) || !due(job) || index.items.get(job.key)?.version !== before.version ||
          !candidates(index,false,true).some(j=>j.key===job.key && j.token===job.token))
        throw new RequestError(409,'The download target changed.');
      storeDownloadedPDF(db,dataDir,stage,file.bytes,{itemType:'attachment',title:'Open-Access PDF',
        url:file.url,parentItem:job.key},file.filename);
      save.run(job.task,job.key,job.token,0,-1);
      return true;
    });
  }

  async function processJob(job:Job) {
    if (job.task === 'pdf') return download(job);
    const apply = await prepareMetadata({db,dataDir},job.key,job.file,signal,translate);
    if (!apply) return false;
    if (!await authorize() || signal.aborted) throw new RequestError(409,'Metadata retrieval paused.');
    return libraryTransaction(db,()=>{
      if (!allowed(job) || !due(job)) throw new RequestError(409,'The metadata target changed.');
      if (!apply()) return false;
      const token = job.task==='fields' ? JSON.stringify([objectVersion(db,'items',job.key),job.file,
        job.file && objectVersion(db,'items',job.file)]) : job.token;
      save.run(job.task,job.key,token,0,-1);
      return true;
    });
  }

  async function scan() {
    if (!metadata() && !downloads()) return;
    const version = webVersion(db);
    if (version === revision && Date.now()<next) return;
    if (!canWrite() && (!await authorize() || !canWrite())) { next=Date.now()+60000; revision=version; return; }
    if (signal.aborted) return;
    verifyLibraryMount(db,dataDir);
    checkMountedImport(dataDir);
    revision=version;
    next=Infinity;
    const jobs = candidates(currentIndex(db),metadata(),downloads());
    let count=0;
    for (const job of jobs) {
      if (signal.aborted) break;
      if (!due(job)) continue;
      if (count >= 4) { next=0; break; }
      if (!allowed(job)) { next=Math.min(next,Date.now()+60000); continue; }
      count++;
      try {
        if (await processJob(job)) {
          // The transaction and receipt are durable. A deferred rename must
          // never turn a successful publication into a failed lookup.
          try { await finish(); } catch { console.warn('Automatic file placement deferred.'); }
          break;
        }
      } catch (error) {
        if (error instanceof RequestError && error.status===409) {
          next=Math.min(next,Date.now()+60000);
          continue;
        }
      }
      if (signal.aborted) break;
      if (job.task==='pdf') backoff('doi',job.token,job.token);
      else backoff(job.task,job.key,job.token);
    }
  }
  const run = () => running ||= scan().finally(()=>{running=undefined;});
  const timer = setInterval(()=>{
    if (running) return;
    run().catch(()=>{ next=0; console.warn('Automatic citation processing deferred.'); });
  },interval);
  timer.unref();
  return {run, async close(){ clearInterval(timer); controller.abort(); await running; }};
}
