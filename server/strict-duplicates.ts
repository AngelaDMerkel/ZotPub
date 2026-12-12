import { apiPrefix, localLibrary } from './library-scope.ts';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { RequestError, RetryMergeError } from './library.ts';
import { hasPendingFileWrites, hasPendingSourceUploads } from './managed-files.ts';
import { attachmentCopies, compareMergeFiles, unrelatedCopies, type FileDigests } from './merge-files.ts';
import { schema } from './web-schema.ts';
import { refreshIdentifiers, uniqueIdentifierPair } from './duplicate-identifiers.ts';
import { bookISBN, citationText as text, isSource, normalizedCreators, normalizedDOI, sourceDate, sourceTitle } from './duplicate-matching.ts';

type Data = Record<string, any>;
type Source = { key: string; data: Data };
type Selection = { key: string; version: number };
type FileGroups = { id: string }[][];
type Review = { doi: string; isbn?: string; title: string; keys: string[]; reason: string };
const managedFields = new Set(['key', 'version', 'dateAdded', 'dateModified', 'itemType', 'parentItem',
  'deleted', 'tags', 'relations', 'notes', 'annotations']);
const empty = (v: unknown) => v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);

const captureIgnoredFields = new Set([...managedFields, 'creators', 'collections', 'inPublications']);
const attachmentIgnoredFields = new Set([...managedFields, 'note']);

function differingField(a: Data, b: Data, ignored: Set<string>) {
  for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (ignored.has(field) || (empty(a[field]) && empty(b[field]))) continue;
    if (!isDeepStrictEqual(a[field], b[field])) return field;
  }
}

// Recognize a single year, a numeric date, or a date with a spelled-out month.
// Use for comparisons that need a parsed year or a validated native date.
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

