import { articleIdentifier } from './article-identifier.ts';
import { availableCitationFields, citationSources, conflictingWorkIDs, corroboratedCitation, documentFields, evidenceOptions, matchesTitle, sameCitationWork, workIdentifiers,
  type Evidence } from './citation-evidence.ts';
import { isSource, sourceTitle } from './duplicate-matching.ts';
import { wrappedFile } from './legacy-parent-files.ts';
import { itemWrite } from './library-writer.ts';
import type { LibraryRuntime } from './library-runtime.ts';
import { currentStamp, hasPendingFileWrites, hasPendingSourceUploads } from './managed-files.ts';
import { fileAttachments } from './parent-citation.ts';
import { lookupCitationRecords, lookupDOIs, readCitationDocument, translatedRecord } from './pdf-citation.ts';
import { currentIndex } from './web-read.ts';
import { schema } from './web-schema.ts';

type Catalog = Pick<LibraryRuntime,'db'|'dataDir'>;
type Data = Record<string,any>;
type Index = ReturnType<typeof currentIndex>;
const blank: Evidence = {fields:{},identifiers:{},structuredDOI:false,text:''};

function sharedIdentifier(a:Data,b:Data) {
  const left = workIdentifiers(a), right = workIdentifiers(b);
  return !conflictingWorkIDs(a,b) && Object.keys(left).some(field=>left[field] === right[field]);
}

function agrees(a:Data,b:Data) {
  if (conflictingWorkIDs(a,b)) return false;
  if (sourceTitle(a) && sourceTitle(b) && !matchesTitle(sourceTitle(a),sourceTitle(b))) return false;
  for (const f of ['edition','volume']) if (a[f] && b[f] && String(a[f]).trim() !== String(b[f]).trim()) return false;
  return true;
}

// An identifier takes precedence. Without one, all plausible title matches
// must reduce to one independently corroborated citation.
function destination(index:Index, work:Data, canCreate:boolean) {
  const matches: string[] = [];
  const identifiers = Object.entries(workIdentifiers(work));
  const possible: string[] = [];
  for (const {key,data} of index.items.values()) {
    if (!isSource(data)) continue;
    const ids = workIdentifiers(data);
    const sameID = identifiers.some(([name,value])=>ids[name] === value);
    if (sameID) {
      if (!agrees(data,work) || (work.itemType && work.itemType !== data.itemType)) return;
      matches.push(key);
    } else if (matchesTitle(sourceTitle(work),sourceTitle(data))) possible.push(key);
  }
  if (matches.length === 1) return {existing:matches[0]};
  if (!matches.length && possible.length===1 && corroboratedCitation(index.items.get(possible[0])!.data,work))
    return {existing:possible[0]};
  if (!matches.length && !possible.length && canCreate) return {existing:undefined};
}

// Scope the bounded lookup cache to one library. Each caller still validates
// the returned identifier and document evidence independently.
export function cachedTranslator(): typeof translatedRecord {
  const cache = new Map<string,{expires:number;record?:Data}>();
  return async (id,operation,signal)=>{
    if (!id || operation!=='search') return translatedRecord(id,operation,signal);
    signal.throwIfAborted();
    const cached = cache.get(id);
    if (cached && cached.expires>Date.now()) return structuredClone(cached.record);
    const record = await translatedRecord(id,operation,signal);
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    cache.set(id,{expires:Date.now()+(record ? 3600000 : 60000),record:structuredClone(record)});
    return record;
  };
}

function rememberFields(library:Catalog,key:string,fields:Data) {
  const save = library.db.prepare('INSERT OR IGNORE INTO nas_filled_fields VALUES(?,?)');
  for (const field of Object.keys(fields)) save.run(key,field);
}

