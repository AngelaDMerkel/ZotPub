// Shared by the manual review button and the server. Only an actual
// bibliographic title can be sent to Crossref, never a filename or a URL.
const works = new Set(['document','journalArticle','conferencePaper','preprint','report','thesis','book','bookSection','dataset']);

export function citationTitleQuery(record) {
  if (!works.has(record?.itemType) || typeof record.title !== 'string' || !Array.isArray(record.creators) ||
      !record.creators.some(c => c?.creatorType === 'author' && (c.lastName || c.name))) return;
  const title = record.title.replace(/<\/?(?:em|strong|i|b|sup|sub)\s*>/gi,'').replace(/&amp;/gi,'&').replace(/\s+/g,' ').trim();
  if (title.length < 20 || title.length > 512 || /[@<>\\]|(?:https?|file):|www\.|\.pdf$|\b10\.\d{4,9}\//i.test(title) ||
      (title.match(/[\p{L}\p{N}]+/gu) || []).length < 4) return;
  return title;
}
