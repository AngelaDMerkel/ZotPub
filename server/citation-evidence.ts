import { isDeepStrictEqual } from 'node:util';
import { bookISBN, isSource, normalizedDOI, sourceTitle } from './duplicate-matching.ts';
import { articleIdentifier } from './article-identifier.ts';
import { schema } from './web-schema.ts';

type Data = Record<string, any>;
export type Evidence = {itemType?:string; source?:string; pdfURL?:string; confirmedByline?:boolean; doiCandidates?:string[]; embeddedFields?:string[]; headings?:string[]; titles?: {source:string; value:string}[]; fields:Data; text:string;
  structuredDOI:boolean; labelledDOI?:string; identifiers:Record<string,string>};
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

// A title search is weaker than reading a DOI. Require the whole title and
// the same ordered byline. Never choose a work by the registry's ranking.
export function matchesBibliography(local: Data, candidate: Data) {
  const title = fold(String(sourceTitle(local) || ''));
  if (!title || title !== fold(String(sourceTitle(candidate) || ''))) return false;
  if (local.itemType && local.itemType !== 'document' && candidate.itemType !== local.itemType) return false;
  const year = (d: Data) => String(d.date || '').match(/\b(?:18|19|20)\d{2}\b/)?.[0];
  if (year(local) && year(candidate) && year(local) !== year(candidate)) return false;
  const people = (d: Data) => (Array.isArray(d.creators) ? d.creators : [])
    .filter(c => c?.creatorType === 'author').map(c => {
      const full = fold(String(c.name || '')).split(' ');
      return {
        last: fold(String(c.lastName || full.at(-1) || '')),
        first: fold(String(c.firstName || full.slice(0,-1).join(' '))).split(' ')[0],
      };
    });
  const authors = people(local), peers = people(candidate);
  return authors.length > 0 && authors.length === peers.length && authors.every(({last,first}, i) => {
    const peer = peers[i];
    if (!last || last !== peer.last) return false;
    if (!first || !peer.first) return authors.length > 1 || !!year(local) && year(local) === year(candidate);
    return first === peer.first || first[0] === peer.first[0] && Math.min(first.length, peer.first.length) === 1;
  });
}

function surnames(data: Data) {
  return (Array.isArray(data.creators) ? data.creators : []).flatMap((person: Data) => {
    return [person?.name, person?.lastName, [person?.firstName,person?.lastName].filter(Boolean).join(' ')]
      .filter(name=>typeof name === 'string' && name.trim()).map(fold);
  });
}

// Resolve DOI URLs as URLs, so query parameters and fragments are never
// sent as part of the identifier. A bare DOI may itself contain punctuation.
export function citationDOI(value:unknown) {
  if (typeof value !== 'string' || value.length > 1024) return '';
  const id = value.trim().replace(/^doi:\s*/i,'');
  if (/^(?:https?:\/\/)?(?:dx\.)?doi\.org\//i.test(id)) {
    return normalizedDOI(articleIdentifier(/^https?:/i.test(id) ? id : 'https://' + id));
  }
  return normalizedDOI(id);
}

