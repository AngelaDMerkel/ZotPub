import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, fstatSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { archivedMemberReader } from './archived-member.ts';
import { openPrimary } from './attachment-download.ts';
import { isStoredPDF, isStoredSnapshot } from './metadata-review.ts';
export { isStoredPDF } from './metadata-review.ts';
import { articleIdentifier } from './article-identifier.ts';
import { crossrefTitleCandidates, translateCitationText, CitationTranslationError } from './citation-translation.ts';
import { citationTitleQuery } from './citation-title.js';
import { bookISBN, citationText, isSource, normalizedDOI, sourceTitle } from './duplicate-matching.ts';
import { libraryTransaction, RequestError } from './library.ts';
import { apiPrefix, localLibrary } from './library-scope.ts';
import { itemWrite, WriteError } from './library-writer.ts';
import type { LibraryRuntime } from './library-runtime.ts';
import { currentStamp, fileStamp, hasPendingFileWrites } from './managed-files.ts';
import { currentIndex } from './catalog.ts';
import { schema } from './web-schema.ts';
import { objectVersion } from './web-versions.ts';

type Data = Record<string, any>;
import { citationDOI, citationSources, documentFields, evidenceOptions, matchesBibliography, matchesTitle,
  workIdentifiers, type Evidence, type CitationOption } from './citation-evidence.ts';
type Catalog = {db:DatabaseSync; dataDir:string};
type Review = { key: string; parent: string; parentVersion: number; childVersion: number; stamp?: string; options: Record<string,CitationOption[]> };
export type PreparedFieldReview = Readonly<Review & {catalog:string}>;
type OpenReview = Review & {validate?:()=>void};
const reviews = new WeakMap<DatabaseSync, Map<string, OpenReview>>();
const script = fileURLToPath(new URL('../scripts/pdf_citation.py', import.meta.url));

export function reviewCatalog(db: DatabaseSync) {
  const identity = db.prepare('SELECT localUserKey FROM zotpub_catalog_identity WHERE id=1').get()!;
  return apiPrefix(localLibrary(db)) + '/' + identity.localUserKey;
}

// Detach nested creators and options from the live index and translator cache.
// A persisted proposal has the same shape after a JSON round trip.
export function immutableProposal<T extends object>(value:T): Readonly<T> {
  return JSON.parse(JSON.stringify(value), (_, part) =>
    part && typeof part === 'object' ? Object.freeze(part) : part);
}

// Zotero's web endpoint handles site detection and translation for recorded landing pages.
export function articleURL(...candidates: unknown[]) {
  for (const value of candidates) {
    if (typeof value !== 'string' || value.length > 8192 || !URL.canParse(value)) continue;
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password &&
        (!/\.pdf(?:$|\/)/i.test(url.pathname) || citationDOI(articleIdentifier(value)))) return url.href;
  }
}

export async function parseCitationFile(fd: number | Buffer, title: string, signal: AbortSignal, snapshot = false): Promise<Evidence> {
  const flags = Buffer.isBuffer(fd) ? ['download'] : snapshot ? ['snapshot'] : [];
  const worker = spawn('python3', ['-B',script,title.replaceAll('\0','').slice(0,1000), ...flags], {
    stdio:typeof fd === 'number' ? ['ignore','pipe','ignore',fd] : ['pipe','pipe','ignore'], signal, timeout:20000,
    env:{PATH:process.env.PATH, LANG:'C.UTF-8'},
  });
  if (Buffer.isBuffer(fd)) {
    // A rejected or timed-out parser can close its input early. The exit
    // status below determines whether any evidence can be used.
    worker.stdin!.on('error',()=>{}).end(fd);
  }
  let output = '';
  worker.stdout!.setEncoding('utf8').on('data', (part: string) => {
    if (output.length > 512_000) worker.kill('SIGKILL');
    else output += part;
  });
  const [status] = await once(worker,'close');
  if (status !== 0 && snapshot) throw new RequestError(422,'Could not read citation information from this snapshot.');
  if (status !== 0) throw new RequestError(422,'Could not read citation information from this PDF. It may be locked or unreadable.');
  return JSON.parse(output);
}

