import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { transferConnectorFiling } from './connector.ts';
import { sourceTitle } from './duplicate-matching.ts';
import { key as newKey, libraryTransaction, RequestError } from './library.ts';
import type { LibraryRuntime } from './library-runtime.ts';
import { itemWrite, transferPendingMemberships, WriteError, writeItemRecord } from './library-writer.ts';
import { currentStamp, existingManagedFile, hasPendingFileWrites } from './managed-files.ts';
import { parentFieldOptions } from './parent-citation-fields.js';
import { articleURL, isStoredPDF, pdfEvidence, lookupCitationRecords } from './pdf-citation.ts';
import { citationSources, sameCitationWork, workIdentifiers, type CitationSource, type Evidence } from './citation-evidence.ts';
import { moveWrappedFile, wrappedFile } from './legacy-parent-files.ts';
import { currentIndex } from './web-read.ts';
import { schema } from './web-schema.ts';
import { webVersion } from './web-versions.ts';

type Data = Record<string, any>;
type Work = {id:string; title:string; identifier:string; itemType:string};
type Member = {key:string; version:number; backing?:string; file?:{key:string; version:number; stamp:string}};
type Review = {members:Member[]; sources:CitationSource[]; works:Work[]; published?:{key:string; version:number; work:string; itemType:string; choices:Data}};

const reviews = new WeakMap<DatabaseSync, Map<string,Review>>();
const emptyEvidence: Evidence = {fields:{}, identifiers:{}, text:'', structuredDOI:false};
const regularType = (type: unknown): type is string => typeof type === 'string' && Object.hasOwn(schema.itemTypes,type) &&
  !['attachment','annotation','note'].includes(type);

function standalone(index: ReturnType<typeof currentIndex>, key: string) {
  const item = index.items.get(key);
  if (!item || item.data.itemType !== 'attachment' || item.data.parentItem || item.data.deleted || item.data.linkMode === 'embedded_image') {
    throw new RequestError(409,'Select standalone attachments from the same library.');
  }
  return item;
}

