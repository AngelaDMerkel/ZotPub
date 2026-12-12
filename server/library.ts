import type { DatabaseSync } from 'node:sqlite';
import { randomZoteroKey } from './zotero-client.ts';
import { currentIndex, withLibrarySnapshot } from './catalog.ts';
import { RequestError, transaction } from './catalog-storage.ts';
export { libraryMount, verifyLibraryMount, openLibrary, RequestError, RetryMergeError, transaction } from './catalog-storage.ts';
export { storedItemData } from './catalog.ts';
export { ensureAttachmentOwner } from './library-writer.ts';
import { collectionWrite, itemWrite, WriteError } from './library-writer.ts';
import { ensureWebVersions } from './web-versions.ts';

type JsonObject = Record<string, unknown>;
export function object(value: unknown): JsonObject {
  if (!value || Array.isArray(value) || typeof value !== 'object') {
    throw new RequestError(400, 'Expected a JSON object.');
  }
  return value as JsonObject;
}

export function key(db: DatabaseSync, knownItemKeys?: ReadonlySet<string>) {
  ensureWebVersions(db);
  const exists = db.prepare(`SELECT id FROM items WHERE id=? UNION ALL SELECT id FROM attachments WHERE id=?
    UNION ALL SELECT id FROM collections WHERE id=?
    UNION ALL SELECT key FROM web_deleted WHERE kind IN ('items','collections') AND key=?`);
  const embedded = knownItemKeys ? undefined : db.prepare(`SELECT 1 FROM items i
    WHERE (json_type(data,'$.notes')='array' OR json_type(data,'$.annotations')='array')
      AND (EXISTS (SELECT 1 FROM json_each(i.data,'$.notes') n WHERE CASE WHEN n.type='object' THEN n.value->>'$.key' END=?)
        OR EXISTS (SELECT 1 FROM json_each(i.data,'$.annotations') a WHERE CASE WHEN a.type='object' THEN a.value->>'$.key' END=?))
    LIMIT 1`);
  for (;;) {
    const id = randomZoteroKey();
    if (!exists.get(id, id, id, id) && !knownItemKeys?.has(id) && !embedded?.get(id, id)) return id;
  }
}
function requiredText(value: unknown, label: string, limit: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new RequestError(400, 'Invalid ' + label + '.');
  }
  return value.trim();
}
function collectionIDs(db: DatabaseSync, value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 1000) throw new RequestError(400, 'Invalid collections.');
  const lookup = db.prepare('SELECT id FROM collections WHERE id=?');
  return [
    ...new Set(value.map((id) => {
      if (typeof id !== 'string' || !lookup.get(id)) throw new RequestError(400, 'Unknown collection.');
      return id;
    })),
  ];
}
// Zotero readers observe one library version for every committed group of objects.
export function libraryTransaction<T>(db: DatabaseSync, action: () => T): T {
  ensureWebVersions(db);
  return transaction(db, () => {
    db.exec('UPDATE web_clock SET batch=version+1 WHERE id=1');
    const result = action();
    db.exec('UPDATE web_clock SET batch=NULL WHERE id=1');
    return result;
  });
}

export function collections(db: DatabaseSync) {
  return db.prepare('SELECT id,name,parent_id FROM collections ORDER BY name COLLATE NOCASE,id').all();
}

export function createCollection(db: DatabaseSync, input: JsonObject) {
  const id = key(db);
  const name = requiredText(input.name, 'collection name', 300);
  const parent = input.parent_id == null ? null : collectionIDs(db, [input.parent_id])[0];
  libraryTransaction(db, () => collectionWrite(db, id, { name, parentCollection: parent }, false));
  return { id, name, parent_id: parent };
}

