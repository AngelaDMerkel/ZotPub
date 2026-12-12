import { matchesTitle, type Evidence } from './citation-evidence.ts';
import { articleIdentifier } from './article-identifier.ts';
import { normalizedDOI, sourceTitle } from './duplicate-matching.ts';
import { parseCitationFile } from './pdf-citation.ts';
import { downloadPublicPDF, findOpenAccessPDF, validPDF } from './public-pdf.ts';

type Data = Record<string,any>;
const publications = new Set(['journalArticle','conferencePaper','bookSection','book','report','preprint','thesis','document']);

// Only visit public publication locations, never login, temporary access or
// action links. The downloader also checks and pins DNS on every redirect.
export function publicLocation(value:unknown, base?:string) {
  if (typeof value!=='string' || !value.trim() || value.length>4096 || !URL.canParse(value,base)) return;
  const url = new URL(value,base);
  // Older bibliographies often predate HTTPS. Only try the secure endpoint.
  if (url.protocol==='http:') url.protocol='https:';
  if (url.protocol!=='https:' || url.username || url.password || url.port || !url.hostname.includes('.') ||
      /(?:^|\.)(?:local|localhost|internal|lan|home|test|invalid)$/.test(url.hostname) ||
      [...url.searchParams.keys()].some(k=>/token|^auth|^code|secret|pass|key|signat|session|^x-amz|^action$/i.test(k))) return;
  url.hash='';
  return url.href;
}

export function publisherPage(data:Data) {
  const url=publicLocation(data.url);
  if (!url || !(publications.has(data.itemType) || articleIdentifier(url) || normalizedDOI(data.DOI))) return;
  const addressDOI=normalizedDOI(articleIdentifier(url));
  if (addressDOI && data.DOI && normalizedDOI(data.DOI)!==addressDOI) return;
  return url;
}

export function doiPage(doi:string) {
  const id=normalizedDOI(doi);
  if (!id || id.length>1024) return;
  const slash=id.indexOf('/');
  return 'https://doi.org/'+id.slice(0,slash)+'/'+encodeURIComponent(id.slice(slash+1));
}

export function snapshotPDF(source:Data,evidence:Evidence,base?:string) {
  if (!evidence.pdfURL) return;
  const expected=normalizedDOI(source.DOI), found=normalizedDOI(evidence.fields.DOI);
  if (expected && found && expected!==found) return;
  if (!(expected && found) && !matchesTitle(sourceTitle(source),evidence.fields.title)) return;
  return publicLocation(evidence.pdfURL,base);
}

const words=(value:string)=>value.normalize('NFKD').toLowerCase().replace(/\p{M}/gu,'').replace(/[^\p{L}\p{N}]+/gu,' ').trim();

// A publisher page, its embedded viewer and its linked document can describe
// different works. Check the actual bytes independently of the discovery URL.
export async function matchesPDF(source:Data, bytes:Buffer, signal:AbortSignal) {
  if (!validPDF(bytes)) return false;
  const title=String(sourceTitle(source)||'');
  const evidence=await parseCitationFile(bytes,title,signal);
  const doi=normalizedDOI(source.DOI) || normalizedDOI(articleIdentifier(source.url));
  const found=normalizedDOI(evidence.fields.DOI);
  if (doi && found && found!==doi) return false;
  const sameTitle=matchesTitle(title,evidence.fields.title);
  // The opening page may cite another paper in prose. Only a structured
  // identifier can stand on its own when one of the titles is missing.
  if (doi && found===doi && (sameTitle || (evidence.structuredDOI && (!title || !evidence.fields.title)))) return true;
  const normalized=words(title);
  if (normalized.length<20 || normalized.split(' ').length<4) return false;
  const heading=[evidence.fields.title,...(evidence.headings||[])].some(t=>t && words(t)===normalized);
  if (!heading) return false;
  if (doi && (found===doi || sameTitle && !found)) return true;
  const front=' '+words(evidence.text).slice(0,2400)+' ';
  return (source.creators||[]).some((c:Data)=>{
    if (c.creatorType!=='author') return false;
    const name=words(c.lastName||c.name||'');
    return name.length>=3 && front.includes(' '+name+' ');
  });
}

export type Discovery = { resolvePDF?:typeof findOpenAccessPDF; download?:typeof downloadPublicPDF };

export async function discoverPDF(source:Data,doi:string,locations:string[],signal:AbortSignal,options:Discovery) {
  const {resolvePDF=findOpenAccessPDF,download=downloadPublicPDF}=options;
  const seen=new Set<string>();
  let accepted:Buffer|undefined;
  async function check(bytes:Buffer) {
    if (accepted===bytes) return true;
    if (!await matchesPDF(source,bytes,signal)) return false;
    accepted=bytes;
    return true;
  }
  const retrieve:typeof downloadPublicPDF=async(url,deadline,landing)=>{
    if (seen.has(url)) throw new Error('Location already tried.');
    seen.add(url);
    return download(url,deadline,landing);
  };
  if (doi) {
    try {
      const file=await resolvePDF(doi,signal,retrieve,check);
      if (file && await check(file.bytes)) return file;
    } catch { signal.throwIfAborted(); }
  }
  // A saved link may point to a third-party index. When the article has a
  // DOI, its canonical landing page can still declare a public PDF.
  const landing=doiPage(doi);
  const fallback=landing && !locations.some(url=>articleIdentifier(url)===doi) ? [landing] : [];
  for (const location of [...locations,...fallback]) {
    signal.throwIfAborted();
    try {
      const file=await retrieve(location,AbortSignal.any([signal,AbortSignal.timeout(12000)]),true);
      if (await check(file.bytes)) return file;
    } catch { signal.throwIfAborted(); }
  }
}
