import type { DatabaseSync } from 'node:sqlite';
import { currentIndex, storedItemData, syncMappedTitle } from './catalog.ts';
import { NoteLinks } from './note-links.ts';

type Data = Record<string, unknown>;

// SQLite needs a real item row when a managed image moves under a legacy embedded note.
export function ensureAttachmentOwner(db: DatabaseSync, key: string) {
  if (db.prepare('SELECT 1 FROM items WHERE id=?').get(key)) return true;
  const notes = db.prepare(`SELECT i.id,i.updated,n.key AS position,n.value AS data
    FROM items i,json_each(i.data,'$.notes') n
    WHERE CASE WHEN n.type='object' THEN json_extract(n.value,'$.key') END=? LIMIT 2`).all(key);
  if (notes.length !== 1) return false;
  const row = notes[0];
  const note = JSON.parse(String(row.data));
  note.itemType = 'note';
  note.parentItem ||= row.id;
  writeItemRecord(db, key, note, String(note.dateModified || row.updated), true);
  db.prepare("UPDATE items SET data=json_remove(data,?),version=version+1 WHERE id=?")
    .run('$.notes[' + row.position + ']', row.id);
  return true;
}

export function writeItemRecord(db: DatabaseSync, key: string, data: Data, updated: string | null,
  creating: boolean, collections?: string[]) {
  try {
    db.prepare('INSERT INTO library_item_write VALUES(?,?,?,?,?)')
      .run(key, JSON.stringify(data), updated, Number(creating), collections === undefined ? null : JSON.stringify(collections));
  } catch (error) {
    // SQLite returns SQLITE_CONSTRAINT_TRIGGER for the shared writer's validation.
    if (error instanceof Error && 'errcode' in error && error.errcode === 1811) {
      reject(400, error.message);
    }
    throw error;
  }
}

export class WriteError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export function reject(status: number, message: string): never {
  throw new WriteError(status, message);
}
export function record(value: unknown): Data {
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject(400, 'Expected a JSON object');
  return value as Data;
}
export function keyString(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) reject(400, 'Invalid object key');
  return value;
}
function jsonRow(
  db: DatabaseSync,
  table: 'web_collection_data' | 'web_file_data',
  key: string,
): Data {
  const row = db.prepare(`SELECT data FROM ${table} WHERE key=?`).get(key);
  return row ? JSON.parse(String(row.data)) : {};
}

// Run in the transaction that publishes the chosen survivor. Several sources
// can have the same pending collection in one Desktop library.
export function transferPendingMemberships(db: DatabaseSync, sources: string[], keeper: string) {
  const ids = JSON.stringify(sources);
  db.prepare(`UPDATE OR IGNORE zotero_directory_pending_memberships SET item=?
    WHERE item IN (SELECT value FROM json_each(?))`).run(keeper, ids);
  db.prepare('DELETE FROM zotero_directory_pending_memberships WHERE item IN (SELECT value FROM json_each(?))').run(ids);
}

export function collectionWrite(db: DatabaseSync, key: string, change: Data, replace: boolean) {
  const previous = db.prepare('SELECT name,parent_id FROM collections WHERE id=?').get(key);
  const current = replace ? undefined : previous;
  const name = change.name ?? current?.name;
  if (typeof name !== 'string' || !name.trim() || name.length > 10000) {
    reject(400, 'A collection name is required');
  }
  const parent = ('parentCollection' in change ? change.parentCollection : current?.parent_id) || null;
  if (parent !== null) {
    const seen = new Set([key]);
    let ancestor: unknown = parent;
    while (ancestor) {
      const candidate = keyString(ancestor);
      if (seen.has(candidate)) reject(400, 'Collection hierarchy contains a cycle');
      seen.add(candidate);
      const row = db.prepare('SELECT parent_id FROM collections WHERE id=?').get(candidate);
      if (!row) reject(400, 'Parent collection does not exist');
      ancestor = row.parent_id;
    }
  }
  const extras = replace ? {} : jsonRow(db, 'web_collection_data', key);
  for (const field of ['relations', 'deleted']) if (field in change) extras[field] = change[field];
  db.prepare('INSERT INTO library_collection_write VALUES(?,?,?,?)').run(key, name, parent as string | null, Number(!previous));
  db.prepare('INSERT INTO web_collection_data VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data')
    .run(key, JSON.stringify(extras));
}

