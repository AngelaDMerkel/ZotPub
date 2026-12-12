import type { LibraryIndex } from './catalog.ts';

type Data = Record<string, any>;
export function isStoredPDF(data: Data) {
  return ['imported_file','imported_url'].includes(data.linkMode) &&
    (String(data.contentType || '').split(';')[0].trim().toLowerCase() === 'application/pdf' || /\.pdf$/i.test(data.filename));
}

export function isStoredSnapshot(data: Data) {
  return ['imported_file','imported_url'].includes(data.linkMode) &&
    (/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(data.contentType) || /\.x?html?$/i.test(data.filename));
}

// Registration and disk availability are separate. A lost PDF remains
// registered and continues to block automatic replacement by a download.
export function citationFiles(index:LibraryIndex, keys:readonly string[]) {
  return keys.flatMap(key=>{
    const child = index.items.get(key), file = index.files.get(key);
    return file && child && !child.data.deleted && (isStoredPDF(child.data) || isStoredSnapshot(child.data))
      ? [{child,file}] : [];
  });
}
