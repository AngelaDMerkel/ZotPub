import { isDeepStrictEqual } from 'node:util';
import { bookISBN, isSource, normalizedDOI, sourceTitle } from './duplicate-matching.ts';
import { articleIdentifier } from './article-identifier.ts';
import { schema } from './web-schema.ts';

type Data = Record<string, any>;
export type Evidence = {itemType?:string; source?:string; pdfURL?:string; confirmedByline?:boolean; embeddedFields?:string[]; headings?:string[]; titles?: {source:string; value:string}[]; fields:Data; text:string;
  structuredDOI:boolean; identifiers:Record<string,string>};
export type CitationSource = {key:string; label:string; origin?:string; itemType:string; fields:Data; work?:string};
export type CitationOption = {value:unknown; sources:{label:string;key:string;origin?:string}[]};
const empty = (v: unknown) => v == null || typeof v === 'string' && !v.trim() || Array.isArray(v) && !v.length;
const fold = (s: string) => s.replace(/<\/?(?:em|strong|i|b|sup|sub)\s*>/gi,'').replace(/&amp;/gi,'&').replace(/&nbsp;/gi,' ').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();

// Strong local evidence for filing a document, never for merging two records.
// Require an exact, substantial title, consistent authors and an independent
// publication detail. A surname or a shared collection URL cannot identify a work.
export function corroboratedCitation(a:Data,b:Data) {
  if (conflictingWorkIDs(a,b)) return false;
  const title = fold(String(sourceTitle(a) || ''));
  if (title.length < 20 || title.split(' ').length < 4 || title !== fold(String(sourceTitle(b) || ''))) return false;
  if ([a,b].some(d=>['book','bookSection','webpage','blogPost'].includes(d.itemType))) return false;
  if (a.itemType && b.itemType && a.itemType!==b.itemType && ![a.itemType,b.itemType].includes('document')) return false;
  const pageA=articleIdentifier(a.url), pageB=articleIdentifier(b.url);
  if (pageA && pageB && pageA!==pageB) return false;
  const sameArticle = !!pageA && pageA===pageB;
  const byline = (data:Data)=> (data.creators || []).filter((c:Data)=>c.creatorType==='author').map((c:Data)=>{
    const name = c.name || [c.firstName,c.lastName].filter(Boolean).join(' ');
    // A printed credit can omit a leading initial or honorific. Only relax
    // this when the provider's article identifier independently agrees.
    return fold(sameArticle ? name.replace(/^(?:(?:Dr|Prof|Mr|Ms)\.?|[A-Z]\.)\s+/i,'') : name);
  });
  const left:string[] = byline(a), right:string[] = byline(b);
  if (!left.length || left.length !== right.length) return false;
  if (!left.every((name,i)=>{
    const x=name.split(' '),y=right[i].split(' ');
    // A citation may include middle names absent from the printed byline.
    return x.length>1 && y.length>1 && x[0].length>1 && x[0]===y[0] && x.at(-1)===y.at(-1) &&
      (name===right[i] || Math.min(x.length,y.length)===2);
  })) return false;
  const year = (d:Data)=>String(d.date || '').match(/\b(?:18|19|20)\d{2}\b/)?.[0];
  const firstYear=year(a), secondYear=year(b);
  if (firstYear && secondYear && firstYear!==secondYear) return false;
  for (const field of ['edition','volume','issue','pages','reportNumber','publicationTitle']) {
    if (a[field] && b[field] && fold(String(a[field]))!==fold(String(b[field]))) return false;
  }
  for (const page of [pageA,pageB]) {
    if (normalizedDOI(page) && [a,b].some(d=>d.DOI && normalizedDOI(d.DOI)!==page)) return false;
  }
  return !!(firstYear && secondYear || sameArticle ||
    a.reportNumber && b.reportNumber || a.publicationTitle && b.publicationTitle && a.volume && b.volume);
}

export function matchesTitle(a: unknown, b: unknown) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = fold(a), y = fold(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // A truncated subtitle is common in captures. An arbitrary body mention,
  // near-identical word set, or a differently numbered part is not a title match.
  const [full, short] = x.length > y.length ? [a,y] : [b,x];
  const parts = full.split(/[:：—–]|\s-\s/);
  return short.split(' ').length >= 4 && parts.slice(0,-1).some((_,i)=>fold(parts.slice(0,i+1).join(' ')) === short);
}

function surnames(data: Data) {
  return (Array.isArray(data.creators) ? data.creators : []).flatMap((person: Data) => {
    return [person?.name, person?.lastName, [person?.firstName,person?.lastName].filter(Boolean).join(' ')]
      .filter(name=>typeof name === 'string' && name.trim()).map(fold);
  });
}

