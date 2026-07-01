import type { DatabaseSync } from 'node:sqlite';
import { key as newKey, object, RequestError, transaction } from './library.ts';
import { normalizedTags, schema } from './web-read.ts';
import { ensureWebVersions, objectVersion, webVersion } from './web-versions.ts';

type Data = Record<string, any>;
type Source = { key: string; data: Data; updated: string };
const canonical = (key: string) => 'http://zotero.org/users/1/items/' + key;

function readSources(db: DatabaseSync, input: unknown): Source[] {
  if (!Array.isArray(input) || input.length < 2 || input.length > 100) {
    throw new RequestError(400, 'Select between 2 and 100 source records.');
  }
  const seen = new Set<string>();
  const lookup = db.prepare('SELECT data,updated FROM items WHERE id=?');
  return input.map(entry => {
    const { key, version } = object(entry);
    if (typeof key !== 'string' || !key || seen.has(key) || !Number.isSafeInteger(version)) {
      throw new RequestError(400, 'Each source must have a distinct key and a version.');
    }
    seen.add(key);
    const row = lookup.get(key);
    if (!row || objectVersion(db, 'items', key) !== version) {
      throw new RequestError(409, 'A selected record changed. Reopen the merge to review it.');
    }
    const data = JSON.parse(String(row.data));
    if (data.deleted || data.parentItem || !Object.hasOwn(schema.itemTypes, data.itemType) ||
        ['note', 'attachment', 'annotation'].includes(data.itemType)) {
      throw new RequestError(400, 'Only active, top-level source records can be merged.');
    }
    return { key, data, updated: String(row.updated) };
  });
}

function combineMetadata(sources: Source[], choices: Record<string, unknown>) {
  const [keep] = sources;
  const type = keep.data.itemType;
  if (sources.some(source => source.data.itemType !== type)) {
    throw new RequestError(400, 'Select records of the same item type.');
  }
  const fields = new Set(['title', 'creators', ...schema.itemTypes[type].fields]);
  const data = { ...keep.data };
  for (const field of Object.keys(choices)) {
    if (!fields.has(field)) throw new RequestError(400, 'Unknown merge field.');
  }
  for (const field of fields) {
    const available = sources.filter(source => {
      const value = source.data[field];
      return Array.isArray(value) ? value.length > 0 : value != null && value !== '';
    });
    const chosen = Object.hasOwn(choices, field)
      ? available.find(source => source.key === choices[field])
      : available[0];
    if (chosen) data[field] = chosen.data[field];
    else if (Object.hasOwn(choices, field)) throw new RequestError(400, 'Invalid source for ' + field + '.');
  }

  const tags = new Map<string, Data>();
  const relations = new Map<string, Set<string>>();
  for (const source of sources) {
    for (const tag of normalizedTags(source.data.tags)) {
      if (!tags.has(tag.tag) || !tag.type) tags.set(tag.tag, tag);
    }
    for (const [name, value] of Object.entries(source.data.relations || {})) {
      const urls = relations.get(name) || new Set<string>();
      for (const url of Array.isArray(value) ? value : [value]) {
        if (typeof url === 'string') urls.add(url);
      }
      relations.set(name, urls);
    }
  }
  const replaces = relations.get('dc:replaces') || new Set<string>();
  for (const source of sources.slice(1)) replaces.add(canonical(source.key));
  relations.set('dc:replaces', replaces);
  data.tags = [...tags.values()];
  data.relations = Object.fromEntries([...relations].map(([name, urls]) =>
    [name, urls.size === 1 ? [...urls][0] : [...urls]]
  ));
  if (sources.some(source => source.data.inPublications)) data.inPublications = true;
  return data;
}

// Older imports embed children in the source JSON. Give them independent rows so
// emptying Trash or replaying an import cannot remove the transferred children.
function promoteChildren(db: DatabaseSync, source: Source, keep: string) {
  const insert = db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING');
  const imported = db.prepare("SELECT 1 FROM sqlite_master WHERE name='zotero_imported'").get() &&
    db.prepare("SELECT 1 FROM zotero_imported WHERE kind='item' AND id=?").get(source.key);
  for (const [field, itemType] of [['notes', 'note'], ['annotations', 'annotation']]) {
    if (!Array.isArray(source.data[field])) continue;
    for (const child of source.data[field]) {
      const data = typeof child === 'string' && itemType === 'note' ? { note: child } : child;
      if (!data || typeof data !== 'object') throw new RequestError(400, 'Invalid embedded ' + itemType + '.');
      const key = data.key || newKey(db);
      const parentItem = !data.parentItem || data.parentItem === source.key ? keep : data.parentItem;
      const result = insert.run(key, JSON.stringify({ ...data, itemType, parentItem }), data.dateModified || source.updated);
      if (!result.changes) {
        throw new RequestError(409, 'An embedded child and another item share a key. Both records were preserved.');
      }
      if (imported && data.key) db.prepare("INSERT OR IGNORE INTO zotero_imported VALUES('item',?)").run(key);
    }
    delete source.data[field];
  }
}

