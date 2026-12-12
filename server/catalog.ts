import type { DatabaseSync } from 'node:sqlite';
import { basename } from 'node:path';
import { transaction } from './catalog-storage.ts';
import { sourceTitle } from './duplicate-matching.ts';
import { ensureWebVersions, webVersion } from './web-versions.ts';
import { schema } from './web-schema.ts';

type Fields = Record<string, any>;
export type FileInfo = { id: string; item_id: string; name: string; mime: string; path: string; archiveMember?: string; archiveType?: string; workingPrimary?: string; hasBundle?: boolean };
export type Entity = { key: string; version: number; data: Fields; updated: string };
const keyString = (value: unknown) => typeof value === 'string' && value.length > 0;

// Browser uploads and metadata edits must start with the same effective parent
// and field precedence as the Web Library's attachment view.
export function storedItemData(db: DatabaseSync, key: string) {
  const row = db.prepare(`SELECT i.data,a.item_id,a.name,a.mime,f.data AS overlay FROM items i
    LEFT JOIN attachments a ON a.id=i.id LEFT JOIN web_file_data f ON f.key=a.id WHERE i.id=?`).get(key);
  if (!row) return;
  const base = JSON.parse(String(row.data));
  if (!row.item_id) return base;
  return {
    title: row.name, filename: row.name, contentType: row.mime, linkMode: 'imported_file',
    ...(row.item_id === key ? {} : { parentItem: row.item_id }),
    ...base, ...JSON.parse(String(row.overlay || '{}')),
  };
}

export function normalizedTags(value: unknown): Fields[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((tag) => {
    if (typeof tag === 'string') return [{ tag }];
    return tag && typeof tag.tag === 'string' ? [tag] : [];
  });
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

export type LibraryIndex = ReturnType<typeof indexLibrary>;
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
    const changes = changeCount(db);
    const previous = cache.get(db);
    if (previous && previous.version === version && previous.changes === changes) return previous.index;
    const index = indexLibrary(db);
    cache.set(db, { version, changes, index });
    return index;
  });
}

function changeCount(db: DatabaseSync) {
  return Number(db.prepare('SELECT total_changes() AS n').get()!.n);
}

// Only the proposal table is written in this transaction. Account for those
// writes without exempting any earlier local edits or an external commit.
export function reviewTransaction<T>(db: DatabaseSync, action: () => T): T {
  return transaction(db, () => {
    const before = changeCount(db), version = webVersion(db);
    const result = action();
    if (webVersion(db) !== version) throw new Error('A review transaction cannot edit the catalog.');
    const current = cache.get(db);
    if (current && current.version === version && current.changes === before) current.changes = changeCount(db);
    return result;
  });
}
