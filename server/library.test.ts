import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollection, listItems, openLibrary, readItem, saveItem } from './library.ts';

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
