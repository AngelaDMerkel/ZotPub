import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, fstatSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { archivedMemberReader } from './archived-member.ts';
import { openPrimary } from './attachment-download.ts';
import { translateCitationText, CitationTranslationError } from './citation-translation.ts';
import { bookISBN, isSource, normalizedDOI, sourceTitle } from './duplicate-matching.ts';
import { libraryTransaction, RequestError } from './library.ts';
import { itemWrite, WriteError } from './library-writer.ts';
import type { LibraryRuntime } from './library-runtime.ts';
import { currentStamp, fileStamp } from './managed-files.ts';
import { currentIndex } from './web-read.ts';
import { schema } from './web-schema.ts';
import { objectVersion } from './web-versions.ts';

type Data = Record<string, any>;
type Evidence = { titles?: {source:string; value:string}[]; fields: Data; text: string; structuredDOI: boolean; identifiers: Record<string, string> };
type Review = { key: string; parent: string; parentVersion: number; childVersion: number; stamp: string; fields: Data };
const reviews = new WeakMap<DatabaseSync, Map<string, Review>>();
const script = fileURLToPath(new URL('../scripts/pdf_citation.py', import.meta.url));
const empty = (v: unknown) => v == null || typeof v === 'string' && !v.trim() || Array.isArray(v) && !v.length;
const fold = (v: string) => v.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const bibliographicFields = ['title','date','publicationTitle','volume','issue','pages','DOI','ISSN','ISBN','publisher','creators',
  'bookTitle','proceedingsTitle','conferenceName','edition','series','place','language','abstractNote',
  'PMID','PMCID','journalAbbreviation','url','articleNumber','reportNumber'];

export function matchesTitle(a: unknown, b: unknown) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = fold(a), y = fold(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x,y] : [y,x];
  const tokens = new Set(short.split(' ')), other = new Set(long.split(' '));
  return tokens.size >= 4 && (long.startsWith(short + ' ') || tokens.size >= 6 &&
    [...tokens].filter(word => other.has(word)).length / Math.max(tokens.size,other.size) >= .85);
}

// Only the URL recorded for this reference (or its attachment's source page)
// enters web translation. Zotero's web endpoint handles site detection, public
// DNS checks, redirects, and translator subrequests.
export function articleURL(...candidates: unknown[]) {
  for (const value of candidates) {
    if (typeof value !== 'string' || value.length > 8192 || !URL.canParse(value)) continue;
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password &&
        !/\.pdf(?:$|\/)/i.test(url.pathname)) return url.href;
  }
}

export function citationSuggestions(parent: Data, evidence: Evidence, identifierRecord?: Data, pageRecord?: Data) {
  const spec = schema.itemTypes[parent.itemType];
  const title = String(sourceTitle(parent) || ''), local = {...evidence.fields};
  const parentDOI = normalizedDOI(parent.DOI), pdfDOI = normalizedDOI(local.DOI);
  if (!spec || parentDOI && pdfDOI && parentDOI !== pdfDOI) return {};

  const printed = ' ' + fold(evidence.text) + ' ';
  const appearsInPDF = (value: unknown) => typeof value === 'string' && !!fold(value) &&
    printed.includes(' ' + fold(value) + ' ');
  const matchesParent = matchesTitle(title, local.title) || appearsInPDF(title);
  const sharedEmbeddedDOI = !!parentDOI && parentDOI === pdfDOI && evidence.structuredDOI;
  const identifiesPDF = (record: Data) => matchesTitle(local.title, record.title) || appearsInPDF(record.title) ||
    (!!pdfDOI && evidence.structuredDOI && pdfDOI === normalizedDOI(record.DOI));

  const records: Data[] = [];
  let confirmedDOI = parentDOI || (evidence.structuredDOI ? pdfDOI : '');
  for (const record of [identifierRecord, pageRecord]) {
    if (!record || record.itemType !== parent.itemType) continue;
    const recordDOI = normalizedDOI(record.DOI);
    if (confirmedDOI && recordDOI && recordDOI !== confirmedDOI) continue;
    const sameTitle = matchesTitle(title, record.title) || (matchesParent && matchesTitle(local.title, record.title));
    if (title ? !sameTitle : !identifiesPDF(record)) continue;
    // Many chapters and editorials share a title such as "Introduction".
    // Require an identifier or an overlapping creator for these page results.
    if (record === pageRecord && fold(record.title || '').split(' ').length < 4 &&
        !(recordDOI && (recordDOI === confirmedDOI || recordDOI === pdfDOI))) {
      const names = new Set((parent.creators || []).map((c: Data) => fold(String(c.lastName || c.name || ''))).filter(Boolean));
      if (!Array.isArray(record.creators) || !record.creators.some((c: Data) => names.has(fold(String(c.lastName || c.name || ''))))) continue;
    }
    records.push(record);
    confirmedDOI ||= recordDOI;
  }
  const trustPDF = !title || matchesParent || sharedEmbeddedDOI || records.some(identifiesPDF);
  if (!trustPDF && !(pageRecord && records.includes(pageRecord))) return {};

  // A DOI printed in the prose can identify a cited work. Require document
  // metadata or a matching translator record before offering it as this work's DOI.
  if (!evidence.structuredDOI && !records.some(record => normalizedDOI(record.DOI) === pdfDOI)) delete local.DOI;
  if (title && local.title && !matchesTitle(title, local.title) && !sharedEmbeddedDOI &&
      !records.some(record => matchesTitle(record.title, local.title))) delete local.title;
  if (Array.isArray(local.authors) && spec.creators.includes('author')) {
    local.creators = local.authors.map((name: string) => {
      const comma = name.indexOf(',');
      return comma < 0 ? {creatorType:'author', name} :
        {creatorType:'author', lastName:name.slice(0,comma).trim(), firstName:name.slice(comma+1).trim()};
    });
  }
  const source = trustPDF ? {...local} : {};
  for (const record of records) {
    Object.assign(source, Object.fromEntries(Object.entries(record).filter(([,value]) => !empty(value))));
  }
  // The title choice compares the printed or embedded title whenever available.
  if (trustPDF && local.title) source.title = local.title;
  return availableCitationFields(parent, source);
}