function sourceConflict(sources: Source[], exactCapture: boolean) {
  const [a, b] = sources.map(s => s.data);
  if (!isSource(a) || !isSource(b) || a.itemType !== b.itemType) return 'Only active records of the same item type qualify.';
  const spec = schema.itemTypes[a.itemType], citationFields = new Set(spec.fields);
  const titleField = spec.titleField || 'title';
  if (!text(sourceTitle(a)) || text(sourceTitle(a)) !== text(sourceTitle(b)) ||
      [a, b].some(d => text(d.title) && text(d[titleField]) && text(d.title) !== text(d[titleField]))) return 'Titles differ or are missing.';
  const doi = normalizedDOI(a.DOI);
  const sharedDOI = !!doi && doi === normalizedDOI(b.DOI);
  const contributors = normalizedCreators(a.creators, spec.creators);
  const bothOmitted = [a, b].every(d => d.creators == null || (Array.isArray(d.creators) && !d.creators.length));
  if (!(exactCapture && sharedDOI && bothOmitted) &&
      (!contributors || !isDeepStrictEqual(contributors, normalizedCreators(b.creators, spec.creators)))) {
    return 'Creators differ or are incomplete.';
  }
  const date = text(sourceDate(a));
  const identicalDate = !!date && date === text(sourceDate(b));
  // Native sortable dates also carry a separate display date whose year must agree.
  const nativePrefix = spec.nativeDates && /^\d{4}-\d{2}-\d{2} /.test(date);
  if (exactCapture && !identicalDate) return 'Publication dates differ or are missing.';
  if (!(identicalDate && !nativePrefix && (exactCapture || sharedDOI))) {
    const year = publicationYear(a);
    if (!year || year !== publicationYear(b)) return 'Publication years differ or are unclear.';
  }
  // The Web Library resolves this legacy marker against the source's own dateAdded.
  if ([a, b].some(data => data.accessDate === 'CURRENT_TIMESTAMP')) return 'The stored access date needs review.';
  if (exactCapture) {
    const ignored = new Set(captureIgnoredFields);
    if (sharedDOI) ignored.add('DOI');
    if (bookISBN(a) && bookISBN(a) === bookISBN(b)) ignored.add('ISBN');
    const field = differingField(a, b, ignored);
    if (field) return 'The ' + field + ' field differs.';
    return '';
  }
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

// Probe again under the library's write lock, before retiring any source. An importer
// that starts after that check cannot publish its metadata until the merge commits.
export function checkMountedImport(root: string) {
  for (const name of readdirSync(root)) {
    if (!name.startsWith('.mounted-import-') || !name.endsWith('.sqlite')) continue;
    const path = join(root, name);
    let barrier: DatabaseSync | undefined;
    try {
      barrier = new DatabaseSync(path, { readOnly: true });
      barrier.prepare('SELECT count(*) FROM sqlite_schema').get();
    } catch (err) {
      const code = ((err as { errcode?: number }).errcode ?? 0) % 256;
      if (code === 14 && !statSync(path, { throwIfNoEntry: false })) continue; // finished during the probe
      if (code === 5) throw new RetryMergeError('A mounted Desktop import is transferring files.');
      throw err;
    } finally { barrier?.close(); }
  }
}

export function checkPendingReplacements(db: DatabaseSync, groups: FileGroups) {
  if (hasPendingFileWrites(db, groups.flatMap(group => group.map(file => file.id)))) {
    throw new RetryMergeError('An attachment replacement is still in progress.');
  }
}

// First-time uploads may have an attachment item but no registered file yet.
export function checkSourceUploads(db: DatabaseSync, keys: string[]) {
  if (hasPendingSourceUploads(db, keys)) throw new RetryMergeError('An attachment replacement is still in progress.');
}

// A manual merge may fill an empty scalar from another copy. Preserve this
// behavior when every copy in the original byte group is compatible.
function compatibleManualMetadata(copies: Data[]) {
  const [keep, ...others] = copies;
  for (const field of ['url', 'rights', 'accessDate']) {
    // The merger keeps the first truthy value, including whitespace in older records.
    if (field === 'accessDate' && copies.every(copy => empty(copy.accessDate) || datedCapture(copy))) continue;
    const retained = copies.find(copy => copy[field])?.[field];
    if (copies.some(copy => !empty(copy[field]) && copy[field] !== retained)) {
      return false;
    }
  }
  for (const copy of others) {
    for (const [field, value] of Object.entries(copy)) {
      if (managedFields.has(field) || ['url', 'rights', 'accessDate', 'note'].includes(field) || empty(value)) continue;
      if (!isDeepStrictEqual(keep[field], value)) return false;
    }
  }
  return true;
}

function metadataKey(data: Data) {
  const fields = Object.fromEntries(Object.entries(data).filter(([field, value]) =>
    !attachmentIgnoredFields.has(field) && !empty(value)));
  if (datedCapture(data)) delete fields.accessDate;
  // Object key order varies across importers. Array order is significant.
  return JSON.stringify(fields, (_field, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
}

// Only actual capture timestamps can be carried into the attachment note as dates.
export function captureDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(value);
}

function datedCapture(data: Data) {
  return !!data.url && ['imported_url', 'linked_url'].includes(data.linkMode) && captureDate(data.accessDate);
}

// The caller holds the merge transaction. A linked URL has no file to hash.
// Compare its complete URL (including the fragment) and its descriptive fields.
export function linkedAttachmentGroups(db: DatabaseSync, parents: string[]) {
  const rows = db.prepare(`SELECT i.id,i.data,i.updated FROM json_each(?) p JOIN items i ON json_extract(i.data,'$.parentItem')=p.value
    WHERE i.data->>'$.itemType'='attachment' AND i.data->>'$.linkMode'='linked_url' AND NOT coalesce(i.data->>'$.deleted',0)
    AND NOT EXISTS(SELECT 1 FROM attachments a WHERE a.id=i.id OR a.item_id=i.id)
    AND NOT EXISTS(SELECT 1 FROM zotero_sync_preserved_items s WHERE s.key=i.id)
    ORDER BY p.key,i.rowid`).iterate(JSON.stringify(parents));
  type Link = { id: string; data: Data; updated: string; related: string[] };
  const byURL = new Map<string, Link[]>();
  for (const row of rows) {
    const data = JSON.parse(String(row.data));
    if (typeof data.url !== 'string' || !URL.canParse(data.url) || data.accessDate === 'CURRENT_TIMESTAMP') continue;
    const related = [data.relations?.['dc:relation']].flat().filter(uri => typeof uri === 'string');
    const group = byURL.get(data.url) ?? [];
    group.push({ id: String(row.id), updated: String(row.updated), data, related });
    byURL.set(data.url, group);
  }
  const duplicates: Link[][] = [];
  for (const group of byURL.values()) {
    if (group.length < 2) continue;
    const partitions = new Map<string, Link[]>();
    for (const link of unrelatedCopies(db, group)) {
      const signature = metadataKey(link.data);
      const matches = partitions.get(signature) ?? [];
      matches.push(link);
      partitions.set(signature, matches);
    }
    for (const matches of partitions.values()) if (matches.length > 1) duplicates.push(matches);
  }
  return duplicates;
}

export function compatibleAttachmentGroups<T extends { id: string }>(db: DatabaseSync, groups: T[][], requireEqual: boolean,
  ignorePDFBasename = false): T[][] {
  if (!groups.length) return [];
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  const originalName = has.get('pdf_naming_originals') ? '(SELECT name FROM pdf_naming_originals WHERE id=a.id)' : 'NULL';
  const stored = db.prepare(`SELECT name, mime, coalesce(${originalName},name) AS original FROM attachments a WHERE id=?`);
  // An active, previously trashed key was deliberately restored. A durable
  // receipt protects it even after restart, reparenting or a later record merge.
  const restored = db.prepare('SELECT 1 FROM nas_trashed_duplicates WHERE item=?');
  const snapshot = has.get('zotero_zip_formats') ? db.prepare('SELECT primaryPath,contentType FROM zotero_zip_formats WHERE id=?') : null;
  const result: T[][] = [];
  for (const group of groups) {
    const copies = attachmentCopies(db, group);
    // Older file-only copies of a snapshot lack a transfer marker. A single
    // known entry point on identical bytes can fill that gap during a manual
    // merge. Never reinterpret a ZIP explicitly registered as a document.
    const formatsByCopy = copies.map(copy => snapshot?.get(copy.key));
    const snapshots = new Map(formatsByCopy.flatMap((format, index) =>
      format?.primaryPath ? [[JSON.stringify(format), index] as const] : []));
    const donor = !requireEqual && snapshots.size === 1 ? [...snapshots.values()][0] : undefined;
    const partitions = new Map<string, T[]>();
    const formats = new Set<string>();
    const comparable: Data[] = [];
    for (const [index, copy] of copies.entries()) {
      if (requireEqual && restored.get(copy.key)) continue;
      if (copy.data.accessDate === 'CURRENT_TIMESTAMP') continue;
      const { name, mime, original } = stored.get(copy.key)!;
      const fields = { ...copy.data };
      // The naming worker writes its disk name into filename. Compare the recorded
      // original when the item still agrees with that managed name.
      if (fields.filename === name) fields.filename = original;
      if (fields.title === name || fields.title === original) {
        if (mime === 'application/pdf') fields.title = 'PDF';
        else if (!requireEqual) delete fields.title;
      }
      comparable.push(fields);
      // Manual merges have always accepted identical files with different
      // disk names. Keep an explicit title or a pending rename significant.
      const ignoreName = !requireEqual || ignorePDFBasename && mime === 'application/pdf' && fields.filename === original;
      if (ignoreName && fields.filename === original) delete fields.filename;
      let marker = formatsByCopy[index];
      if (!marker && donor !== undefined && mime === 'application/zip' && !copy.hasItem &&
          fields.linkMode === 'imported_file' && original === stored.get(copies[donor].key)?.original) {
        marker = formatsByCopy[donor];
        fields.linkMode = copies[donor].data.linkMode;
      }
      const format = JSON.stringify([mime, ignoreName ? null : original, marker]);
      formats.add(format);
      const signature = JSON.stringify([format, metadataKey(fields)]);
      const partition = partitions.get(signature);
      if (partition) partition.push(group[index]); else partitions.set(signature, [group[index]]);
    }
    if (!requireEqual && formats.size === 1 && comparable.length === copies.length && compatibleManualMetadata(comparable)) {
      result.push(group);
    } else {
      for (const partition of partitions.values()) if (partition.length > 1) result.push(partition);
    }
  }
  return result;
}

export async function compareStrictFiles(db: DatabaseSync, dir: string, keys: string[], signal?: AbortSignal, cache?: FileDigests) {
  try {
    return await compareMergeFiles(db, dir, keys, signal, cache, true);
  } catch (err) {
    if ((err instanceof RequestError && err.status === 403) ||
        ['EACCES', 'EPERM', 'EIO', 'ENOTDIR', 'ELOOP'].includes((err as NodeJS.ErrnoException).code || '')) {
      throw new RetryMergeError('An attachment could not be read for comparison.');
    }
    throw err;
  }
}

function oldestFirst(left: Source, right: Source) {
  const a = Date.parse(left.data.dateAdded), b = Date.parse(right.data.dateAdded);
  return (Number.isFinite(a) ? a : Infinity) - (Number.isFinite(b) ? b : Infinity) || left.key.localeCompare(right.key);
}

function deliberatelySeparate(db: DatabaseSync, sources: Source[]) {
  const preserved = db.prepare('SELECT 1 FROM zotero_sync_preserved_items WHERE key=?');
  const prefix = '://zotero.org' + apiPrefix(localLibrary(db)) + '/items/';
  return sources.some(source => {
    if (preserved.get(source.key)) return true;
    const values = source.data.relations?.['dc:relation'];
    const links = new Set(Array.isArray(values) ? values : [values]);
    return sources.some(other => other.key !== source.key &&
      (links.has('http' + prefix + other.key) || links.has('https' + prefix + other.key)));
  });
}

// Preview and commit resolve the same evidence. A capture can qualify on its
// own, or the original identifier rule can fill complementary citation fields.
function assessPair(db: DatabaseSync, sources: Source[], keys: string[], overlapping?: Set<string>) {
  if (deliberatelySeparate(db, sources)) return { eligible: false, reason: 'These records preserve distinct sync versions.' };
  let conflict = 'No unique source capture, DOI, or whole-book ISBN identifies this pair.';
  if (uniqueIdentifierPair(db, keys, true, overlapping)) {
    conflict = sourceConflict(sources, true);
    if (!conflict) return { eligible: true, reason: 'Same source URL and matching citation fields.' };
  }
  if (uniqueIdentifierPair(db, keys, false, overlapping)) {
    conflict = sourceConflict(sources, false);
    if (!conflict) return { eligible: true, reason: 'Shared identifier and compatible citation fields.' };
  }
  if (overlapping?.size) conflict = 'Additional plausible records require review.';
  return { eligible: false, reason: conflict };
}

export function assertStrictPair(db: DatabaseSync, sources: Source[]) {
  refreshIdentifiers(db);
  if (sources.length !== 2 || oldestFirst(sources[0], sources[1]) > 0) {
    throw new RequestError(409, 'Expected an ordered pair of source records.');
  }
  const review = assessPair(db, sources, sources.map(s => s.key).sort());
  if (!review.eligible) throw new RequestError(409, review.reason);
}

export function strictCandidates(db: DatabaseSync) {
  refreshIdentifiers(db);
  const groups = db.prepare(`SELECT identifier,count(DISTINCT itemType) AS types,json_group_array(item ORDER BY item) AS members FROM temp.duplicate_ids
    GROUP BY identifier,chapter HAVING count(*)>1 ORDER BY min(item),identifier`).all();
  const get = db.prepare(`SELECT i.data,coalesce(v.version,1) AS version FROM items i
    LEFT JOIN web_versions v ON v.kind='items' AND v.key=i.id WHERE i.id=?`);
  const readSource = (key: string) => {
    const row = get.get(key);
    return row && { key, data: JSON.parse(String(row.data)), version: Number(row.version) };
  };
  const eligible: { doi: string; isbn?: string; title: string; reason: string; items: Selection[] }[] = [];
  const skipped = new Map<string, Review>(), seen = new Set<string>();
  const skip = (group: Review) => {
    const members = JSON.stringify(group.keys);
    if (!skipped.has(members)) skipped.set(members, group);
  };
  for (const row of groups) {
    const id = String(row.identifier), keys: string[] = JSON.parse(String(row.members));
    const group = JSON.stringify(keys);
    if (seen.has(group)) continue;
    seen.add(group);
    const first = readSource(keys[0]);
    if (!first) continue;
    const title = text(sourceTitle(first.data));
    const capture = id.startsWith('capture:');
    const doi = id.startsWith('10.') ? id : '';
    const identifier = capture || doi ? { doi } : { doi, isbn: id };
    if (keys.length !== 2) {
      const reason = Number(row.types) > 1
        ? 'More than two records share this identifier across item types. Review the different types separately.'
        : 'More than two records share or overlap these identifiers.';
      skip({ ...identifier, keys, title, reason });
      continue;
    }
    const second = readSource(keys[1]);
    if (!second) continue;
    if (capture && normalizedDOI(first.data.DOI) === normalizedDOI(second.data.DOI)) {
      identifier.doi = normalizedDOI(first.data.DOI);
    }
    const sources = [first, second];
    sources.sort(oldestFirst);
    const overlapping = new Set<string>();
    const review = assessPair(db, sources, keys, overlapping);
    if (review.eligible) eligible.push({ ...identifier, title, reason: review.reason, items: sources.map(({ key, version }) => ({ key, version })) });
    else skip({ ...identifier, keys: [...keys, ...overlapping].sort(), title, reason: review.reason });
  }
  return { eligible, skipped: [...skipped.values()] };
}

export async function previewDuplicates(db: DatabaseSync, dir: string, signal?: AbortSignal) {
  const candidates = strictCandidates(db), eligible = [];
  for (const pair of candidates.eligible) {
    signal?.throwIfAborted();
    const keys = pair.items.map(item => item.key);
    try {
      const files = await compareStrictFiles(db, dir, keys, signal);
      files.verify();
      checkSourceUploads(db, keys);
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