// Zotero stores Related links on both items. Only rewrite canonical links in
// this personal library. Replacement history and external URIs retain their meaning.
function redirectRelated(data: Data, owner: string, keep: string, replaced: Set<string>) {
  const related = data.relations?.['dc:relation'];
  if (!related) return false;
  const urls = Array.isArray(related) ? related : [related];
  const self = canonical(owner), secureSelf = self.replace('http:', 'https:');
  if (!urls.some(url => replaced.has(url) || (owner === keep && (url === self || url === secureSelf)))) return false;
  const next = [...new Set(urls.map(url => replaced.has(url) ? canonical(keep) : url))]
    .filter(url => url !== self && url !== secureSelf);
  if (next.length) data.relations['dc:relation'] = next.length === 1 ? next[0] : next;
  else delete data.relations['dc:relation'];
  return true;
}

function redirectLinks(db: DatabaseSync, keep: string, retired: string[], now: string) {
  const replaced = new Set(retired.flatMap(key => [canonical(key), canonical(key).replace('http:', 'https:')]));
  for (const [table, id] of [['items', 'id'], ['web_file_data', 'key']]) {
    const update = db.prepare(table === 'items'
      ? 'UPDATE items SET data=?,version=version+1,updated=? WHERE id=?'
      : 'UPDATE web_file_data SET data=? WHERE key=?');
    const updated = table === 'items' ? 'updated' : 'NULL';
    const rows = db.prepare(`SELECT ${id} AS key,data,${updated} AS updated FROM ${table} WHERE instr(data,'"dc:relation"')>0`).all();
    for (const row of rows) {
      const data = JSON.parse(String(row.data));
      let changed = redirectRelated(data, String(row.key), keep, replaced);
      for (const children of [data.notes, data.annotations]) {
        if (!Array.isArray(children)) continue;
        for (const child of children) {
          if (child?.key && redirectRelated(child, child.key, keep, replaced)) changed = true;
        }
      }
      if (changed) {
        if (table === 'items') {
          data.dateAdded ||= row.updated;
          data.dateModified = now;
          update.run(JSON.stringify(data), now, row.key);
        } else update.run(JSON.stringify(data), row.key);
      }
    }
  }
}

export function mergeItems(db: DatabaseSync, input: Record<string, unknown>) {
  ensureWebVersions(db);
  return transaction(db, () => {
    // The first source is the record the user chose to keep.
    const sources = readSources(db, input.items);
    const [keep, ...others] = sources;
    const data = combineMetadata(sources, object(input.fields ?? {}));
    const now = new Date().toISOString();
    const retired = others.map(source => source.key);
    const ids = JSON.stringify(retired);
    db.exec('UPDATE web_clock SET batch=version+1 WHERE id=1');
    const write = db.prepare('UPDATE items SET data=?,version=version+1,updated=? WHERE id=?');
    keep.data = data;
    for (const source of sources) {
      promoteChildren(db, source, keep.key);
      if (source !== keep) source.data.deleted = 1;
      source.data.dateAdded ||= source.updated;
      source.data.dateModified = now;
      const encoded = JSON.stringify(source.data);
      if (source === keep && Buffer.byteLength(encoded) > 1048576) {
        throw new RequestError(413, 'Merged item metadata is too large.');
      }
      write.run(encoded, now, source.key);
    }
    const selected = '(SELECT value FROM json_each(?))';
    db.prepare(`INSERT OR IGNORE INTO memberships SELECT ?,collection_id FROM memberships WHERE item_id IN ${selected}`)
      .run(keep.key, ids);
    db.prepare(`UPDATE items SET data=json_set(data,'$.parentItem',?,'$.dateModified',?,
      '$.dateAdded',coalesce(nullif(json_extract(data,'$.dateAdded'),''),updated)),updated=?,version=version+1
      WHERE json_extract(data,'$.parentItem') IN ${selected}`).run(keep.key, now, now, ids);
    db.prepare(`UPDATE web_file_data SET data=json_set(data,'$.parentItem',?)
      WHERE json_extract(data,'$.parentItem') IN ${selected}`).run(keep.key, ids);
    db.prepare(`UPDATE attachments SET item_id=? WHERE item_id IN ${selected}`).run(keep.key, ids);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='connector_items'").get()) {
      // Delayed uploads from an open Connector save must follow the surviving record.
      db.prepare(`UPDATE connector_items SET item_id=? WHERE item_id IN ${selected}`).run(keep.key, ids);
    }
    redirectLinks(db, keep.key, retired, now);
    db.exec('UPDATE web_clock SET batch=NULL WHERE id=1');
    return { key: keep.key, version: webVersion(db) };
  });
}
