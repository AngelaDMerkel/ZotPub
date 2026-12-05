import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollection, listItems, openLibrary, readItem, saveItem } from './library.ts';
import { ensureWebVersions } from './web-versions.ts';

test('edits preserve imported fields, reject stale versions and roll back invalid memberships', () => {
  const dir = mkdtempSync(join(tmpdir(), 'library-test-')), db = openLibrary(dir);
  try {
    const collection = createCollection(db, { name: 'Field studies' });
    const first = saveItem(db, {
      data: { title: 'Canopy survey', DOI: '10.1000/test', creators: [{ lastName: 'Chen' }] },
      collections: [collection.id],
    });
    const id = String(first.id);
    const second = saveItem(db, { version: first.version, data: { title: 'Revised survey' } }, id);
    assert.equal(second.data.DOI, '10.1000/test');
    assert.deepEqual(second.collections, [collection.id]);
    assert.throws(() => saveItem(db, { version: first.version, data: { title: 'stale' } }, id), /changed/);
    assert.throws(
      () =>
        saveItem(db, { version: second.version, data: { title: 'discarded' }, collections: ['unknown'] }, id),
      /Unknown/,
    );
    assert.equal(readItem(db, id).data.title, 'Revised survey');
    assert.equal(listItems(db, new URLSearchParams({ collection: collection.id, q: 'chen' })).total, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy item routes follow effective file parents and metadata and retain editable embedded children', t => {
  const dir = mkdtempSync(join(tmpdir(), 'library-legacy-update-'));
  const db = openLibrary(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  ensureWebVersions(db);
  const add = db.prepare("INSERT INTO items(id,data,updated,version) VALUES(?,?,'2026-01-01',7)");
  add.run('ORIGINAL', JSON.stringify({ itemType: 'book', title: 'Original' }));
  add.run('CURRENT1', JSON.stringify({
    itemType: 'book', title: 'Current',
    notes: [{ key: 'NOTE0001', note: 'First note' }, { key: 'NOTE0002', note: 'Second note' }],
  }));
  add.run('FILE0001', JSON.stringify({ itemType: 'attachment', title: 'Old row metadata' }));
  db.exec(`
    INSERT INTO attachments VALUES('FILE0001','ORIGINAL','file.pdf','application/pdf','files/file.pdf');
    INSERT INTO attachments VALUES('FILE0002','ORIGINAL','second.pdf','application/pdf','files/second.pdf');
    INSERT INTO web_file_data VALUES('FILE0001','{"title":"Current overlay","parentItem":"CURRENT1"}');
    INSERT INTO web_file_data VALUES('FILE0002','{"title":"File-only overlay","parentItem":"CURRENT1"}');
  `);
  assert.deepEqual(readItem(db, 'ORIGINAL').attachments, []);
  const parent = readItem(db, 'CURRENT1');
  assert.equal(parent.version, 7);
  assert.deepEqual(parent.attachments.map(item => item.id), ['FILE0001', 'FILE0002']);
  assert.equal(parent.data.notes.length, 2);
  assert.throws(() => saveItem(db, { version: parent.version, data: { notes: [] } }, parent.id), /child notes/);

  const file = readItem(db, 'FILE0001');
  assert.equal(file.data.title, 'Current overlay');
  const fileOnly = readItem(db, 'FILE0002');
  assert.equal(fileOnly.data.parentItem, parent.id);
  assert.equal(fileOnly.data.title, 'File-only overlay');
  db.exec("UPDATE web_file_data SET data=json_set(data,'$.title','Newer overlay') WHERE key='FILE0001'");
  assert.throws(() => saveItem(db, { version: file.version, data: { title: 'Stale' } }, file.id), /changed/);
  const current = readItem(db, file.id);
  assert.throws(() => saveItem(db, { version: 7, data: { title: 'Stale row version' } }, file.id), /changed/);
  const editedFile = saveItem(db, { version: current.version, data: { title: 'Edited from legacy API' } }, file.id);
  assert.equal(editedFile.data.title, 'Edited from legacy API');
  assert.equal(editedFile.data.filename, 'file.pdf');
  assert.equal(editedFile.data.parentItem, parent.id);
  assert.equal(db.prepare('SELECT data FROM web_file_data WHERE key=?').get(file.id), undefined);
  const editedFileOnly = saveItem(db, { version: fileOnly.version, data: { title: 'Edited file-only item' } }, fileOnly.id);
  assert.equal(editedFileOnly.data.title, 'Edited file-only item');
  assert.equal(editedFileOnly.data.parentItem, parent.id);
  assert.equal(db.prepare('SELECT item_id FROM attachments WHERE id=?').get(fileOnly.id)?.item_id, parent.id);

  const child = readItem(db, 'NOTE0001');
  assert.equal(child.data.parentItem, parent.id);
  assert.equal(child.data.note, 'First note');
  const editedChild = saveItem(db, { version: child.version, data: { note: 'Edited note' } }, child.id);
  assert.equal(editedChild.data.note, 'Edited note');
  assert.equal(editedChild.data.parentItem, parent.id);
  assert.equal(readItem(db, 'NOTE0002').data.note, 'Second note');
  assert.throws(() => saveItem(db, { version: child.version, data: { note: 'Stale' } }, child.id), /changed/);
  assert.throws(() => saveItem(db, { version: parent.version, data: { title: 'Stale' } }, parent.id), /changed/);
  const updated = readItem(db, parent.id);
  assert.equal(saveItem(db, { version: updated.version, data: { title: 'New title' } }, parent.id).data.title, 'New title');
});
