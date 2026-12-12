import { RequestError } from './catalog-storage.ts';
import { sourceTitle } from './duplicate-matching.ts';
import { currentStamp, existingManagedFile } from './managed-files.ts';
import { readCitationDocument, translationOutcome, type LookupOutcome, type translatedRecord } from './pdf-citation.ts';
import { currentIndex } from './catalog.ts';

type Catalog = Parameters<typeof readCitationDocument>[0];
type Document = Awaited<ReturnType<typeof readCitationDocument>>;
type Lookup = (id:string, signal:AbortSignal) => Promise<LookupOutcome>;
type Task<T> = (signal:AbortSignal) => Promise<T>;
type Flight<T> = {controller:AbortController; result:Promise<T>; consumers:number};

// Bound parsing and outgoing identifier work together. Pending work holds no
// file descriptors or database transactions. Interactive lookups are separate.
function limiter(limit:number) {
  let active = 0;
  const waiting = new Set<()=>void>();
  return async function run<T>(task:Task<T>, signal:AbortSignal) {
    signal.throwIfAborted();
    if (active >= limit) await new Promise<void>((resolve,reject)=>{
      const resume = () => {
        waiting.delete(resume);
        signal.removeEventListener('abort',cancel);
        resolve();
      };
      const cancel = () => { waiting.delete(resume); reject(signal.reason); };
      waiting.add(resume);
      signal.addEventListener('abort',cancel,{once:true});
    });
    else active++;
    try {
      signal.throwIfAborted();
      return await task(signal);
    } finally {
      const next = waiting.values().next().value;
      if (next) next(); // Pass this slot directly to the oldest waiter.
      else active--;
    }
  };
}

const schedule = limiter(2);

// The owner of the last waiter cancels the underlying work. A cancelled job
// cannot capture the next caller, even if the provider has not yet settled.
function sharedTasks<T>() {
  const flights = new Map<string,Flight<T>>();
  return async (key:string, task:Task<T>, signal:AbortSignal) => {
    signal.throwIfAborted();
    let flight = flights.get(key);
    if (!flight) {
      const controller = new AbortController();
      const result = schedule(task,controller.signal).finally(()=>{
        if (flights.get(key)?.controller === controller) flights.delete(key);
      });
      flight = {controller,result,consumers:0};
      flights.set(key,flight);
    }
    flight.consumers++;
    let cancel:()=>void;
    try {
      const stopped = new Promise<never>((_,reject)=>{
        cancel = () => reject(signal.reason);
        if (signal.aborted) cancel();
        else signal.addEventListener('abort',cancel,{once:true});
      });
      return await Promise.race([flight.result,stopped]);
    } finally {
      signal.removeEventListener('abort',cancel!);
      if (--flight.consumers === 0 && flights.get(key) === flight) {
        flights.delete(key);
        flight.controller.abort();
      }
    }
  };
}

export function retryDelay(failures:number) {
  return Math.min(60,2 ** (failures-1)) * 60_000;
}

// One instance per open catalog. Only identifier responses are cached after
// completion. The parsed PDF text is discarded with the last consumer.
export function metadataEvidence(library:Catalog, options:{
  lookup?:Lookup; read?:typeof readCitationDocument; allowed?:()=>boolean;
} = {}) {
  const {lookup = (id,signal)=>translationOutcome(id,'search',signal), read = readCitationDocument, allowed = ()=>true} = options;
  const results = new Map<string,{expires:number; outcome:LookupOutcome}>();
  const requests = sharedTasks<LookupOutcome>(), documents = sharedTasks<Document>();
  function checkAccess() {
    if (!allowed()) throw new RequestError(409,'Metadata access changed.');
  }
  function translator(onFailure:()=>void, unavailable?:Set<string>):typeof translatedRecord {
    return async (id,operation,signal)=>{
      if (!id || operation !== 'search') throw new RequestError(409,'Only identifier searches run in the background.');
      signal.throwIfAborted();
      checkAccess();
      // Sequential sources in this pass can ask for the same DOI after the
      // first request has failed. Each source still needs its own retry flag.
      if (unavailable?.has(id)) { onFailure(); return; }
      const transient = () => { unavailable?.add(id); onFailure(); };
      const saved = results.get(id);
      let answer:LookupOutcome;
      try {
        answer = saved && saved.expires > Date.now() ? saved.outcome : await requests(id,async shared=>{
          checkAccess();
          const outcome = await lookup(id,shared);
          shared.throwIfAborted();
          checkAccess();
          if (outcome.kind !== 'transient') {
            if (results.size >= 128) results.delete(results.keys().next().value!);
            const lifetime = outcome.kind === 'match' ? 3600000 : 60000;
            results.set(id,{expires:Date.now()+lifetime,outcome});
          }
          return outcome;
        },signal);
      } catch (error) {
        if (signal.reason?.name === 'TimeoutError') transient();
        throw error;
      }
      if (answer.kind === 'transient') transient();
      return answer.kind === 'match' ? structuredClone(answer.record) : undefined;
    };
  }
  const readDocument:typeof readCitationDocument = async (catalog,key,source,signal)=>{
    if (catalog.db !== library.db || catalog.dataDir !== library.dataDir) throw new RequestError(409,'Wrong citation catalog.');
    checkAccess();
    const revision = () => {
      const index = currentIndex(catalog.db), child = index.items.get(key), file = index.files.get(key);
      if (!child || !file || child.data.deleted) throw new RequestError(409,'The citation source changed.');
      const parent = index.items.get(child.data.parentItem);
      const stamp = currentStamp(existingManagedFile(catalog.dataDir,file.path));
      const page = source.url === child.data.url ? undefined : source.url;
      return JSON.stringify([key,child.version,parent?.key,parent?.version,file.path,stamp,sourceTitle(source),page]);
    };
    const identity = revision();
    const result = await documents(identity,async shared=>{
      checkAccess();
      if (revision() !== identity) throw new RequestError(409,'The citation source changed.');
      return read(catalog,key,source,shared);
    },signal);
    if (revision() !== identity) throw new RequestError(409,'The citation source changed.');
    return result;
  };
  return {translator,readDocument};
}
export type MetadataEvidence = ReturnType<typeof metadataEvidence>;
