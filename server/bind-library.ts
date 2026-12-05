import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openLibrary } from './library.ts';

const newLibraryMarker = '.zotpub-new-library';

/** Compose must never initialize an empty database on an accidental mount. */
export function openBoundLibrary(root: string) {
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
    } catch (cause) {
      throw new Error('LIBRARY_DATA does not contain a recognized ZotPub database. Check the bind mount.', {cause});
    } finally {
      probe.close();
    }
    return openLibrary(root);
  }
  const entries = readdirSync(root);
  const permission = lstatSync(marker, { throwIfNoEntry: false });
  if (entries.length !== 1 || !permission?.isFile() || permission.size !== 0) {
    throw new Error('No ZotPub library.sqlite at LIBRARY_DATA. Check the bind mount or migrate the existing volume. '
      + 'For an intentionally new library, place an empty ' + newLibraryMarker + ' file in an empty directory.');
  }
  // Consume the one-time initialization request before creating anything. If
  // creation never starts, an operator can explicitly initialize the directory again.
  unlinkSync(marker);
  return openLibrary(root);
}
