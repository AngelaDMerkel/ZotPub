import { queueBundleRemoval } from './pdf-bundle.ts';
import { ensureAttachmentOwner, key as newItemKey, storedItemData } from './library.ts';
import { NoteLinks } from './note-links.ts';
import { randomBytes } from 'node:crypto';
import { retryFileCleanup, queueFileRemoval } from './managed-files.ts';
import type { DatabaseSync } from 'node:sqlite';
import { currentIndex, syncMappedTitle, webEntity } from './web-read.ts';
import { ensureWebVersions, objectVersion, type WebKind, webVersion } from './web-versions.ts';

type Data = Record<string, unknown>;
export class WriteError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
function reject(status: number, message: string): never {
  throw new WriteError(status, message);
}
function record(value: unknown): Data {
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject(400, 'Expected a JSON object');
  return value as Data;
}
function checkedVersion(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value))) reject(400, 'Invalid version');
  return Number(value);
}
function condition(expected: number | undefined, actual: number, required = false) {
  if (required && expected === undefined) reject(428, 'A version is required for this write');
  if (expected !== undefined && expected !== actual) reject(412, 'Library object changed; reload and retry');
}
function response(db: DatabaseSync, status: number, body?: unknown, version = webVersion(db)) {
  const headers = new Headers({
    'Last-Modified-Version': String(version),
    'Zotero-API-Version': '3',
    'Cache-Control': 'no-store',
  });
  if (body === undefined) return new Response(null, { status, headers });
  headers.set('Content-Type', 'application/json');
  return new Response(JSON.stringify(body), { status, headers });
}
function makeKey(db: DatabaseSync, kind: WebKind, knownKeys = new Set(currentIndex(db)[kind].keys())): string {
  const chars = '23456789ABCDEFGHIJKLMNPQRSTUVWXYZ';
  for (;;) {
    const key = Array.from(randomBytes(8), (n) => chars[n % chars.length]).join('');
    if (
      !knownKeys.has(key) &&
      !db.prepare('SELECT 1 FROM web_deleted WHERE kind=? AND key=?').get(kind, key)
    ) return key;
  }
}
function keyString(value: unknown): string {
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
  db.prepare(
    'INSERT INTO collections(id,name,parent_id) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,parent_id=excluded.parent_id',
  ).run(key, name, parent as string | null);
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
      db.prepare('UPDATE items SET data=?,version=version+1,updated=? WHERE id=?').run(
        JSON.stringify(data),
        new Date().toISOString(),
        row.id,
      );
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
) {
  const file = db.prepare('SELECT id,item_id FROM attachments WHERE id=?').get(key);
  const base = storedItemData(db, key);
  const hasRow = base !== undefined;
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
    const obj = storedParent ? { data: storedParent } : webEntity(db, 'items', parentKey);
    if (!obj || parentKey === key) reject(400, 'Invalid parent item');
    if (!fromSync && obj.data.deleted && (!previous || original.parentItem !== parentKey)) {
      reject(409, 'The parent item is in Trash. Reopen the surviving source before saving.');
    }
    const parentType = obj.data.itemType;
    const imageInNote = data.itemType === 'attachment' && data.linkMode === 'embedded_image';
    const ordinaryParent = !['note', 'annotation', 'attachment'].includes(String(parentType));
    const validParent = data.itemType === 'annotation'
      ? parentType === 'attachment'
      : imageInNote
      ? parentType === 'note'
      : ['note', 'attachment'].includes(String(data.itemType)) && ordinaryParent;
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
      db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?)').run(key, JSON.stringify(data), new Date().toISOString());
      fileOnly=false;
    }
    db.prepare('UPDATE attachments SET item_id=? WHERE id=?').run(String(parent || key),key);
  }
  const now = fromSync && typeof change.dateModified === 'string' ? change.dateModified : new Date().toISOString();
  data.dateAdded = original.dateAdded || data.dateAdded || now;
  data.dateModified = change.dateModified || now;
  if (Buffer.byteLength(JSON.stringify(data)) > 1048576) reject(413, 'Item metadata is too large');
  new NoteLinks(db).prepareEdit(key, original.note, data.note);
  if (fileOnly) {
    db.prepare('INSERT INTO web_file_data VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data').run(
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
  db.prepare(
    'INSERT INTO items(id,data,updated) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated=excluded.updated,version=items.version+1',
  ).run(key, JSON.stringify(data), now);
  if (memberships !== undefined || replace || parent) {
    db.prepare('DELETE FROM memberships WHERE item_id=?').run(key);
    const insert = db.prepare('INSERT INTO memberships VALUES(?,?)');
    for (const collection of new Set((memberships || []) as string[])) insert.run(key, collection);
  }
  return data;
}
function writeObject(
  db: DatabaseSync,
  kind: WebKind,
  input: unknown,
  urlKey?: string,
  singleVersion?: number,
  libraryChecked = false,
  replace = false,
  batchKeys?: Set<string>,
) {
  const change = { ...record(input) };
  const key = keyString(urlKey ?? change.key ?? makeKey(db, kind, batchKeys));
  if (change.key && key !== change.key) reject(400, 'Object key does not match the URL');
  // Real rows have indexed identity and version lookups. Embedded and file-only
  // records still use the canonical projection, including their inherited versions.
  let existing;
  if (!batchKeys || batchKeys.has(key)) {
    const row = kind === 'items' ? storedItemData(db, key) : db.prepare('SELECT id FROM collections WHERE id=?').get(key);
    existing = row ? { version: objectVersion(db, kind, key), data: row } : webEntity(db, kind, key);
  }
  const expected = checkedVersion(change.version);
  if (existing) {
    const current = Number(existing.version);
    condition(expected, current);
    condition(singleVersion, current);
    if (expected === undefined && singleVersion === undefined && !libraryChecked) {
      reject(428, 'Specify the current object version');
    }
  } else {
    if (urlKey) reject(404, 'Object does not exist');
    if (expected && expected > 0) reject(412, 'Object does not exist at the supplied version');
  }
  delete change.version;
  delete change.key;
  if ('deleted' in change && ![0, 1, false, true].includes(change.deleted as number)) {
    reject(400, 'Invalid trash flag');
  }
  if (kind === 'collections') collectionWrite(db, key, change, replace);
  else itemWrite(db, key, change, replace, existing?.data);
  return key;
}
export function removeObject(db: DatabaseSync, kind: WebKind, key: string, dataDir: string) {
  if (kind === 'collections') {
    // Keep library items and reparent nested collections when permanently deleting their parent.
    const parent = db.prepare('SELECT parent_id FROM collections WHERE id=?').get(key);
    db.prepare('UPDATE collections SET parent_id=? WHERE parent_id=?').run(parent?.parent_id ?? null, key);
    db.prepare('DELETE FROM collections WHERE id=?').run(key);
    return;
  }
  removeItems(db, [key], dataDir);
}

function removeItems(db: DatabaseSync, keys: Iterable<string>, dataDir: string) {
  const index = currentIndex(db);
  const pending = [...keys], removed = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (removed.has(id)) continue;
    removed.add(id);
    for (const child of index.children.get(id) || []) pending.push(child);
  }

  // The attachment foreign key may still point to an old owner after a legacy
  // metadata edit. Move surviving files before SQLite can cascade that delete.
  for (const file of index.files.values()) {
    if (!removed.has(file.item_id) || removed.has(file.id)) continue;
    const parent = String(index.items.get(file.id)!.data.parentItem || file.id);
    if (!ensureAttachmentOwner(db, parent)) reject(409, 'Cannot identify the owner of a surviving attachment');
    db.prepare('UPDATE attachments SET item_id=? WHERE id=?').run(parent, file.id);
  }
  removeEmbeddedChildren(db, index, removed);
  // All files need an unlink receipt before any item deletion can cascade.
  for (const id of removed) {
    const file = db.prepare('SELECT path FROM attachments WHERE id=?').get(id);
    if (file) {
      queueBundleRemoval(db, dataDir, id);
      queueFileRemoval(db, dataDir, String(file.path));
    }
    db.prepare('DELETE FROM attachments WHERE id=?').run(id);
  }
  for (const id of removed) {
    db.prepare('DELETE FROM items WHERE id=?').run(id);
    db.prepare(
      "INSERT INTO web_deleted VALUES('items',?,(SELECT batch FROM web_clock)) ON CONFLICT(kind,key) DO UPDATE SET version=excluded.version",
    ).run(id);
  }
}

