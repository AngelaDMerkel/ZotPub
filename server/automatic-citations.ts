import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { metadataEvidence, type MetadataEvidence } from './metadata-evidence.ts';
import { withStoredCapture } from './connector.ts';
import { isSource, normalizedDOI } from './duplicate-matching.ts';
import { RequestError, verifyLibraryMount } from './catalog-storage.ts';
import { storeDownloadedPDF } from './linked-pdfs.ts';
import { currentStamp, hasPendingFileWrites, hasPendingSourceUploads } from './managed-files.ts';
import { citationFiles, isStoredPDF, isStoredSnapshot } from './metadata-review.ts';
import type { readCitationDocument } from './pdf-citation.ts';
import { discoverPDF, publisherPage, publicLocation, snapshotPDF, matchesPDF, type Discovery } from './publisher-pdf.ts';
import { apiPrefix, localLibrary } from './library-scope.ts';
import { checkMountedImport } from './strict-duplicates.ts';
import { currentIndex } from './catalog.ts';
import { objectVersion, webVersion } from './web-versions.ts';

type Job = {key:string; token:string; file?:string; doi?:string; page?:string};
type Index = ReturnType<typeof currentIndex>;
const hour = 3600000;
// Positive retry values are timestamps. These outcomes wait for a changed input.
const supplied = -1, noSnapshotLink = -2;

// Work from the catalog. A registered PDF, even if offline, is a recovery
// case. A trashed copy is not an invitation to download the file again.
function candidates(index:Index) {
  const pdfs:Job[] = [];
  const withFile = new Set<string>();
  for (const {key,data} of index.items.values()) {
    if (!isSource(data)) continue;
    const children = index.children.get(key) || [];
    const documents = citationFiles(index,children);
    const pdf = documents.find(({child})=>isStoredPDF(child.data));
    const doi = normalizedDOI(data.DOI);
    if (children.some(id=>{
      const child = index.items.get(id)!.data;
      return child.itemType === 'attachment' && isStoredPDF(child);
    })) {
      if (doi && pdf) withFile.add(doi);
      continue;
    }
    const page=publisherPage(data);
    const file=documents.find(({child})=>isStoredSnapshot(child.data))?.child.key;
    if (!doi && !page && !file) continue;
    const token=doi || createHash('sha256').update(JSON.stringify([page,file])).digest('hex');
    pdfs.push({key,token,doi,page,file});
  }
  // A library may have several captures of a work. Leave an existing copy
  // attached to its own record until the citation merger resolves ownership.
  return pdfs.filter(job=>!withFile.has(job.token));
}

