import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { isSource, normalizedDOI, sourceTitle } from './duplicate-matching.ts';
import { key as newKey, libraryTransaction, RequestError } from './library.ts';
import type { LibraryRuntime } from './library-runtime.ts';
import { itemWrite, transferPendingMemberships, WriteError, writeItemRecord } from './library-writer.ts';
import { currentStamp, existingManagedFile, hasPendingFileWrites } from './managed-files.ts';
import { parentFieldOptions } from './parent-citation-fields.js';
import { articleURL, availableCitationFields, citationSuggestions, isStoredPDF, matchesTitle, pdfEvidence, translatedRecord } from './pdf-citation.ts';
import { currentIndex } from './web-read.ts';
import { schema } from './web-schema.ts';
import { webVersion } from './web-versions.ts';

type Data = Record<string, any>;
type Source = {key:string; label:string; itemType:string; fields:Data};
type Member = {key:string; version:number; file?:{key:string; version:number; stamp:string}};
type Review = {members:Member[]; sources:Source[]; published?:{key:string; version:number; itemType:string; choices:Data}};

const reviews = new WeakMap<DatabaseSync, Map<string,Review>>();
const emptyEvidence = {fields:{}, identifiers:{}, text:'', structuredDOI:false};
const regularType = (type: unknown): type is string => typeof type === 'string' && Object.hasOwn(schema.itemTypes,type) &&
  !['attachment','annotation','note'].includes(type);

function standalone(index: ReturnType<typeof currentIndex>, key: string) {
  const item = index.items.get(key);
  if (!item || item.data.itemType !== 'attachment' || item.data.parentItem || item.data.deleted || item.data.linkMode === 'embedded_image') {
    throw new RequestError(409,'Select standalone attachments from the same library.');
  }
  return item;
}