function removeEmbeddedChildren(db: DatabaseSync, index: ReturnType<typeof currentIndex>, removed: Set<string>) {
  // An existing library can keep a highlight on the source row while the API
  // parents it to the PDF. Remove unkeyed highlights too, and leave siblings alone.
  const hosts = db.prepare(`SELECT id,data,updated FROM items WHERE json_type(data,'$.notes')='array'
    OR json_type(data,'$.annotations')='array'`).all();
  const update = db.prepare('UPDATE items SET data=?,updated=?,version=version+1 WHERE id=?');
  const insert = db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?)');
  const hasExportKeys = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_desktop_keys'").get();
  function allocateKey(host: string, type: string, position: number) {
    const key = newItemKey(db);
    // Older Desktop exports reserved unkeyed children's identities by ordinal.
    if (hasExportKeys) db.prepare("UPDATE zotero_desktop_keys SET source=? WHERE kind='items' AND source=?")
      .run(key, host + '/' + type + '/' + position);
    return key;
  }
  for (const row of hosts) {
    const host = String(row.id), data = JSON.parse(String(row.data));
    let changed = false;
    for (const [field, type] of [['notes', 'note'], ['annotations', 'annotation']]) {
      if (!Array.isArray(data[field])) continue;
      const kept = [];
      for (const [position, value] of data[field].entries()) {
        const child = typeof value === 'string' && type === 'note' ? { note: value } : value;
        const parent = child?.parentItem || host;
        if (removed.has(parent) || removed.has(child?.key)) {
          changed = true;
        } else if (removed.has(host)) {
          if (index.items.has(parent)) {
            // An import can deduplicate a PDF onto another source while keeping
            // its highlight here. Materialize the highlight under its live PDF.
            const key = child.key || allocateKey(host, type, position);
            if (db.prepare('SELECT 1 FROM items WHERE id=? UNION ALL SELECT 1 FROM attachments WHERE id=?').get(key, key)) {
              reject(409, 'An embedded child and another item share a key. Both records were preserved.');
            }
            insert.run(key, JSON.stringify({ ...child, itemType: type, parentItem: parent }), child.dateModified || row.updated);
          } else if (child?.key && index.items.get(child.key)?.data.parentItem === parent &&
              !db.prepare('SELECT 1 FROM items WHERE id=?').get(child.key)) {
            // Legacy missing-file placeholders only exist in Desktop exports.
            removed.add(child.key);
          }
        } else if (kept.length !== position && child && typeof child === 'object' && !child.key) {
          kept.push({ ...child, key: allocateKey(host, type, position) });
        } else kept.push(value);
      }
      data[field] = kept;
    }
    if (changed && !removed.has(host)) update.run(JSON.stringify(data), new Date().toISOString(), host);
  }
}