function state(library: Catalog, key: string, referenceReview: boolean) {
  const index = currentIndex(library.db), child = index.items.get(key);
  if (referenceReview && child && isSource(child.data)) return {child,parent:child};
  const parent = child && index.items.get(child.data.parentItem);
  if (!child || !parent || !isSource(parent.data) || child.data.deleted || !index.files.has(key) ||
      !(isStoredPDF(child.data) || referenceReview && isStoredSnapshot(child.data)))
    throw new RequestError(409,'Select an active reference or a stored citation source attached to it.');
  return {child,parent};
}

function openCitationFile(library: Catalog, key: string) {
  try { return openPrimary(library,key); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const item = currentIndex(library.db).items.get(key);
    const name = item?.data.filename || item?.data.title || key;
    throw new RequestError(409,`The stored file “${name}” (${key}) is missing. Restore the file before reviewing it.`);
  }
}

function changed(): never { throw new RequestError(409,'The reference or citation source changed. Open a new citation review.'); }

export type LookupOutcome =
  | {kind:'match'; record:Record<string,unknown>}
  | {kind:'no-match'|'ambiguous'|'transient'};

export async function translationOutcome(value:string, operation:'search'|'web', signal:AbortSignal):Promise<LookupOutcome> {
  try {
    const results = await translateCitationText(value, signal, operation);
    // Zotero returns an API record for each child note or attachment too.
    const works = results.filter(isSource);
    if (!works.length) return {kind:'no-match'};
    if (works.length !== 1 || !results.every(r=>r === works[0] || ['note','attachment','annotation'].includes(String(r.itemType))))
      return {kind:'ambiguous'};
    const work = works[0];
    if (operation === 'web' && work.itemType === 'webpage') {
      const title = String(work.title || '').trim().toLowerCase();
      if (!title || title === new URL(value).hostname.toLowerCase() || /^(?:redirecting|just a moment|checking your browser)[. …]*$/.test(title))
        return {kind:'no-match'};
    }
    return {kind:'match',record:work};
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof CitationTranslationError)) throw error;
    if (error.code === 'NO_CITATIONS_FOUND') return {kind:'no-match'};
    if (error.code === 'MULTIPLE_PAGE_ITEMS') return {kind:'ambiguous'};
    return {kind:'transient'};
  }
}

export async function translatedRecord(value:string | undefined, operation:'search'|'web', signal:AbortSignal) {
  if (!value) return;
  const result = await translationOutcome(value,operation,signal);
  return result.kind === 'match' ? result.record : undefined;
}

export async function readCitationDocument(library: Catalog, key: string, source: Data, signal: AbortSignal) {
  const title = String(sourceTitle(source) || '');
  const {fd,stored,path,item} = openCitationFile(library,key);
  const snapshot = isStoredSnapshot(item.data) && !isStoredPDF(item.data);
  const pages = [source.url, item.data.url].map(u=>articleURL(u)).filter((u): u is string=>!!u);
  let evidence: Evidence;
  let readError: RequestError | undefined;
  const stamp = fileStamp(fstatSync(fd,{bigint:true}));
  try {
    if (stored.archiveMember) {
      const reader = archivedMemberReader();
      try {
        const member = await reader.open(fd,stored.archiveMember);
        try { evidence = await parseCitationFile(member,title,signal,snapshot); } finally { closeSync(member); }
      } finally { await reader.close(); }
    } else evidence = await parseCitationFile(fd,title,signal,snapshot);
  } catch (error) {
    if (!(error instanceof RequestError) || error.status !== 422) throw error;
    readError = error;
    evidence = {fields:{}, identifiers:{}, text:'', structuredDOI:false};
  } finally { closeSync(fd); }
  if (evidence.fields.url && (evidence.itemType === 'bookSection' || articleIdentifier(evidence.fields.url)?.startsWith('10.2139/ssrn.'))) {
    pages.push(evidence.fields.url);
  }
  return { evidence, pages, stamp, readError, path, item };
}

