import { normalizedDOI, isSource, sourceDate, sourceTitle } from './duplicate-matching.ts';
import { schema } from './web-schema.ts';

type Data = Record<string, any>;
export function isStoredPDF(data: Data) {
  return ['imported_file','imported_url'].includes(data.linkMode) &&
    (String(data.contentType || '').split(';')[0].trim().toLowerCase() === 'application/pdf' || /\.pdf$/i.test(data.filename));
}

export function isStoredSnapshot(data: Data) {
  return ['imported_file','imported_url'].includes(data.linkMode) &&
    (/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(data.contentType) || /\.x?html?$/i.test(data.filename));
}

// A missing field can trigger automatic enrichment. Only completed proposals
// from the separate review queue qualify for the Metadata Review list.
export function needsMetadata(data: Data) {
  if (data.deleted || data.parentItem) return false;
  if (data.itemType === 'attachment') return isStoredPDF(data);
  if (!isSource(data)) return false;
  if (!String(sourceTitle(data) || '').trim()) return true;
  const spec = schema.itemTypes[data.itemType];
  if ((spec.nativeDates?.length || spec.fields.includes('date')) && !sourceDate(data)) return true;
  if (spec.creators.includes('author') && !data.creators?.length) return true;
  if (data.itemType === 'journalArticle' && !data.publicationTitle) return true;
  if (data.itemType === 'bookSection' && !data.bookTitle) return true;
  if (data.itemType === 'book' && !data.publisher) return true;
  return Boolean(normalizedDOI(data.DOI) && spec.fields.includes('language') && !data.language);
}