export function availableCitationFields(parent: Data, source: Data) {
  const spec = schema.itemTypes[parent.itemType];
  const result: Data = {};
  for (const field of bibliographicFields) {
    const value = field === 'title' ? sourceTitle({...source,itemType:parent.itemType}) : source[field];
    const native = field === 'title' ? spec.titleField || 'title' : field;
    if (field === 'creators') {
      if (empty(parent.creators) && Array.isArray(value) && value.length && value.every(c => c &&
        spec.creators.includes(c.creatorType) && [c.name,c.lastName,c.firstName].some(v=>typeof v === 'string' && v.trim()))) result.creators = value;
    } else if (spec.fields.includes(native) && typeof value === 'string' && value.trim() && value.length <= 32768 &&
        (field === 'title' || empty(parent[native]))) {
      result[native] = value.trim();
    }
  }
  return result;
}

async function parsePDF(fd: number, title: string, signal: AbortSignal): Promise<Evidence> {
  const worker = spawn('python3', ['-B',script,title.replaceAll('\0','').slice(0,1000)], {
    stdio:['ignore','pipe','ignore',fd], signal, timeout:20000,
    env:{PATH:process.env.PATH, LANG:'C.UTF-8'},
  });
  let output = '';
  worker.stdout!.setEncoding('utf8').on('data', (part: string) => {
    if (output.length > 512_000) worker.kill('SIGKILL');
    else output += part;
  });
  const [status] = await once(worker,'close');
  if (status !== 0) throw new RequestError(422,'Could not read citation information from this PDF. It may be locked or unreadable.');
  return JSON.parse(output);
}

export function isStoredPDF(data: Data) {
  return ['imported_file','imported_url'].includes(data.linkMode) &&
    (String(data.contentType || '').split(';')[0].trim().toLowerCase() === 'application/pdf' || /\.pdf$/i.test(data.filename));
}

function state(library: LibraryRuntime, key: string) {
  const index = currentIndex(library.db), child = index.items.get(key);
  const parent = child && index.items.get(child.data.parentItem);
  if (!child || !parent || !isSource(parent.data) || child.data.deleted || !index.files.has(key) ||
      !isStoredPDF(child.data))
    throw new RequestError(409,'Select a stored PDF attached to an active reference.');
  return {child,parent};
}

function changed(): never { throw new RequestError(409,'The reference or PDF changed. Open a new citation review.'); }

export async function translatedRecord(value: string | undefined, operation: 'search' | 'web', signal: AbortSignal) {
  if (!value) return;
  try {
    const results = await translateCitationText(value, signal, operation);
    if (results.length === 1) return results[0];
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof CitationTranslationError)) throw error;
  }
}

