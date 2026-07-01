import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mergeItems } from './item-merge.ts';
import { listItems, openLibrary, RequestError } from './library.ts';
import { webEntity } from './web-read.ts';
import { webWrite } from './web-write.ts';
import { ensureWebVersions, objectVersion, webVersion } from './web-versions.ts';

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'zotero-merge-'));
  const db = openLibrary(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  ensureWebVersions(db);
  const add = (key: string, data: Record<string, unknown>) =>
    db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?)').run(key, JSON.stringify(data), '2025-01-01');
  const item = (key: string) => webEntity(db, 'items', key)!.data;
  const selection = (...keys: string[]) => keys.map(key => ({ key, version: objectVersion(db, 'items', key) }));
  return { dir, db, add, item, selection };
}

test('merge retains selected fields, collections, related links and independently editable children', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  const uri = (id: string) => 'http://zotero.org/users/1/items/' + id;
  const filePath = 'files/paper.pdf';
  writeFileSync(join(dir, filePath), '%PDF-merge-test');
  const otherCreator = [{ creatorType: 'author', lastName: 'Liu' }];
  add('KEEP0001', { itemType: 'book', title: 'Original', creators: [{ name: 'Team' }], tags: ['keep'],
    relations: { 'dc:relation': uri('COPY0001') } });
  add('COPY0001', { itemType: 'book', title: 'Revised', creators: otherCreator, ISBN: '123',
    tags: [{ tag: 'keep', type: 1 }, { tag: 'index' }], inPublications: true,
    relations: { 'dc:relation': [uri('KEEP0001'), uri('LINK0001')], 'dc:replaces': uri('PAST0001') },
    notes: [{ key: 'OLDNOTE1', note: 'legacy note' }, { note: 'Connector note' }],
    annotations: [{ key: 'OLDMARK1', parentItem: 'FILE0001', annotationText: 'highlight' }] });
  add('COPY0002', { itemType: 'book', publisher: 'Press' });
  add('LINK0001', { itemType: 'document', relations: {
    'dc:relation': [uri('COPY0001'), uri('KEEP0001'), 'http://zotero.org/groups/1/items/COPY0001'],
  } });
  add('WEBNOTE1', { itemType: 'note', parentItem: 'COPY0002', note: 'web note' });
  add('IMAGE001', { itemType: 'attachment', parentItem: 'WEBNOTE1', linkMode: 'embedded_image' });
  add('WEBFILE1', { itemType: 'attachment', parentItem: 'COPY0001', title: 'PDF placeholder' });
  db.exec(`INSERT INTO collections VALUES('shelf','Shelf',NULL),('box','Box',NULL);
    INSERT INTO memberships VALUES('KEEP0001','shelf'),('COPY0001','shelf'),('COPY0002','box');
    INSERT INTO attachments VALUES('FILE0001','COPY0001','paper.pdf','application/pdf','files/paper.pdf');
    INSERT INTO web_file_data VALUES('FILE0001','{"parentItem":"COPY0001","title":"PDF overlay"}');
    CREATE TABLE zotero_imported(kind TEXT,id TEXT,PRIMARY KEY(kind,id));
    INSERT INTO zotero_imported VALUES('item','COPY0001')`);

  const items = selection('KEEP0001', 'COPY0001', 'COPY0002');
  const merged = mergeItems(db, { items, fields: { title: 'COPY0001', creators: 'COPY0001' } });
  assert.equal(merged.key, 'KEEP0001');
  const kept = item(merged.key);
  assert.equal(kept.title, 'Revised');
  assert.equal(kept.ISBN, '123');
  assert.equal(kept.publisher, 'Press');
  assert.equal(kept.dateAdded, '2025-01-01');
  assert.deepEqual(kept.creators, otherCreator);
  assert.deepEqual(kept.tags, [{ tag: 'keep' }, { tag: 'index' }]);
  assert.deepEqual(new Set(kept.collections), new Set(['shelf', 'box']));
  assert.equal(kept.inPublications, true);
  assert.equal(kept.relations['dc:relation'], uri('LINK0001'));
  assert.deepEqual(new Set(kept.relations['dc:replaces']), new Set(['PAST0001','COPY0001','COPY0002'].map(uri)));
  assert.deepEqual(item('LINK0001').relations['dc:relation'], [uri('KEEP0001'), 'http://zotero.org/groups/1/items/COPY0001']);
  assert.equal(item('COPY0001').deleted, 1);
  assert.equal(item('COPY0002').deleted, 1);
  assert.equal(listItems(db, new URLSearchParams({ collection: 'box' })).total, 1);
  assert.equal(webEntity(db, 'items', 'COPY0001')?.meta.numChildren, 0);
  assert.equal(item('OLDNOTE1').parentItem, merged.key);
  assert.equal(item('WEBNOTE1').parentItem, merged.key);
  assert.equal(item('WEBNOTE1').dateAdded, '2025-01-01');
  assert.equal(item('WEBFILE1').parentItem, merged.key);
  assert.equal(item('FILE0001').parentItem, merged.key);
  assert.equal(item('IMAGE001').parentItem, 'WEBNOTE1');
  assert.equal(item('OLDMARK1').parentItem, 'FILE0001');
  assert.equal(item('FILE0001').title, 'PDF overlay');
  assert.ok(db.prepare("SELECT 1 FROM items WHERE json_extract(data,'$.note')='Connector note' AND json_extract(data,'$.parentItem')=?").get(merged.key));
  assert.ok(db.prepare("SELECT 1 FROM zotero_imported WHERE kind='item' AND id='OLDNOTE1'").get());
  for (const key of ['KEEP0001', 'COPY0001', 'COPY0002', 'FILE0001', 'OLDNOTE1', 'LINK0001', 'WEBNOTE1']) {
    assert.equal(item(key).version, merged.version);
  }
  assert.throws(() => mergeItems(db, { items }), { status: 409 });

  const removal = await webWrite(new Request('http://test/users/1/items/COPY0001', {
    method: 'DELETE', headers: { 'If-Unmodified-Since-Version': String(merged.version) },
  }), db, dir);
  assert.equal(removal?.status, 204);
  assert.equal(item('FILE0001').parentItem, merged.key);
  assert.equal(item('OLDMARK1').annotationText, 'highlight');
  assert.equal(readFileSync(join(dir, filePath), 'utf8'), '%PDF-merge-test');
});

