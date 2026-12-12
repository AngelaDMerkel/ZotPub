import { localLibrary, libraryRoute, apiPrefix, citationIdentity, filePrefix, libraryPage, type LocalLibrary } from './library-scope.ts';
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { existingManagedFile } from './managed-files.ts';
import { ensureWebVersions, type WebKind, webVersion } from './web-versions.ts';

import { citationExportFormats, CitationTranslationError, exportCitationItems } from './citation-translation.ts';
import { schema } from './web-schema.ts';
import { duplicateMatches, nearDuplicateKeys, sourceTitle } from './duplicate-matching.ts';
export { schema };

type Fields = Record<string, any>;
type FileInfo = { id: string; item_id: string; name: string; mime: string; path: string; archiveMember?: string; archiveType?: string; workingPrimary?: string; hasBundle?: boolean };
type Entity = { key: string; version: number; data: Fields; updated: string };
const self = (h: string) => ({ href: h, type: 'application/json' });
const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
const keyString = (value: unknown) => typeof value === 'string' && value.length > 0;
function labels<V>(names: string[], key: string, translations: Record<string, V>) {
  return names.map((name) => ({ [key]: name, localized: translations[name] || name }));
}

function template(type: string, mode?: string | null): Fields | undefined {
  const allowed = Object.hasOwn(schema.itemTypes, type) && schema.itemTypes[type];
  if (!allowed) return;
  const fields: Fields = {
    itemType: type,
    ...Object.fromEntries(allowed.fields.map((field) => [field, ''])),
  };
  if (allowed.creators.length) {
    fields.creators = [{ creatorType: allowed.creators[0], firstName: '', lastName: '' }];
  }
  if (type === 'attachment') {
    fields.linkMode = mode || 'imported_file';
    Object.assign(fields, { contentType: '', charset: '', filename: '', note: '' });
  }
  if (type === 'note') fields.note = '';
  if (type === 'annotation') {
    Object.assign(fields, {
      annotationType: mode || 'highlight',
      annotationText: '',
      annotationComment: '',
      annotationColor: '',
      annotationPageLabel: '',
      annotationSortIndex: '',
      annotationPosition: '',
    });
  }
  return { ...fields, tags: [], collections: [], relations: {} };
}

export function normalizedTags(value: unknown): Fields[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((tag) => {
    if (typeof tag === 'string') return [{ tag }];
    return tag && typeof tag.tag === 'string' ? [tag] : [];
  });
}
function creatorSummary(data: Fields) {
  let names = (Array.isArray(data.creators) ? data.creators : []).filter(Boolean);
  const primary = schema.itemTypes[data.itemType]?.creators?.[0];
  const authors = names.filter((c) => c.creatorType === primary);
  if (authors.length) names = authors;
  names = names.map((c) => c.lastName || c.name || c.firstName).filter(Boolean);
  return names.length > 2 ? names[0] + ' et al.' : names.join(' and ');
}
function parsedDate(data: Fields) {
  return String(data.date || '').match(/\b\d{4}(?:-\d{2}(?:-\d{2})?)?\b/)?.[0] || '';
}

function append(map: Map<string, string[]>, id: string, value: string) {
  const list = map.get(id);
  if (list) list.push(value);
  else map.set(id, [value]);
}

export function itemAccessDate(data: Fields, updated: string) {
  return data.accessDate === 'CURRENT_TIMESTAMP' ? data.dateAdded || updated : data.accessDate;
}

export function syncMappedTitle(data: Fields, change?: Fields) {
  const field = schema.itemTypes[data.itemType]?.titleField;
  if (!field) return;
  // A single explicit edit may clear a title. Full or legacy records can instead
  // carry the actual title in either alias.
  const value = change && !(Object.hasOwn(change, field) && Object.hasOwn(change, 'title'))
    ? change[field] ?? change.title : undefined;
  data.title = data[field] = value ?? sourceTitle(data) ?? '';
}