export function workIdentifiers(data: Data): Record<string,string> {
  const ids:Record<string,string> = {};
  const doi = normalizedDOI(data.DOI);
  if (doi) ids.DOI = doi;
  const isbn = bookISBN(data);
  if (isbn) ids.ISBN = isbn;
  if (/^\d+$/.test(String(data.PMID || ''))) ids.PMID = String(data.PMID);
  if (/^PMC\d+$/i.test(String(data.PMCID || ''))) ids.PMCID = String(data.PMCID).toUpperCase();
  return ids;
}

export function conflictingWorkIDs(a:Data, b:Data) {
  const left = workIdentifiers(a), right = workIdentifiers(b);
  return Object.keys(left).some(k=>right[k] && left[k] !== right[k]);
}

export function sameCitationWork(a: Data, b: Data) {
  const left = workIdentifiers(a), right = workIdentifiers(b);
  if (a.edition && b.edition && String(a.edition).trim() !== String(b.edition).trim()) return false;
  const shared = Object.keys(left).filter(k=>right[k]);
  if (shared.length) return shared.every(k=>left[k] === right[k]);
  if (a.itemType && b.itemType && a.itemType !== b.itemType &&
      ![a.itemType,b.itemType].some(type=>['document','webpage'].includes(type))) return false;
  if (!matchesTitle(sourceTitle(a),sourceTitle(b))) return false;
  const people = surnames(a), peers = surnames(b);
  const overlap = people.some((name:string)=>peers.includes(name));
  if (people.length && peers.length && !overlap) return false;
  return fold(String(sourceTitle(a))).split(' ').length >= 4 || overlap;
}

const localOnly = new Set(['citationKey','accessDate','archive','archiveLocation','callNumber','libraryCatalog']);
export function availableCitationFields(parent: Data, source: Data, corrections = false) {
  const spec = schema.itemTypes[parent.itemType];
  const fields: Data = {};
  if (!spec) return fields;
  for (const native of spec.fields) {
    if (localOnly.has(native)) continue;
    const base = spec.baseFields?.[native] || native;
    const donor = schema.itemTypes[source.itemType];
    const alias = donor?.fields.find(field => donor.baseFields?.[field] === base);
    const title = native === (spec.titleField || 'title');
    if (!corrections && !title && (!empty(parent[native]) || !empty(parent[base]))) continue;
    const value = !empty(source[native]) ? source[native] : source[title ? 'title' : base] || (alias && source[alias]);
    if ((typeof value === 'string' || typeof value === 'number') && String(value).trim() && String(value).length <= 32768) {
      const candidate = String(value).trim();
      if (!corrections || candidate !== String(parent[native] || parent[base] || '').trim()) fields[native] = candidate;
    }
  }
  if ((empty(parent.creators) || corrections && !isDeepStrictEqual(parent.creators,source.creators)) && Array.isArray(source.creators) && source.creators.length &&
      source.creators.every((c:Data)=>c && spec.creators.includes(c.creatorType) &&
        [c.name,c.lastName,c.firstName].some(v=>typeof v === 'string' && v.trim()))) fields.creators = source.creators;
  return fields;
}

