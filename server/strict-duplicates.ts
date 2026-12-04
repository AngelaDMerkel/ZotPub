import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { RequestError } from './library.ts';
import { attachmentCopies, compareMergeFiles } from './merge-files.ts';
import { schema } from './web-schema.ts';
import { ensureWebVersions } from './web-versions.ts';
import { bookISBN, isSource, normalizedDOI, sourceDate, sourceTitle } from './duplicate-matching.ts';

type Data = Record<string, any>;
type Source = { key: string; data: Data };
type Selection = { key: string; version: number };
type FileGroups = { id: string }[][];
type Review = { doi: string; isbn?: string; title: string; keys: string[]; reason: string };
const managedFields = new Set(['key', 'version', 'dateAdded', 'dateModified', 'itemType', 'parentItem',
  'deleted', 'tags', 'relations', 'notes', 'annotations']);
const text = (v: unknown) => typeof v === 'string' ? v.normalize('NFC').trim().replace(/\s+/gu, ' ') : '';
const empty = (v: unknown) => v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);

// Recognize a single year, a numeric date, or a date with a spelled-out month.
// Unknown formats, ranges and approximate dates go to manual review.
const month = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\b/i;
function publicationYear(data: Data) {
  let value = text(sourceDate(data));
  // Desktop retains the sortable prefix on mapped date fields (e.g. dateDecided).
  // Compare its year with the display date; keep ambiguous ranges and contradictions out.
  const native = schema.itemTypes[data.itemType]?.nativeDates &&
    /^(0000|1\d{3}|20\d{2})-(?:0\d|1[0-2])-(?:[0-2]\d|3[01]) (.+)$/.exec(value);
  if (native) {
    const [, prefix, display] = native;
    value = display;
    if (prefix !== '0000') {
      const numeric = /^(?:0?[1-9]|[12]\d|3[01])([/.\-])(?:0?[1-9]|[12]\d|3[01])\1(\d{2}|\d{4})$/.exec(display);
      if (numeric && prefix.endsWith(numeric[2])) return prefix;
      const localized = /^(?:\d{1,2}\s+\p{L}+\.?\s+|\p{L}+\.?\s+\d{1,2},?\s+)(\d{4})$/u.exec(display);
      if (localized && localized[1] === prefix) return prefix;
      const stated = display.match(/\b(?:1\d{3}|20\d{2})\b/g);
      if (stated?.length !== 1 || stated[0] !== prefix) return '';
    }
  }
  const date = value.replace(month, 'MONTH');
  const year = date.match(/\b(?:1\d{3}|20\d{2})\b/g);
  if (year?.length !== 1) return '';
  const format = date.replace(year[0], 'YEAR');
  const numeric = /^YEAR(?:[-/](?:0?[1-9]|1[0-2])(?:[-/](?:0?[1-9]|[12]\d|3[01])(?:[T ]\d{2}:\d{2}:\d{2}Z?)?)?)?$/;
  const monthFirst = /^(?:0?[1-9]|1[0-2])\/YEAR$/;
  const written = /^(?:MONTH\.? (?:\d{1,2},? )?YEAR|\d{1,2} MONTH\.? YEAR)$/;
  return numeric.test(format) || monthFirst.test(format) || written.test(format) ? year[0] : '';
}

function creators(value: unknown, roles: string[]) {
  if (!Array.isArray(value) || !value.length) return null;
  const list = [];
  for (const person of value) {
    if (!person || !roles.includes(person.creatorType)) return null;
    if (Object.keys(person).some(k => !['creatorType', 'name', 'firstName', 'lastName'].includes(k) ||
        typeof person[k] !== 'string')) return null;
    const name = text(person.name), first = text(person.firstName), last = text(person.lastName);
    if ((!name && !last) || (name && (first || last))) return null;
    list.push([person.creatorType, name, first, last]);
  }
  return list;
}

