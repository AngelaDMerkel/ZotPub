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

// Some Desktop imports describe a chapter as a whole book. Only qualify a
// chapter number when a second field identifies it as part of a larger work.
export function numberedChapter(data: Fields) {
  if (data.itemType !== 'book') return '';
  const title = sourceTitle(data);
  if (typeof title !== 'string') return '';
  const number = /^(?:chapter\s+(\d+)\b|(\d+)\s*[.:]\s+\S)/i.exec(title.trim());
  if (!number) return '';
  const ordinal = (digits: string) => digits.replace(/^0+(?=\d)/, '');
  const chapter = ordinal(number[1] || number[2]);
  const url = typeof data.url === 'string' && URL.canParse(data.url) ? new URL(data.url) : undefined;
  const part = url?.pathname.match(/(?:^|[-/_.])chapter[-_/]?(\d+)(?:$|[-/_.])/i);
  if (part) return ordinal(part[1]) === chapter ? chapter : '';
  const extra = typeof data.extra === 'string' ? data.extra : '';
  const pages = data.pages || /^Pages:\s*(.+)$/mi.exec(extra)?.[1];
  const hasBookTitle = data.bookTitle || /^Publication Title:\s*\S/mi.test(extra);
  return hasBookTitle && /^\d+\s*[-–—]\s*\d+$/.test(pages || '') ? chapter : '';
}