function removeEmbedded(db: DatabaseSync, key: string) {
  for (const field of ['notes', 'annotations']) {
    const sql = `SELECT DISTINCT i.id,i.data FROM items i,json_each(i.data,'$.${field}') j
      WHERE CASE WHEN j.type='object' THEN json_extract(j.value,'$.key') END=?`;
    for (const row of db.prepare(sql).all(key)) {
      const data = JSON.parse(String(row.data));
      data[field] = data[field].filter((x: Data) => x?.key !== key);
      writeItemRecord(db, String(row.id), data, new Date().toISOString(), false);
    }
  }
}
export function itemWrite(
  db: DatabaseSync,
  key: string,
  change: Data,
  replace: boolean,
  previous: Data | undefined,
  fromSync = false,
  writtenAt?: string,
) {
  const file = db.prepare('SELECT id,item_id FROM attachments WHERE id=?').get(key);
  const base = storedItemData(db, key);
  const hasRow = base !== undefined;
  let rowExists = hasRow;
  let fileOnly = !!file && !hasRow;
  const original = hasRow
    ? base
    : fileOnly
    ? { ...previous, ...jsonRow(db, 'web_file_data', key) }
    : previous || {};
  const data: Data = { ...(replace ? {} : original), ...change };
  // The Web API exposes children as independent entities, even when an older
  // import physically stored them on the parent. Only a child write may edit them.
  for (const field of ['notes', 'annotations']) {
    if (field in change) reject(400, 'Edit child notes and annotations through their item keys');
    if (field in original) data[field] = original[field];
  }
  const memberships = data.collections;
  delete data.collections;
  delete data.version;
  delete data.key;
  if (typeof data.itemType !== 'string' || !data.itemType.trim()) reject(400, 'An itemType is required');
  syncMappedTitle(data, change);
  if (file && data.itemType !== 'attachment') reject(400, 'A file must remain an attachment');
  for (const prop of ['tags', 'creators']) {
    if (prop in data && !Array.isArray(data[prop])) reject(400, prop + ' must be an array');
  }
  // Earlier captures used string tags. Normalize inherited values on an edit,
  // while validating explicitly submitted tags against the API format.
  if (!('tags' in change) && Array.isArray(data.tags)) {
    data.tags = data.tags.map(tag => typeof tag === 'string' ? { tag } : tag);
  }
  if ('tags' in data && !(data.tags as unknown[]).every((v) => typeof record(v).tag === 'string')) {
    reject(400, 'Invalid tag');
  }
  if (
    memberships !== undefined &&
    (!Array.isArray(memberships) ||
      !memberships.every((id) =>
        typeof id === 'string' && db.prepare('SELECT 1 FROM collections WHERE id=?').get(id)
      ))
  ) reject(400, 'Unknown collection');
  const parent = data.parentItem || null;
  if (parent) {
    const parentKey = keyString(parent);
    const storedParent = storedItemData(db, parentKey);
    const obj = storedParent ? { data: storedParent } : currentIndex(db).items.get(parentKey);
    if (!obj || parentKey === key) reject(400, 'Invalid parent item');
    if (!fromSync && obj.data.deleted && (!previous || original.parentItem !== parentKey)) {
      reject(409, 'The parent item is in Trash. Reopen the surviving source before saving.');
    }
    const parentType = obj.data.itemType;
    const imageInNote = data.itemType === 'attachment' && data.linkMode === 'embedded_image';
    const ordinaryParent = !['note', 'annotation', 'attachment'].includes(String(parentType));
    // Desktop permits attachment notes, and older standalone Connector PDFs
    // store their bytes under a separate attachment wrapper. Keep those
    // existing relationships editable without assigning a new item or file key.
    const existingAttachmentChild = parentType === 'attachment' && original.parentItem === parentKey &&
      original.itemType === data.itemType && (data.itemType === 'note' ||
        (data.itemType === 'attachment' && file?.item_id === parentKey));
    const validParent = data.itemType === 'annotation'
      ? parentType === 'attachment'
      : imageInNote
      ? parentType === 'note'
      : existingAttachmentChild || (['note', 'attachment'].includes(String(data.itemType)) && ordinaryParent);
    if (!validParent) reject(400, 'Invalid parent item type');
    if (data.itemType === 'annotation' && (original.itemType !== 'annotation' || original.parentItem !== parentKey)) {
      let contentType = obj.data.contentType;
      if (contentType === 'application/zip' &&
          db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_zip_formats'").get()) {
        // A verified archive can be the backing file for a readable Zotero attachment.
        contentType = db.prepare('SELECT contentType FROM zotero_zip_formats WHERE id=? AND primaryPath IS NOT NULL')
          .get(parentKey)?.contentType;
      }
      const textAnnotation = ['note', 'highlight', 'underline'].includes(String(data.annotationType));
      if (obj.data.linkMode === 'linked_url' || (contentType !== 'application/pdf' &&
          !(textAnnotation && ['application/epub+zip', 'text/html'].includes(String(contentType))))) {
        reject(400, 'Invalid file attachment for this annotation type');
      }
    }
    if (Array.isArray(memberships) && memberships.length) {
      reject(400, 'Child items cannot be added to collections');
    }
  }
  if (data.itemType === 'annotation' && !parent) reject(400, 'An annotation requires a parent attachment');
  if (fileOnly && (parent || null) !== (file!.item_id === key ? null : file!.item_id)) {
    if (!fromSync && (original.parentItem || null) !== parent) {
      reject(400, 'Changing a stored file’s parent requires an attachment move');
    }
    if (parent && !ensureAttachmentOwner(db, String(parent))) reject(409, 'The destination note could not be identified.');
    if (!parent) {
      writeItemRecord(db, key, data, new Date().toISOString(), true);
      rowExists = true;
      fileOnly = false;
    }
    db.prepare('UPDATE attachments SET item_id=? WHERE id=?').run(String(parent || key),key);
  }
  const now = writtenAt ?? (fromSync && typeof change.dateModified === 'string' ? change.dateModified : new Date().toISOString());
  data.dateAdded = original.dateAdded || data.dateAdded || now;
  data.dateModified = change.dateModified || now;
  if (Buffer.byteLength(JSON.stringify(data)) > 1048576) reject(413, 'Item metadata is too large');
  new NoteLinks(db).prepareEdit(key, original.note, data.note);
  if (!fromSync && file && previous && typeof change.filename === 'string' && change.filename &&
      change.filename !== previous.filename && db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pdf_naming_settings'").get()) {
    db.prepare('INSERT INTO pdf_naming_originals VALUES(?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name')
      .run(key, change.filename);
    db.prepare('INSERT INTO pdf_naming_queue(id,enabled) VALUES(?,0) ON CONFLICT(id) DO UPDATE SET enabled=0,existing=0').run(key);
    db.prepare('UPDATE pdf_naming_moves SET enabled=-1 WHERE id=?').run(key);
  }
  if (fileOnly) {
    db.prepare('INSERT INTO library_file_metadata_write VALUES(?,?)').run(
      key,
      JSON.stringify(data),
    );
    return data;
  }
  if (file && (replace || 'parentItem' in change)) {
    const owner = String(parent || key);
    if (file.item_id !== owner) {
      if (!ensureAttachmentOwner(db, owner)) reject(409, 'The destination note could not be identified.');
      db.prepare('UPDATE attachments SET item_id=? WHERE id=?').run(owner, key);
    }
  }
  // The edited item row now contains the effective metadata. Retiring its old
  // overlay prevents it from masking an edit or restoring a field omitted by PUT.
  if (file) db.prepare('DELETE FROM web_file_data WHERE key=?').run(key);
  if (previous && !hasRow) removeEmbedded(db, key);
  const collections = memberships !== undefined || replace || parent ? (memberships || []) as string[] : undefined;
  writeItemRecord(db, key, data, now, !rowExists, collections);
  return data;
}