function sourceConflict(sources: Source[]) {
  const [a, b] = sources.map(s => s.data);
  if (!isSource(a) || !isSource(b) || a.itemType !== b.itemType) return 'Only active records of the same item type qualify.';
  const spec = schema.itemTypes[a.itemType], citationFields = new Set(spec.fields);
  const titleField = spec.titleField || 'title';
  if (!text(sourceTitle(a)) || text(sourceTitle(a)) !== text(sourceTitle(b)) ||
      [a, b].some(d => text(d.title) && text(d[titleField]) && text(d.title) !== text(d[titleField]))) return 'Titles differ or are missing.';
  const contributors = creators(a.creators, spec.creators);
  if (!contributors || !isDeepStrictEqual(contributors, creators(b.creators, spec.creators))) return 'Creators differ or are incomplete.';
  const year = publicationYear(a);
  if (!year || year !== publicationYear(b)) return 'Publication years differ or are unclear.';
  // The Web Library resolves this legacy marker against the source's own dateAdded.
  if ([a, b].some(data => data.accessDate === 'CURRENT_TIMESTAMP')) return 'The stored access date needs review.';
  for (const field of citationFields) {
    if (field === titleField || empty(a[field]) || empty(b[field])) continue;
    if (field === 'DOI' && normalizedDOI(a.DOI) && normalizedDOI(a.DOI) === normalizedDOI(b.DOI)) continue;
    if (field === 'ISBN' && bookISBN(a) && bookISBN(a) === bookISBN(b)) continue;
    if (a[field] !== b[field]) return 'The ' + field + ' field differs.';
  }
  // Older records may contain fields the current merge schema cannot fill.
  for (const field of Object.keys(b)) {
    if (managedFields.has(field) || citationFields.has(field) || ['inPublications', 'creators', 'title'].includes(field)) continue;
    if (!empty(b[field]) && !isDeepStrictEqual(a[field], b[field])) return 'The additional field ' + field + ' needs review.';
  }
  return '';
}

export function attachmentConflict(db: DatabaseSync, groups: FileGroups) {
  if (!groups.length) return '';
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  const originalName = has.get('pdf_naming_originals') ? '(SELECT name FROM pdf_naming_originals WHERE id=a.id)' : 'NULL';
  const stored = db.prepare(`SELECT mime, coalesce(${originalName},name) AS original FROM attachments a WHERE id=?`);
  const snapshot = has.get('zotero_zip_formats') ? db.prepare('SELECT primaryPath,contentType FROM zotero_zip_formats WHERE id=?') : null;
  for (const group of groups) {
    const copies = attachmentCopies(db, group);
    const [keep, ...others] = copies;
    if (copies.some(copy => copy.data.accessDate === 'CURRENT_TIMESTAMP')) return 'An attachment access date needs review.';
    for (const field of ['url', 'rights', 'accessDate']) {
      // The merger keeps the first truthy value, including whitespace in older records.
      const retained = copies.find(copy => copy.data[field])?.data[field];
      if (copies.some(copy => !empty(copy.data[field]) && copy.data[field] !== retained)) {
        return 'Identical attachments differ in ' + field + '.';
      }
    }
    for (const copy of others) {
      for (const [field, value] of Object.entries(copy.data)) {
        if (managedFields.has(field) || ['url', 'rights', 'accessDate', 'note'].includes(field) || empty(value)) continue;
        if (!isDeepStrictEqual(keep.data[field], value)) return 'Identical attachments differ in ' + field + '.';
      }
    }
    const retained = stored.get(keep.key)!;
    for (const copy of others) {
      const file = stored.get(copy.key)!;
      if (file.mime !== retained.mime) return 'Identical attachments have different media types.';
      if (file.original !== retained.original) return 'Identical attachments have different original filenames.';
      if (snapshot && !isDeepStrictEqual(snapshot.get(copy.key), snapshot.get(keep.key))) return 'Snapshot formats differ.';
    }
  }
  return '';
}

export async function compareStrictFiles(db: DatabaseSync, dir: string, keys: string[], signal?: AbortSignal) {
  try {
    return await compareMergeFiles(db, dir, keys, signal);
  } catch (err) {
    if ((err instanceof RequestError && err.status === 403) ||
        ['EACCES', 'EPERM', 'EIO', 'ENOTDIR', 'ELOOP'].includes((err as NodeJS.ErrnoException).code || '')) {
      throw new RequestError(409, 'An attachment could not be read for comparison.');
    }
    throw err;
  }
}

