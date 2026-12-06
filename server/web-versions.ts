import type { DatabaseSync } from 'node:sqlite';

import { readFileSync } from 'node:fs';
import { randomZoteroKey } from './zotero-client.ts';

const writerSchema = readFileSync(new URL('./library-writer.sql', import.meta.url), 'utf8');

export type WebKind = 'items' | 'collections';
const initialized = new WeakSet<DatabaseSync>();

// Read exact tag names from current tag objects and older string tags. Embedded
// children on legacy item rows also own tags, including children without a key.
export function storedTagNames(data: 'data' | 'NEW.data', embedded: boolean) {
  const arrays = [`SELECT ${data}->'$.tags' AS tags`];
  if (embedded) for (const field of ['notes', 'annotations']) {
    arrays.push(`SELECT CASE WHEN child.type='object' THEN child.value->'$.tags' END
      FROM json_each(${data}, '$.${field}') child`);
  }
  return `SELECT CASE t.type WHEN 'text' THEN t.value WHEN 'object' THEN t.value->>'$.tag' END AS name
    FROM (${arrays.join(' UNION ALL ')}) lists, json_each(lists.tags) t WHERE json_type(lists.tags)='array'`;
}

export function ensureWebVersions(db: DatabaseSync) {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS zotero_sync_preserved_items(key TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS zotpub_catalog_identity(id INTEGER PRIMARY KEY CHECK(id=1),localUserKey TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS web_clock(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, batch INTEGER);
    INSERT OR IGNORE INTO web_clock VALUES(1,1,NULL);
    CREATE TABLE IF NOT EXISTS web_versions(kind TEXT NOT NULL,key TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(kind,key));
    CREATE TABLE IF NOT EXISTS web_deleted(kind TEXT NOT NULL,key TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(kind,key));
    CREATE INDEX IF NOT EXISTS web_embedded_hosts ON items(id)
      WHERE json_type(data,'$.notes')='array' OR json_type(data,'$.annotations')='array';
    CREATE INDEX IF NOT EXISTS web_item_versions_since ON web_versions(version,key) WHERE kind='items';
    CREATE INDEX IF NOT EXISTS web_item_deletions_since ON web_deleted(version,key) WHERE kind='items';
    CREATE TABLE IF NOT EXISTS web_collection_data(key TEXT PRIMARY KEY REFERENCES collections(id) ON DELETE CASCADE,data TEXT NOT NULL CHECK(json_valid(data)));
    CREATE TABLE IF NOT EXISTS web_file_hashes(item TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,path TEXT NOT NULL,md5 TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS web_file_observations(item TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
      path TEXT NOT NULL, stamp TEXT NOT NULL, contents TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS web_file_data(key TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,data TEXT NOT NULL CHECK(json_valid(data)));
    CREATE VIEW IF NOT EXISTS web_attachment_owners AS
      SELECT a.id, a.item_id AS stored_owner, a.path,
        CASE WHEN json_type(f.data,'$.parentItem') IS NOT NULL
               THEN coalesce(nullif(nullif(json_extract(f.data,'$.parentItem'),0),''),a.id)
             WHEN json_type(i.data,'$.parentItem') IS NOT NULL
               THEN coalesce(nullif(nullif(json_extract(i.data,'$.parentItem'),0),''),a.id)
             ELSE a.item_id END AS owner,
        coalesce(json_extract(f.data,'$.deleted'),json_extract(i.data,'$.deleted'),0) AS deleted
      FROM attachments a LEFT JOIN items i ON i.id=a.id LEFT JOIN web_file_data f ON f.key=a.id;
    CREATE TABLE IF NOT EXISTS web_settings(key TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),version INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS zotero_pdf_bundles(id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
      primary_path TEXT NOT NULL,path TEXT NOT NULL UNIQUE,sha256 TEXT NOT NULL,primary_md5 TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS zotero_pdf_working(
      id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,primary_path TEXT NOT NULL,
      source_sha256 TEXT NOT NULL,source_md5 TEXT NOT NULL,source_tree TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS zotero_pdf_members(
      id TEXT NOT NULL REFERENCES zotero_pdf_working(id) ON DELETE CASCADE,member TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,sha256 TEXT NOT NULL,PRIMARY KEY(id,member));
    CREATE TABLE IF NOT EXISTS zotero_pdf_directories(
      id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,path TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS web_pending_unlinks(path TEXT PRIMARY KEY);
    CREATE TRIGGER IF NOT EXISTS web_enqueue_unlink AFTER DELETE ON attachments BEGIN INSERT OR IGNORE INTO web_pending_unlinks VALUES(old.path); END;
    CREATE TABLE IF NOT EXISTS web_unlink_identities(path TEXT PRIMARY KEY REFERENCES web_pending_unlinks(path) ON DELETE CASCADE,identity TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS web_write_tokens(token TEXT PRIMARY KEY,created INTEGER NOT NULL);
  `);
  const tick = 'UPDATE web_clock SET version=coalesce(batch,version+1) WHERE id=1;';
  const version = '(SELECT version FROM web_clock WHERE id=1)';
  function mark(kind: WebKind, key: string, condition = '1') {
    return `INSERT INTO web_versions(kind,key,version) SELECT '${kind}',${key},${version} WHERE (${condition}) AND ${key} IS NOT NULL
      ON CONFLICT(kind,key) DO UPDATE SET version=excluded.version;
      DELETE FROM web_deleted WHERE kind='${kind}' AND key=${key} AND (${condition});`;
  }
  function remove(kind: WebKind, key: string, condition = '1') {
    return `DELETE FROM web_versions WHERE kind='${kind}' AND key=${key} AND (${condition});
      INSERT INTO web_deleted(kind,key,version) SELECT '${kind}',${key},${version} WHERE (${condition})
      ON CONFLICT(kind,key) DO UPDATE SET version=excluded.version;`;
  }
  function trigger(table: string, op: string, body: string) {
    db.exec(
      `CREATE TRIGGER IF NOT EXISTS web_${table}_${op} AFTER ${op} ON ${table} BEGIN ${tick} ${body} END;`,
    );
  }
  for (const op of ['insert', 'update']) {
    trigger('items', op, mark('items', 'new.id'));
    trigger('collections', op, mark('collections', 'new.id'));
    trigger(
      'attachments',
      op,
      mark('items', 'new.id') + mark('items', 'new.item_id', 'new.item_id != new.id'),
    );
    trigger('web_collection_data', op, mark('collections', 'new.key'));
    trigger('web_file_data', op, mark('items', 'new.key'));
    for (const table of ['items', 'web_file_data']) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS web_restore_tags_${table}_${op} AFTER ${op} ON ${table}
        WHEN EXISTS (SELECT 1 FROM web_deleted WHERE kind='tags') BEGIN
        DELETE FROM web_deleted WHERE kind='tags' AND key IN (${storedTagNames('NEW.data', table === 'items')});
        END;`);
    }
    trigger('web_file_hashes', op, mark('items', 'new.item'));
    trigger('zotero_pdf_bundles', op, mark('items', 'new.id'));
    trigger('zotero_pdf_working', op, mark('items', 'new.id'));
  }
  trigger('items', 'delete', remove('items', 'old.id'));
  trigger('collections', 'delete', remove('collections', 'old.id'));
  trigger(
    'attachments',
    'delete',
    remove('items', 'old.id', 'NOT EXISTS(SELECT 1 FROM items WHERE id=old.id)') +
      mark(
        'items',
        'old.item_id',
        'old.item_id!=old.id AND EXISTS(SELECT 1 FROM items WHERE id=old.item_id)',
      ),
  );
  trigger('memberships', 'insert', mark('items', 'new.item_id'));
  trigger(
    'memberships',
    'delete',
    mark('items', 'old.item_id', 'EXISTS(SELECT 1 FROM items WHERE id=old.item_id)'),
  );
  db.exec(writerSchema);
  db.prepare('INSERT OR IGNORE INTO zotpub_catalog_identity VALUES(1,?)').run(randomZoteroKey());
  initialized.add(db);
}

export function webVersion(db: DatabaseSync): number {
  ensureWebVersions(db);
  return Number(db.prepare('SELECT version FROM web_clock WHERE id=1').get()!.version);
}

export function objectVersion(db: DatabaseSync, kind: WebKind, key: string): number {
  ensureWebVersions(db);
  return Number(
    db.prepare('SELECT version FROM web_versions WHERE kind=? AND key=?').get(kind, key)?.version ?? 1,
  );
}

/** A verified local payload supplies the Web Library's replacement precondition. */
export function setWebFileHash(db: DatabaseSync, item: string, path: string, md5: string) {
  db.prepare(`INSERT INTO web_file_hashes(item,path,md5) VALUES(?,?,?)
    ON CONFLICT(item) DO UPDATE SET path=excluded.path,md5=excluded.md5
    WHERE web_file_hashes.path!=excluded.path OR web_file_hashes.md5!=excluded.md5`).run(item, path, md5);
}
