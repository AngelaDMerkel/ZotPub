import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { articleIdentifier } from './article-identifier.ts';
import { cachedTranslator } from './automatic-metadata.ts';
import { workIdentifiers } from './citation-evidence.ts';
import { isSource } from './duplicate-matching.ts';
import { wrappedFile } from './legacy-parent-files.ts';
import { RequestError, transaction, verifyLibraryMount } from './library.ts';
import { currentStamp, existingManagedFile, hasPendingFileWrites, hasPendingSourceUploads, pendingFileItems } from './managed-files.ts';
import { isStoredPDF, isStoredSnapshot } from './metadata-review.ts';
import { openParentReview, prepareParentReview, type PreparedParentReview } from './parent-citation.ts';
import { openFieldReview, prepareFieldReview, reviewCatalog, type PreparedFieldReview, type translatedRecord } from './pdf-citation.ts';
import { checkMountedImport } from './strict-duplicates.ts';
import { currentIndex } from './web-read.ts';
import { webVersion } from './web-versions.ts';

type Index = ReturnType<typeof currentIndex>;
type Proposal = {parent:PreparedParentReview} | {fields:PreparedFieldReview[]};
type Options = {
  interval?:number;
  translate?:typeof translatedRecord;
  canReview?:()=>boolean;
  authorize?:()=>Promise<boolean>;
};
const hour = 3600000;

