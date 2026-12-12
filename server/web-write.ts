import { libraryRoute } from './library-scope.ts';
import { queueBundleRemoval } from './pdf-bundle.ts';
import { ensureAttachmentOwner, key as newItemKey, storedItemData } from './library.ts';
import { collectionWrite, itemWrite, keyString, record, reject, writeItemRecord, WriteError } from './library-writer.ts';
import { retryFileCleanup, queueFileRemoval } from './managed-files.ts';
import type { DatabaseSync } from 'node:sqlite';
import { currentIndex } from './catalog.ts';
import { webEntity } from './web-read.ts';
import { ensureWebVersions, objectVersion, storedTagNames, type WebKind, webVersion } from './web-versions.ts';

type Data = Record<string, unknown>;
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
  const key = keyString(urlKey ?? change.key ?? newItemKey(db, kind === 'items' ? batchKeys : undefined));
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
    if (key === 'nasRetrieveMetadata' && data.value === true)
      reject(409, 'Citation changes require approval in Metadata Review.');
    if (['nasDeduplicateImports', 'nasAutomaticallyMergeDuplicates', 'nasDownloadLinkedPDFs',
      'nasTrashDuplicateFiles', 'nasRetrieveMetadata'].includes(key) && typeof data.value !== 'boolean') reject(400, 'Expected a boolean setting');
    db.prepare(
      'INSERT INTO web_settings VALUES(?,?,(SELECT batch FROM web_clock)) ON CONFLICT(key) DO UPDATE SET data=excluded.data,version=excluded.version',
    ).run(key, JSON.stringify(data.value));
    db.prepare("DELETE FROM web_deleted WHERE kind='settings' AND key=?").run(key);
  }
  return response(db, 204);
}

function deleteTags(db: DatabaseSync, names: unknown) {
  if (!Array.isArray(names) || !names.length || names.some(name => typeof name !== 'string' || !name.length)) {
    reject(400, 'Specify the tag names to delete');
  }
  const requested = new Set<string>(names), encoded = JSON.stringify([...requested]);
  const removed = new Set<string>(), now = new Date().toISOString();
  for (const [table, column] of [['items', 'id'], ['web_file_data', 'key']]) {
    const embedded = table === 'items';
    const matches = db.prepare(`SELECT ${column} AS id FROM ${table} WHERE EXISTS (
      SELECT 1 FROM (${storedTagNames('data', embedded)}) WHERE name IN (SELECT value FROM json_each(?)))`).all(encoded);
    const read = db.prepare(`SELECT data FROM ${table} WHERE ${column}=?`);
    for (const {id} of matches) {
      const data = JSON.parse(String(read.get(id)!.data));
      const notes = embedded && Array.isArray(data.notes) ? data.notes : [];
      const annotations = embedded && Array.isArray(data.annotations) ? data.annotations : [];
      const records = [data, ...notes, ...annotations];
      for (const record of records) {
        if (!Array.isArray(record?.tags)) continue;
        const remaining = record.tags.filter((entry: unknown) => {
          const name = typeof entry === 'string' ? entry : (entry as {tag?: string} | null)?.tag;
          if (name === undefined || !requested.has(name)) return true;
          removed.add(name);
          return false;
        });
        if (remaining.length !== record.tags.length) {
          record.tags = remaining;
          record.dateModified = now;
        }
      }
      if (embedded) writeItemRecord(db, String(id), data, now, false);
      else db.prepare('INSERT INTO library_file_metadata_write VALUES(?,?)').run(id, JSON.stringify(data));
    }
  }

  // Revoke the Connector's ownership. Its last client snapshot remains the
  // baseline for distinguishing a stale resend from an intentional re-add.
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='connector_items'").get()) {
    db.prepare(`UPDATE connector_items SET added_tags=(SELECT json_group_array(value) FROM json_each(added_tags)
      WHERE value NOT IN (SELECT value FROM json_each(?)))
      WHERE EXISTS (SELECT 1 FROM json_each(added_tags) WHERE value IN (SELECT value FROM json_each(?)))`).run(encoded, encoded);
  }

  const setting = db.prepare("SELECT data FROM web_settings WHERE key='tagColors'").get();
  if (setting) {
    const colors = JSON.parse(String(setting.data));
    if (!Array.isArray(colors)) reject(409, 'The saved tag colors could not be read');
    const remaining = colors.filter(color => !requested.has(color?.name));
    if (remaining.length !== colors.length) {
      settingsWrite(db, 'tagColors', remaining.length ? 'PUT' : 'DELETE', {value: remaining});
    }
  }
  const tombstone = db.prepare("INSERT INTO web_deleted VALUES('tags',?,(SELECT batch FROM web_clock)) ON CONFLICT(kind,key) DO UPDATE SET version=excluded.version");
  for (const name of removed) tombstone.run(name);
  return response(db, 204);
}

export async function webWrite(
  req: Request,
  db: DatabaseSync,
  dataDir: string,
): Promise<Response | undefined> {
  const url = new URL(req.url);
  const match = /^\/(items|collections|settings|tags)(?:\/([\w.-]+))?\/?$/.exec(libraryRoute(db, url.pathname) ?? '');
  if (!match || !['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) return;
  const [, resource, key] = match;
  ensureWebVersions(db);
  // The native reader sends an explicit empty delete batch when saving other annotations.
  if (req.method === 'DELETE' && !key && resource === 'items' && url.searchParams.get('itemKey') === '') {
    return response(db, 204);
  }
  try {
    let data: unknown;
    if (resource === 'tags' && (req.method !== 'DELETE' || key)) reject(405, 'Use DELETE on the library tags endpoint');
    const literalTags = resource === 'tags' && !url.searchParams.has('tag')
      && req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json';
    if (req.method !== 'DELETE' || literalTags) {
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
      if (resource === 'tags') {
        condition(expected, base, true);
        const clauses = url.searchParams.getAll('tag');
        if (clauses.length > 1) reject(400, 'Specify one tag expression');
        // Zotero v3 joins names with " || ". The Web Library sends a JSON array
        // when a literal name contains that delimiter, so it cannot delete its neighbors.
        result = deleteTags(db, clauses.length ? clauses[0].split(' || ') : data);
      } else if (resource === 'settings') {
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
          if (!key) condition(expected, base, true);
          const selected = new Set<string>();
          for (const id of keys) {
            // Batch retries may include retired or unrecognized keys. Resolve
            // against the catalog so legacy keys remain independently editable.
            const entity = webEntity(db, kind, id);
            if (!entity) {
              if (key) reject(404, 'Object not found');
              continue;
            }
            if (key) condition(expected, Number(entity.version), true);
            selected.add(keyString(id));
          }
          if (kind === 'items' && selected.size) removeItems(db, selected, dataDir);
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
