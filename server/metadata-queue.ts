import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { articleIdentifier } from './article-identifier.ts';
import { metadataEvidence, retryDelay, type MetadataEvidence } from './metadata-evidence.ts';
import { workIdentifiers } from './citation-evidence.ts';
import { isSource } from './duplicate-matching.ts';
import { wrappedFile } from './legacy-parent-files.ts';
import { RequestError, verifyLibraryMount } from './catalog-storage.ts';
import { currentStamp, existingManagedFile, hasPendingFileWrites, hasPendingSourceUploads, pendingFileItems } from './managed-files.ts';
import { citationFiles } from './metadata-review.ts';
import { openParentReview, prepareParentReview, type PreparedParentReview } from './parent-citation.ts';
import { openFieldReview, prepareFieldReview, reviewCatalog, type PreparedFieldReview, type translatedRecord } from './pdf-citation.ts';
import { checkMountedImport } from './strict-duplicates.ts';
import { currentIndex, reviewTransaction } from './catalog.ts';
import { changedItemKeys, webVersion } from './web-versions.ts';

type Index = ReturnType<typeof currentIndex>;
// The row expires with its last usable source. Only older results retained
// during an outage need an earlier deadline. Existing rows have none.
type StoredField = PreparedFieldReview & {expires?:number};
type Proposal = {parent:PreparedParentReview} | {fields:StoredField[]};
type Options = {
  interval?:number;
  translate?:typeof translatedRecord;
  evidence?:MetadataEvidence;
  canReview?:()=>boolean;
  authorize?:()=>Promise<boolean>;
};
const hour = 3600000;
const refreshAfter = 24*hour, maxAge = 48*hour;
// Keep this timestamp compatible with older catalogs. Only a successful
// local-only read without any suggestions can wait indefinitely.
const waitForChange = Number.MAX_SAFE_INTEGER;
const parserVersion = createHash('sha256')
  .update(readFileSync(new URL('../scripts/pdf_citation.py',import.meta.url)))
  .update(readFileSync(new URL('../scripts/snapshot_citation.py',import.meta.url))).digest('hex');

function receiptSignature(signature:string, retry:number) {
  return retry === waitForChange ? signature + '/' + parserVersion : signature;
}

function retainFields(previous:StoredField[], previousExpiry:number, fresh:PreparedFieldReview[],
  sources:string[], failed:Set<string>, now:number) {
  const byKey = new Map<string,StoredField>(fresh.map(field=>[field.key,field]));
  let until = fresh.length ? now + maxAge : 0;
  for (const field of previous) {
    const expires = field.expires ?? previousExpiry;
    if (!failed.has(field.key) || expires <= now) continue;
    byKey.set(field.key,{...field,expires});
    until = Math.max(until,expires);
  }
  const fields:StoredField[] = [];
  for (const key of sources) {
    const field = byKey.get(key);
    if (!field) continue;
    const {expires,...review} = field;
    fields.push(expires === until ? review : field);
  }
  return {proposal:fields.length ? {fields} : undefined,until};
}

