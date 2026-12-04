import { schema } from './web-schema.ts';

type Fields = Record<string, any>;
export const isSource = (d: Fields) => !d.deleted && !d.parentItem && Object.hasOwn(schema.itemTypes, d.itemType) &&
  !['attachment', 'annotation', 'note'].includes(d.itemType);
export function sourceTitle(data: Fields) {
  const native = data[schema.itemTypes[data.itemType]?.titleField || 'title'];
  return typeof native === 'string' && native.trim() ? native : data.title;
}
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

const fold = (value: unknown) => typeof value === 'string' ? value.normalize('NFKD').toLowerCase()
  .replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim() : '';

type Match = { key: string; type: string; doi: string; isbn: string; edition: string; volume: string };
const cache = new WeakMap<Map<string, { data: Fields }>, Set<string>>();

// Cache on the same versioned index used for the item list. Search, sorting, tags and paging follow this filter.
export function nearDuplicateKeys(records: Map<string, { data: Fields }>) {
  const cached = cache.get(records);
  if (cached) return cached;
  const found = new Set<string>(), groups = new Map<string, Match[]>();
  function group(token: string[], record: Match, insert = true) {
    const key = JSON.stringify([record.type, ...token]);
    const others = groups.get(key) || [];
    // A shared DOI proves review eligibility for same-type non-books. One representative
    // suffices even if a broken catalog repeats a DOI on thousands of references.
    if (token[0] === 'doi' && record.type !== 'book' && others.length) {
      found.add(others[0].key);
      found.add(record.key);
      return;
    }
    for (const other of others) {
      if ((record.doi && other.doi && record.doi !== other.doi) ||
          (record.type === 'book' && (['isbn','edition','volume'] as const).some(field =>
            record[field] && other[field] && record[field] !== other[field]))) continue;
      found.add(other.key);
      found.add(record.key);
    }
    if (insert) { others.push(record); groups.set(key, others); }
  }
  for (const [key, { data }] of records) {
    if (!isSource(data)) continue;
    const doi = normalizedDOI(data.DOI), isbn = bookISBN(data);
    const item = { key, type: data.itemType, doi: doi || fold(data.DOI), isbn: isbn || fold(data.ISBN),
      edition: fold(data.edition), volume: fold(data.volume) };
    if (doi) group(['doi', doi], item);
    if (isbn) group(['isbn', isbn], item);
    const title = fold(sourceTitle(data));
    const years = new Set(String(sourceDate(data) || '').match(/(?<!\d)(?:1\d{3}|20\d{2})(?!\d)/g));
    if (!title || years.size !== 1 || !Array.isArray(data.creators)) continue;
    const year = Number([...years][0]);
    const authors = new Set<string>();
    for (const person of data.creators) {
      if (person?.creatorType !== 'author') continue;
      const name = fold(person.name), last = fold(person.lastName), first = fold(person.firstName);
      if (name) authors.add('org:' + name);
      else if (last && first) authors.add(last + ':' + [...first][0]);
    }
    for (const author of authors) {
      for (const offset of [-1, 0, 1]) group(['title', title, author, String(year + offset)], item, offset === 0);
    }
  }
  cache.set(records, found);
  return found;
}