// The cache is per catalog. It contains only proposals, never reusable write
// tokens. Its writes do not change item versions or the synchronization clock.
export function metadataQueue(db:DatabaseSync, dataDir:string, changed:()=>void, options:Options={}) {
  const {interval=1500, translate=cachedTranslator(), canReview=()=>true, authorize=async()=>true} = options;
  const library = {db,dataDir}, catalog = reviewCatalog(db);
  const controller = new AbortController(), {signal} = controller;
  // Some older standalone attachments exist only in the file overlay.
  // Prune by the effective item graph, not a foreign key to the items table.
  db.exec(`CREATE TABLE IF NOT EXISTS nas_metadata_reviews(
    item TEXT PRIMARY KEY,
    signature TEXT NOT NULL, retry INTEGER NOT NULL, proposal TEXT CHECK(proposal IS NULL OR json_valid(proposal)))`);
  const saved = db.prepare('SELECT signature,proposal FROM nas_metadata_reviews WHERE item=?');
  const visible = db.prepare('SELECT item,signature FROM nas_metadata_reviews WHERE proposal IS NOT NULL');
  const inventory = db.prepare('SELECT item,signature,retry,proposal IS NOT NULL AS visible FROM nas_metadata_reviews');
  const save = db.prepare('INSERT OR REPLACE INTO nas_metadata_reviews VALUES(?,?,?,?)');
  const remove = db.prepare('DELETE FROM nas_metadata_reviews WHERE item=?');
  let revision = -1, next = 0, running:Promise<void>|undefined;
  let pending:string[] = [];
  let uploads = '';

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
    for (const id of files) {
      const file = index.files.get(id), child = index.items.get(id);
      if (!file || !child || child.data.deleted || !isStoredPDF(child.data) && !isStoredSnapshot(child.data)) continue;
      let stamp;
      try { stamp = currentStamp(existingManagedFile(dataDir,file.path)); }
      catch { continue; } // Unavailable files remain registered for recovery.
      if (!stamp) continue;
      inputs.push([id,child.version,file.path,stamp]);
      sources.push(id);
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
    for (const row of visible.iterate()) {
      const key = String(row.item);
      if (blocked.has(key)) continue;
      const job = target(index,key);
      if (job && job.signature === row.signature) result.add(key);
      else next = 0;
    }
    return result;
  }

  function stale():never {
    next = 0;
    throw new RequestError(409,'The metadata suggestions changed. Reopen Metadata Review.');
  }
  function proposal(key:string):Proposal {
    if (!active()) throw new RequestError(403,'Metadata review is unavailable for this library.');
    verifyLibraryMount(db,dataDir);
    const job = target(currentIndex(db),key), row = saved.get(key);
    if (!row?.proposal || !job || row.signature !== job.signature || busy(job)) stale();
    return JSON.parse(String(row.proposal));
  }
  function openFields(key:string, source:string|null=null) {
    const entry = proposal(key);
    if (!('fields' in entry)) stale();
    const review = source ? entry.fields.find(field=>field.key === source) : entry.fields[0];
    if (!review || review.parent !== key) stale();
    const index = currentIndex(db);
    const sources = entry.fields.map(({key:id})=>{
      const data = index.items.get(id)!.data;
      return {key:id, name:id === key ? 'Reference lookup' : data.filename || data.title || id};
    });
    return {...openFieldReview(library,review),sources};
  }
  function openParents(keys:unknown) {
    if (!Array.isArray(keys) || !keys.length || keys.some(key=>typeof key !== 'string') || new Set(keys).size !== keys.length)
      throw new RequestError(400,'Select distinct attachment keys.');
    return openParentReview(library,keys.map(key=>{
      const entry = proposal(key);
      if (!('parent' in entry) || entry.parent.key !== key) stale();
      return entry.parent;
    }));
  }

  // Never run a title search or fetch a landing page in the background.
  async function prepare(job:Target) {
    let unavailable = false;
    const lookup:typeof translatedRecord = async (id,operation,abort)=>{
      if (!active() || operation !== 'search') throw new RequestError(409,'Metadata lookup paused.');
      const record = await translate(id,operation,abort);
      if (!record) unavailable = true;
      return record;
    };
    let result:Proposal|undefined;
    if (job.standalone) {
      const parent = await prepareParentReview(library,job.key,signal,lookup);
      if (parent) result = {parent};
    } else {
      const fields:PreparedFieldReview[] = [];
      for (const key of job.sources) {
        if (!active()) return;
        const review = await prepareFieldReview(library,key,signal,lookup);
        if (review) fields.push(review);
      }
      if (fields.length) result = {fields};
    }
    return {job, result, retry:Date.now() + (unavailable ? hour : 24*hour)};
  }

  async function plan(version:number) {
    const index = currentIndex(db);
    const prior = new Map(inventory.all().map(row=>[String(row.item),row]));
    const work:string[] = [];
    let due = Date.now()+5*60_000;
    let count = 0;
    for (const [key,item] of index.items) {
      if (item.data.parentItem || item.data.deleted) continue;
      if (++count%128 === 0) await yieldToRequests();
      if (!active()) return;
      const job = target(index,key);
      if (!job) continue;
      const row = prior.get(key);
      prior.delete(key);
      if (job.signature !== row?.signature || Number(row.retry) <= Date.now()) work.push(key);
      else due = Math.min(due,Number(row.retry));
    }
    // The worker yields during large scans. A library change in that time
    // requires a fresh plan before pruning records or issuing lookups.
    if (prior.size) {
      if (!await authorize() || !active()) { revision = -1; return; }
      verifyLibraryMount(db,dataDir);
      checkMountedImport(dataDir);
      const removed = transaction(db,()=>{
        if (webVersion(db) !== version) return false;
        let notify = false;
        for (const [key,row] of prior) {
          remove.run(key);
          notify ||= !!row.visible;
        }
        return notify;
      });
      if (removed) changed();
    }
    pending = work.reverse();
    next = due;
    revision = version;
  }

  async function scan() {
    if (!active()) return;
    // Upload cancellation or expiry need not move the library clock.
    const currentUploads = pendingFileItems(db).sort().join(',');
    if (uploads !== currentUploads) {
      uploads = currentUploads;
      next = 0;
      changed();
    }
    const version = webVersion(db);
    if (!pending.length && revision === version && Date.now() < next) return;
    verifyLibraryMount(db,dataDir);
    checkMountedImport(dataDir);
    if (!pending.length || revision !== version) await plan(version);
    if (!active() || revision !== webVersion(db)) return;
    const batch:NonNullable<Awaited<ReturnType<typeof prepare>>>[] = [];
    const start = Date.now();
    // Do not hold a SQLite transaction across parsing or provider requests.
    for (let i=0; i<8 && pending.length && active(); i++) {
      const job = target(currentIndex(db),pending.pop()!);
      if (!job) continue;
      if (busy(job)) { next = Math.min(next,Date.now()+15000); continue; }
      try {
        const outcome = await prepare(job);
        if (outcome) batch.push(outcome);
      } catch (error) {
        if (!active()) { revision = -1; return; }
        next = Math.min(next,Date.now() + (error instanceof RequestError && error.status === 409 ? 15000 : 60000));
      }
      if (Date.now()-start >= 1000) break;
    }
    if (!batch.length) return;
    if (!active() || !await authorize() || !active()) { revision = -1; return; }
    verifyLibraryMount(db,dataDir);
    checkMountedImport(dataDir);
    const notify = transaction(db,()=>{
      const index = currentIndex(db);
      let notify = false;
      for (const {job,result,retry} of batch) {
        const prior = saved.get(job.key);
        if (job.signature !== target(index,job.key)?.signature || busy(job)) {
          next = 0;
          if (prior) remove.run(job.key);
          notify ||= !!prior?.proposal;
          continue;
        }
        const payload = result ? JSON.stringify(result) : null;
        save.run(job.key,job.signature,retry,payload);
        notify ||= payload !== (prior?.proposal ?? null) || !!payload && job.signature !== prior?.signature;
      }
      return notify;
    });
    if (notify) changed();
  }
  const run = () => running ??= scan().catch(error=>{
    revision = -1;
    if (!signal.aborted) throw error;
  }).finally(()=>{ running=undefined; });
  const timer = setInterval(()=>{
    if (!running) run().catch(()=>{ next=0; console.warn('Metadata review preparation deferred.'); });
  },interval);
  timer.unref();
  return {ready,openFields,openParents,run,async close() {
    clearInterval(timer);
    controller.abort();
    await running;
  }};
}