export async function pdfEvidence(library: LibraryRuntime, key: string, source: Data, signal: AbortSignal) {
  const title = String(sourceTitle(source) || '');
  const {fd,stored,path,item} = openPrimary(library,key);
  const pageURL = articleURL(source.url, item.data.url);
  let evidence: Evidence;
  let readError: RequestError | undefined;
  const stamp = fileStamp(fstatSync(fd,{bigint:true}));
  try {
    if (stored.archiveMember) {
      const reader = archivedMemberReader();
      try {
        const member = await reader.open(fd,stored.archiveMember);
        try { evidence = await parsePDF(member,title,signal); } finally { closeSync(member); }
      } finally { await reader.close(); }
    } else evidence = await parsePDF(fd,title,signal);
  } catch (error) {
    if (!(error instanceof RequestError) || error.status !== 422) throw error;
    readError = error;
    evidence = {fields:{}, identifiers:{}, text:'', structuredDOI:false};
  } finally { closeSync(fd); }
  const doi = normalizedDOI(evidence.fields.DOI) || normalizedDOI(source.DOI);
  const lookup = doi || evidence.identifiers.arXiv && 'arXiv:' + evidence.identifiers.arXiv ||
    evidence.identifiers.PMID && 'PMID:' + evidence.identifiers.PMID ||
    bookISBN({itemType:source.itemType || 'book', ISBN:evidence.identifiers.ISBN});
  const consistentIdentifier = (evidence.text || evidence.structuredDOI) &&
    !(source.DOI && doi && normalizedDOI(source.DOI) !== doi);
  const [identifierRecord, pageRecord] = await Promise.all([
    translatedRecord(consistentIdentifier ? lookup : undefined, 'search', signal),
    translatedRecord(pageURL, 'web', signal),
  ]);
  if (currentStamp(path) !== stamp) changed();
  const verifiedIdentifier = !doi || normalizedDOI(identifierRecord?.DOI) === doi ? identifierRecord : undefined;
  return {evidence, verifiedIdentifier, pageRecord, stamp, readError};
}

export async function previewPDFCitation(library: LibraryRuntime, key: string, signal: AbortSignal) {
  const {child,parent} = state(library,key), title = String(sourceTitle(parent.data) || '');
  const {evidence, verifiedIdentifier, pageRecord, stamp, readError} = await pdfEvidence(library,key,parent.data,signal);
  const live = state(library,key);
  if (live.child.version !== child.version || live.parent.key !== parent.key || live.parent.version !== parent.version) changed();
  const fields = citationSuggestions(parent.data, evidence, verifiedIdentifier, pageRecord);
  if (readError && !Object.keys(fields).length) throw readError;
  const token = randomUUID(), cache = reviews.get(library.db) || new Map<string,Review>();
  if (cache.size >= 96) cache.delete(cache.keys().next().value!);
  cache.set(token,{key,parent:parent.key,stamp,childVersion:child.version,parentVersion:parent.version,fields});
  reviews.set(library.db,cache);
  const titleField = schema.itemTypes[parent.data.itemType].titleField || 'title';
  return {token,parent:parent.key,key,title,titleField,fields,labels:Object.fromEntries(Object.keys(fields).map(field=>[field,schema.labels.fields[field] || field]))};
}

export function applyPDFCitation(library: LibraryRuntime, key: string, token: unknown, selected: unknown) {
  const db = library.db;
  const review = typeof token === 'string' && reviews.get(db)?.get(token);
  if (!review || review.key !== key) changed();
  if (!Array.isArray(selected) || !selected.length || !selected.every(f => typeof f === 'string' && Object.hasOwn(review.fields,f)))
    throw new RequestError(400,'Choose fields from the citation review.');
  const version = libraryTransaction(db, () => {
    const {parent,child} = state(library,key);
    if (parent.key !== review.parent || parent.version !== review.parentVersion || child.version !== review.childVersion) changed();
    const {fd} = openPrimary(library,key);
    try {
      if (fileStamp(fstatSync(fd,{bigint:true})) !== review.stamp) changed();
      const patch = Object.fromEntries(selected.map(field=>[field,review.fields[field]]));
      try { itemWrite(db,parent.key,patch,false,parent.data); }
      catch (err) { if (err instanceof WriteError) throw new RequestError(err.status,err.message); throw err; }
      return objectVersion(db,'items',parent.key);
    } finally { closeSync(fd); }
  });
  reviews.get(db)!.delete(token as string);
  return version;
}
