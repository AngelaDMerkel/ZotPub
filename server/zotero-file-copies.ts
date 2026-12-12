import type { DatabaseSync } from 'node:sqlite';
import { extname } from 'node:path';
import { key as newKey } from './library.ts';
import { itemWrite } from './library-writer.ts';
import type { Fields } from './zotero-client.ts';
import type { SyncKeys } from './zotero-data.ts';
import { currentIndex } from './catalog.ts';
import { preservedItems } from './catalog-schema.ts';

// The metadata planner reserves forks even when file transfer is disabled.
export function initializeAttachmentForks(db: DatabaseSync) {
  db.exec(preservedItems);
  db.exec(`CREATE TABLE IF NOT EXISTS zotero_sync_attachment_forks(source TEXT PRIMARY KEY,sibling TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS zotero_sync_local_annotations(source TEXT NOT NULL,annotation TEXT NOT NULL,
      PRIMARY KEY(source,annotation));`);
}

export function initializeFileCopies(db: DatabaseSync) {
  initializeAttachmentForks(db);
  db.exec(`CREATE TABLE IF NOT EXISTS zotero_sync_file_copies(
      source TEXT NOT NULL,sha TEXT NOT NULL,sibling TEXT NOT NULL,savedSHA TEXT NOT NULL,PRIMARY KEY(source,sha));`);
}

function copyName(filename: string, id: string) {
  const extension = extname(filename), suffix = ' (NAS version ' + id + ')' + extension;
  let stem = '';
  for (const letter of filename.slice(0, filename.length - extension.length)) {
    if (Buffer.byteLength(stem + letter + suffix) > 240) break;
    stem += letter;
  }
  return stem + suffix;
}

/** Publish the NAS version under a normal attachment key. The source digest
 * identifies the saved version even if a subsequent cloud response has a new version or timestamp. */
export function planFileCopy(db: DatabaseSync, keys: SyncKeys, source: string, sha: string,
  current: Fields, filename: string, requested?: string) {
  const receipt = db.prepare('SELECT sibling,savedSHA FROM zotero_sync_file_copies WHERE source=? AND sha=?').get(source,sha);
  const saved = requested || (receipt && String(receipt.sibling));
  const sibling = saved || newKey(db, new Set([...currentIndex(db).items.keys(), ...keys.remote.items.keys(),
    ...keys.reverse.items.keys(), ...keys.maps.items.keys()]));
  const data = requested ? currentIndex(db).items.get(sibling)?.data : current;
  if (!data) throw new Error('The NAS attachment copy is missing its metadata.');
  const name = copyName(String(requested ? data.filename || filename : filename), sibling);
  const parent = String(data.parentItem || sibling);
  const original = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pdf_naming_settings'").get() &&
    db.prepare('SELECT enabled FROM pdf_naming_settings WHERE id=1').get()?.enabled &&
    db.prepare('SELECT o.name,a.name AS published FROM pdf_naming_originals o JOIN attachments a USING(id) WHERE id=?').get(source);
  return {
    sibling, name, parent, data, savedSHA: receipt?.sibling === sibling ? String(receipt.savedSHA) : undefined,
    create() {
      const existing = currentIndex(db).items.get(sibling);
      if (requested ? !existing : !!existing) throw new Error('The reserved attachment copy changed.');
      const fields: Fields = { ...data, filename:name, title:String(data.title || filename) + ' (NAS version ' + sibling + ')' };
      for (const field of ['key','version','md5','mtime','notes','annotations']) delete fields[field];
      if (fields.relations?.['dc:replaces']) {
        fields.relations = { ...fields.relations };
        delete fields.relations['dc:replaces'];
      }
      const related = fields.relations?.['dc:relation'];
      fields.relations = { ...fields.relations, 'dc:relation': [...new Set([
        ...(Array.isArray(related) ? related : related ? [related] : []), keys.itemPrefix(false) + source,
      ])] };
      itemWrite(db,sibling,fields,false,existing?.data,true);
      keys.cloud('items',sibling);
    },
    record(savedSHA: string) {
      if (original) {
        const remember = db.prepare('UPDATE pdf_naming_originals SET name=? WHERE id=? AND name IS NOT ?');
        remember.run(original.name,sibling,original.name);
        // A concurrent filename edit belongs to the online edition. Preserve
        // it as that edition's original when the local version is forked.
        if (requested && typeof current.filename === 'string' && current.filename && current.filename !== original.published) {
          remember.run(current.filename,source,current.filename);
        }
      }
      db.prepare('INSERT OR REPLACE INTO zotero_sync_file_copies VALUES(?,?,?,?)').run(source,sha,sibling,savedSHA);
      db.prepare('INSERT OR IGNORE INTO zotero_sync_preserved_items VALUES(?),(?)').run(source,sibling);
      db.prepare('DELETE FROM zotero_sync_attachment_forks WHERE source=? AND sibling=?').run(source,sibling);
      for (const row of db.prepare('SELECT annotation FROM zotero_sync_local_annotations WHERE source=?').all(source)) {
        const id = String(row.annotation), annotation = currentIndex(db).items.get(id);
        if (annotation?.data.itemType === 'annotation' && annotation.data.parentItem === source) {
          itemWrite(db,id,{parentItem:sibling},false,annotation.data,true);
        }
      }
      db.prepare('DELETE FROM zotero_sync_local_annotations WHERE source=?').run(source);
    },
  };
}
