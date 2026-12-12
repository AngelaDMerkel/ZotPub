import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

// Node and the Desktop workers open older catalogs at different stages.
// Share the DDL, leaving each table's creation in its caller's transaction.
const table = (name: string) => readFileSync(new URL(`./schema/${name}.sql`, import.meta.url), 'utf8');

export const webCollectionData = table('web_collection_data');
export const desktopKeys = table('zotero_desktop_keys');
export const importValues = table('zotero_import_values');
export const groups = table('zotpub_groups');
export const preservedItems = table('zotero_sync_preserved_items');
export const writerSchema = preservedItems + table('web_file_data') +
  readFileSync(new URL('./library-writer.sql', import.meta.url), 'utf8');

const sourceDates = table('zotero_source_dates');
export function saveSourceDates(db: DatabaseSync, key: string, fields: Record<string, unknown>) {
  db.exec(sourceDates);
  db.prepare('INSERT INTO zotero_source_dates VALUES(?,?) ON CONFLICT(id) DO UPDATE SET fields=excluded.fields')
    .run(key, JSON.stringify(fields));
}

export const syncLease = 'CREATE TABLE IF NOT EXISTS zotero_sync_lease(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,expires INTEGER NOT NULL)';
