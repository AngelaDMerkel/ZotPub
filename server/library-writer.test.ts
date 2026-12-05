import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { connector } from './connector.ts';
import { openLibrary } from './library.ts';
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
  writeFileSync(manifest, JSON.stringify({ files: [{ path: 'zotero.sqlite', size: statSync(sqlite).size }], deduplicateImports: false }));
  const importDesktop = () => execFileSync('python3', [join(scripts, 'directory_import.py'), 'import',
    '--source', source, '--data', root, '--manifest', manifest, '--report', join(root, 'report.json')]);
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
});