function indexLibrary(db: DatabaseSync) {
  const items = new Map<string, Entity>();
  const collections = new Map<string, Entity>();
  const files = new Map<string, FileInfo>();
  const children = new Map<string, string[]>();
  const members = new Map<string, string[]>();
  const subcollections = new Map<string, string[]>();
  const itemVersions = new Map<string, number>(), collectionVersions = new Map<string, number>();
  for (const v of db.prepare('SELECT kind,key,version FROM web_versions').iterate()) {
    (v.kind === 'items' ? itemVersions : collectionVersions).set(String(v.key), Number(v.version));
  }
  // Files imported from Zotero can also be standalone top-level items with the same key.
  for (const row of db.prepare('SELECT id,data,updated FROM items').iterate()) {
    const key = String(row.id), data = JSON.parse(String(row.data)), version = itemVersions.get(key) || 1;
    const updated = String(row.updated);
    for (const field of ['notes', 'annotations']) {
      const type = field === 'notes' ? 'note' : 'annotation';
      for (const child of (Array.isArray(data[field]) ? data[field] : [])) {
        if (!child || !keyString(child.key) || items.has(child.key)) continue;
        items.set(child.key, {
          key: child.key,
          version,
          updated,
          data: {
            ...child,
            itemType: type,
            parentItem: child.parentItem || key,
            tags: normalizedTags(child.tags),
            relations: child.relations || {},
          },
        });
      }
      delete data[field];
    }
    // Connector-provided attachments describe intermediate upload requests. The attachments table is authoritative.
    delete data.attachments;
    syncMappedTitle(data);
    data.collections = [];
    data.tags = normalizedTags(data.tags);
    data.relations ||= {};
    data.dateAdded ||= updated;
    if (data.accessDate) data.accessDate = itemAccessDate(data, updated);
    data.dateModified = updated;
    items.set(key, { key, data, version, updated });
  }
  const archived = new Map<string, { member: string; type: string }>();
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_zip_formats'").get()) {
    for (const row of db.prepare('SELECT id,primaryPath,contentType FROM zotero_zip_formats WHERE primaryPath IS NOT NULL').iterate()) {
      archived.set(String(row.id), {member: String(row.primaryPath), type: String(row.contentType || 'application/octet-stream')});
    }
  }
  for (
    const row of db.prepare(
      `SELECT a.*,o.data AS overlay,h.md5 AS storedHash,coalesce(w.id,b.id) AS bundleID,w.primary_path AS workingPrimary FROM attachments a
       LEFT JOIN zotero_pdf_bundles b ON b.id=a.id LEFT JOIN zotero_pdf_working w ON w.id=a.id
       LEFT JOIN web_file_data o ON o.key=a.id LEFT JOIN web_file_hashes h ON h.item=a.id AND h.path=a.path`,
    ).iterate()
  ) {
    const file = row as unknown as FileInfo;
    file.hasBundle = !!row.bundleID;
    const archive = file.mime === 'application/zip' && archived.get(file.id);
    if (archive) {
      file.archiveMember = archive.member;
      file.archiveType = archive.type;
    }
    files.set(file.id, file);
    const existing = items.get(file.id);
    const parent = items.get(file.item_id);
    const data: Fields = {
      title: file.name,
      itemType: 'attachment',
      linkMode: 'imported_file',
      filename: file.name,
      contentType: file.mime,
      collections: [],
      tags: [],
      relations: {},
      ...(file.id !== file.item_id ? { parentItem: file.item_id } : {}),
      ...existing?.data,
      ...JSON.parse(String(row.overlay || '{}')),
    };
    if (file.archiveMember) {
      data.contentType = file.archiveType;
      if (data.filename === file.name) data.filename = basename(file.archiveMember);
    }
    if (row.storedHash) {
      if (data.md5 !== row.storedHash) delete data.mtime;
      data.md5 = String(row.storedHash);
    }
    data.tags = normalizedTags(data.tags);
    items.set(file.id, {
      key: file.id,
      data,
      version: itemVersions.get(file.id) || 1,
      updated: existing?.updated || parent?.updated || '',
    });
  }
  for (const item of items.values()) {
    if (keyString(item.data.parentItem)) append(children, item.data.parentItem, item.key);
  }
  for (
    const row of db.prepare(
      'SELECT c.*,o.data AS overlay FROM collections c LEFT JOIN web_collection_data o ON o.key=c.id',
    ).iterate()
  ) {
    const key = String(row.id),
      data = {
        relations: {},
        ...JSON.parse(String(row.overlay || '{}')),
        name: row.name,
        parentCollection: row.parent_id || false,
      };
    collections.set(key, { key, data, version: collectionVersions.get(key) || 1, updated: '' });
    if (row.parent_id) append(subcollections, String(row.parent_id), key);
  }
  for (const m of db.prepare('SELECT item_id,collection_id FROM memberships').iterate()) {
    const id = String(m.item_id), collection = String(m.collection_id);
    const item = items.get(id);
    if (item && collections.has(collection)) {
      (item.data.collections ||= []).push(collection);
      append(members, collection, id);
    }
  }
  return { items, collections, files, children, members, subcollections };
}

