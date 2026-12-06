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

type Match = { key: string; constraints: string[]; mask: number };
type Records = Map<string, { data: Fields }>;
type Membership = { item: Match; buckets: Match[][] };
const cache = new WeakMap<Records, { found: Set<string>; memberships: Map<string, Membership> }>();

// Empty identifiers/edition fields are wildcards for review. Partition by which values
// exist (at most 16 masks for a book); within two partitions, compatibility is equality
// on their shared fields. Count signatures instead of enumerating every matching pair.
function markMatches(group: Match[], found: Set<string>) {
  if (group.length < 2 || group.every(record => found.has(record.key))) return;
  const partitions = new Map<number, Match[]>();
  for (const record of group) {
    const partition = partitions.get(record.mask);
    if (partition) partition.push(record); else partitions.set(record.mask, [record]);
  }
  for (const [leftMask, left] of partitions) {
    for (const [rightMask, right] of partitions) {
      const shared = leftMask & rightMask;
      const signature = (r: Match) => JSON.stringify(r.constraints.filter((_, i) => shared & (1 << i)));
      const counts = new Map<string, number>();
      for (const record of right) {
        const key = signature(record);
        counts.set(key, (counts.get(key) || 0) + 1);
      }
      for (const record of left) {
        if ((counts.get(signature(record)) || 0) > (leftMask === rightMask ? 1 : 0)) found.add(record.key);
      }
    }
  }
}

function duplicateIndex(records: Records) {
  const cached = cache.get(records);
  if (cached) return cached;
  const found = new Set<string>(), groups = new Map<string, Match[]>();
  function group(token: string[], record: Match) {
    const key = JSON.stringify(token);
    const bucket = groups.get(key);
    if (bucket) bucket.push(record); else groups.set(key, [record]);
  }
  for (const [key, { data }] of records) {
    if (!isSource(data)) continue;
    const doi = normalizedDOI(data.DOI), isbn = bookISBN(data);
    const constraints = [doi || fold(data.DOI)];
    if (data.itemType === 'book') constraints.push(isbn || fold(data.ISBN), fold(data.edition), fold(data.volume));
    const mask = constraints.reduce((bits, value, i) => value ? bits | (1 << i) : bits, 0);
    const item = { key, constraints, mask };
    if (doi) group([data.itemType, 'doi', doi], item);
    if (isbn) group([data.itemType, 'isbn', isbn], item);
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
      // Two years share a bucket exactly when they are at most one year apart.
      for (const bucket of [year, year + 1]) group([data.itemType, 'title', title, author, String(bucket)], item);
    }
  }
  for (const bucket of groups.values()) markMatches(bucket, found);
  // Most items have no matches. Retain only buckets that can be revisited by a selection.
  const memberships = new Map<string, Membership>();
  for (const bucket of groups.values()) {
    if (bucket.length < 2) continue;
    for (const item of bucket) {
      if (!found.has(item.key)) continue;
      const membership = memberships.get(item.key);
      if (membership) membership.buckets.push(bucket);
      else memberships.set(item.key, { item, buckets: [bucket] });
    }
  }
  const index = { found, memberships };
  cache.set(records, index);
  return index;
}

export function nearDuplicateKeys(records: Records) {
  return duplicateIndex(records).found;
}

// A record can match through several authors or identifiers. Only inspect its own
// buckets so a third record cannot bridge two contradictory editions or DOIs.
export function duplicateMatches(records: Records, key: string) {
  const { found, memberships } = duplicateIndex(records);
  const matches = new Set<string>();
  if (!found.has(key)) return matches;
  const { item, buckets } = memberships.get(key)!;
  for (const bucket of buckets) {
    for (const other of bucket) {
      if (item.constraints.every((value, i) => !value || !other.constraints[i] || value === other.constraints[i])) {
        matches.add(other.key);
      }
    }
  }
  return matches;
}
