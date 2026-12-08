import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, fstatSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { archivedMemberReader } from './archived-member.ts';
import { openPrimary } from './attachment-download.ts';
import { articleIdentifier } from './article-identifier.ts';
import { translateCitationText, CitationTranslationError } from './citation-translation.ts';
import { bookISBN, isSource, normalizedDOI, sourceTitle } from './duplicate-matching.ts';
import { libraryTransaction, RequestError } from './library.ts';
import { itemWrite, WriteError } from './library-writer.ts';
import type { LibraryRuntime } from './library-runtime.ts';
import { currentStamp, fileStamp, hasPendingFileWrites } from './managed-files.ts';
import { currentIndex } from './web-read.ts';
import { schema } from './web-schema.ts';
import { objectVersion } from './web-versions.ts';

type Data = Record<string, any>;
import { citationSources, evidenceOptions, type Evidence, type CitationOption } from './citation-evidence.ts';
type Review = { key: string; parent: string; parentVersion: number; childVersion: number; stamp: string; options: Record<string,CitationOption[]> };
const reviews = new WeakMap<DatabaseSync, Map<string, Review>>();
const script = fileURLToPath(new URL('../scripts/pdf_citation.py', import.meta.url));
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

function openCitationPDF(library: LibraryRuntime, key: string) {
  try { return openPrimary(library,key); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const item = currentIndex(library.db).items.get(key);
    const name = item?.data.filename || item?.data.title || key;
    throw new RequestError(409,`The stored PDF “${name}” (${key}) is missing. Restore the file before reviewing it.`);
  }
}

function changed(): never { throw new RequestError(409,'The reference or PDF changed. Open a new citation review.'); }

export async function translatedRecord(value: string | undefined, operation: 'search' | 'web', signal: AbortSignal) {
  if (!value) return;
  try {
    const results = await translateCitationText(value, signal, operation);
    // Zotero returns an API record for each child note or attachment too.
    const works = results.filter(isSource);
    if (works.length !== 1 || !results.every(r=>r === works[0] || ['note','attachment','annotation'].includes(String(r.itemType)))) return;
    const work = works[0];
    if (operation === 'web' && work.itemType === 'webpage') {
      const title = String(work.title || '').trim().toLowerCase();
      if (!title || title === new URL(value).hostname.toLowerCase() || /^(?:redirecting|just a moment|checking your browser)[. …]*$/.test(title)) return;
    }
    return work;
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof CitationTranslationError)) throw error;
  }
}

export async function pdfEvidence(library: LibraryRuntime, key: string, source: Data, signal: AbortSignal) {
  const title = String(sourceTitle(source) || '');
  const {fd,stored,path,item} = openCitationPDF(library,key);
  const pages = [source.url, item.data.url].map(u=>articleURL(u)).filter((u): u is string=>!!u);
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
  const records = await lookupCitationRecords(source,evidence,pages,signal,item.data.title);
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

export async function lookupCitationRecords(source:Data, evidence:Evidence, pages:string[], signal:AbortSignal, attachmentTitle?:string) {
  const urls = [...new Set(pages)];
  const doi = normalizedDOI(evidence.fields.DOI);
  const pmid = String(source.PMID || ''), pmcid = String(source.PMCID || '').toUpperCase();
  const candidates = [...new Set([
    normalizedDOI(source.DOI), /^[1-9]\d{0,8}$/.test(pmid) && 'PMID:' + pmid,
    /^PMC[1-9]\d*$/.test(pmcid) && 'PMCID:' + pmcid,
    bookISBN(source), evidence.structuredDOI && doi, ...urls.map(articleIdentifier), doi,
    evidence.identifiers.arXiv && 'arXiv:' + evidence.identifiers.arXiv,
    evidence.identifiers.PMID && 'PMID:' + evidence.identifiers.PMID,
    bookISBN({itemType:source.itemType || 'book', ISBN:evidence.identifiers.ISBN}),
  ].filter(Boolean))] as string[];
  const until = AbortSignal.timeout(30000);
  const bounded = AbortSignal.any([signal,until]);
  async function retrieve(id: string | undefined, op: 'web' | 'search') {
    try { return await translatedRecord(id,op,bounded); }
    catch (error) { signal.throwIfAborted(); if (!until.aborted) throw error; }
  }
  const parent = source.itemType ? source : undefined;
  async function search() {
    let first;
    for (const lookup of candidates) {
      if (until.aborted) break;
      const record = await retrieve(lookup,'search');
      if (!record) continue;
      const requestedDOI = normalizedDOI(lookup);
      if (requestedDOI && normalizedDOI(record.DOI) !== requestedDOI) continue;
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
      const found = {verifiedIdentifier:record, lookup, lookupURL};
      first ??= found;
      if (citationSources(parent,evidence,record,undefined,'',urls[0],lookup,attachmentTitle,lookupURL)
        .sources.some(s=>s.label === 'Identifier lookup')) return found;
    }
    return first;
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
      if (citationSources(parent,evidence,undefined,record,'',url,undefined,attachmentTitle)
        .sources.some(s=>s.label === 'Publisher page')) return found;
    }
    return first;
  }
  const [found, page] = await Promise.all([search(),webpage()]);
  return {verifiedIdentifier:found?.verifiedIdentifier, lookup:found?.lookup, lookupURL:found?.lookupURL,
    pageRecord:page?.pageRecord, pageURL:page?.pageURL || urls[0]};
}