function settingsWrite(db: DatabaseSync, key: string, method: string, input: unknown, expected?: number) {
  const current = db.prepare('SELECT version FROM web_settings WHERE key=?').get(key);
  condition(expected, Number(current?.version ?? 0));
  db.exec('UPDATE web_clock SET version=batch WHERE id=1');
  if (method === 'DELETE') {
    db.prepare('DELETE FROM web_settings WHERE key=?').run(key);
    db.prepare(
      "INSERT INTO web_deleted VALUES('settings',?,(SELECT batch FROM web_clock)) ON CONFLICT(kind,key) DO UPDATE SET version=excluded.version",
    ).run(key);
  } else {
    const data = record(input);
    if (!('value' in data)) reject(400, 'Missing setting value');
    if (['nasDeduplicateImports', 'nasAutomaticallyMergeDuplicates'].includes(key) && typeof data.value !== 'boolean') reject(400, 'Expected a boolean setting');
    db.prepare(
      'INSERT INTO web_settings VALUES(?,?,(SELECT batch FROM web_clock)) ON CONFLICT(key) DO UPDATE SET data=excluded.data,version=excluded.version',
    ).run(key, JSON.stringify(data.value));
    db.prepare("DELETE FROM web_deleted WHERE kind='settings' AND key=?").run(key);
  }
  return response(db, 204);
}