function checkMembers(library: Pick<LibraryRuntime,'db'|'dataDir'>, members: Member[]) {
  const index = currentIndex(library.db);
  for (const member of members) {
    if (standalone(index,member.key).version !== member.version) throw new RequestError(409,'The selection changed. Review it again.');
    if (wrappedFile(index,member.key) !== member.backing) throw new RequestError(409,'The backing attachment changed. Review the selection again.');
    if (member.file) {
      const {key,version,stamp} = member.file;
      const stored = index.files.get(key), item = index.items.get(key);
      let liveStamp: string | undefined;
      if (stored && item?.version === version) {
        try { liveStamp = currentStamp(existingManagedFile(library.dataDir,stored.path)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      if (stamp !== liveStamp) {
        const name = item?.data.filename || item?.data.title || key;
        throw new RequestError(409,`The reviewed PDF “${name}” (${key}) changed or is missing. Review the selection again.`);
      }
    }
  }
  return index;
}

async function sourceMetadata(library: LibraryRuntime, member: Member, signal: AbortSignal) {
  const index = currentIndex(library.db), child = standalone(index,member.key);
  member.backing = wrappedFile(index,member.key);
  const key = member.backing || member.key;
  const file = index.items.get(key)!;
  const url = articleURL(child.data.url, file.data.url);
  const document = index.files.has(key) && isStoredPDF(file.data)
    ? await pdfEvidence(library,key,{url},signal) : undefined;
  if (document) member.file = {key,version:file.version,stamp:document.stamp};
  const evidence = document?.evidence || emptyEvidence;
  const {verifiedIdentifier, pageRecord, lookup, lookupURL, pageURL} = document ||
    await lookupCitationRecords({},evidence,url ? [url] : [],signal,child.data.title,false,false,
      {manual:true, attachment:child.data});
  const {sources,itemType,identity} = citationSources(undefined,evidence,verifiedIdentifier,pageRecord,key,pageURL,lookup,child.data.title,lookupURL);
  const attachmentTitle = String(child.data.title || '').trim();
  const filename = String(child.data.filename || '');
  const useFilename = filename && (!attachmentTitle || attachmentTitle === filename || /^(?:full text )?pdf$/i.test(attachmentTitle));
  const fallback = useFilename ? filename.replace(/\.[^.]+$/, '') || filename : attachmentTitle || child.data.url || '';
  return {sources,itemType,identity,key:member.key,fallback:{key:member.key,label:useFilename ? 'Filename' : 'Attachment',itemType:'document',fields:{title:fallback}}};
}

// Establish works with identifiers first. An unidentified attachment joins
// an identified work only when exactly one group fits every known identifier.
export function groupCitationWorks(results: Awaited<ReturnType<typeof sourceMetadata>>[]) {
  let contributors = results.filter(r=>r.sources.length);
  if (!contributors.length) contributors = results.filter(r=>r.fallback.fields.title).map(r=>({
    ...r, sources:[r.fallback], identity:{itemType:'document',title:r.fallback.fields.title},
  }));
  const ids = new Map(contributors.map(r=>[r,workIdentifiers(r.identity)]));
  type Group = typeof contributors;
  function combine(groups:Group[], requireIdentifier:boolean) {
    const pending = new Set(groups), combined:Group[] = [];
    function compatible(left:Group, right:Group) {
      return left.every(a=>right.every(b=>sameCitationWork(a.identity,b.identity) &&
        (!requireIdentifier || Object.keys(ids.get(a)!).some(k=>ids.get(a)![k] === ids.get(b)![k]))));
    }
    for (const seed of pending) {
      const connected = [seed];
      pending.delete(seed);
      for (const group of connected) {
        for (const peer of pending) if (compatible(group,peer)) {
          connected.push(peer);
          pending.delete(peer);
        }
      }
      // An ambiguous bridge connects two incompatible works. Keep their
      // existing groups intact so its evidence requires an explicit choice.
      if (connected.every((g,i)=>connected.slice(i+1).every(peer=>compatible(g,peer)))) {
        combined.push(connected.flat());
      } else for (const group of connected) combined.push(group);
    }
    return combined;
  }
  const ordered = [...contributors].sort((a,b)=>Object.keys(ids.get(b)!).length - Object.keys(ids.get(a)!).length ||
    a.key.localeCompare(b.key));
  const identified = combine(ordered.map(r=>[r]),true);
  const groups = combine(identified,false);
  const sources:CitationSource[] = [], works:Work[] = [];
  for (const group of groups) {
    const first = group[0], id = first.key;
    const identity = group.find(peer=>sourceTitle(peer.identity))?.identity;
    const typed = group.find(peer=>!['document','webpage'].includes(peer.itemType)) || first;
    works.push({id,itemType:typed.itemType,title:identity && sourceTitle(identity) || first.fallback.fields.title || id,
      identifier:Object.values(workIdentifiers(first.identity))[0] || id});
    for (const peer of group) {
      for (const source of peer.sources) sources.push({...source,work:id});
      if (!identity && peer.fallback.fields.title) sources.push({...peer.fallback,work:id});
    }
  }
  return {sources,works};
}

export async function previewParentCitation(library: LibraryRuntime, keys: unknown, signal: AbortSignal) {
  if (!Array.isArray(keys) || !keys.length || !keys.every(k=>typeof k === 'string' && /^[\w-]{1,128}$/.test(k)) ||
      new Set(keys).size !== keys.length) throw new RequestError(400,'Select distinct attachment keys.');
  // The Web Library can select an upload as soon as its metadata exists.
  // Wait for registration and placement before taking the review snapshot.
  for (let attempt=0; hasPendingFileWrites(library.db,keys); attempt++) {
    if (attempt >= 30) throw new RequestError(409,'An attachment upload is in progress. Review the selection after it finishes.');
    await delay(100,undefined,{signal});
  }
  await library.naming?.flush();
  signal.throwIfAborted();
  const index = currentIndex(library.db);
  const members: Member[] = keys.map(key=>({key,version:standalone(index,key).version}));
  const results: Awaited<ReturnType<typeof sourceMetadata>>[] = [];
  // Bound the number of simultaneous PDF workers even for a large selection.
  for (let start=0; start<members.length; start+=3) {
    signal.throwIfAborted();
    results.push(...await Promise.all(members.slice(start,start+3).map(member=>sourceMetadata(library,member,signal))));
  }
  checkMembers(library,members);
  const {sources,works} = groupCitationWorks(results);
  if (!works.length) throw new RequestError(422,'No citation metadata or attachment title was available.');
  const itemType = works[0].itemType;
  const token = randomUUID(), cache = reviews.get(library.db) || new Map<string,Review>();
  if (cache.size >= 64) cache.delete(cache.keys().next().value!);
  cache.set(token,{members,sources,works});
  reviews.set(library.db,cache);
  return {token,sources,works,itemType};
}

export function createParentCitation(library: LibraryRuntime, input: Data) {
  const {db} = library, {token,itemType,choices} = input;
  const review = reviews.get(db)?.get(token);
  if (!review) throw new RequestError(409,'Reopen the parent review for the selected attachments.');
  if (!regularType(itemType) || !choices || typeof choices !== 'object' || Array.isArray(choices)) {
    throw new RequestError(400,'Choose a valid parent item type and citation fields.');
  }
  const work = input.work ?? (review.works.length === 1 ? review.works[0].id : undefined);
  if (!review.works.some(w=>w.id === work)) throw new RequestError(400,'Choose the work this parent describes.');
  if (review.published) {
    if (review.published.work !== work || review.published.itemType !== itemType || !isDeepStrictEqual(review.published.choices,choices)) {
      throw new RequestError(409,'This review already created a parent.');
    }
    return {key:review.published.key,version:review.published.version};
  }
  const options = parentFieldOptions(review.sources,itemType,schema,work);
  const fields: Data = {itemType};
  if (Object.keys(choices).some(f=>!Object.hasOwn(options,f))) throw new RequestError(400,'Unknown citation field.');
  for (const [field, candidates] of Object.entries(options) as [string,{value:unknown}[]][]) {
    const selected = choices[field] ?? 0;
    if (!Number.isSafeInteger(selected) || !candidates[selected]) throw new RequestError(400,'Unknown citation choice.');
    if (candidates[selected].value !== null) fields[field] = candidates[selected].value;
  }
  if (!sourceTitle(fields)) throw new RequestError(400,'Choose a title for the new parent.');
  const result = libraryTransaction(db,()=>fileAttachments(library,review.members,fields));
  review.published = {...result,work,itemType,choices};
  return result;
}

// Called under the same write lock as the manual review or automatic match.
export function fileAttachments(library: Pick<LibraryRuntime,'db'|'dataDir'>, members: Member[], fields: Data, existing?: string) {
    const {db} = library;
    const index = checkMembers(library,members);
    const ids = members.map(m=>m.key);
    if (hasPendingFileWrites(db,members.flatMap(m=>m.backing ? [m.key,m.backing] : [m.key]))) throw new RequestError(409,'An attachment upload is in progress. Review the selection after it finishes.');
    const parent = existing || newKey(db);
    const current = existing ? index.items.get(parent)?.data : undefined;
    if (existing && (!current || !regularType(current.itemType) || current.deleted || current.parentItem))
      throw new RequestError(409,'The destination reference changed.');
    const collections = [...new Set([...(current?.collections || []),...ids.flatMap(id=>index.items.get(id)!.data.collections || [])])];
    try {
      if (!current || collections.length !== current.collections.length) itemWrite(db,parent,{...fields,collections},false,current);
      transferConnectorFiling(db,ids,parent);
      transferPendingMemberships(db,ids,parent);
      for (const {key:id,backing} of members) {
        if (backing) { moveWrappedFile(db,index,id,backing,parent,library.dataDir); continue; }
        const item = index.items.get(id)!;
        // Promote a legacy overlay-only attachment so the shared writer can
        // move its stored owner and preserve its original key and metadata.
        if (index.files.has(id) && !db.prepare('SELECT 1 FROM items WHERE id=?').get(id)) {
          writeItemRecord(db,id,item.data,item.updated,true);
        }
        itemWrite(db,id,{parentItem:parent,collections:[]},false,item.data);
      }
    } catch (error) {
      if (error instanceof WriteError) throw new RequestError(error.status,error.message);
      throw error;
    }
    return {key:parent,version:webVersion(db)};
}