export async function previewPDFCitation(library: LibraryRuntime, key: string, signal: AbortSignal) {
  const {child,parent} = state(library,key), title = String(sourceTitle(parent.data) || '');
  const {evidence, verifiedIdentifier, pageRecord, stamp, readError, pageURL, lookup, lookupURL} = await pdfEvidence(library,key,parent.data,signal);
  const live = state(library,key);
  if (live.child.version !== child.version || live.parent.key !== parent.key || live.parent.version !== parent.version) changed();
  const {sources} = citationSources(parent.data,evidence,verifiedIdentifier,pageRecord,key,pageURL,lookup,undefined,lookupURL);
  const options = evidenceOptions(sources);
  const fields = Object.fromEntries(Object.entries(options).filter(([,values])=>values.length===1).map(([field,values])=>[field,values[0].value]));
  if (readError && !Object.keys(options).length) throw readError;
  const token = randomUUID(), cache = reviews.get(library.db) || new Map<string,Review>();
  if (cache.size >= 96) cache.delete(cache.keys().next().value!);
  cache.set(token,{key,parent:parent.key,stamp,childVersion:child.version,parentVersion:parent.version,options});
  reviews.set(library.db,cache);
  const titleField = schema.itemTypes[parent.data.itemType].titleField || 'title';
  return {token,parent:parent.key,key,title,titleField,fields,options,labels:Object.fromEntries(Object.keys(options).map(field=>[field,schema.labels.fields[field] || field]))};
}

export function applyPDFCitation(library: LibraryRuntime, key: string, token: unknown, selected: unknown, choices: unknown = {}) {
  const db = library.db;
  const review = typeof token === 'string' && reviews.get(db)?.get(token);
  if (!review || review.key !== key) changed();
  if (!choices || typeof choices !== 'object' || Array.isArray(choices) || !Array.isArray(selected) || !selected.length || !selected.every(f => typeof f === 'string' && Object.hasOwn(review.options,f)))
    throw new RequestError(400,'Choose fields from the citation review.');
  const version = libraryTransaction(db, () => {
    const {parent,child} = state(library,key);
    if (parent.key !== review.parent || parent.version !== review.parentVersion || child.version !== review.childVersion) changed();
    if (hasPendingFileWrites(db,[key])) throw new RequestError(409,'A replacement PDF is being uploaded. Review the file after the upload finishes.');
    const {fd} = openCitationPDF(library,key);
    try {
      if (fileStamp(fstatSync(fd,{bigint:true})) !== review.stamp) changed();
      const patch = Object.fromEntries(selected.map(field=>{
        const options = review.options[field];
        const index = (choices as Data)[field] ?? (options.length === 1 ? 0 : undefined);
        if (!Number.isSafeInteger(index) || !options[index]) throw new RequestError(400,'Choose a reviewed value for each conflicting field.');
        return [field,options[index].value];
      }));
      try { itemWrite(db,parent.key,patch,false,parent.data); }
      catch (err) { if (err instanceof WriteError) throw new RequestError(err.status,err.message); throw err; }
      return objectVersion(db,'items',parent.key);
    } finally { closeSync(fd); }
  });
  reviews.get(db)!.delete(token as string);
  return version;
}