function checkMembers(library: LibraryRuntime, members: Member[]) {
  const index = currentIndex(library.db);
  for (const member of members) {
    if (standalone(index,member.key).version !== member.version) throw new RequestError(409,'The selection changed. Review it again.');
    if (member.file) {
      const {key,version,stamp} = member.file;
      const stored = index.files.get(key), item = index.items.get(key);
      let liveStamp: string | undefined;
      if (stored && item?.version === version) {
        try { liveStamp = currentStamp(existingManagedFile(library.dataDir,stored.path)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      if (stamp !== liveStamp) throw new RequestError(409,'A reviewed PDF changed. Review the selection again.');
    }
  }
  return index;
}

function recordType(record: Data | undefined) {
  return record && isSource(record) && regularType(record.itemType) ? record.itemType : undefined;
}

async function sourceMetadata(library: LibraryRuntime, member: Member, signal: AbortSignal) {
  const index = currentIndex(library.db), child = standalone(index,member.key);
  let key = member.key;
  // Some legacy captures keep the stored PDF beneath a standalone attachment wrapper.
  if (!index.files.has(key)) {
    const backing = (index.children.get(key) || []).filter(k => index.files.has(k) && isStoredPDF(index.items.get(k)!.data) && !index.items.get(k)!.data.deleted);
    if (backing.length === 1) key = backing[0];
  }
  const file = index.items.get(key)!;
  const sources: Source[] = [];
  const source = (label:string, itemType:string, fields:Data) => {
    if (Object.keys(fields).length) sources.push({key:member.key,label,itemType,fields});
  };
  const url = articleURL(child.data.url, file.data.url);
  const document = index.files.has(key) && isStoredPDF(file.data)
    ? await pdfEvidence(library,key,{url},signal) : undefined;
  if (document) member.file = {key,version:file.version,stamp:document.stamp};
  const evidence = document?.evidence || emptyEvidence;
  const retrieved = document?.verifiedIdentifier;
  const page = document ? document.pageRecord : await translatedRecord(url,'web',signal);

  // A standalone item has no parent citation to help identify a work. Compare
  // returned records with the actual page heading, title or document identifier.
  const hint = evidence.fields.title || '';
  const corroborated = (record: Data) => {
    if (!recordType(record)) return false;
    const doi = normalizedDOI(record.DOI), embedded = normalizedDOI(evidence.fields.DOI);
    if (doi && embedded && doi !== embedded) return false;
    if (matchesTitle(hint, sourceTitle(record)) || (doi && doi === embedded && evidence.structuredDOI)) return true;
    const printed = String(sourceTitle(record) || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(' ');
    if (printed && (' ' + evidence.text + ' ').includes(' ' + printed + ' ')) return true;
    // For a saved source page alone, a single bibliographic result is evidence;
    // a generic web capture needs a matching descriptive attachment title.
    return !hint && record === page && (record.itemType !== 'webpage' || matchesTitle(child.data.title, record.title));
  };
  const records = [page,retrieved].filter((r): r is Data => !!r && corroborated(r));
  const type = records[0]?.itemType || (evidence.fields.reportNumber ? 'report' :
    evidence.fields.publicationTitle || evidence.fields.ISSN ? 'journalArticle' : evidence.identifiers.ISBN ? 'book' : 'document');
  for (const title of document?.evidence.titles || []) source(title.source,type,{title:title.value});
  for (const record of records) {
    const fields = availableCitationFields({itemType:record.itemType},record);
    source(record === page ? 'Publisher page' : 'Identifier lookup',record.itemType,fields);
  }
  source('PDF',type,citationSuggestions({itemType:type},evidence));
  const attachmentTitle = String(child.data.title || '').trim();
  const filename = String(child.data.filename || '');
  const useFilename = filename && (!attachmentTitle || attachmentTitle === filename || /^(?:full text )?pdf$/i.test(attachmentTitle));
  const fallback = useFilename ? filename.replace(/\.[^.]+$/, '') || filename : attachmentTitle || child.data.url || '';
  return {sources,type,fallback:{key:member.key,label:useFilename ? 'Filename' : 'Attachment',itemType:'document',fields:{title:fallback}}};
}

export async function previewParentCitation(library: LibraryRuntime, keys: unknown, signal: AbortSignal) {
  if (!Array.isArray(keys) || !keys.length || !keys.every(k=>typeof k === 'string' && /^[\w-]{1,128}$/.test(k)) ||
      new Set(keys).size !== keys.length) throw new RequestError(400,'Select distinct attachment keys.');
  const index = currentIndex(library.db);
  const members: Member[] = keys.map(key=>({key,version:standalone(index,key).version}));
  const results: Awaited<ReturnType<typeof sourceMetadata>>[] = [];
  // Bound the number of simultaneous PDF workers even for a large selection.
  for (let start=0; start<members.length; start+=3) {
    signal.throwIfAborted();
    results.push(...await Promise.all(members.slice(start,start+3).map(member=>sourceMetadata(library,member,signal))));
  }
  checkMembers(library,members);
  const sources = results.flatMap(r=>r.sources);
  if (!sources.some(s=>sourceTitle({...s.fields,itemType:s.itemType}))) {
    sources.push(...results.map(r=>r.fallback).filter(s=>s.fields.title));
  }
  if (!sources.length) throw new RequestError(422,'No citation metadata or attachment title was available.');
  const itemType = results.find(r=>r.type !== 'document')?.type || 'document';
  const token = randomUUID(), cache = reviews.get(library.db) || new Map<string,Review>();
  if (cache.size >= 64) cache.delete(cache.keys().next().value!);
  cache.set(token,{members,sources});
  reviews.set(library.db,cache);
  return {token,sources,itemType};
}

export function createParentCitation(library: LibraryRuntime, input: Data) {
  const {db} = library, {token,itemType,choices} = input;
  const review = reviews.get(db)?.get(token);
  if (!review) throw new RequestError(409,'Reopen the parent review for the selected attachments.');
  if (!regularType(itemType) || !choices || typeof choices !== 'object' || Array.isArray(choices)) {
    throw new RequestError(400,'Choose a valid parent item type and citation fields.');
  }
  if (review.published) {
    if (review.published.itemType !== itemType || !isDeepStrictEqual(review.published.choices,choices)) {
      throw new RequestError(409,'This review already created a parent.');
    }
    return {key:review.published.key,version:review.published.version};
  }
  const options = parentFieldOptions(review.sources,itemType,schema);
  const fields: Data = {itemType};
  if (Object.keys(choices).some(f=>!Object.hasOwn(options,f))) throw new RequestError(400,'Unknown citation field.');
  for (const [field, candidates] of Object.entries(options) as [string,{value:unknown}[]][]) {
    const selected = choices[field] ?? 0;
    if (!Number.isSafeInteger(selected) || !candidates[selected]) throw new RequestError(400,'Unknown citation choice.');
    fields[field] = candidates[selected].value;
  }
  if (!sourceTitle(fields)) throw new RequestError(400,'Choose a title for the new parent.');
  const result = libraryTransaction(db,()=>{
    const index = checkMembers(library,review.members);
    const ids = review.members.map(m=>m.key);
    if (hasPendingFileWrites(db,ids)) throw new RequestError(409,'An attachment upload is in progress. Review the selection after it finishes.');
    const parent = newKey(db);
    const collections = [...new Set(ids.flatMap(id=>index.items.get(id)!.data.collections || []))];
    try {
      itemWrite(db,parent,{...fields,collections},false,undefined);
      transferPendingMemberships(db,ids,parent);
      for (const id of ids) {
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
  });
  review.published = {...result,itemType,choices};
  return result;
}