// Both dialogs use this matcher. Match PDF metadata and each external record
// independently; matching a publisher page never authenticates a different PDF.
export function citationSources(parent: Data | undefined, evidence: Evidence, identifier: Data | undefined,
  page: Data | undefined, key: string, pageURL?: string, lookup?: string, attachmentTitle?: string, lookupURL?:string, corrections = false, referenceOnly = false) {
  const local = {...evidence.fields};
  if (!evidence.structuredDOI) delete local.DOI;
  if (Array.isArray(local.authors)) local.creators = local.authors.map((name:string)=>{
    const comma = name.indexOf(',');
    return comma < 0 ? {creatorType:'author',name} :
      {creatorType:'author',lastName:name.slice(0,comma).trim(),firstName:name.slice(comma+1).trim()};
  });
  const hasParentIdentity = parent && (!empty(sourceTitle(parent)) || Object.keys(workIdentifiers(parent)).length);
  const lookupFromPage = !!lookup && articleIdentifier(lookupURL || pageURL) === lookup;
  const records: {record:Data;label:string;origin?:string}[] = [];
  for (const [record,label,origin] of [[page,'Publisher page',pageURL],[identifier,'Identifier lookup',lookup]] as const) {
    if (!record || !isSource(record) || evidence.itemType && evidence.itemType !== record.itemType) continue;
    // Older Zotero releases saved SSRN working papers as reports. A verified
    // SSRN work can fill that existing type while new parents use the current type.
    const doi = normalizedDOI(record.DOI);
    const legacyReport = parent?.itemType === 'report' && record.itemType === 'preprint' &&
      doi.startsWith('10.2139/ssrn.') && (normalizedDOI(parent.DOI) === doi || articleIdentifier(pageURL) === doi);
    if (parent && record.itemType !== parent.itemType && !legacyReport) continue;
    if (record === identifier && bookISBN({itemType:'book',ISBN:lookup}) && parent && sourceTitle(parent) &&
        !matchesTitle(sourceTitle(parent),sourceTitle(record))) continue;
    const fileMatch = sameCitationWork({...local,itemType:record.itemType},record);
    if (conflictingWorkIDs({...local,itemType:record.itemType},record) &&
        (!hasParentIdentity || sameCitationWork(parent!,{...local,itemType:record.itemType}))) continue;
    // An untitled web reference has no attachment title to compare. Require the translator
    // to return the very same saved URL, including its path and query.
    const savedPage = referenceOnly && record === page && parent?.itemType === 'webpage' && !!pageURL &&
      URL.canParse(parent.url) && URL.canParse(record.url) &&
      new URL(parent.url).href === pageURL && new URL(record.url).href === pageURL;
    const pageOnly = (record === page || record === identifier && lookupFromPage) && !sourceTitle(local) && !evidence.structuredDOI &&
      (record.itemType !== 'webpage' || savedPage || matchesTitle(record.title,attachmentTitle));
    if (hasParentIdentity) {
      if (!sameCitationWork(legacyReport ? {...parent,itemType:record.itemType} : parent!,record)) continue;
      // A parent DOI lookup alone is not evidence from the selected document.
      const confirmedHeading = record === identifier && !!doi && doi === normalizedDOI(parent!.DOI) && matchesTitle(sourceTitle(parent!),sourceTitle(record)) &&
        evidence.headings?.some(heading=>fold(heading) === fold(String(sourceTitle(record) || '')));
      const parentIDs = workIdentifiers(parent!);
      const exactParentLookup = referenceOnly && !!lookup && [
        parentIDs.DOI, parentIDs.ISBN, parentIDs.PMID && 'PMID:' + parentIDs.PMID,
        parentIDs.PMCID && 'PMCID:' + parentIDs.PMCID,
      ].includes(lookup);
      if (record === identifier && !exactParentLookup && !confirmedHeading && !lookupFromPage && !fileMatch && !sameCitationWork(parent!,local) && !records.length) continue;
    } else if (!fileMatch && !pageOnly) continue;
    records.push({record,label,origin});
  }
  // Two mutually inconsistent remote identities cannot corroborate an otherwise
  // unidentified document. Retain the independent local evidence in that case.
  if (records.length === 2 && conflictingWorkIDs(records[0].record,records[1].record)) {
    const lookedUp = normalizedDOI(lookup) || normalizedDOI(evidence.fields.DOI);
    if (lookedUp && lookedUp === normalizedDOI(identifier?.DOI) && sameCitationWork({...local,itemType:identifier?.itemType},identifier!)) {
      records.splice(0,1); // The lookup verified both the printed identifier and this document's heading.
    } else records.length = 0;
  }
  const itemType = parent?.itemType || records[0]?.record.itemType || evidence.itemType ||
    (local.reportNumber ? 'report' : local.publicationTitle || local.ISSN ? 'journalArticle' : evidence.identifiers.ISBN ? 'book' : 'document');
  const own = {...local,itemType};
  const localOK = !hasParentIdentity || sameCitationWork(parent!,own);
  const sources:CitationSource[] = [];
  const add = (label:string,type:string,data:Data,origin?:string) => {
    const fields = availableCitationFields(parent || {itemType:type},data,corrections);
    if (Object.keys(fields).length) sources.push({key,label,itemType:type,fields,origin});
  };
  if (localOK) {
    for (const title of evidence.titles || []) add(title.source,itemType,{title:title.value});
    const fields = {...local};
    if (evidence.titles?.some(t=>t.value === fields.title)) delete fields.title;
    const embedded: Data = {};
    for (const field of evidence.embeddedFields || []) {
      embedded[field] = fields[field];
      delete fields[field];
    }
    add(evidence.source || 'PDF',itemType,fields);
    if (evidence.embeddedFields?.length) add('Embedded metadata',itemType,embedded);
  }
  for (const {record,label,origin} of records) add(label,record.itemType,record,origin);
  return {sources,itemType,identity:records[0]?.record || own};
}

export function evidenceOptions(sources:CitationSource[]) {
  const options: Record<string,CitationOption[]> = {};
  for (const {fields,key,label,origin} of sources) for (const [field,value] of Object.entries(fields)) {
    const list = options[field] ||= [];
    let choice = list.find(item=>isDeepStrictEqual(item.value,value));
    if (!choice) { choice = {value,sources:[]}; list.push(choice); }
    const attribution = {key,label,...(origin && {origin})};
    if (!choice.sources.some(s=>isDeepStrictEqual(s,attribution))) choice.sources.push(attribution);
  }
  return options;
}
