import { schema } from './web-schema.ts';

type Fields = Record<string, any>;
export const isSource = (d: Fields) => !d.deleted && !d.parentItem && Object.hasOwn(schema.itemTypes, d.itemType) &&
  !['attachment', 'annotation', 'note'].includes(d.itemType);
export const sourceTitle = (d: Fields) => d[schema.itemTypes[d.itemType]?.titleField || 'title'] || d.title;
export const sourceDate = (d: Fields) => d[schema.itemTypes[d.itemType]?.nativeDates?.find(f => f !== 'filingDate') || 'date'];

export function normalizedDOI(value: unknown) {
  if (typeof value !== 'string') return '';
  const id = value.trim().replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, '').toLowerCase();
  return /^10\.\d{4,9}\/[^\s\x00-\x1f\x7f]+$/u.test(id) ? id : '';
}

// Accept one checksum-valid edition identifier. An ISBN on a chapter identifies its container.
export function bookISBN(data: Fields) {
  if (data.itemType !== 'book' || typeof data.ISBN !== 'string') return '';
  let id = data.ISBN.replace(/[\s-]/g, '').toUpperCase();
  const check13 = (digits: string) => [...digits].reduce((sum, c, i) => sum + Number(c) * (i % 2 ? 3 : 1), 0);
  if (/^\d{9}[\dX]$/.test(id)) {
    if ([...id].reduce((sum, c, i) => sum + (c === 'X' ? 10 : Number(c)) * (10 - i), 0) % 11) return '';
    id = '978' + id.slice(0, 9);
    return id + (10 - check13(id) % 10) % 10;
  }
  return /^97[89]\d{10}$/.test(id) && check13(id) % 10 === 0 ? id : '';
}