type LibraryIndex = ReturnType<typeof indexLibrary>;
const cache = new WeakMap<DatabaseSync, { version: number; changes: number; index: LibraryIndex }>();
// A Python import may commit between any two SELECTs on this connection.
// Hold a WAL read snapshot from the version lookup through the last row.
export function withLibrarySnapshot<T>(db: DatabaseSync, read: () => T): T {
  ensureWebVersions(db);
  if (db.isTransaction) return read();
  db.exec('BEGIN');
  try {
    return read();
  } finally {
    db.exec('ROLLBACK'); // Read-only. Release the snapshot on success or error.
  }
}

export function currentIndex(db: DatabaseSync): LibraryIndex {
  return withLibrarySnapshot(db, () => {
    const version = webVersion(db);
    const changes = Number(db.prepare('SELECT total_changes() AS n').get()!.n);
    const previous = cache.get(db);
    if (previous && previous.version === version && previous.changes === changes) return previous.index;
    const index = indexLibrary(db);
    cache.set(db, { version, changes, index });
    return index;
  });
}

function fileSize(dataDir: string | undefined, file: FileInfo) {
  if (!dataDir) return;
  try {
    return statSync(existingManagedFile(dataDir, file.path)).size;
  } catch { /* A disconnected/missing attachment still has independently usable metadata. */ }
}

function envelope(index: LibraryIndex, kind: WebKind, record: Entity, scope: LocalLibrary, dataDir?: string) {
  const { key, version } = record;
  const href = (kind: string, key: string) => '/zapi' + apiPrefix(scope) + '/' + kind + '/' + encodeURIComponent(key);
  const page = libraryPage(scope);
  const library = { ...scope, links: { alternate: { href: page, type: 'text/html' } } };
  const data: Fields = { ...record.data, key, version };
  const links: Fields = {
    self: self(href(kind, key)),
    alternate: { href: page + '/' + kind + '/' + key, type: 'text/html' },
  };
  const meta: Fields = {};
  if (kind === 'collections') {
    meta.numCollections = (index.subcollections.get(key) || []).filter((k) =>
      !index.collections.get(k)?.data.deleted
    ).length;
    meta.numItems = (index.members.get(key) || []).filter((k) => !index.items.get(k)?.data.deleted).length;
    if (data.parentCollection) links.up = self(href(kind, data.parentCollection));
  } else {
    const childKeys = (index.children.get(key) || []).filter((k) => !index.items.get(k)?.data.deleted);
    meta.numChildren = childKeys.length;
    meta.creatorSummary = creatorSummary(data);
    meta.parsedDate = parsedDate(data);
    if (data.parentItem) links.up = self(href(kind, data.parentItem));
    const file = index.files.get(key);
    if (file) {
      links.enclosure = {
        href: filePrefix(scope) + encodeURIComponent(key) + (file.archiveMember || file.hasBundle ? '/archive' : ''),
        type: file.hasBundle ? 'application/zip' : file.mime,
        ...(file.hasBundle ? {} : { length: fileSize(dataDir, file) }),
        title: file.hasBundle ? file.name + '.zip' : file.name,
      };
    }
    // Match the Data Server's order: PDF, then matching parent URL, then oldest.
    const candidates = childKeys.map(k => index.items.get(k)!).filter(child =>
      index.files.has(child.key) && ['imported_file', 'imported_url'].includes(child.data.linkMode));
    const rank = (child: Entity) => (child.data.contentType === 'application/pdf' ? 2 : 0)
      + Number(Boolean(data.url && child.data.url === data.url));
    candidates.sort((a, b) => rank(b) - rank(a) ||
      String(a.data.dateAdded || a.updated).localeCompare(String(b.data.dateAdded || b.updated)));
    const best = candidates[0];
    if (best) {
      const stored = index.files.get(best.key)!;
      links.attachment = {
        ...self(href('items', best.key)),
        attachmentType: best.data.contentType,
        ...(stored.archiveMember || stored.hasBundle ? {} : { attachmentSize: fileSize(dataDir, stored) }),
      };
    }
  }
  return { key, version, library, links, meta, data };
}