// The cache is per catalog. It contains only proposals, never reusable write
// tokens. Its writes do not change item versions or the synchronization clock.
export function metadataQueue(db:DatabaseSync, dataDir:string, changed:()=>void, options:Options={}) {
  const {interval=1500, translate, canReview=()=>true, authorize=async()=>true} = options;
  const library = {db,dataDir}, catalog = reviewCatalog(db);
  const evidence = options.evidence ?? metadataEvidence(library,{allowed:canReview,
    lookup:translate && (async (id,signal)=>{
      const record = await translate(id,'search',signal);
      return record ? {kind:'match',record} : {kind:'no-match'};
    }),
  });
  const controller = new AbortController(), {signal} = controller;
  // Some older standalone attachments exist only in the file overlay.
  // Prune by the effective item graph, not a foreign key to the items table.
  db.exec(`CREATE TABLE IF NOT EXISTS nas_metadata_reviews(
    item TEXT PRIMARY KEY,
    signature TEXT NOT NULL, retry INTEGER NOT NULL, proposal TEXT CHECK(proposal IS NULL OR json_valid(proposal)),
    expires INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0)`);
  const columns = db.prepare("SELECT name FROM pragma_table_info('nas_metadata_reviews')");
  const names = new Set(columns.all().map(r=>r.name));
  if (!names.has('expires')) {
    // In the previous schema the next ordinary refresh was one day after
    // verification. Migration must not give older receipts a fresh lifetime.
    db.exec('ALTER TABLE nas_metadata_reviews ADD COLUMN expires INTEGER NOT NULL DEFAULT 0');
    db.prepare('UPDATE nas_metadata_reviews SET expires=retry+? WHERE proposal IS NOT NULL').run(maxAge-refreshAfter);
  }
  if (!names.has('failures')) db.exec('ALTER TABLE nas_metadata_reviews ADD COLUMN failures INTEGER NOT NULL DEFAULT 0');
  const saved = db.prepare('SELECT signature,proposal,expires,failures FROM nas_metadata_reviews WHERE item=?');
  const visible = db.prepare('SELECT item,signature FROM nas_metadata_reviews WHERE proposal IS NOT NULL AND expires>?');
  db.exec('CREATE INDEX IF NOT EXISTS nas_metadata_due ON nas_metadata_reviews(retry)');
  const due = db.prepare('SELECT item FROM nas_metadata_reviews WHERE retry<=?');
  const edits = db.prepare(changedItemKeys);
  const inventory = 'SELECT item,signature,retry,proposal IS NOT NULL AS visible FROM nas_metadata_reviews';
  const allReviews = db.prepare(inventory);
  const someReviews = db.prepare(inventory+' WHERE item IN (SELECT value FROM json_each(?))');
  const save = db.prepare('INSERT OR REPLACE INTO nas_metadata_reviews(item,signature,retry,proposal,expires,failures) VALUES(?,?,?,?,?,?)');
  const remove = db.prepare('DELETE FROM nas_metadata_reviews WHERE item=?');
  const retries = db.prepare('SELECT COUNT(*) AS n, MIN(retry) AS due FROM nas_metadata_reviews WHERE failures>0');
  const expires = db.prepare('SELECT MIN(expires) AS first FROM nas_metadata_reviews WHERE proposal IS NOT NULL AND expires>?');
  let revision = -1, sweepAt = 0, running:Promise<void>|undefined;
  const pending = new Set<string>(), eligible = new Set<string>();
  const owners = new Map<string,string>(), deferred = new Map<string,number>();
  let processing = 0, expiry = Number(expires.get(Date.now())?.first ?? Infinity);
  let uploads = new Set<string>();

  function target(index:Index, key:string) {
    const item = index.items.get(key);
    if (!item || item.data.deleted || item.data.parentItem) return;
    const standalone = item.data.itemType === 'attachment';
    const files:string[] = [];
    if (standalone) {
      if (item.data.linkMode === 'embedded_image') return;
      try { files.push(wrappedFile(index,key) || key); }
      catch (err) { if (err instanceof RequestError) return; throw err; }
    } else if (isSource(item.data)) {
      files.push(...(index.children.get(key) || []));
    } else return;
    const sources:string[] = [];
    // Include a reference-only lookup independently of its files. A broken
    // snapshot must not hide an otherwise useful DOI or a sibling PDF.
    if (!standalone && (Object.keys(workIdentifiers(item.data)).length || articleIdentifier(item.data.url))) sources.push(key);
    const inputs:unknown[] = [1,catalog,key,item.version];
    for (const {child,file} of citationFiles(index,files)) {
      let stamp;
      try { stamp = currentStamp(existingManagedFile(dataDir,file.path)); }
      catch { continue; } // Unavailable files remain registered for recovery.
      if (!stamp) continue;
      inputs.push([child.key,child.version,file.path,stamp]);
      sources.push(child.key);
    }
    if (!sources.length) return;
    const signature = createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
    return {key,standalone,sources,signature};
  }
  type Target = NonNullable<ReturnType<typeof target>>;
  function busy(job:Target) {
    return hasPendingFileWrites(db,job.sources) || hasPendingSourceUploads(db,[job.key]);
  }
  function active() {
    return !signal.aborted && canReview();
  }
  function ready() {
    const result = new Set<string>();
    if (!active()) return result;
    verifyLibraryMount(db,dataDir);
    const index = currentIndex(db);
    const blocked = new Set(pendingFileItems(db));
    for (const id of [...blocked]) {
      const owner = index.items.get(id)?.data.parentItem;
      if (owner) blocked.add(owner);
    }
    for (const row of visible.iterate(Date.now())) {
      const key = String(row.item);
      if (blocked.has(key)) continue;
      const job = target(index,key);
      if (job && job.signature === row.signature) result.add(key);
      else deferred.set(key,0);
    }
    return result;
  }

  function stale(key:string):never {
    deferred.set(key,0);
    throw new RequestError(409,'The metadata suggestions changed. Reopen Metadata Review.');
  }
  function proposal(key:string, source?:string|null) {
    if (!active()) throw new RequestError(403,'Metadata review is unavailable for this library.');
    verifyLibraryMount(db,dataDir);
    const job = target(currentIndex(db),key), row = saved.get(key);
    const now = Date.now();
    if (!row?.proposal || Number(row.expires) <= now || !job || row.signature !== job.signature || busy(job)) stale(key);
    const entry = JSON.parse(String(row.proposal)) as Proposal;
    if ('parent' in entry) return {parent:entry.parent,digest:createHash('sha256').update(String(row.proposal)).digest('hex')};
    const fields = entry.fields.flatMap(({expires,...field})=>expires !== undefined && expires <= now ? [] : [field]);
    const review = source ? fields.find(field=>field.key === source) : fields[0];
    if (!review || review.parent !== key) stale(key);
    // Bind approval to the selected source. A sibling's expiry or refresh
    // cannot change the values displayed for this selection.
    return {review,fields,digest:createHash('sha256').update(JSON.stringify(review)).digest('hex')};
  }
  // Even an already-open token is invalidated by expiry or an authoritative
  // no-match. A failed refresh that retained the proposal keeps it usable.
  function validate(key:string, digest:string, source?:string) {
    if (proposal(key,source).digest !== digest) stale(key);
  }
  function openFields(key:string, source:string|null=null) {
    const {fields,review,digest} = proposal(key,source);
    if (!review) stale(key);
    const index = currentIndex(db);
    const sources = fields.map(({key:id})=>{
      const data = index.items.get(id)!.data;
      return {key:id, name:id === key ? 'Reference lookup' : data.filename || data.title || id};
    });
    return {...openFieldReview(library,review,()=>validate(key,digest,review.key)),sources};
  }
  function openParents(keys:unknown) {
    if (!Array.isArray(keys) || !keys.length || keys.some(key=>typeof key !== 'string') || new Set(keys).size !== keys.length)
      throw new RequestError(400,'Select distinct attachment keys.');
    const receipts = new Map<string,string>();
    const parents = keys.map(key=>{
      const {parent,digest} = proposal(key);
      if (!parent || parent.key !== key) stale(key);
      receipts.set(key,digest);
      return parent;
    });
    return openParentReview(library,parents,()=>{ for (const [key,digest] of receipts) validate(key,digest); });
  }

  // Never run a title search or fetch a landing page in the background.
  async function prepare(job:Target, unavailable:Set<string>) {
    const failed = new Set<string>();
    let parsed = false, needsRefresh = false;
    const lookup = (key:string):typeof translatedRecord=>{
      const translate = evidence.translator(()=>{ failed.add(key); },unavailable);
      return (...args)=>{ needsRefresh = true; return translate(...args); };
    };
    const read:MetadataEvidence['readDocument'] = async (...args)=>{
      const document = await evidence.readDocument(...args);
      parsed = true;
      needsRefresh ||= !!document.readError;
      return document;
    };
    let result:Proposal|undefined;
    if (job.standalone) {
      const parent = await prepareParentReview(library,job.key,signal,lookup(job.key),read);
      if (parent && !failed.size) result = {parent};
    } else {
      const fields:PreparedFieldReview[] = [];
      for (const key of job.sources) {
        if (!active()) return;
        const review = await prepareFieldReview(library,key,signal,lookup(key),read);
        if (review && !failed.has(key)) fields.push(review);
      }
      if (fields.length) result = {fields};
    }
    return {job, result, failed, localEmpty: parsed && !result && !needsRefresh};
  }

  // A move can change two references without changing either parent's version.
  // Retain only attachment ownership between scans, never an old catalog.
  function updateOwners(index:Index, keys?:Set<string>) {
    if (!keys) owners.clear();
    for (const key of keys ?? index.items.keys()) {
      const before = owners.get(key), data = index.items.get(key)?.data;
      const after = data?.itemType === 'attachment' && data.parentItem;
      if (before) keys?.add(before);
      if (after) {
        keys?.add(after);
        owners.set(key,after);
      } else owners.delete(key);
    }
  }

  function changes(version:number) {
    const now = Date.now();
    const keys = new Set<string>();
    // A cancelled or expired upload need not move the library clock.
    const current = new Set(pendingFileItems(db));
    for (const key of current) if (!uploads.has(key)) keys.add(key);
    for (const key of uploads) if (!current.has(key)) keys.add(key);
    if (keys.size) changed();
    uploads = current;
    // Periodically reconcile direct edits, losses and restorations on disk.
    if (revision < 0 || version < revision || now >= sweepAt) return;
    if (revision !== version) {
      for (const row of edits.iterate(revision,revision)) keys.add(String(row.key));
    }
    for (const [key,at] of deferred) if (at <= now) keys.add(key);
    if (!pending.size) {
      for (const row of due.iterate(now)) if (!deferred.has(String(row.item))) keys.add(String(row.item));
    }
    return keys;
  }

  async function plan(version:number, keys?:Set<string>) {
    const index = currentIndex(db);
    updateOwners(index,keys);
    const rows = keys ? someReviews.all(JSON.stringify([...keys])) : allReviews.all();
    const prior = new Map(rows.map(row=>[String(row.item),row]));
    if (!keys) {
      pending.clear();
      eligible.clear();
      deferred.clear();
    }
    let count = 0;
    for (const key of keys ?? index.items.keys()) {
      if (++count%128 === 0) await yieldToRequests();
      if (!active()) { revision = -1; return; }
      deferred.delete(key);
      const job = target(index,key);
      if (!job) {
        eligible.delete(key);
        pending.delete(key);
        continue;
      }
      eligible.add(key);
      const row = prior.get(key);
      prior.delete(key);
      if (!row || Number(row.retry) <= Date.now() || receiptSignature(job.signature,Number(row.retry)) !== row.signature) {
        pending.add(key);
      } else pending.delete(key);
    }
    // The worker yields during large scans. A library change in that time
    // requires a fresh plan before pruning records or issuing lookups.
    if (prior.size) {
      if (!await authorize() || !active()) { revision = -1; return; }
      verifyLibraryMount(db,dataDir);
      checkMountedImport(dataDir);
      const removed = reviewTransaction(db,()=>{
        if (webVersion(db) !== version) return;
        let notify = false;
        for (const [key,row] of prior) {
          remove.run(key);
          notify ||= !!row.visible;
        }
        return notify;
      });
      if (removed === undefined) { revision = -1; return; }
      if (removed) changed();
    }
    if (!keys) sweepAt = Date.now()+5*60_000;
    revision = version;
  }

  async function scan() {
    if (!active()) return;
    if (Date.now() >= expiry) {
      expiry = Number(expires.get(Date.now())?.first ?? Infinity);
      changed();
    }
    const version = webVersion(db), keys = changes(version);
    if (keys?.size === 0) {
      revision = version;
      if (!pending.size) return;
    }
    verifyLibraryMount(db,dataDir);
    checkMountedImport(dataDir);
    if (!keys || keys.size) await plan(version,keys);
    if (!active() || revision !== webVersion(db)) return;
    const batch:NonNullable<Awaited<ReturnType<typeof prepare>>>[] = [];
    const unavailable = new Set<string>();
    const start = Date.now();
    // Do not hold a SQLite transaction across parsing or provider requests.
    let attempted = 0;
    for (const key of pending) {
      if (attempted++ >= 8 || !active()) break;
      pending.delete(key);
      const job = target(currentIndex(db),key);
      if (!job) { deferred.set(key,0); continue; }
      if (busy(job)) { deferred.set(key,Date.now()+15000); continue; }
      processing++;
      try {
        const outcome = await prepare(job,unavailable);
        if (outcome) batch.push(outcome);
      } catch (error) {
        if (!active()) { revision = -1; return; }
        deferred.set(key,Date.now() + (error instanceof RequestError && error.status === 409 ? 15000 : 60000));
      }
      if (Date.now()-start >= 1000) break;
    }
    if (!batch.length) return;
    if (!active() || !await authorize() || !active()) { revision = -1; return; }
    verifyLibraryMount(db,dataDir);
    checkMountedImport(dataDir);
    const notify = reviewTransaction(db,()=>{
      const index = currentIndex(db);
      let notify = false;
      for (const {job,result,failed,localEmpty} of batch) {
        const prior = saved.get(job.key);
        if (job.signature !== target(index,job.key)?.signature || busy(job)) {
          deferred.set(job.key,0);
          if (prior) remove.run(job.key);
          notify ||= !!prior?.proposal;
          continue;
        }
        const now = Date.now(), same = prior?.signature === job.signature;
        const wasVisible = same && prior.proposal != null && Number(prior.expires) > now;
        const failures = failed.size ? (same ? Number(prior.failures) : 0) + 1 : 0;
        const retry = localEmpty ? waitForChange : now + (failed.size ? retryDelay(failures) : refreshAfter);
        let proposal = result, until = now + maxAge;
        if (failed.size && wasVisible) {
          // An outage on one source cannot resurrect another source's
          // withdrawn suggestion or hide a newly verified sibling.
          const previous = JSON.parse(String(prior.proposal)) as Proposal;
          if ('parent' in previous) {
            proposal = previous;
            until = Number(prior.expires);
          } else {
            const fresh = result && 'fields' in result ? result.fields : [];
            ({proposal,until} = retainFields(previous.fields,Number(prior.expires),fresh,job.sources,failed,now));
          }
        }
        const payload = proposal ? JSON.stringify(proposal) : null;
        if (!payload) until = 0;
        save.run(job.key,receiptSignature(job.signature,retry),retry,payload,until,failures);
        if (until) expiry = Math.min(expiry,until);
        // A pane opened after expiry saw no row, even if the new result is identical.
        notify ||= payload !== (prior?.proposal ?? null) || (!!payload && !wasVisible);
      }
      return notify;
    });
    if (notify) changed();
  }
  const run = () => running ??= scan().catch(error=>{
    revision = -1;
    if (!signal.aborted) throw error;
  }).finally(()=>{ running=undefined; processing=0; });
  const timer = setInterval(()=>{
    if (!running) run().catch(()=>{ console.warn('Metadata review preparation deferred.'); });
  },interval);
  timer.unref();
  function status() {
    if (!active()) return {running:false,total:0,pending:0,ready:0,retrying:0,nextRetry:null};
    const failures = retries.get()!;
    return {running:!!running,total:eligible.size,pending:pending.size+processing,ready:ready().size,
      retrying:Number(failures.n),nextRetry:failures.due === null ? null : Number(failures.due)};
  }
  return {ready,openFields,openParents,status,run,async close() {
    clearInterval(timer);
    controller.abort();
    await running;
  }};
}