test('invalid and stale selections leave all records and the library clock intact', t => {
  const { db, add, item, selection } = fixture(t);
  add('A', { itemType: 'book', title: 'First' });
  add('B', { itemType: 'book', title: 'Second' });
  add('C', { itemType: 'document' });
  add('D', { itemType: 'attachment' });
  add('E', { itemType: 'note', parentItem: 'A' });
  add('F', { itemType: 'book', deleted: 1 });
  add('G', { itemType: 'book', notes: [{ key: 'E', note: 'Conflicting note' }] });
  const version = webVersion(db);
  assert.throws(() => mergeItems(db, { items: selection('A', 'G') }), { status: 409 });
  assert.equal(JSON.parse(String(db.prepare("SELECT data FROM items WHERE id='G'").get()?.data)).notes.length, 1);
  for (const keys of [['A'], ['A','A'], ['A','C'], ['A','D'], ['A','E'], ['A','F'], ['A','missing']]) {
    assert.throws(() => mergeItems(db, { items: selection(...keys) }), RequestError);
  }
  const items = selection('A', 'B');
  assert.throws(() => mergeItems(db, { items: [items[0], { key: 'B' }] }), { status: 400 });
  assert.throws(() => mergeItems(db, { items: [items[0], { key: 'B', version: 0 }] }), { status: 409 });
  for (const fields of [{ title: 'C' }, { deleted: 'B' }]) {
    assert.throws(() => mergeItems(db, { items, fields }), { status: 400 });
  }
  db.exec("CREATE TRIGGER fail_merge BEFORE UPDATE ON items WHEN new.id='B' BEGIN SELECT raise(ABORT,'test rollback'); END;");
  assert.throws(() => mergeItems(db, { items, fields: { title: 'B' } }), /test rollback/);
  assert.equal(item('A').title, 'First');
  assert.equal(item('B').deleted, undefined);
  assert.equal(webVersion(db), version);
  assert.equal(db.prepare('SELECT batch FROM web_clock').get()?.batch, null);
});