export function workIdentifiers(data: Data): Record<string,string> {
  const ids:Record<string,string> = {};
  const doi = citationDOI(data.DOI) || citationDOI(/^DOI:[ \t]*(\S+)[ \t]*$/im.exec(data.extra || '')?.[1]);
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

// An unverified printed DOI is a query candidate, never a field to write.
export function documentFields(evidence: Evidence): Data {
  const local = {...evidence.fields};
  if (!evidence.structuredDOI) delete local.DOI;
  if (Array.isArray(local.authors)) local.creators = local.authors.map((name:string)=>{
    const comma = name.indexOf(',');
    return comma < 0 ? {creatorType:'author',name} :
      {creatorType:'author',lastName:name.slice(0,comma).trim(),firstName:name.slice(comma+1).trim()};
  });
  return local;
}

// Both dialogs use this matcher. Match PDF metadata and each external record
// independently; matching a publisher page never authenticates a different PDF.
export function citationSources(parent: Data | undefined, evidence: Evidence, identifier: Data | undefined,
  page: Data | undefined, key: string, pageURL?: string, lookup?: string, attachmentTitle?: string, lookupURL?:string, corrections = false, referenceOnly = false) {
  const local = documentFields(evidence);
  const hasParentIdentity = parent && (!empty(sourceTitle(parent)) || Object.keys(workIdentifiers(parent)).length);
  const lookupFromPage = !!lookup && articleIdentifier(lookupURL || pageURL) === lookup;
  const records: {record:Data;label:string;origin?:string}[] = [];
  for (const [record,label,origin] of [[page,'Publisher page',pageURL],[identifier,'Identifier lookup',lookup]] as const) {
    if (!record || !isSource(record) || evidence.itemType && evidence.itemType !== record.itemType) continue;
    // Older Zotero releases saved SSRN working papers as reports. A verified
    // SSRN work can fill that existing type while new parents use the current type.
    const doi = citationDOI(record.DOI);
    const legacyReport = parent?.itemType === 'report' && record.itemType === 'preprint' &&
      doi.startsWith('10.2139/ssrn.') && (normalizedDOI(parent.DOI) === doi || articleIdentifier(pageURL) === doi);
    const genericDocument = parent?.itemType === 'document' && record === identifier && doi && doi === citationDOI(lookup);
    if (parent && record.itemType !== parent.itemType && !legacyReport && !genericDocument) continue;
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
      const confirmedHeading = record === identifier && !!doi && doi === citationDOI(parent!.DOI) && matchesTitle(sourceTitle(parent!),sourceTitle(record)) &&
        evidence.headings?.some(heading=>fold(heading) === fold(String(sourceTitle(record) || '')));
      const parentIDs = workIdentifiers(parent!);
      const exactParentLookup = referenceOnly && !!lookup && ([
        parentIDs.DOI, parentIDs.ISBN, parentIDs.PMID && 'PMID:' + parentIDs.PMID,
        parentIDs.PMCID && 'PMCID:' + parentIDs.PMCID,
      ].includes(lookup) || doi === lookup && matchesBibliography(parent!,record));
      if (record === identifier && !exactParentLookup && !confirmedHeading && !lookupFromPage && !fileMatch && !sameCitationWork(parent!,local) && !records.length) continue;
    } else if (!fileMatch && !pageOnly) {
      // A scanned or sparsely typeset title page may have just one clear
      // identifier. It can supply a manual proposal only after resolution.
      if (sourceTitle(local) || record !== identifier || !doi || doi !== lookup ||
          doi !== evidence.labelledDOI || !sourceTitle(record)) continue;
    }
    records.push({record,label,origin});
  }
  // Two mutually inconsistent remote identities cannot corroborate an otherwise
  // unidentified document. Retain the independent local evidence in that case.
  if (records.length === 2 && conflictingWorkIDs(records[0].record,records[1].record)) {
    const lookedUp = citationDOI(lookup) || (evidence.structuredDOI && citationDOI(evidence.fields.DOI));
    if (lookedUp && lookedUp === citationDOI(identifier?.DOI) && sameCitationWork({...local,itemType:identifier?.itemType},identifier!)) {
      records.splice(0,1); // The lookup verified both the printed identifier and this document's heading.
    } else records.length = 0;
  }
  // Rank only after checking each source and reconciling contradictions.
  // Parent creation takes the first value for each field by default.
  const preferred = records.find(r=>r.record === identifier && citationDOI(lookup) && citationDOI(lookup) === citationDOI(r.record.DOI));
  const primary = preferred || records[0];
  const itemType = parent?.itemType || primary?.record.itemType || evidence.itemType ||
    (local.reportNumber ? 'report' : local.publicationTitle || local.ISSN ? 'journalArticle' : evidence.identifiers.ISBN ? 'book' : 'document');
  const own = {...local,itemType};
  const localOK = !hasParentIdentity || sameCitationWork(parent!,own);
  const sources:CitationSource[] = [];
  const add = (label:string,type:string,data:Data,origin?:string) => {
    const fields = availableCitationFields(parent || {itemType:type},data,corrections);
    if (!Object.keys(fields).length) return;
    // Keep the verified identifier visible before a long abstract. The
    // dialogs render their own title row and preserve the remaining order.
    const ordered = data === preferred?.record && fields.DOI
      ? {DOI:fields.DOI, ...(fields.date && {date:fields.date}),
        ...(fields.publicationTitle && {publicationTitle:fields.publicationTitle}), ...fields}
      : fields;
    sources.push({key,label,itemType:type,fields:ordered,origin});
  };
  if (preferred) add(preferred.label,preferred.record.itemType,preferred.record,preferred.origin);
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
  for (const entry of records) if (entry !== preferred) add(entry.label,entry.record.itemType,entry.record,entry.origin);
  return {sources,itemType,identity:primary?.record || own};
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