/** The canonical v3 object for GET and for individual successes in a bulk write response. */
export function webEntity(db: DatabaseSync, kind: WebKind, key: string) {
  const index = currentIndex(db), record = index[kind].get(key);
  return record ? envelope(index, kind, record, localLibrary(db)) : null;
}

const types = { itemTypes: 'itemType', itemFields: 'field' };
function response(body: unknown, version: number, total?: number, status = 200, plain = false) {
  const headers = new Headers({
    'Content-Type': plain ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Last-Modified-Version': String(version),
    'Zotero-API-Version': '3',
    ETag: 'W/"' + version + '"',
  });
  if (total !== undefined) headers.set('Total-Results', String(total));
  return new Response(status === 304 ? null : (plain ? String(body) : JSON.stringify(body)), {
    status,
    headers,
  });
}
function page(params: URLSearchParams) {
  const start = Number(params.get('start') || 0), limit = Number(params.get('limit') || 25);
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) || limit < 0) return null;
  return { start, limit: Math.min(limit, 100) };
}
function matching(values: string[], clause: string) {
  const negated = clause.startsWith('-');
  const words = (negated ? clause.slice(1) : clause).split(' || ').map((v) =>
    v.replaceAll('\\-', '-').replaceAll('\\||', '||').toLowerCase()
  );
  const match = values.some((v) => words.includes(v.toLowerCase()));
  return negated ? !match : match;
}
function ordered(items: Entity[], sort: string, direction: string) {
  const value = (e: Entity): string => {
    if (sort === 'creator') return creatorSummary(e.data);
    if (sort === 'date') return parsedDate(e.data) || String(e.data.date || '');
    if (sort === 'title') return String(e.data.title || e.data.name || e.data.note || '');
    if (sort === 'dateModified') return String(e.data.dateModified || e.updated);
    return String(e.data[sort] ?? '');
  };
  return items.sort((a, b) => {
    const cmp = collator.compare(value(a), value(b)) || a.key.localeCompare(b.key);
    return direction === 'desc' ? -cmp : cmp;
  });
}


type ExportSelection = { format: string; items: Fields[]; total: number; version: number; versionCoversIdentity: boolean };