export async function pdfEvidence(library: Catalog, key: string, source: Data, signal: AbortSignal, corrections = false,
  options: LookupOptions = {manual:true}) {
  const read = options.read ?? readCitationDocument;
  const {evidence,pages,stamp,readError,path,item} = await read(library,key,source,signal);
  const records = await lookupCitationRecords(source,evidence,pages,signal,item.data.title,corrections,false,
    {...options, attachment:item.data});
  if (currentStamp(path) !== stamp) changed();
  return {evidence, ...records, stamp, readError};
}

// An arXiv translator may identify the preprint through its record URL,
// repository accession, or DataCite DOI. Every supplied arXiv ID must agree.
function matchesArxiv(lookup: string, record: Data) {
  const normalize = (id:string) => id.toLowerCase().replace(/^arxiv:\s*/, '')
    .replace(/^(math|cs|nlin|q-bio)\.[a-z]{2}\//,'$1/');
  const expected = normalize(lookup);
  const returned = [articleIdentifier(record.url), record.archiveID, normalizedDOI(record.DOI).match(/^10\.48550\/arxiv\.(.+)$/)?.[1]]
    .filter((value): value is string => typeof value === 'string')
    .map(value=>normalize(value.trim()).replace(/\s+\[[^\]]+\]$/,''))
    .filter(value=>/^(?:\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7})(?:v\d+)?$/.test(value));
  const base = (id:string) => id.replace(/v\d+$/,'');
  return returned.length > 0 && returned.every(id=>base(id) === base(expected)) &&
    (!/v\d+$/.test(expected) || returned.includes(expected) && returned.every(id=>id === expected || id === base(expected)));
}

type LookupOptions = { manual?:boolean; attachment?:Data; translate?:typeof translatedRecord; read?:typeof readCitationDocument };

export function lookupDOIs(source:Data, evidence:Evidence, pages:string[], attachment?:Data) {
  const printed = evidence.doiCandidates ?? [evidence.fields.DOI];
  const ids = [workIdentifiers(source).DOI, evidence.structuredDOI && evidence.fields.DOI,
    attachment && workIdentifiers(attachment).DOI, ...printed.slice(0,8),
    ...pages.map(articleIdentifier), articleIdentifier(evidence.fields.url),
    attachment?.title];
  return [...new Set(ids.map(citationDOI).filter(Boolean))];
}

function bibliography(source:Data, evidence:Evidence, referenceOnly:boolean) {
  if (referenceOnly) return source;
  const local = documentFields(evidence);
  if (!local.title || source.title && !matchesTitle(source.title, local.title)) return;
  return {...local, itemType:evidence.itemType || source.itemType || 'document',
    creators:local.creators?.length ? local.creators : source.creators, date:local.date || source.date};
}

