import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const linkedPDFLimit = 128 * 1024 * 1024;
const execute = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/fetch_linked_pdf.py', import.meta.url));

export function validPDF(bytes: Buffer) {
  if (bytes.length < 20 || bytes.length > linkedPDFLimit || !/^\s*%PDF-\d\.\d/.test(bytes.toString('latin1',0,64))) return false;
  const end = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(bytes.toString('latin1',Math.max(0,bytes.length-2048)));
  if (!end) return false;
  const offset = Number(end[1]);
  if (offset <= 0 || offset >= bytes.length) return false;
  const target = bytes.toString('latin1',offset,offset+128);
  // Traditional cross-reference tables start with xref. PDF 1.5+ can point to a stream object.
  return /^(?:xref\b|\d+\s+\d+\s+obj\b)/.test(target);
}

export async function downloadPublicPDF(url: string, signal: AbortSignal, landingPage = false) {
  const args = landingPage ? [script, url, '--landing-page'] : [script, url];
  const {stdout} = await execute('python3', args, {encoding:'buffer', maxBuffer:linkedPDFLimit+65536, timeout:45000, signal});
  const newline = stdout.indexOf(10);
  if (newline < 0 || newline > 65536) throw new Error('Missing PDF download metadata.');
  const metadata = JSON.parse(stdout.toString('utf8', 0, newline));
  return {bytes:stdout.subarray(newline + 1), filename:metadata.filename ?? undefined, url:String(metadata.url)};
}

export async function findOpenAccessPDF(doi: string, signal: AbortSignal, download = downloadPublicPDF,
  accept?: (bytes: Buffer) => Promise<boolean>) {
  // Desktop's open-access resolver returns ordered direct-file and repository landing-page URLs.
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const response = await fetch('https://services.zotero.org/oa/search', {
    method:'POST', redirect:'error', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({doi}), signal:AbortSignal.any([deadline, AbortSignal.timeout(7000)]),
  });
  if (!response.ok) return;
  const locations = await response.json();
  if (!Array.isArray(locations)) return;
  const tried = new Set<string>();
  for (const location of locations) {
    for (const url of [location?.url, location?.pageURL]) {
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || tried.has(url)) continue;
      deadline.throwIfAborted();
      tried.add(url);
      try {
        const file = await download(url, AbortSignal.any([deadline, AbortSignal.timeout(12000)]), true);
        if (validPDF(file.bytes) && (!accept || await accept(file.bytes))) return file;
      } catch { /* A repository may offer only metadata or redirect to a login page. */ }
    }
  }
}
