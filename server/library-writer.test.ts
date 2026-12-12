import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { connector } from './connector.ts';
import { openLibrary } from './library.ts';
import { saveSourceDates } from './catalog-schema.ts';
import { currentIndex } from './web-read.ts';
import { ensureWebVersions, webVersion } from './web-versions.ts';
import { webWrite } from './web-write.ts';

test('Desktop import, Connector capture and Web API writes round-trip the same item graph across retries', async t => {
  const root = mkdtempSync(join(tmpdir(), 'library-writer-'));
  const db = openLibrary(root);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  ensureWebVersions(db);
  const source = join(root, 'desktop'), scripts = fileURLToPath(new URL('../scripts/', import.meta.url));
  mkdirSync(source);
  const sqlite = join(source, 'zotero.sqlite'), desktop = new DatabaseSync(sqlite);
  desktop.exec(execFileSync('python3', ['-c', 'from desktop_test_fixture import SCHEMA; print(SCHEMA)'], { cwd: scripts, encoding: 'utf8' }));
  desktop.exec(`
    INSERT INTO libraries VALUES(1,'user',1,1);
    INSERT INTO itemTypes VALUES(1,'book'),(2,'note'),(3,'attachment');
    INSERT INTO items VALUES (1,1,1,'DESKBOOK','2025-01-01','2025-01-01'),
      (2,2,1,'DESKNOTE','2025-01-01','2025-01-01'),(3,3,1,'DESKLINK','2025-01-01','2025-01-01');
    INSERT INTO fields VALUES(1,'title'),(2,'url');
    INSERT INTO itemDataValues VALUES(1,'Field guide'),(2,'Appendix'),(3,'https://example.org/appendix');
    INSERT INTO itemData VALUES(1,1,1),(3,1,2),(3,2,3);
    INSERT INTO tags VALUES(1,'forest');
    INSERT INTO itemTags VALUES(1,1,0);
    INSERT INTO itemNotes VALUES(2,1,'<p>Observation</p>','Observation');
    INSERT INTO itemAttachments VALUES(3,1,NULL,3,'text/html');
    INSERT INTO collections VALUES(1,'Shelf',NULL,1,'SHELF001');
    INSERT INTO collectionItems VALUES(1,1);
  `);
  desktop.close();
  const manifest = join(root, 'manifest.json');
  function importDesktop() {
    writeFileSync(manifest, JSON.stringify({ files: [{ path: 'zotero.sqlite', size: statSync(sqlite).size }], deduplicateImports: false }));
    execFileSync('python3', [join(scripts, 'directory_import.py'), 'import',
      '--source', source, '--data', root, '--manifest', manifest, '--report', join(root, 'report.json')]);
  }
  importDesktop();

  const childNote = '<p>Observation</p>';
  const link = { title: 'Appendix', url: 'https://example.org/appendix', contentType: 'text/html' };
  const send = (method: string, data: unknown) => connector(new Request('http://nas/connector/' + method, {
    method: 'POST', body: JSON.stringify(data),
  }), db, root);
  const submission = { sessionID: 'capture', items: [{ id: 'record', itemType: 'book', title: 'Field guide',
    tags: ['forest'], notes: [childNote], attachments: [{ ...link, snapshot: false }] }] };
  assert.equal((await send('saveItems', submission)).status, 201);
  const capturedKey = String(db.prepare("SELECT item_id FROM connector_items WHERE session_id='capture'").get()!.item_id);
  const move = { sessionID: 'capture', target: 'CSHELF001' };
  assert.equal((await send('updateSession', move)).status, 200);

  const post = () => webWrite(new Request('http://nas/users/1/items', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Zotero-Write-Token': 'write-graph' },
    body: JSON.stringify([
      { key: 'WEBBOOK1', itemType: 'book', title: 'Field guide', tags: [{ tag: 'forest' }], collections: ['SHELF001'] },
      { key: 'WEBNOTE1', itemType: 'note', parentItem: 'WEBBOOK1', note: childNote },
      { key: 'WEBLINK1', itemType: 'attachment', parentItem: 'WEBBOOK1', linkMode: 'linked_url', ...link },
    ]),
  }), db, root);
  const response = (await post())!;
  assert.deepEqual((await response.json()).failed, {});

  function readGraph(key: string) {
    const index = currentIndex(db), item = index.items.get(key)!.data;
    const children = index.children.get(key)!.map(id => index.items.get(id)!.data);
    assert.equal(children.length, 2);
    const note = children.find(child => child.itemType === 'note')!;
    const attachment = children.find(child => child.itemType === 'attachment')!;
    assert.equal(note.parentItem, key);
    assert.equal(attachment.parentItem, key);
    return [item.itemType, item.title, item.tags.map((tag: { tag: string }) => tag.tag), item.collections,
      note.note, attachment.title, attachment.linkMode, attachment.url, attachment.contentType];
  }
  assert.deepEqual(readGraph('DESKBOOK'), readGraph(capturedKey));
  assert.deepEqual(readGraph('WEBBOOK1'), readGraph(capturedKey));
  const keys = [...currentIndex(db).items.keys()].sort();
  assert.equal(keys.length, 9);
  const version = webVersion(db);
  importDesktop();
  assert.equal((await send('saveItems', submission)).status, 201);
  assert.equal((await send('updateSession', move)).status, 200);
  assert.equal((await post())!.status, 412);
  assert.deepEqual([...currentIndex(db).items.keys()].sort(), keys);
  assert.equal(webVersion(db), version);

  // One invalid capture child must roll back its parent, earlier siblings, the
  // library version and the retry receipt together.
  const bad = { sessionID: 'invalid', items: [{ id: 1, itemType: 'book', notes: [childNote,
    { note: 'bad tags', tags: [4] }] }] };
  assert.equal((await send('saveItems', bad)).status, 400);
  assert.equal(webVersion(db), version);
  assert.equal(db.prepare("SELECT 1 FROM connector_sessions WHERE id='invalid'").get(), undefined);
  assert.deepEqual([...currentIndex(db).items.keys()].sort(), keys);

  const changedSource = new DatabaseSync(sqlite);
  t.after(() => changedSource.close());
  // The bad parent is encountered after an independent new book and note.
  changedSource.exec(`
    INSERT INTO items VALUES (4,1,1,'NEXTBOOK','2025-01-02','2025-01-02'),
      (5,2,1,'LONGNOTE','2025-01-02','2025-01-02'),(6,2,1,'LASTNOTE','2025-01-02','2025-01-02');
    INSERT INTO itemNotes VALUES(6,5,'Last note','Last note');
  `);
  const longNote = 'x'.repeat(1048576);
  changedSource.prepare("INSERT INTO itemNotes VALUES(5,4,?,'Long note')").run(longNote);
  assert.throws(importDesktop);
  assert.equal(webVersion(db), version);
  assert.deepEqual([...currentIndex(db).items.keys()].sort(), keys);
  assert.equal(db.prepare("SELECT 1 FROM zotero_imported WHERE id='NEXTBOOK'").get(), undefined);
  changedSource.exec('UPDATE itemNotes SET parentItemID=4 WHERE itemID=6');
  importDesktop();
  assert.equal(currentIndex(db).items.get('LONGNOTE')!.data.note, longNote);
  assert.equal(currentIndex(db).items.get('LASTNOTE')!.data.parentItem, 'NEXTBOOK');
  assert.equal(webVersion(db), version + 1);
});

