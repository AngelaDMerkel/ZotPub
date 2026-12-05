import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openLibrary } from './library.ts';

const newLibraryMarker = '.zotpub-new-library';

/** Compose must never initialize an empty database on an accidental mount. */
export function openBoundLibrary(root: string, expectedGroupID?: number) {
  const catalog = join(root, 'library.sqlite');
  const marker = join(root, newLibraryMarker);
  const existing = lstatSync(catalog, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile()) throw new Error('LIBRARY_DATA must contain a regular ZotPub library.sqlite file.');
    const probe = new DatabaseSync(catalog, { readOnly: true });
    try {
      probe.prepare('SELECT id,data,updated,version FROM items LIMIT 0').all();
      probe.prepare('SELECT id,item_id,name,mime,path FROM attachments LIMIT 0').all();
      probe.prepare('SELECT id,parent_id FROM collections LIMIT 0').all();
      const marked = probe.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='zotpub_library_scope'").get();
      const scopes = marked ? probe.prepare('SELECT groupID FROM zotpub_library_scope').all() : [];
      if (expectedGroupID === undefined ? !!marked : scopes.length !== 1 || scopes[0].groupID !== expectedGroupID) {
        throw new Error('The catalog belongs to a different library scope.');
      }
    } catch (cause) {
      throw new Error('LIBRARY_DATA does not contain a recognized ZotPub database for this library. Check the bind mount.', {cause});
    } finally {
      probe.close();
    }
    return openLibrary(root);
  }
  const entries = readdirSync(root);
  const permission = lstatSync(marker, { throwIfNoEntry: false });
  if (expectedGroupID !== undefined || entries.length !== 1 || !permission?.isFile() || permission.size !== 0) {
    throw new Error('No ZotPub library.sqlite at LIBRARY_DATA. Check the bind mount or migrate the existing volume. '
      + 'For an intentionally new library, place an empty ' + newLibraryMarker + ' file in an empty directory.');
  }
  // Consume the one-time initialization request before creating anything. If
  // creation never starts, an operator can explicitly initialize the directory again.
  unlinkSync(marker);
  return openLibrary(root);
}