export async function lookupCitationRecords(source:Data, evidence:Evidence, pages:string[], signal:AbortSignal,
  attachmentTitle?:string, corrections = false, referenceOnly = false, options:LookupOptions = {}) {
  const translate = options.translate || translatedRecord;
  const urls = [...new Set(pages)];
  const dois = lookupDOIs(source,evidence,urls,options.attachment);
  const pmid = String(source.PMID || ''), pmcid = String(source.PMCID || '').toUpperCase();
  const secondary = [...new Set([
    /^[1-9]\d{0,8}$/.test(pmid) && 'PMID:' + pmid,
    /^PMC[1-9]\d*$/.test(pmcid) && 'PMCID:' + pmcid,
    bookISBN(source), ...urls.map(articleIdentifier),
    evidence.identifiers.arXiv && 'arXiv:' + evidence.identifiers.arXiv,
    evidence.identifiers.PMID && 'PMID:' + evidence.identifiers.PMID,
    bookISBN({itemType:source.itemType || 'book', ISBN:evidence.identifiers.ISBN}),
  ].filter(id=>id && !citationDOI(id)))] as string[];
  const until = AbortSignal.timeout(30000);
  const bounded = AbortSignal.any([signal,until]);
  async function retrieve(id: string | undefined, op: 'web' | 'search') {
    try { return await translate(id,op,bounded); }
    catch (error) { signal.throwIfAborted(); if (!until.aborted) throw error; }
  }
  const parent = source.itemType ? source : undefined;
  async function search(ids: string[], byTitle?: Data) {
    for (const lookup of ids) {
      if (until.aborted) break;
      const record = await retrieve(lookup,'search');
      if (!record) continue;
      const requestedDOI = citationDOI(lookup);
      if (requestedDOI && citationDOI(record.DOI) !== requestedDOI) continue;
      if (byTitle && !matchesBibliography(byTitle,record)) continue;
      if (lookup.startsWith('PMID:') && String(record.PMID) !== lookup.slice(5)) continue;
      if (lookup.startsWith('PMCID:') && record.PMCID !== lookup.slice(6)) continue;
      if (lookup.startsWith('arXiv:') && !matchesArxiv(lookup,record)) continue;
      const isbn = bookISBN({itemType:'book',ISBN:lookup});
      if (isbn) {
        if (record.itemType !== 'book') continue;
        const returned = String(record.ISBN || '').match(/\b(?:97[89](?:[-\s]?\d){10}|\d(?:[-\s]?\d){8}[-\s]?[\dX])\b/gi) || [];
        const matched = returned.find(value=>bookISBN({itemType:'book',ISBN:value}) === isbn);
        if (!matched) continue;
        if (returned.length > 1) record.ISBN = matched;
      }
      const lookupURL = urls.find(url => articleIdentifier(url) === lookup);
      // A DOI in a reference or a stale metadata block is not the work's
      // identifier merely because the registry can resolve it.
      const review = citationSources(parent,evidence,record,undefined,'',urls[0],lookup,attachmentTitle,lookupURL,corrections,referenceOnly);
      if (review.identity === record) return {verifiedIdentifier:record, lookup, lookupURL};
    }
  }
  async function webpage() {
    let first;
    for (const url of urls) {
      if (until.aborted) break;
      const record = await retrieve(url,'web');
      if (!record) continue;
      const articleID = articleIdentifier(url);
      if (articleID?.startsWith('arXiv:') && !matchesArxiv(articleID,record)) continue;
      const found = {pageRecord:record,pageURL:url};
      first ??= found;
      if (citationSources(parent,evidence,undefined,record,'',url,undefined,attachmentTitle,undefined,corrections,referenceOnly)
        .sources.some(s=>s.label === 'Publisher page')) return found;
    }
    return first;
  }
  let found = await search(dois);
  // Title discovery is opt-in at the two interactive review entry points.
  // An existing trusted DOI remains authoritative even during provider outages.
  if (options.manual && !found && !workIdentifiers(source).DOI && !evidence.structuredDOI && !until.aborted) {
    const work = bibliography(source,evidence,referenceOnly);
    const title = citationTitleQuery(work);
    if (title && work) {
      const rows = await crossrefTitleCandidates(title,bounded).catch(error => {
        signal.throwIfAborted();
        if (!until.aborted) throw error;
        return [];
      });
      const matches = new Set(rows.filter(row=>matchesBibliography(work,row)).map(row=>citationDOI(row.DOI)).filter(Boolean));
      if (matches.size === 1) {
        const [doi] = matches;
        if (!dois.includes(doi)) found = await search([doi],work);
      }
    }
  }
  found ??= await search(secondary);
  // A verified DOI takes priority over page metadata. Other identifiers
  // retain the existing publisher-page fallback and comparison.
  const page = options.manual === false || (found && citationDOI(found.lookup)) ? undefined : await webpage();
  signal.throwIfAborted();
  return {verifiedIdentifier:found?.verifiedIdentifier, lookup:found?.lookup, lookupURL:found?.lookupURL,
    pageRecord:page?.pageRecord, pageURL:page?.pageURL || urls[0]};
}

