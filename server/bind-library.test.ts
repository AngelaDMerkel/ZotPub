import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openBoundLibrary } from './bind-library.ts';

test('a fresh bind directory requires explicit initialization, then reopens as the same library', t => {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-mount-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => openBoundLibrary(root), /Check the bind mount/);
  assert.deepEqual(readdirSync(root), []);
  writeFileSync(join(root, '.zotpub-new-library'), '');
  const db = openBoundLibrary(root);
  db.prepare("INSERT INTO collections(id,name) VALUES('EXAMPLE1','Existing collection')").run();
  db.close();
  assert.ok(!readdirSync(root).includes('.zotpub-new-library'));
  const reopened = openBoundLibrary(root);
  assert.equal(reopened.prepare('SELECT name FROM collections').get()?.name, 'Existing collection');
  reopened.exec("CREATE TABLE zotpub_library_scope(groupID INTEGER PRIMARY KEY,name TEXT); INSERT INTO zotpub_library_scope VALUES(13,'Group')");
  reopened.close();
  assert.throws(() => openBoundLibrary(root), /for this library/);
  assert.throws(() => openBoundLibrary(root, 14), /for this library/);
  openBoundLibrary(root, 13).close();
  const wrong = join(root, 'wrong');
  mkdirSync(wrong);
  writeFileSync(join(wrong, 'library.sqlite'), '');
  assert.throws(() => openBoundLibrary(wrong), /recognized ZotPub database/);
});