export function listItems(db: DatabaseSync, query: URLSearchParams) {
  const q = (query.get('q') || '').trim().slice(0, 600);
  const coll = query.get('collection') || '';
  const offset = Number(query.get('offset') || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RequestError(400, 'Invalid offset.');
  const where =
    `WHERE NOT coalesce(json_extract(i.data,'$.deleted'),0)
    AND (?='' OR EXISTS(SELECT 1 FROM memberships m WHERE m.collection_id=? AND m.item_id=i.id))
    AND (?='' OR instr(lower(json_extract(data,'$.title') || ' ' || coalesce(json_extract(data,'$.creators'),'') || ' ' ||
        coalesce(json_extract(data,'$.tags'),'') || ' ' || coalesce(json_extract(data,'$.date'),'')),lower(?))>0)`;
  const count = db.prepare('SELECT count(*) AS total FROM items i ' + where).get(coll, coll, q, q)!.total;
  const entries = db.prepare(
    `SELECT id,json_extract(data,'$.title') AS title, json_extract(data,'$.itemType') AS itemType,
    json_extract(data,'$.creators') AS creators,json_extract(data,'$.date') AS date,updated FROM items i ` +
      where +
      ' ORDER BY updated DESC,id LIMIT 100 OFFSET ?',
  ).all(coll, coll, q, q, offset);
  return {
    total: count,
    items: entries.map((x) => ({ ...x, creators: JSON.parse(String(x.creators || '[]')) })),
  };
}

export function readItem(db: DatabaseSync, id: string) {
  return withLibrarySnapshot(db, () => {
    const index = currentIndex(db);
    const item = index.items.get(id);
    if (!item) throw new RequestError(404, 'Item no longer exists.');
    const row = db.prepare('SELECT data,version FROM items WHERE id=?').get(id);
    return {
      id,
      // Old callers pass the local row version on edits. Files can change
      // independently of that row, and embedded children inherit their version.
      version: row && !index.files.has(id) ? Number(row.version) : item.version,
      updated: item.updated,
      data: { ...(row ? JSON.parse(String(row.data)) : {}), ...item.data },
      collections: item.data.collections || [],
      attachments: (index.children.get(id) || []).flatMap(key => {
        const file = index.files.get(key);
        return file ? [{ id: file.id, name: file.name, mime: file.mime }] : [];
      }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    };
  });
}

export function saveItem(db: DatabaseSync, input: JsonObject, id?: string) {
  return libraryTransaction(db, () => {
    const current = id ? readItem(db, id) : undefined;
    if (current && input.version !== current.version) {
      throw new RequestError(409, 'This item changed in another session. Reopen it before saving.');
    }
    const patch = { ...object(input.data) };
    if (current) {
      for (const field of ['notes', 'annotations']) {
        if (!(field in patch)) continue;
        if (JSON.stringify(patch[field]) !== JSON.stringify(current.data[field])) {
          throw new RequestError(400, 'Edit child notes and annotations through their item keys.');
        }
        delete patch[field];
      }
    }
    if (input.collections !== undefined) patch.collections = collectionIDs(db, input.collections);
    const childTypes = ['attachment', 'note', 'annotation'];
    if (!current || !childTypes.includes(String(patch.itemType ?? current.data.itemType))) {
      patch.title = requiredText(patch.title ?? current?.data.title, 'title', 10000);
      patch.itemType = requiredText(patch.itemType || current?.data.itemType || 'document', 'item type', 100);
      const creators = patch.creators ?? current?.data.creators;
      if (creators != null && (!Array.isArray(creators) ||
          !creators.every((x: unknown) => x && typeof x === 'object' && !Array.isArray(x)))) {
        throw new RequestError(400, 'Invalid creators.');
      }
    }
    // Legacy callers and earlier rows may use unwrapped tag strings.
    const tags = patch.tags ?? current?.data.tags;
    if (Array.isArray(tags)) patch.tags = tags.map(tag => typeof tag === 'string' ? { tag } : tag);
    const itemID = id || key(db);
    try {
      itemWrite(db, itemID, patch, false, current?.data);
    } catch (error) {
      if (error instanceof WriteError) throw new RequestError(error.status, error.message);
      throw error;
    }
    return readItem(db, itemID);
  });
}