// Include all active owners of either identifier, even when the third record has another type.
function identityGroups(db: DatabaseSync) {
  const owners = new Map<string, string[]>(), identities = new Map<string, string[]>();
  const rows = db.prepare(`SELECT id,data->>'$.itemType' AS itemType,data->>'$.DOI' AS DOI,data->>'$.ISBN' AS ISBN FROM items
    WHERE NOT coalesce(data->>'$.deleted',0) AND coalesce(data->>'$.parentItem','') IN ('',0)
    AND data->>'$.itemType' NOT IN ('note','attachment','annotation')
    AND (data->>'$.DOI' IS NOT NULL OR data->>'$.ISBN' IS NOT NULL) ORDER BY id`).iterate();
  for (const row of rows) {
    const key = String(row.id);
    const ids = [normalizedDOI(row.DOI), bookISBN(row)].filter(Boolean);
    identities.set(key, ids);
    for (const id of ids) {
      const group = owners.get(id) || [];
      group.push(key);
      owners.set(id, group);
    }
  }
  function uniquePair(keys: string[]) {
    if (keys.length !== 2 || keys[0] >= keys[1]) return false;
    const ids = new Set(keys.flatMap(k => identities.get(k) || []));
    const members = [...ids].map(id => owners.get(id)!);
    return members.some(group => isDeepStrictEqual(group, keys)) &&
      members.every(group => group.every(k => keys.includes(k)));
  }
  return { owners, uniquePair };
}

export function assertStrictPair(db: DatabaseSync, sources: Source[], files: FileGroups) {
  if (!identityGroups(db).uniquePair(sources.map(s => s.key))) {
    throw new RequestError(409, 'The identifier no longer uniquely identifies this pair.');
  }
  const reason = sourceConflict(sources) || attachmentConflict(db, files);
  if (reason) throw new RequestError(409, reason);
}

export function strictCandidates(db: DatabaseSync) {
  ensureWebVersions(db);
  const { owners, uniquePair } = identityGroups(db);
  const get = db.prepare(`SELECT i.data,coalesce(v.version,1) AS version FROM items i
    LEFT JOIN web_versions v ON v.kind='items' AND v.key=i.id WHERE i.id=?`);
  const eligible: { doi: string; isbn?: string; title: string; items: Selection[] }[] = [];
  const skipped: Review[] = [], seen = new Set<string>();
  for (const [id, keys] of owners) {
    if (keys.length < 2) continue;
    const group = JSON.stringify(keys);
    if (seen.has(group)) continue;
    seen.add(group);
    const doi = id.startsWith('10.') ? id : '';
    const identifier = doi ? { doi } : { doi, isbn: id };
    if (!uniquePair(keys)) {
      skipped.push({ ...identifier, keys, title: '', reason: 'More than two records share or overlap these identifiers.' });
      continue;
    }
    const sources = keys.map(key => {
      const row = get.get(key);
      return row && { key, data: JSON.parse(String(row.data)), version: Number(row.version) };
    });
    const [a, b] = sources;
    if (!a || !b) continue;
    const title = text(sourceTitle(a.data));
    const reason = sourceConflict([a, b]);
    if (reason) skipped.push({ ...identifier, keys, title, reason });
    else eligible.push({ ...identifier, title, items: [a, b].map(({ key, version }) => ({ key, version })) });
  }
  return { eligible, skipped };
}

export async function previewDuplicates(db: DatabaseSync, dir: string, signal?: AbortSignal) {
  const candidates = strictCandidates(db), eligible = [];
  for (const pair of candidates.eligible) {
    signal?.throwIfAborted();
    const keys = pair.items.map(item => item.key);
    try {
      const files = await compareStrictFiles(db, dir, keys, signal);
      files.verify();
      const reason = attachmentConflict(db, files.duplicates);
      if (reason) throw new RequestError(409, reason);
      eligible.push(pair);
    } catch (err) {
      if (!(err instanceof RequestError)) throw err;
      candidates.skipped.push({ ...pair, keys, reason: err.message });
    }
  }
  return { eligible, skipped: candidates.skipped };
}

export function automaticMergeEnabled(db: DatabaseSync) {
  return db.prepare("SELECT data FROM web_settings WHERE key='nasAutomaticallyMergeDuplicates'").get()?.data === 'true';
}