// Compare the original URL including its query and fragment. A URL and title
// find candidates; the full citation is checked separately before merging.
export function captureIdentity(data: Fields) {
  const url = typeof data.url === 'string' ? data.url.trim() : '';
  const title = sourceTitle(data);
  if (typeof title !== 'string' || !fold(title) || !/^https?:\/\//i.test(url) || !URL.canParse(url)) return '';
  const date = citationText(sourceDate(data));
  const doi = normalizedDOI(data.DOI);
  const contributors = normalizedCreators(data.creators, schema.itemTypes[data.itemType].creators);
  const omitted = data.creators == null || (Array.isArray(data.creators) && !data.creators.length);
  if (!date || (!contributors && !(doi && omitted))) return '';
  return JSON.stringify([data.itemType, title.trim(), url, date, contributors, ...reviewConstraints(data)]);
}

export const citationText = (v: unknown) => typeof v === 'string' ? v.normalize('NFC').trim().replace(/\s+/gu, ' ') : '';

export function normalizedCreators(value: unknown, roles: string[]) {
  if (!Array.isArray(value) || !value.length) return null;
  const list = [];
  for (const person of value) {
    if (!person || !roles.includes(person.creatorType)) return null;
    if (Object.keys(person).some(k => !['creatorType', 'name', 'firstName', 'lastName'].includes(k) ||
        typeof person[k] !== 'string')) return null;
    const name = citationText(person.name), first = citationText(person.firstName), last = citationText(person.lastName);
    if ((!name && !last) || (name && (first || last))) return null;
    list.push([person.creatorType, name, first, last]);
  }
  return list;
}

const fold = (value: unknown) => typeof value === 'string' ? value.normalize('NFKD').toLowerCase()
  .replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim() : '';

type ReviewBucket = { token: string[]; year?: string; side?: 'variant' | 'original' };

// A publisher's reader and landing page can describe the same article differently.
function publisherArticle(url: URL) {
  if (!['www.sciencedirect.com', 'sciencedirect.com', 'reader.elsevier.com'].includes(url.hostname)) return '';
  return url.pathname.match(/\/pii\/([SB][A-Z0-9]{15,19})\/?$/i)?.[1].toUpperCase() || '';
}

// Use the same evidence for review selection and for checking other plausible owners.
export function titleReviewBuckets(data: Fields): ReviewBucket[] {
  const raw = citationText(sourceTitle(data)), title = fold(raw);
  const buckets: ReviewBucket[] = [];
  if (!title) return buckets;
  const date = citationText(sourceDate(data));
  const years = new Set(date.match(/(?<!\d)(?:1\d{3}|20\d{2})(?!\d)/g));
  const year = years.size === 1 ? [...years][0] : '';
  const people = data.creators ?? [];
  const contributors = normalizedCreators(people, schema.itemTypes[data.itemType].creators);
  const address = citationText(data.url);
  const url = /^https?:\/\//i.test(address) && URL.canParse(address) ? new URL(address) : null;
  if (url) {
    const chapter = numberedChapter(data);
    const urlTitle = chapter ? title.replace(/^(?:chapter )?\d+ /, '') : title;
    buckets.push({ token: ['url-title', urlTitle, url.href] });
    const pii = publisherArticle(url);
    if (pii) buckets.push({ token: ['elsevier-pii', pii] });
  }
  if (contributors) {
    buckets.push({ token: [data.itemType, 'citation', title, date, JSON.stringify(contributors)] });
  } else if (Array.isArray(people) && !people.length && !address) {
    buckets.push({ token: [data.itemType, 'unattributed', title, date, fold(data.publicationTitle || data.bookTitle)] });
  }

  // Match a visibly decorated web capture only against an actual citation with
  // that full title. Avoid grouping unrelated citations by a common subtitle.
  if (data.itemType === 'webpage' && url) {
    let clean = raw.replace(/^\s*[([]PDF[)\]]\s*/i, '');
    const suffix = /\s+(?:\||[-–—])\s+([^|]+)$/.exec(clean);
    const host = url.hostname.toLowerCase().split('.');
    if (suffix && (fold(suffix[1]) === fold(data.websiteTitle) || host.includes(fold(suffix[1]).replace(/ /g, ''))))
      clean = clean.slice(0, suffix.index);
    if (fold(clean) !== title && fold(clean).split(' ').length >= 5)
      buckets.push({ token: ['capture-title', fold(clean)], side: 'variant' });
  } else if (data.itemType !== 'webpage' && title.split(' ').length >= 5) {
    buckets.push({ token: ['capture-title', title], side: 'original' });
  }

  if (!Array.isArray(people)) return buckets;
  const authors = new Set<string>(), names = new Set<string>();
  for (const person of people) {
    if (person?.creatorType !== 'author') continue;
    const name = fold(person.name), last = fold(person.lastName), first = fold(person.firstName);
    if (name) authors.add('org:' + name);
    else if (last && first) authors.add(last + ':' + [...first][0]);
    const full = name || [first, last].filter(Boolean).join(' ');
    if (full.includes(' ')) names.add(full.split(' ').sort().join(' '));
  }
  if (names.size && years.size <= 1) {
    // Desktop citations can split the same full name differently or reverse it.
    const signature = JSON.stringify([...names].sort());
    buckets.push({ token: ['named-title', title, signature], year });
    const venue = fold(data.publicationTitle), words = title.split(' ');
    if (year && venue && words.length >= 7 && words.length <= 64) {
      // One missing word in a long title needs the same authors, venue and year.
      // Keep ordinal and numeric identifiers, e.g. Protocol I versus Protocol II.
      buckets.push({ token: ['venue-title', signature, year, venue, title], side: 'original' });
      const variants = new Set<string>();
      for (let i = 0; i < words.length; i++) {
        if (!/\d|^[ivxlcdm]+$/.test(words[i])) variants.add([...words.slice(0,i), ...words.slice(i+1)].join(' '));
      }
      for (const variant of variants) buckets.push({ token: ['venue-title', signature, year, venue, variant], side: 'variant' });
    }
  }
  if (year) for (const author of authors) {
    for (const bucket of [Number(year), Number(year) + 1])
      buckets.push({ token: [data.itemType, 'title', title, author, String(bucket)] });
  }
  return buckets;
}

export function reviewConstraints(data: Fields) {
  const fields = [normalizedDOI(data.DOI) || fold(data.DOI)];
  if (data.itemType === 'book') fields.push(bookISBN(data) || fold(data.ISBN), fold(data.edition), fold(data.volume), numberedChapter(data));
  return fields;
}

type Match = { key: string; constraints: string[]; mask: number; side?: ReviewBucket['side'] };
type Records = Map<string, { data: Fields }>;
type Membership = { item: Match; bucket: Match[] };
const cache = new WeakMap<Records, { found: Set<string>; memberships: Map<string, Membership[]> }>();

// Empty identifiers/edition fields are wildcards for review. Partition by which values
// exist (at most 32 masks for a book); within two partitions, compatibility is equality
// on their shared fields. Count signatures instead of enumerating every matching pair.
function markMatches(group: Match[], found: Set<string>) {
  if (group.length < 2 || group.every(record => found.has(record.key))) return;
  const partitions = new Map<string, Match[]>();
  for (const record of group) {
    const key = record.mask + '/' + (record.side || '');
    const partition = partitions.get(key);
    if (partition) partition.push(record); else partitions.set(key, [record]);
  }
  for (const left of partitions.values()) {
    for (const right of partitions.values()) {
      if (left[0].side && left[0].side === right[0].side) continue;
      const shared = left[0].mask & right[0].mask;
      const signature = (r: Match) => JSON.stringify(r.constraints.filter((_, i) => shared & (1 << i)));
      const counts = new Map<string, number>();
      for (const record of right) {
        const key = signature(record);
        counts.set(key, (counts.get(key) || 0) + 1);
      }
      for (const record of left) {
        if ((counts.get(signature(record)) || 0) > (left === right ? 1 : 0)) found.add(record.key);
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
    const constraints = reviewConstraints(data);
    const mask = constraints.reduce((bits, value, i) => value ? bits | (1 << i) : bits, 0);
    const item = { key, constraints, mask };
    if (doi) group(['doi', doi], item);
    if (isbn) group([data.itemType, 'isbn', isbn], item);
    for (const { token, year, side } of titleReviewBuckets(data)) {
      if (year === undefined && !side) { group(token, item); continue; }
      // Keep the year at a fixed slot even when only one record is a book.
      const fields = [...constraints];
      if (year) fields[5] = year;
      group(token, { key, constraints: fields, mask: year ? mask | (1 << 5) : mask, side });
    }
  }
  for (const bucket of groups.values()) markMatches(bucket, found);
  // Most items have no matches. Retain only buckets that can be revisited by a selection.
  const memberships = new Map<string, Membership[]>();
  for (const bucket of groups.values()) {
    if (bucket.length < 2) continue;
    for (const item of bucket) {
      if (!found.has(item.key)) continue;
      const membership = memberships.get(item.key);
      if (membership) membership.push({ item, bucket });
      else memberships.set(item.key, [{ item, bucket }]);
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
  matches.add(key);
  for (const { item, bucket } of memberships.get(key)!) {
    for (const other of bucket) {
      if (item.side && other.side === item.side) continue;
      if (item.constraints.every((value, i) => !value || !other.constraints[i] || value === other.constraints[i])) {
        matches.add(other.key);
      }
    }
  }
  return matches;
}
