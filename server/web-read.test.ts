import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webEntity, webRead } from './web-read.ts';
import { ensureWebVersions, webVersion } from './web-versions.ts';
import { openLibrary } from './library.ts';

test('stock library lists, selects, edits locally and resolves PDFs through v3', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'zotero-web-read-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'files'));
  writeFileSync(join(root, 'files', 'paper'), '%PDF-file');
  db.exec(`
    CREATE TABLE collections(id TEXT PRIMARY KEY,name TEXT,parent_id TEXT);
    CREATE TABLE items(id TEXT PRIMARY KEY,data TEXT,updated TEXT,version INTEGER);
    CREATE TABLE memberships(item_id TEXT,collection_id TEXT);
    CREATE TABLE attachments(id TEXT PRIMARY KEY,item_id TEXT,name TEXT,mime TEXT,path TEXT);
  `);
  ensureWebVersions(db);
  db.exec(`
    INSERT INTO collections VALUES('COLLECT1','Archive',NULL),('COLLECT2','Working set','COLLECT1');
    INSERT INTO memberships VALUES('PAPER001','COLLECT2');
  `);
  const add = db.prepare('INSERT INTO items VALUES(?,?,?,1)');
  const now = '2026-03-12T00:00:00Z';
  add.run(
    'PAPER001',
    JSON.stringify({
      itemType: 'journalArticle',
      title: 'Zebra',
      date: 'Spring 2024',
      creators: [{ creatorType: 'author', firstName: 'A', lastName: 'Long' }],
      tags: ['methods'],
      notes: [{ key: 'NOTE0001', note: '<p>Note</p>' }],
      annotations: [{ key: 'ANN00001', parentItem: 'FILE0001', annotationText: 'Selected' }],
    }),
    now,
  );
  add.run(
    'PAPER002',
    JSON.stringify({ itemType: 'book', title: 'Ada', tags: [{ tag: 'reading', type: 1 }] }),
    now,
  );
  add.run('PAPER003', JSON.stringify({ itemType: 'book', title: 'Deleted', deleted: 1 }), now);
  db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(
    'FILE0001',
    'PAPER001',
    'Article.pdf',
    'application/pdf',
    'files/paper',
  );
  const get = async (path: string, headers?: Record<string, string>, method = 'GET') => {
    const res = await webRead(new Request('http://nas.local/zapi' + path, { headers, method }), db, root);
    assert.ok(res);
    return res;
  };
  const rows = async (path: string) => await (await get('/users/1' + path)).json();

  const top = await get('/users/1/items/top?sort=title&direction=asc&limit=1');
  assert.equal(top.headers.get('Total-Results'), '2');
  assert.equal((await top.json())[0].key, 'PAPER002');
  const [paper] = await rows('/items/top?sort=title&direction=asc&start=1');
  assert.equal(paper.key, 'PAPER001');
  assert.equal(paper.meta.creatorSummary, 'Long');
  assert.equal(paper.meta.parsedDate, '2024');
  assert.equal(paper.meta.numChildren, 2);
  assert.deepEqual(paper.data.collections, ['COLLECT2']);
  assert.deepEqual(paper.links.attachment, {
    href: '/zapi/users/1/items/FILE0001',
    type: 'application/json',
    attachmentType: 'application/pdf',
    attachmentSize: 9,
  });
  assert.equal((await rows('/collections/COLLECT1/collections'))[0].data.parentCollection, 'COLLECT1');
  assert.equal((await rows('/collections/COLLECT2/items/top?q=long&tag=methods'))[0].key, 'PAPER001');
  assert.deepEqual((await rows('/items/top/tags')).map((x: { tag: string }) => x.tag), [
    'methods',
    'reading',
  ]);
  assert.deepEqual(await rows('/items/top/tags?itemQ=zebra'), [{
    tag: 'methods',
    meta: { type: 0, numItems: 1 },
  }]);
  assert.deepEqual((await rows('/items/trash')).map((x: { key: string }) => x.key), ['PAPER003']);
  assert.deepEqual((await rows('/items/PAPER001/children')).map((x: { key: string }) => x.key).sort(), [
    'FILE0001',
    'NOTE0001',
  ]);
  assert.equal((await rows('/items/FILE0001/children'))[0].data.annotationText, 'Selected');
  const pdf = await rows('/items/FILE0001');
  assert.equal(pdf.data.linkMode, 'imported_file');
  assert.equal(pdf.links.enclosure.length, 9);
  renameSync(join(root, 'files', 'paper'), join(root, 'files', 'backing'));
  symlinkSync('backing', join(root, 'files', 'paper'));
  const unavailable = await (await get('/users/1/items/FILE0001')).json();
  assert.equal(unavailable.links.enclosure.length, undefined);
  unlinkSync(join(root, 'files', 'paper'));
  renameSync(join(root, 'files', 'backing'), join(root, 'files', 'paper'));

  assert.equal(await (await get('/users/1/items/FILE0001/file/view/url')).text(), '/files/FILE0001');
  assert.equal((await get('/users/1/items/FILE0001/file/view')).headers.get('Location'), '/files/FILE0001');
  assert.equal((await get('/users/1/settings/tagColors')).status, 404);
  assert.deepEqual(await rows('/groups'), []);
  assert.equal((await (await get('/items/new?itemType=book')).json()).creators[0].creatorType, 'author');
  assert.equal((await get('/users/1/items/top', { 'If-None-Match': top.headers.get('ETag')! })).status, 304);
  assert.equal(await (await get('/users/1/items/top', {}, 'HEAD')).text(), '');
  db.prepare("UPDATE items SET data=json_set(data,'$.title','New title') WHERE id=?").run('PAPER001');
  assert.equal(webEntity(db, 'items', 'PAPER001')?.data.title, 'New title');
  assert.equal((await rows('/items?since=' + top.headers.get('Last-Modified-Version')))[0].key, 'PAPER001');
  const next = await get('/users/1/items/top', {
    'If-Modified-Since-Version': top.headers.get('Last-Modified-Version')!,
  });
  assert.equal(next.status, 200);
});

test('an importer commit between version lookup and row loading cannot mix revisions in one response', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'web-read-snapshot-'));
  const db = openLibrary(dir), writer = openLibrary(dir);
  t.after(() => { writer.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  ensureWebVersions(db);
  db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?)').run('BOOKA234', '{"itemType":"book","title":"Before"}', '2025-01-01');
  const before = webVersion(db);
  const prepare = db.prepare.bind(db);
  let committed = false;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (!committed && sql === 'SELECT id,data,updated FROM items') {
      writer.exec(`UPDATE items SET data=json_set(data,'$.title','After') WHERE id='BOOKA234'`);
      committed = true;
    }
    return prepare(sql);
  });
  const read = async () => {
    const res = await webRead(new Request('http://local/users/1/items/top'), db, dir);
    return { version: Number(res!.headers.get('Last-Modified-Version')), title: (await res!.json())[0].data.title };
  };
  assert.deepEqual(await read(), { version: before, title: 'Before' });
  assert.ok(committed);
  assert.deepEqual(await read(), { version: webVersion(db), title: 'After' });
});