export async function webWrite(
  req: Request,
  db: DatabaseSync,
  dataDir: string,
): Promise<Response | undefined> {
  const url = new URL(req.url);
  const match = /^\/users\/1\/(items|collections|settings)(?:\/([\w.-]+))?\/?$/.exec(url.pathname);
  if (!match || !['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) return;
  const [, resource, key] = match;
  ensureWebVersions(db);
  // The native reader sends an explicit empty delete batch when saving other annotations.
  if (req.method === 'DELETE' && !key && resource === 'items' && url.searchParams.get('itemKey') === '') {
    return response(db, 204);
  }
  try {
    let data: unknown;
    if (req.method !== 'DELETE') {
      if (!req.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
        reject(415, 'Send JSON');
      }
      const raw = await req.text();
      if (Buffer.byteLength(raw) > 8 * 1024 * 1024) reject(413, 'Request is too large');
      try {
        data = JSON.parse(raw);
      } catch {
        reject(400, 'Malformed JSON');
      }
    }
    const expected = checkedVersion(req.headers.get('If-Unmodified-Since-Version'));
    const writeToken = req.headers.get('Zotero-Write-Token');
    if (writeToken && writeToken.length > 128) reject(400, 'Invalid write token');
    db.exec('BEGIN IMMEDIATE');
    try {
      if (writeToken) {
        db.prepare('DELETE FROM web_write_tokens WHERE created<unixepoch()-86400').run();
        if (db.prepare('SELECT 1 FROM web_write_tokens WHERE token=?').get(writeToken)) {
          reject(412, 'Write token already used');
        }
      }
      const base = webVersion(db);
      db.exec('UPDATE web_clock SET batch=version+1 WHERE id=1');
      let result: Response;
      if (resource === 'settings') {
        if (!key || !['PUT', 'DELETE'].includes(req.method)) reject(405, 'Unsupported settings operation');
        result = settingsWrite(db, key, req.method, data, expected);
      } else {
        const kind = resource as WebKind;
        if (req.method === 'POST') {
          if (key || !Array.isArray(data) || data.length > 50 || !data.length) {
            reject(400, 'Expected 1–50 objects');
          }
          condition(expected, base);
          const success: Record<string, string> = {},
            successful: Record<string, unknown> = {},
            failed: Record<string, unknown> = {};
          // BEGIN IMMEDIATE keeps this key inventory valid for the entire batch.
          const batchKeys = new Set(currentIndex(db)[kind].keys());
          for (const [index, value] of data.entries()) {
            db.exec('SAVEPOINT web_object');
            try {
              const id = writeObject(db, kind, value, undefined, undefined, expected !== undefined, false, batchKeys);
              db.exec('RELEASE web_object');
              batchKeys.add(id);
              success[index] = id;
            } catch (err) {
              db.exec('ROLLBACK TO web_object; RELEASE web_object');
              if (!(err instanceof WriteError)) throw err;
              failed[index] = { code: err.status, message: err.message };
            }
          }
          for (const [index, id] of Object.entries(success)) successful[index] = webEntity(db, kind, id);
          result = response(db, 200, { success, successful, unchanged: {}, failed });
        } else if (req.method === 'DELETE') {
          const keys = key
            ? [key]
            : (url.searchParams.get(kind === 'items' ? 'itemKey' : 'collectionKey') || '').split(',').filter(
              Boolean,
            );
          if (!keys.length || keys.length > 50) reject(400, 'Specify 1–50 object keys');
          if (!key) condition(expected, base);
          const selected = new Set(keys);
          for (const id of selected) {
            const entity = webEntity(db, kind, keyString(id));
            if (!entity) reject(404, 'Object not found');
            if (key) condition(expected, Number(entity.version), true);
          }
          if (kind === 'items') removeItems(db, selected, dataDir);
          else for (const id of selected) removeObject(db, kind, id, dataDir);
          result = response(db, 204);
        } else {
          if (!key) reject(405, 'A single-object URL is required');
          writeObject(db, kind, data, key, expected, false, req.method === 'PUT');
          result = response(db, 204, undefined, objectVersion(db, kind, key));
        }
      }
      if (writeToken && webVersion(db) !== base) {
        db.prepare('INSERT INTO web_write_tokens VALUES(?,unixepoch())').run(writeToken);
      }
      db.exec('UPDATE web_clock SET batch=NULL WHERE id=1; COMMIT');
      retryFileCleanup(db, dataDir);
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } catch (err) {
    if (err instanceof WriteError) return response(db, err.status, { error: err.message });
    throw err;
  }
}