function read(req: Request, db: DatabaseSync, dataDir: string, reviewKeys: () => ReadonlySet<string>): Response | ExportSelection | undefined {
  if (!['GET', 'HEAD'].includes(req.method)) return;
  const url = new URL(req.url),
    path = url.pathname.replace(/^\/zapi(?=\/)/, '').replace(/\/$/, ''),
    params = url.searchParams;
  const scoped = libraryRoute(db, path);
  if (
    scoped === undefined &&
    !/^\/(keys(?:\/[^/]+)?|items\/new|itemTypes|itemFields|itemTypeFields|itemTypeCreatorTypes|creatorFields)$/
      .test(path)
  ) return;
  ensureWebVersions(db);
  const revision = webVersion(db);
  const error = (status: number, message: string) =>
    response({ error: message }, revision, undefined, status);
  if (path.startsWith('/keys')) {
    return response({
      key: 'nas',
      userID: 1,
      username: 'library',
      displayName: 'My Library',
      access: { user: { library: true, write: true, notes: true, files: true }, groups: {} },
    }, revision);
  }
  if (path === '/items/new') {
    const value = template(
      params.get('itemType') || '',
      params.get('linkMode') || params.get('annotationType'),
    );
    return value ? response(value, revision) : error(400, 'Unknown item type.');
  }
  if (scoped === undefined) {
    const route = path.slice(1),
      type = params.get('itemType') || '',
      t = Object.hasOwn(schema.itemTypes, type) ? schema.itemTypes[type] : undefined;
    if (route === 'itemTypeFields' || route === 'itemTypeCreatorTypes') {
      if (!t) return error(400, 'Unknown item type.');
      return response(
        route === 'itemTypeFields'
          ? labels(t.fields, 'field', schema.labels.fields)
          : labels(t.creators, 'creatorType', schema.labels.creatorTypes),
        revision,
      );
    }
    if (route === 'creatorFields') {
      return response(labels(['firstName', 'lastName', 'name'], 'field', schema.labels.fields), revision);
    }
    const key = route as 'itemTypes' | 'itemFields';
    const translations = key === 'itemTypes' ? schema.labels.itemTypes : schema.labels.fields;
    return response(labels(Object.keys(translations), types[key], translations), revision);
  }
  const route = scoped.split('/').filter(Boolean);
  const since = Number(params.get('since') || 0);
  if (!Number.isSafeInteger(since) || since < 0) return error(400, 'Invalid since version.');
  if (route[0] === 'groups' || route[0] === 'searches') return response([], revision, 0);
  if (route[0] === 'settings') {
    if (route.length > 2) return error(404, 'Setting not found.');
    if (route[1]) {
      const record = db.prepare('SELECT data,version FROM web_settings WHERE key=?').get(route[1]);
      return record
        ? response(
          { value: JSON.parse(String(record.data)), version: Number(record.version) },
          Number(record.version),
        )
        : error(404, 'Setting not found.');
    }
    const records = db.prepare('SELECT key,data,version FROM web_settings WHERE version>?').all(since);
    return response(
      Object.fromEntries(
        records.map((r) => [r.key, { value: JSON.parse(String(r.data)), version: r.version }]),
      ),
      revision,
    );
  }
  if (route[0] === 'deleted') {
    const removed: Record<string, string[]> = {
      items: [],
      collections: [],
      settings: [],
      tags: [],
      searches: [],
    };
    for (
      const row of db.prepare('SELECT kind,key FROM web_deleted WHERE version>? ORDER BY key').all(since)
    ) removed[String(row.kind)]?.push(String(row.key));
    return response(removed, revision);
  }
  const index = currentIndex(db);
  if (route[0] === 'items' && route[2] === 'file') {
    const item = route[1], stored = index.files.get(item);
    if (!stored) return error(404, 'Attachment file not found.');
    let view = filePrefix(localLibrary(db)) + encodeURIComponent(item);
    const primary = stored.archiveMember || stored.workingPrimary;
    if (primary && index.items.get(item)?.data.contentType === 'text/html') {
      view += '/snapshot/' + primary.split('/').map(encodeURIComponent).join('/');
    }
    if (route.slice(3).join('/') === 'view/url') return response(view, revision, undefined, 200, true);
    if (route.slice(3).join('/') === 'view') return new Response(null, { status: 302, headers: { Location: view } });
    return error(404, 'Unknown file endpoint.');
  }
  const paging = page(params);
  if (!paging) return error(400, 'Invalid pagination.');
  const format = params.get('format') || 'json';
  const exporting = scoped === '/items' && citationExportFormats.has(format);
  const duplicateSelection = scoped === '/items/top' && params.get('searchKey') === 'nas-duplicates' &&
    format === 'nas-duplicate-set';
  if (!exporting && !duplicateSelection && !['json', 'keys', 'versions'].includes(format)) {
    return error(501, 'This export format is unavailable on this server.');
  }

  const segments = [...route];
  const collection = segments[0] === 'collections' && segments.length > 2 ? segments.splice(0, 2)[1] : '';
  const inPublications = segments[0] === 'publications';
  if (inPublications) segments.shift();
  const kind = segments.shift(), tagsRoute = kind === 'tags' || segments.at(-1) === 'tags';
  if (kind !== 'items' && kind !== 'collections' && kind !== 'tags') {
    return error(404, 'Unknown library endpoint.');
  }
  if (collection && !index.collections.has(collection)) return error(404, 'Collection not found.');
  if (segments.at(-1) === 'tags') segments.pop();
  let source: Entity[] = [];
  let parentKey = '';
  const scope = segments[0];
  const single = !tagsRoute && segments.length === 1 && scope !== 'top' && scope !== 'trash';
  const resource: WebKind = kind === 'collections' ? 'collections' : 'items';
  if (single) {
    const entity = index[resource].get(scope);
    if (!entity) return error(404, 'Object not found.');
    const result = envelope(index, resource, entity, localLibrary(db), dataDir);
    return response(result, entity.version);
  }
  if (segments.length > 1 && segments[1] === 'children') {
    if (!index.items.has(scope)) return error(404, 'Parent item not found.');
    parentKey = scope;
  } else if (segments.length > 1 || (segments.length === 1 && !['top', 'trash'].includes(scope))) {
    return error(404, 'Unknown library endpoint.');
  }
  if (parentKey) source = (index.children.get(parentKey) || []).map((k) => index.items.get(k)!);
  else if (collection && resource === 'collections') {
    source = (index.subcollections.get(collection) || []).map((k) => index.collections.get(k)!);
  } else if (collection) source = (index.members.get(collection) || []).map((k) => index.items.get(k)!);
  else source = Array.from(index[resource].values());

  if (resource === 'items' && params.get('searchKey') === 'nas-duplicates' && !parentKey) {
    const candidates = nearDuplicateKeys(index.items);
    source = source.filter(record => candidates.has(record.key));
  }
  if (resource === 'items' && !parentKey && params.get('searchKey') === 'nas-metadata-review') {
    const ready = reviewKeys();
    source = source.filter(record => ready.has(record.key));
  }
  const keys = params.get(resource === 'items' ? 'itemKey' : 'collectionKey');
  const wanted = keys !== null ? new Set(keys.split(',')) : null;
  if (exporting && (!wanted?.size || wanted.has('') || wanted.size > 100)) {
    return error(400, 'Select between 1 and 100 items to export.');
  }
  const search = (params.get(tagsRoute ? 'itemQ' : 'q') || '').trim().toLowerCase();
  const allFields = params.get(tagsRoute ? 'itemQMode' : 'qmode') === 'everything';
  const tagClauses = params.getAll(tagsRoute ? 'itemTag' : 'tag'), typeClauses = params.getAll('itemType');
  source = source.filter((record) => {
    const d = record.data;
    if (scope === 'trash' ? !d.deleted : (d.deleted && params.get('includeTrashed') !== '1')) return false;
    if (scope === 'top' && (resource === 'items' ? d.parentItem : d.parentCollection)) return false;
    if (inPublications && !d.inPublications) return false;
    if (record.version <= since || (wanted && !wanted.has(record.key))) return false;
    if (typeClauses.some((clause) => !matching([String(d.itemType || '')], clause))) return false;
    if (tagClauses.some((clause) => !matching((d.tags || []).map((t: Fields) => t.tag), clause))) {
      return false;
    }
    if (!search) return true;
    const content = allFields
      ? JSON.stringify(d)
      : [d.title, d.name, JSON.stringify(d.creators), d.date].join(' ');
    return content.toLowerCase().includes(search);
  });

  if (tagsRoute) {
    const tags = new Map<string, { tag: string; meta: { type: number; numItems: number } }>();
    for (const r of source) {
      for (const t of r.data.tags || []) {
        const v = tags.get(t.tag) || { tag: t.tag, meta: { type: Number(t.type) || 0, numItems: 0 } };
        v.meta.numItems++;
        if (!t.type) v.meta.type = 0;
        tags.set(t.tag, v);
      }
    }
    const tagFilter = params.getAll('tag'), tagSearch = (params.get('q') || '').toLowerCase();
    const list = [...tags.values()].filter((t) => {
      const name = t.tag.toLowerCase();
      const match = params.get('qmode') === 'startswith'
        ? name.startsWith(tagSearch)
        : name.includes(tagSearch);
      return match && tagFilter.every((c) => matching([t.tag], c)) &&
        params.getAll('tagType').every((c) => matching([String(t.meta.type)], c));
    });
    list.sort((a, b) => collator.compare(a.tag, b.tag));
    if (params.get('direction') === 'desc') list.reverse();
    return response(list.slice(paging.start, paging.start + paging.limit), revision, list.length);
  }
  const sort = params.get('sort') || (resource === 'collections' ? 'title' : 'dateAdded');
  ordered(source, sort, params.get('direction') || (sort.startsWith('date') ? 'desc' : 'asc'));
  if (duplicateSelection) {
    const requestedKey = params.get('anchor');
    let indexInView = source.findIndex(item => item.key === requestedKey);
    if (indexInView < 0 && params.has('position')) {
      const position = Number(params.get('position'));
      if (!Number.isSafeInteger(position) || position < 0) return error(400, 'Invalid duplicate list position.');
      indexInView = position < source.length ? position : 0;
    }
    const anchor = source[indexInView]?.key;
    if (!anchor) return response(null, revision);
    const matches = duplicateMatches(index.items, anchor);
    const next = source.slice(indexInView + 1).find(item => !matches.has(item.key));
    const position = source.slice(0, indexInView).filter(item => !matches.has(item.key)).length;
    return response({ anchor, keys: [...matches], next: { anchor: next?.key, position } }, revision);
  }
  // Keys and versions are synchronization formats: return the full matching set unless the caller requested pagination.
  const selected = (format !== 'json' && !params.has('limit') && !params.has('start'))
    ? source
    : source.slice(paging.start, paging.start + paging.limit);
  if (exporting) {
    if (source.length !== wanted?.size) return error(409, 'A selected item is unavailable. Refresh the library and retry.');
    // Match the Data Server's export input: Web API item data plus its library-scoped URI.
    const {resolve, relation, versionCoversIdentity} = citationIdentity(db);
    const items = selected.map(({data, key, version}) => ({
      creators: [], notes: [], attachments: [], seeAlso: [], ...data, version, ...resolve('items', key),
      ...(data.parentItem && {parentItem: resolve('items', data.parentItem).key}),
      ...(data.collections && {collections: data.collections.map((id: string) => resolve('collections', id).key)}),
      relations: Object.fromEntries(Object.entries(data.relations || {}).map(([predicate, values]) =>
        [predicate, Array.isArray(values) ? values.map(relation) : relation(values)])),
    }));
    return {format, items, total: source.length, version: revision, versionCoversIdentity};
  }
  if (format === 'versions') {
    return response(Object.fromEntries(selected.map((r) => [r.key, r.version])), revision, source.length);
  }
  if (format === 'keys') {
    return response(selected.map((r) => r.key).join('\n'), revision, source.length, 200, true);
  }
  return response(selected.map((r) => envelope(index, resource, r, localLibrary(db), dataDir)), revision, source.length);
}