async function fieldProposal(library: Catalog, key: string, signal: AbortSignal, corrections: boolean, lookupOptions: LookupOptions) {
  signal.throwIfAborted();
  const {child,parent} = state(library,key,corrections);
  const referenceOnly = parent.key === child.key;
  const empty: Evidence = {fields:{},identifiers:{},structuredDOI:false,text:''};
  const url = articleURL(parent.data.url);
  const document = referenceOnly ? undefined : await pdfEvidence(library,key,parent.data,signal,corrections,lookupOptions);
  const {verifiedIdentifier,pageRecord,pageURL,lookup,lookupURL} = document ||
    await lookupCitationRecords(parent.data,empty,url ? [url] : [],signal,undefined,corrections,referenceOnly,lookupOptions);
  const live = state(library,key,corrections);
  if (live.child.version !== child.version || live.parent.key !== parent.key || live.parent.version !== parent.version) changed();
  const {sources} = citationSources(parent.data,document?.evidence || empty,verifiedIdentifier,pageRecord,key,pageURL,lookup,undefined,lookupURL,corrections,referenceOnly);
  const stamp = document?.stamp, readError = document?.readError;
  const options = evidenceOptions(sources);
  if (lookupOptions.manual && readError && !Object.keys(options).length) throw readError;
  const review: Review = {key,parent:parent.key,stamp,childVersion:child.version,parentVersion:parent.version,options};
  return {review, data:parent.data};
}

function fieldValue(data:Data, field:string) {
  const spec = schema.itemTypes[data.itemType];
  return data[field] || data[spec.baseFields?.[field] || field] ||
    (field === (spec.titleField || 'title') ? sourceTitle(data) : '') || '';
}

function comparisonValue(db:DatabaseSync, key:string, data:Data, field:string) {
  const value = fieldValue(data,field);
  // Desktop stores a sortable prefix alongside the literal date. Only the
  // exact imported value can still use that field's original provenance.
  if ((field === 'date' || schema.itemTypes[data.itemType].nativeDates?.includes(field)) &&
      typeof value === 'string' && /^\d{4}-\d\d-\d\d ./.test(value) && value === data[field] &&
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_source_dates'").get() &&
      db.prepare('SELECT 1 FROM zotero_source_dates WHERE id=? AND fields ->> ? = ?').get(key,field,value)) {
    return value.slice(11);
  }
  return value;
}

function equivalentField(field:string, saved:unknown, proposed:unknown) {
  if (field === 'DOI' && citationDOI(saved)) return citationDOI(saved) === citationDOI(proposed);
  if (field !== 'creators') return citationText(String(saved)) === citationText(proposed);
  if (!Array.isArray(saved) || !Array.isArray(proposed) || saved.length !== proposed.length) return false;
  // A printed byline often uses one field, inverted names or dotted initials.
  // Preserve author order, roles and actual spelling differences.
  const name = (creator:Data) => {
    const full = citationText(creator.name).replace(/^([^,]+),\s*([^,]+)$/, '$2 $1');
    return citationText(full || [creator.firstName,creator.lastName].filter(Boolean).join(' '))
      .toLowerCase().replace(/\b([a-z])\.(?=\s|$)/g,'$1');
  };
  return saved.every((person,i) => person && person.creatorType === proposed[i].creatorType && name(person) === name(proposed[i]));
}

export async function prepareFieldReview(library:Catalog, key:string, signal:AbortSignal,
  translate:typeof translatedRecord, read?:typeof readCitationDocument): Promise<PreparedFieldReview | undefined> {
  signal.throwIfAborted();
  if (hasPendingFileWrites(library.db,[key])) changed();
  const {review, data} = await fieldProposal(library,key,signal,true,{manual:false,translate,read});
  signal.throwIfAborted();
  if (review.stamp && hasPendingFileWrites(library.db,[key])) changed();
  const options: Review['options'] = {};
  for (const [field, values] of Object.entries(review.options)) {
    const saved = comparisonValue(library.db,review.parent,data,field);
    const distinct = values.filter(option => !equivalentField(field,saved,option.value));
    if (distinct.length) options[field] = distinct;
  }
  if (!Object.keys(options).length) return;
  return immutableProposal({...review,options,catalog:reviewCatalog(library.db)});
}