type Options = Discovery & {interval?:number; pendingLink?:(key:string)=>boolean; evidence?:MetadataEvidence};
export function automaticCitations(db:DatabaseSync, dataDir:string, finish:()=>Promise<void>,
  canWrite=()=>true, authorize=async()=>true, options:Options={}) {
  const {interval=5000,pendingLink} = options;
  db.exec(`CREATE TABLE IF NOT EXISTS nas_citation_attempts(
    task TEXT, item TEXT, token TEXT NOT NULL, failures INTEGER NOT NULL, retry INTEGER NOT NULL,
    PRIMARY KEY(task,item));`);
  const setting = db.prepare("SELECT data FROM web_settings WHERE key=?");
  const downloads = ()=>setting.get('nasDownloadLinkedPDFs')?.data === 'true';
  const read = db.prepare('SELECT token,failures,retry FROM nas_citation_attempts WHERE task=? AND item=?');
  const save = db.prepare('INSERT OR REPLACE INTO nas_citation_attempts VALUES(?,?,?,?,?)');
  const protectedItem = db.prepare('SELECT 1 FROM zotero_sync_preserved_items WHERE key=?');
  const identity = db.prepare('SELECT localUserKey FROM zotpub_catalog_identity WHERE id=1').get()!.localUserKey;
  const evidence = options.evidence ?? metadataEvidence({db,dataDir},{allowed:canWrite});
  const controller = new AbortController(), {signal} = controller;
  let revision = -1, next = 0, running:Promise<void>|undefined;

  function backoff(task:'doi'|'pdf',key:string,token:string) {
    const previous = read.get(task,key);
    const failures = previous?.token === token ? Number(previous.failures)+1 : 1;
    const retry = Date.now()+Math.min(24,2**(failures-1))*hour;
    save.run(task,key,token,failures,retry);
    next = Math.min(next,retry);
  }
  function alreadySupplied(job:Job) {
    const prior = read.get('pdf',job.key);
    // A user may have detached or deleted a previously supplied attachment.
    return prior?.retry === supplied && prior.token === job.token;
  }
  function due(job:Job) {
    if (alreadySupplied(job)) return false;
    const prior = read.get('pdf',job.key);
    if (prior?.retry === noSnapshotLink && prior.token === snapshotInput(job)) return false;
    const at = Math.max(prior?.token === job.token ? Number(prior.retry) : 0,
      job.doi && !job.page && !job.file ? Number(read.get('doi',job.doi)?.retry || 0) : 0);
    if (at <= Date.now()) return true;
    next = Math.min(next,at);
    return false;
  }
  // A local snapshot with no matching link cannot improve on a timer.
  // Reconsider it after a file or reference revision, or when a DOI appears.
  function snapshotInput(job:Job) {
    if (!job.file || job.doi || job.page) return;
    return JSON.stringify([job.file,objectVersion(db,'items',job.file),objectVersion(db,'items',job.key)]);
  }
  function allowed(job:Job) {
    if (signal.aborted || !canWrite() || !downloads() ||
        protectedItem.get(job.key) || job.file && protectedItem.get(job.file)) return false;
    verifyLibraryMount(db,dataDir);
    checkMountedImport(dataDir);
    // A preceding job may have spent seconds waiting for a provider. Do not
    // start another lookup with a now deleted, moved or edited input.
    const index = currentIndex(db), item = index.items.get(job.key);
    if (!item || item.data.deleted || item.data.parentItem) return false;
    if (!isSource(item.data) || normalizedDOI(item.data.DOI)!==job.doi || publisherPage(item.data)!==job.page ||
        job.file && index.items.get(job.file)?.data.parentItem!==job.key) return false;
    // Connector capture has its own DOI resolver and browser fallback. Give
    // the original session time to publish its attachment and filing first.
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='connector_items'").get() &&
        db.prepare(`SELECT 1 FROM connector_items c JOIN connector_sessions s ON s.id=c.session_id
          WHERE c.item_id=? AND s.created>unixepoch()-120 LIMIT 1`).get(job.key)) return false;
    if (pendingLink) {
      if (index.children.get(job.key)?.some(id=>index.items.get(id)?.data.linkMode==='linked_url' && pendingLink(id))) return false;
    }
    return !hasPendingSourceUploads(db,[job.key]) && !hasPendingFileWrites(db,[job.key,job.file || job.key]);
  }

  async function publish(job:Job,version:number,file:{bytes:Buffer;url:string;filename?:string},
    snapshot?:Awaited<ReturnType<typeof readCitationDocument>>) {
    if (!await authorize() || signal.aborted) throw new RequestError(409,'PDF download paused.');
    return withStoredCapture(db,dataDir,file.bytes,'.pdf',createHash('sha256').update(file.bytes).digest('hex'),stage=>{
      const index = currentIndex(db);
      if (!allowed(job) || alreadySupplied(job) || index.items.get(job.key)?.version !== version ||
          snapshot && (index.items.get(snapshot.item.key)?.version!==snapshot.item.version || currentStamp(snapshot.path)!==snapshot.stamp) ||
          !candidates(index).some(j=>j.key===job.key && j.token===job.token && j.file===job.file))
        throw new RequestError(409,'The download target changed.');
      const key=storeDownloadedPDF(db,dataDir,stage,file.bytes,{itemType:'attachment',title:'Full Text PDF',
        url:file.url,parentItem:job.key},file.filename);
      save.run('pdf',job.key,job.token,0,supplied);
      return key;
    });
  }

  async function download(job:Job) {
    const before=currentIndex(db).items.get(job.key)!;
    const locations:string[]=[];
    let snapshot:Awaited<ReturnType<typeof readCitationDocument>>|undefined;
    const input=snapshotInput(job);
    if (job.file) {
      snapshot=await evidence.readDocument({db,dataDir},job.file,before.data,signal);
      const saved=snapshotPDF(before.data,snapshot.evidence,publicLocation(snapshot.item.data.url) || job.page);
      if (saved) locations.push(saved);
      else if (input && !snapshot.readError && allowed(job) && input===snapshotInput(job) &&
          currentStamp(snapshot.path)===snapshot.stamp) {
        save.run('pdf',job.key,input,0,noSnapshotLink);
        return null;
      }
    }
    if (job.page) locations.push(job.page);
    const doi=job.doi && Number(read.get('doi',job.doi)?.retry || 0)<=Date.now() ? job.doi : '';
    const file=await discoverPDF(before.data,doi,locations,signal,options);
    if (!file) {
      if (doi) backoff('doi',doi,doi);
      return false;
    }
    return publish(job,before.version,file,snapshot);
  }

  // Only a Connector that explicitly supports article jobs receives these.
  // The personal queue never enumerates group records. A group requires an
  // exact Web Library selection and a fresh grant again at publication.
  function articleJobs(selected?:string) {
    if (!downloads() || !canWrite() || signal.aborted || !selected && localLibrary(db).type==='group') return [];
    const index=currentIndex(db);
    return candidates(index).flatMap(job=>{
      if (!job.page || selected && job.key!==selected || alreadySupplied(job) ||
          protectedItem.get(job.key) || job.file && protectedItem.get(job.file)) return [];
      const version=index.items.get(job.key)!.version;
      const token=createHash('sha256').update(JSON.stringify([identity,apiPrefix(localLibrary(db)),job.key,version,
        job.page,job.token,job.file,job.file && index.items.get(job.file)?.version])).digest('hex');
      return [{key:job.key,url:job.page,article:true,token}];
    });
  }

  async function acceptArticle(key:string,token:string,bytes:Buffer,filename?:string) {
    const selected=articleJobs(key)[0];
    const index=currentIndex(db),job=candidates(index).find(j=>j.key===key);
    if (!selected || selected.token!==token || !job || !allowed(job))
      throw new RequestError(409,'The selected article changed or is no longer eligible.');
    const item=index.items.get(key)!;
    if (!await matchesPDF(item.data,bytes,signal))
      throw new RequestError(422,'The downloaded PDF could not be matched to this article.');
    return publish(job,item.version,{bytes,filename,url:selected.url});
  }

  async function scan() {
    if (!downloads()) return;
    const version = webVersion(db);
    if (version === revision && Date.now()<next) return;
    if (!canWrite() && (!await authorize() || !canWrite())) { next=Date.now()+60000; revision=version; return; }
    if (signal.aborted) return;
    verifyLibraryMount(db,dataDir);
    checkMountedImport(dataDir);
    revision=version;
    next=Infinity;
    const jobs = candidates(currentIndex(db));
    let count=0;
    for (const job of jobs) {
      if (signal.aborted) break;
      if (!due(job)) continue;
      if (count >= 4) { next=0; break; }
      if (!allowed(job)) { next=Math.min(next,Date.now()+60000); continue; }
      count++;
      try {
        const changed=await download(job);
        if (changed===null) continue;
        if (changed) {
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
      backoff('pdf',job.key,job.token);
    }
  }
  const run = () => running ||= scan().finally(()=>{running=undefined;});
  const timer = setInterval(()=>{
    if (running) return;
    run().catch(()=>{ next=0; console.warn('Automatic PDF download deferred.'); });
  },interval);
  timer.unref();
  return {run,articleJobs,acceptArticle,async close(){ clearInterval(timer); controller.abort(); await running; }};
}