/** Read-only Zotero v3 subset for the self-hosted stock Web Library. */
export async function webRead(
  req: Request,
  db: DatabaseSync,
  dataDir: string,
  review?: { ready: () => ReadonlySet<string> },
): Promise<Response | undefined> {
  let ready: ReadonlySet<string> | undefined;
  const snapshot = withLibrarySnapshot(db, () => read(req, db, dataDir, () => {
    ready = review?.ready() ?? new Set<string>();
    return ready;
  }));
  if (!snapshot) return;
  const result = snapshot instanceof Response ? snapshot : response(null, snapshot.version, snapshot.total);
  if (!(snapshot instanceof Response)) {
    const identities = snapshot.items.map(item => [item.uri, item.parentItem, item.collections, item.relations]);
    const digest = createHash('sha256').update(JSON.stringify([snapshot.format, identities])).digest('base64url');
    result.headers.set('ETag', 'W/"' + snapshot.version + '-' + digest + '"');
  }
  const version = Number(result.headers.get('Last-Modified-Version'));
  // Asynchronous lookup results have their own lifetime. A library version
  // alone cannot validate this list or its associated tag and key requests.
  if (ready) {
    const digest = createHash('sha256').update(JSON.stringify([req.url, result.headers.get('ETag'), [...ready].sort()])).digest('base64url');
    result.headers.set('ETag', 'W/"' + version + '-review-' + digest + '"');
  }
  const since = req.headers.get('If-Modified-Since-Version');
  const tags = req.headers.get('If-None-Match')?.split(',').map((value) => value.trim());
  const versionMatches = !ready && since !== null && /^\d+$/.test(since) && version <= Number(since);
  const etagMatches = (!ready && tags?.includes('*')) || tags?.includes(result.headers.get('ETag')!);
  const unchanged = result.status === 200 && (etagMatches ||
    (versionMatches && (snapshot instanceof Response || (!tags && snapshot.versionCoversIdentity))));
  if (unchanged) return new Response(null, {status: 304, headers: result.headers});
  if (!(snapshot instanceof Response)) {
    // Translate the captured data after releasing the SQLite snapshot.
    try {
      const {bytes, contentType} = await exportCitationItems(snapshot.format, snapshot.items, req.signal);
      const headers = new Headers(result.headers);
      headers.set('Content-Type', contentType);
      headers.set('Content-Disposition', 'attachment');
      headers.set('Content-Security-Policy', "sandbox; default-src 'none'");
      return new Response(req.method === 'HEAD' ? null : bytes, {headers});
    } catch (error) {
      if (!(error instanceof CitationTranslationError)) throw error;
      return response({error: error.message}, snapshot.version, undefined, error.status);
    }
  }
  return req.method === 'HEAD' ? new Response(null, {status: result.status, headers: result.headers}) : result;
}