export function openFieldReview(library:Catalog, prepared:PreparedFieldReview, validate?:()=>void) {
  if (prepared.catalog !== reviewCatalog(library.db)) changed();
  const {parent,child} = state(library,prepared.key,true);
  if (parent.key !== prepared.parent || parent.version !== prepared.parentVersion || child.version !== prepared.childVersion) changed();
  if (prepared.stamp) {
    if (hasPendingFileWrites(library.db,[child.key])) changed();
    const {fd} = openCitationFile(library,child.key);
    try { if (fileStamp(fstatSync(fd,{bigint:true})) !== prepared.stamp) changed(); }
    finally { closeSync(fd); }
  }
  return issueFieldReview(library,{...immutableProposal(prepared),validate},parent.data);
}

export async function previewPDFCitation(library: LibraryRuntime, key: string, signal: AbortSignal, corrections = false) {
  const {review,data} = await fieldProposal(library,key,signal,corrections,{manual:true});
  return issueFieldReview(library,review,data);
}

function issueFieldReview(library:Catalog, review:OpenReview, data:Data) {
  const {key,parent,options} = review, title = String(sourceTitle(data) || '');
  const fields = Object.fromEntries(Object.entries(options).filter(([,values])=>values.length===1).map(([field,values])=>[field,values[0].value]));
  const token = randomUUID(), cache = reviews.get(library.db) || new Map<string,OpenReview>();
  if (cache.size >= 96) cache.delete(cache.keys().next().value!);
  cache.set(token,review);
  reviews.set(library.db,cache);
  const titleField = schema.itemTypes[data.itemType].titleField || 'title';
  const current = Object.fromEntries(Object.keys(options).map(field => [field,fieldValue(data,field)]));
  return {token,parent,key,title,titleField,fields,options,current,labels:Object.fromEntries(Object.keys(options).map(field=>[field,schema.labels.fields[field] || field]))};
}

export function applyPDFCitation(library: LibraryRuntime, key: string, token: unknown, selected: unknown, choices: unknown = {}, corrections = false) {
  const db = library.db;
  const review = typeof token === 'string' && reviews.get(db)?.get(token);
  if (!review || review.key !== key) changed();
  if (!choices || typeof choices !== 'object' || Array.isArray(choices) || !Array.isArray(selected) || !selected.length || !selected.every(f => typeof f === 'string' && Object.hasOwn(review.options,f)))
    throw new RequestError(400,'Choose fields from the citation review.');
  const version = libraryTransaction(db, () => {
    review.validate?.();
    const {parent,child} = state(library,key,corrections);
    if (parent.key !== review.parent || parent.version !== review.parentVersion || child.version !== review.childVersion) changed();
    if (review.stamp && hasPendingFileWrites(db,[key])) {
      const kind = isStoredPDF(child.data) ? 'PDF' : 'snapshot';
      throw new RequestError(409,`A replacement ${kind} is being uploaded. Review the file after the upload finishes.`);
    }
    const fd = review.stamp ? openCitationFile(library,key).fd : undefined;
    try {
      if (fd !== undefined && fileStamp(fstatSync(fd,{bigint:true})) !== review.stamp) changed();
      const patch = Object.fromEntries(selected.map(field=>{
        const options = review.options[field];
        const index = (choices as Data)[field] ?? (options.length === 1 ? 0 : undefined);
        if (!Number.isSafeInteger(index) || !options[index]) throw new RequestError(400,'Choose a reviewed value for each conflicting field.');
        return [field,options[index].value];
      }));
      try { itemWrite(db,parent.key,patch,false,parent.data); }
      catch (err) { if (err instanceof WriteError) throw new RequestError(err.status,err.message); throw err; }
      return objectVersion(db,'items',parent.key);
    } finally { if (fd !== undefined) closeSync(fd); }
  });
  reviews.get(db)!.delete(token as string);
  return version;
}
