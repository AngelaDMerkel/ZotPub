import { createHash } from 'node:crypto';
import { validKey } from './zotero-client.ts';
import type { DatabaseSync } from 'node:sqlite';
import { type SyncKeys } from './zotero-data.ts';

// Desktop exports already give unkeyed children identities based on parent, type
// and ordinal. Retain that reservation when assigning a NAS-editable child key.
export function prepareLegacyChildren(db: DatabaseSync, keys: SyncKeys) {
  const parents = db.prepare(
    "SELECT id,data,updated FROM items WHERE json_type(data,'$.notes')='array' OR json_type(data,'$.annotations')='array'",
  ).all();
  const missing = new Map<string, { parent: string; date: string }>();
  for (const row of parents) {
    const parent = String(row.id), raw = JSON.parse(String(row.data));
    let changed = false;
    for (const [field, type] of [['notes', 'note'], ['annotations', 'annotation']]) {
      for (const [i, value] of (raw[field] || []).entries()) {
        const child = typeof value === 'string' && type === 'note' ? { note: value } : value;
        if (!child || typeof child !== 'object') continue;
        if (!child.key) {
          const legacy = parent + '/' + type + '/' + i, cloud = keys.cloud('items', legacy);
          let salt = 0, local;
          do {
            local = 'legacy-' + createHash('sha256').update(legacy + '/' + salt++).digest('hex').slice(0, 32);
          } while (
            keys.maps.items.has(local) ||
            db.prepare("SELECT 1 FROM web_deleted WHERE kind='items' AND key=?").get(local)
          );
          db.prepare("UPDATE zotero_desktop_keys SET source=? WHERE kind='items' AND source=?").run(
            local,
            legacy,
          );
          keys.maps.items.delete(legacy);
          keys.bind('items', local, cloud);
          raw[field][i] = { ...child, key: local };
          changed = true;
        }
        if (type === 'annotation' && child.parentItem && child.parentItem !== parent) {
          missing.set(child.parentItem, { parent, date: raw.dateAdded || row.updated });
        }
      }
    }
    if (changed) {
      db.prepare('UPDATE items SET data=?,version=version+1 WHERE id=?').run(JSON.stringify(raw), parent);
    }
  }
  const insert = db.prepare(`INSERT INTO items(id,data,updated) SELECT ?,?,?
    WHERE NOT EXISTS(SELECT 1 FROM items WHERE id=?) AND NOT EXISTS(SELECT 1 FROM attachments WHERE id=?)
    AND NOT EXISTS(SELECT 1 FROM web_deleted WHERE kind='items' AND key=?)`);
  for (const [id, { parent, date }] of missing) {
    insert.run(
      id,
      JSON.stringify({
        itemType: 'attachment',
        linkMode: 'imported_file',
        parentItem: parent,
        dateAdded: date,
      }),
      date,
      id,
      id,
      id,
    );
  }
}

// Before foreign user-1 links had their own spelling, a NAS value could refer to
// either account. Upgrade only links still present and proved by an acknowledged
// remote receipt. New user edits are then unambiguous without consulting history.
export function migrateRelationOwners(db: DatabaseSync, keys: SyncKeys, resource: 'collections' | 'items') {
  db.exec('CREATE TABLE IF NOT EXISTS zotero_sync_migrations(name TEXT PRIMARY KEY)');
  if (
    !db.prepare('INSERT OR IGNORE INTO zotero_sync_migrations VALUES(?)').run(
      resource === 'items' ? 'relation-owners' : 'collection-relation-owners',
    ).changes ||
    keys.user === 1
  ) return;
  const receipts = new Map<string, Record<string, string[]>>();
  for (
    const r of db.prepare(
      'SELECT kind,key,remote FROM zotero_sync_base WHERE instr(remote,?)>0',
    ).iterate('/users/1/' + resource + '/')
  ) {
    receipts.set(
      r.kind + '/' + keys.local(r.kind as 'items' | 'collections', String(r.key)),
      JSON.parse(String(r.remote)).relations || {},
    );
  }
  if (!receipts.size) return;
  const rewrite = (kind: string, id: string, data: Record<string, any>) => {
    const remote = receipts.get(kind + '/' + id);
    if (!remote || !data.relations) return false;
    let changed = false;
    for (const [predicate, raw] of Object.entries(data.relations)) {
      const prior = remote[predicate] || [];
      const values = (Array.isArray(raw) ? raw : [raw]).flatMap((uri: string) => {
        const match = /^https?:\/\/zotero\.org\/users\/1\/(items|collections)\/([\w-]+)$/i.exec(uri);
        if (match?.[1] !== resource || !prior.includes(uri)) return [uri];
        if (resource === 'collections' && !validKey(match[2])) return [uri];
        const alias = uri.replace('://zotero.org/', '://www.zotero.org/');
        const target = uri.split('/').pop()!;
        const own = uri.replace(
          '/users/1/' + resource + '/' + target,
          '/users/' + keys.user + '/' + resource + '/' + (keys.maps[resource].get(target) || target),
        );
        if (
          resource === 'collections' && !prior.includes(own) &&
          db.prepare('SELECT 1 FROM collections WHERE id=?').get(target)
        ) {
          // Earlier sync published the literal /users/1/ URI for a NAS collection,
          // so an identical remote receipt does not prove a foreign destination.
          // Leave both interpretations visible to the normal field conflict review.
          db.prepare(
            "UPDATE zotero_sync_base SET local=json_remove(local,'$.relations'),remote=json_remove(remote,'$.relations') WHERE kind=? AND key=?",
          )
            .run(kind, keys.cloud(kind as 'items' | 'collections', id));
          return [uri];
        }
        changed = true;
        return prior.includes(own) ? [uri, alias] : [alias];
      });
      if (changed) data.relations[predicate] = [...new Set(values)];
    }
    return changed;
  };
  for (
    const [table, pk, kind] of [['items', 'id', 'items'], ['web_file_data', 'key', 'items'], [
      'web_collection_data',
      'key',
      'collections',
    ]]
  ) {
    const rows = db.prepare(`SELECT ${pk} AS id,data FROM ${table} WHERE instr(data,?)>0`)
      .all('/users/1/' + resource + '/');
    const save = db.prepare(`UPDATE ${table} SET data=? WHERE ${pk}=?`);
    for (const r of rows) {
      const data = JSON.parse(String(r.data));
      let changed = rewrite(kind, String(r.id), data);
      for (const child of [...(data.notes || []), ...(data.annotations || [])]) {
        if (child?.key && rewrite('items', child.key, child)) changed = true;
      }
      if (changed) save.run(JSON.stringify(data), r.id);
    }
  }
}
