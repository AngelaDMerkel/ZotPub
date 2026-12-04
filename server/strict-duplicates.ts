import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { RequestError } from './library.ts';
import { attachmentCopies, compareMergeFiles } from './merge-files.ts';
import { schema } from './web-read.ts';
import { ensureWebVersions } from './web-versions.ts';

type Data = Record<string, any>;
type Source = { key: string; data: Data };
type Selection = { key: string; version: number };
type FileGroups = { id: string }[][];
type Review = { doi: string; title: string; keys: string[]; reason: string };
const citationFields = new Set(schema.itemTypes.journalArticle.fields);
const managedFields = new Set(['key', 'version', 'dateAdded', 'dateModified', 'itemType', 'parentItem',
  'deleted', 'tags', 'relations', 'notes', 'annotations']);
const text = (v: unknown) => typeof v === 'string' ? v.normalize('NFC').trim().replace(/\s+/gu, ' ') : '';
const empty = (v: unknown) => v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);

function normalizedDOI(value: unknown) {
  if (typeof value !== 'string') return '';
  const id = value.trim().replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, '').toLowerCase();
  return /^10\.\d{4,9}\/[^\s\x00-\x1f\x7f]+$/u.test(id) ? id : '';
}

// Recognize a single year, a numeric date, or a date with a spelled-out month.
// Unknown formats, ranges and approximate dates go to manual review.
const month = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\b/i;
function publicationYear(value: unknown) {
  const date = text(value).replace(month, 'MONTH');
  const year = date.match(/\b(?:1\d{3}|20\d{2})\b/g);
  if (year?.length !== 1) return '';
  const format = date.replace(year[0], 'YEAR');
  const numeric = /^YEAR(?:[-/](?:0?[1-9]|1[0-2])(?:[-/](?:0?[1-9]|[12]\d|3[01])(?:[T ]\d{2}:\d{2}:\d{2}Z?)?)?)?$/;
  const monthFirst = /^(?:0?[1-9]|1[0-2])\/YEAR$/;
  const written = /^(?:MONTH\.? (?:\d{1,2},? )?YEAR|\d{1,2} MONTH\.? YEAR)$/;
  return numeric.test(format) || monthFirst.test(format) || written.test(format) ? year[0] : '';
}

function creators(value: unknown) {
  if (!Array.isArray(value) || !value.length) return null;
  const list = [];
  for (const person of value) {
    if (!person || !schema.itemTypes.journalArticle.creators.includes(person.creatorType)) return null;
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
  if (a.itemType !== 'journalArticle' || b.itemType !== 'journalArticle') return 'Only journal article pairs qualify.';
  if (!text(a.title) || text(a.title) !== text(b.title)) return 'Titles differ or are missing.';
  const contributors = creators(a.creators);
  if (!contributors || !isDeepStrictEqual(contributors, creators(b.creators))) return 'Creators differ or are incomplete.';
  const year = publicationYear(a.date);
  if (!year || year !== publicationYear(b.date)) return 'Publication years differ or are unclear.';
  // The Web Library resolves this legacy marker against the source's own dateAdded.
  if ([a, b].some(data => data.accessDate === 'CURRENT_TIMESTAMP')) return 'The stored access date needs review.';
  for (const field of citationFields) {
    if (field === 'DOI' || field === 'title' || empty(a[field]) || empty(b[field])) continue;
    if (a[field] !== b[field]) return 'The ' + field + ' field differs.';
  }
  // Older records may contain fields the current merge schema cannot fill.
  for (const field of Object.keys(b)) {
    if (managedFields.has(field) || citationFields.has(field) || ['inPublications', 'creators'].includes(field)) continue;
    if (!empty(b[field]) && !isDeepStrictEqual(a[field], b[field])) return 'The additional field ' + field + ' needs review.';
  }
  return '';
}

function attachmentConflict(db: DatabaseSync, groups: FileGroups) {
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

// Count every active top-level reference, including other types using the same DOI.
const activeDOIs = `SELECT id, data->>'$.DOI' AS doi FROM items WHERE NOT coalesce(data->>'$.deleted',0)
  AND coalesce(data->>'$.parentItem','') IN ('',0)
  AND data->>'$.itemType' NOT IN ('note','attachment','annotation') AND data->>'$.DOI' IS NOT NULL ORDER BY id`;

export function assertStrictPair(db: DatabaseSync, sources: Source[], files: FileGroups) {
  const doi = normalizedDOI(sources[0].data.DOI);
  const matching = [];
  if (doi) {
    for (const row of db.prepare(activeDOIs).iterate()) {
      if (normalizedDOI(row.doi) === doi) matching.push(row.id);
    }
  }
  if (!isDeepStrictEqual(matching, sources.map(s => s.key))) {
    throw new RequestError(409, 'This DOI no longer identifies the reviewed pair.');
  }
  const reason = sourceConflict(sources) || attachmentConflict(db, files);
  if (reason) throw new RequestError(409, reason);
}

export async function previewDuplicates(db: DatabaseSync, dir: string, signal?: AbortSignal) {
  ensureWebVersions(db);
  const groups = new Map<string, string[]>();
  for (const row of db.prepare(activeDOIs).iterate()) {
    const doi = normalizedDOI(row.doi);
    if (!doi) continue;
    if (!groups.has(doi)) groups.set(doi, []);
    groups.get(doi)!.push(String(row.id));
  }
  const get = db.prepare(`SELECT i.data,coalesce(v.version,1) AS version FROM items i
    LEFT JOIN web_versions v ON v.kind='items' AND v.key=i.id WHERE i.id=?`);
  const eligible: { doi: string; title: string; items: Selection[] }[] = [];
  const skipped: Review[] = [];
  for (const [doi, keys] of groups) {
    signal?.throwIfAborted();
    if (keys.length < 2) continue;
    if (keys.length > 2) {
      skipped.push({ doi, keys, title: '', reason: 'More than two records share this DOI.' });
      continue;
    }
    const rows = keys.map(key => get.get(key));
    if (rows.some(row => !row)) {
      skipped.push({ doi, keys, title: '', reason: 'A record changed during the scan.' });
      continue;
    }
    const sources = rows.map((row, i) => ({ key: keys[i], data: JSON.parse(String(row!.data)), version: Number(row!.version) }));
    const title = text(sources[0].data.title);
    let reason = sourceConflict(sources);
    if (!reason && sources.some(s => normalizedDOI(s.data.DOI) !== doi || s.data.deleted || s.data.parentItem)) {
      reason = 'A record changed during the scan.';
    }
    if (!reason) {
      try {
        const files = await compareStrictFiles(db, dir, keys, signal);
        files.verify();
        reason = attachmentConflict(db, files.duplicates);
      } catch (err) {
        if (!(err instanceof RequestError)) throw err;
        reason = err.message;
      }
    }
    if (reason) skipped.push({ doi, keys, title, reason });
    else eligible.push({ doi, title, items: sources.map(({ key, version }) => ({ key, version })) });
  }
  return { eligible, skipped };
}