test('Desktop and sync share lazy receipts without committing an interrupted import', t => {
  const root = mkdtempSync(join(tmpdir(), 'library-receipts-'));
  const db = openLibrary(root);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  ensureWebVersions(db);
  db.exec(`INSERT INTO items(id,data,updated) VALUES('LEGACY22','{"itemType":"case"}','2025-01-01');
    CREATE TABLE zotero_import_values(source TEXT,field TEXT,value TEXT,PRIMARY KEY(source,field,value));
    INSERT INTO zotero_import_values VALUES('LEGACY22','tags','existing')`);
  const receipts = () => db.prepare('SELECT value FROM zotero_import_values ORDER BY value').all().map(r => r.value);
  const hasDates = () => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_source_dates'").get();
  assert.equal(hasDates(), false);
  const write = (finish: 'commit' | 'rollback') => execFileSync('python3', ['-B', '-c', `
import sqlite3, sys
from desktop_export_data import reserve_desktop_keys
from import_duplicates import ensure_source_dates, remember
db = sqlite3.connect(sys.argv[1])
db.execute('BEGIN IMMEDIATE')
remember(db, 'LEGACY22', 'tags', ['new'])
ensure_source_dates(db)
reserve_desktop_keys(db, {'LEGACY22': {}}, {})
db.execute(sys.argv[2])
db.close()
`, join(root, 'library.sqlite'), finish], {cwd: fileURLToPath(new URL('../scripts/', import.meta.url))});
  write('rollback');
  assert.equal(hasDates(), false);
  assert.deepEqual(receipts(), ['existing']);
  write('commit');
  assert.equal(hasDates(), true);
  assert.deepEqual(receipts(), ['existing','new']);
  assert.equal(db.prepare("SELECT desktop FROM zotero_desktop_keys WHERE source='LEGACY22'").get()!.desktop,'LEGACY22');
  const fields = {dateDecided:'2025-01-01 January 1, 2025'};
  saveSourceDates(db, 'LEGACY22', fields);
  assert.deepEqual(JSON.parse(String(db.prepare("SELECT fields FROM zotero_source_dates WHERE id='LEGACY22'").get()!.fields)), fields);
  db.exec("DELETE FROM items WHERE id='LEGACY22'");
  assert.equal(db.prepare('SELECT * FROM zotero_source_dates').get(), undefined);
});

test('a previous Connector standalone PDF retains its distinct wrapper and file identities on edit', async t => {
  const root = mkdtempSync(join(tmpdir(), 'library-writer-legacy-'));
  const db = openLibrary(root);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  ensureWebVersions(db);
  db.exec(`
    INSERT INTO items(id,data,updated) VALUES('PDFOWNER','{"itemType":"attachment","tags":["legacy"]}','2025-01-01');
    INSERT INTO attachments VALUES('PDFBYTES','PDFOWNER','paper.pdf','application/pdf','files/paper.pdf');
    INSERT INTO web_file_data VALUES('PDFBYTES','{"tags":["legacy"]}');
  `);
  const bytes = Buffer.from('%PDF-1.7\nlegacy');
  writeFileSync(join(root, 'files', 'paper.pdf'), bytes);
  const item = currentIndex(db).items.get('PDFBYTES')!;
  const edit = await webWrite(new Request('http://nas/users/1/items/PDFBYTES', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', 'If-Unmodified-Since-Version': String(item.version) },
    body: JSON.stringify({ title: 'Revised label' }),
  }), db, root);
  assert.equal(edit!.status, 204);
  const updated = currentIndex(db).items.get('PDFBYTES')!.data;
  assert.equal(updated.parentItem, 'PDFOWNER');
  assert.equal(updated.title, 'Revised label');
  assert.deepEqual(updated.tags, [{ tag: 'legacy' }]);
  assert.deepEqual(readFileSync(join(root, String(db.prepare("SELECT path FROM attachments WHERE id='PDFBYTES'").get()!.path))), bytes);
});