export async function prepareMetadata(library:Catalog, key:string, fileKey:string | undefined, signal:AbortSignal,
  translate:typeof translatedRecord):Promise<(()=>boolean)|undefined> {
  const {db} = library, index = currentIndex(db), item = index.items.get(key)!;
  const standalone = item.data.itemType === 'attachment';
  const parent = standalone ? undefined : item.data;
  const document = fileKey ? await readCitationDocument(library,fileKey,parent || {},signal) : undefined;
  if (document && (document.item.data.deleted || !standalone && document.item.data.parentItem!==key)) return;
  // A conflicting attachment cannot donate fields. The reference can still
  // be looked up independently by its own identifier, with no file evidence.
  const referenceOnly = () => document && parent && sourceTitle(parent) && Object.keys(workIdentifiers(parent)).length
    ? prepareMetadata(library,key,undefined,signal,translate) : undefined;
  if (document?.readError) return referenceOnly();
  const evidence = document?.evidence || blank;
  const local:Data = {...documentFields(evidence),itemType:evidence.itemType};
  // The worker only uses these addresses to derive known identifiers.
  // It never submits article titles or visits arbitrary landing pages.
  const urls = [local.url,item.data.url,document?.item.data.url].filter(url=>!!articleIdentifier(url));
  const dois = lookupDOIs(parent || {},evidence,urls,document?.item.data);
  const hasTitle = !!sourceTitle(local);
  const trustedCover = evidence.source === 'PDF cover' && evidence.itemType === 'bookSection';
  // An explicitly numbered report or a full journal imprint can stand on
  // its own. Unverified DOIs in extracted text never become citation fields.
  const printed = evidence.titles?.some(t=>t.source==='PDF cover' && t.value===local.title);
  const imprint = printed && local.creators?.length && /\b(?:18|19|20)\d{2}\b/.test(local.date || '') &&
    !dois.length && (local.reportNumber || local.publicationTitle && local.volume && local.pages);
  if (imprint && !local.itemType) local.itemType = local.reportNumber ? 'report' : 'journalArticle';
  if (parent && !isSource(parent)) return;
  if (parent && (!agrees(parent,local) || local.itemType && local.itemType !== parent.itemType)) return referenceOnly();
  // A manuscript with no lookup identifier can supply a Document parent.
  // Never use this evidence to select an existing parent or infer a venue.
  const manuscript = standalone && printed && evidence.confirmedByline && !urls.length && !dois.length &&
    !local.itemType && !imprint && !Object.keys(evidence.identifiers).length &&
    local.title.length >= 20 && local.title.split(/\s+/).length >= 4;
  const localMatch = standalone && !dois.length && hasTitle && destination(index,local,false);
  const lookup = localMatch ? undefined : await lookupCitationRecords(parent || {},evidence,urls,signal,undefined,false,!document,
    {manual:false,translate,attachment:document?.item.data});
  const record = lookup?.verifiedIdentifier;
  if (record && parent && !agrees(parent,record)) return;
  if (record && (!agrees(record,local) || local.itemType && local.itemType !== record.itemType)) return referenceOnly();
  const remote = record && (parent && sharedIdentifier(parent,record) ||
    hasTitle && matchesTitle(sourceTitle(local),sourceTitle(record)) ||
    evidence.structuredDOI && sharedIdentifier(local,record) ||
    parent && matchesTitle(sourceTitle(parent),sourceTitle(record)) && lookup?.lookupURL) ? record : undefined;
  const verified = remote && isSource(remote) && sourceTitle(remote) ? remote : undefined;
  const source = citationSources(parent,evidence,verified,undefined,fileKey || key,undefined,lookup?.lookup,
    undefined,lookup?.lookupURL,false,!document);
  const options = evidenceOptions(source.sources);
  if (parent && verified && document && sharedIdentifier(parent,verified) &&
      !source.sources.some(s=>s.label==='Identifier lookup') && !Object.keys(options).length) return referenceOnly();
  const fields:Data = {};
  for (const [name,values] of Object.entries(options)) {
    if (values.length !== 1 || name === 'extra') continue;
    if (parent && name === (schema.itemTypes[parent.itemType].titleField || 'title') && sourceTitle(parent)) continue;
    fields[name] = values[0].value;
  }

  // The caller holds the write lock and has rechecked the job generation.
  return () => {
    const live = currentIndex(db);
    if (live.items.get(key)?.version !== item.version) return false;
    if (document && (currentStamp(document.path) !== document.stamp ||
        live.items.get(document.item.key)?.version !== document.item.version ||
        hasPendingFileWrites(db,[document.item.key]))) return false;
    if (standalone && document) {
      const work = verified || local;
      if (!hasTitle && !evidence.structuredDOI) return false;
      let match;
      if (!verified && !evidence.structuredDOI && evidence.labelledDOI && dois.length === 1) {
        // Offline, an explicit imprint can locate an existing record. Require
        // independent agreement with the PDF before filing. Never write the
        // unverified DOI or use it to create a new record.
        match = destination(live,{...local, DOI:evidence.labelledDOI},false);
        if (!match?.existing || !sameCitationWork(local,live.items.get(match.existing)!.data)) return false;
      } else {
        match = destination(live,work,!!(verified && Object.keys(workIdentifiers(verified)).length || trustedCover || imprint || manuscript));
      }
      if (!match || match.existing && (hasPendingSourceUploads(db,[match.existing]) ||
          db.prepare('SELECT 1 FROM zotero_sync_preserved_items WHERE key=?').get(match.existing))) return false;
      const itemType = work.itemType || source.itemType;
      const create = match.existing ? {} : {itemType,...fields,...availableCitationFields({itemType},work)};
      if (!match.existing && !sourceTitle(create)) return false;
      const backing = wrappedFile(live,key);
      const filed = fileAttachments(library,[{key,version:item.version,backing,file:{
        key:document.item.key,version:document.item.version,stamp:document.stamp,
      }}],create,match.existing);
      if (!match.existing) rememberFields(library,filed.key,create);
      return true;
    }
    if (!parent || !verified && !trustedCover && !corroboratedCitation(parent,local) && !(hasTitle && matchesTitle(sourceTitle(parent),sourceTitle(local)) &&
        (sharedIdentifier(parent,local) || evidence.structuredDOI))) return false;
    const prior = db.prepare('SELECT field FROM nas_filled_fields WHERE item=?').all(key);
    for (const {field} of prior) delete fields[String(field)];
    if (!Object.keys(fields).length) return false;
    itemWrite(db,key,fields,false,parent);
    rememberFields(library,key,fields);
    return true;
  };
}
