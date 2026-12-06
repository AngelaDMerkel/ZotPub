import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openLibrary } from './library.ts';
import { webRead } from './web-read.ts';
import { ensureWebVersions } from './web-versions.ts';

test('citation IDs follow the catalog through restart and use the paired library and mapped keys', async t => {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-citation-id-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  let db = openLibrary(root);
  t.after(() => db.close());
  ensureWebVersions(db);
  const local = 'legacy-item', child = 'NATT2222', cloud = 'REFERR22';
  const own = 'http://zotero.org/users/1/items/' + local;
  const foreign = 'http://www.zotero.org/users/1/items/' + local;
  const insert = db.prepare("INSERT INTO items(id,data,updated) VALUES(?,?,'2025-01-01')");
  insert.run(local, JSON.stringify({itemType:'book', title:'Parent', relations:{'dc:relation':[foreign]}}));
  insert.run(child, JSON.stringify({itemType:'note',parentItem:local,note:'Child',relations:{'dc:relation':[own]}}));
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) =>
    new Response(String(init.body), {headers:{'Content-Type':'application/json'}}));
  const exported = async (key: string) => {
    const response = await webRead(new Request('http://nas/users/1/items?format=csljson&itemKey='+key), db, root);
    assert.equal(response!.status,200);
    return (await response!.json())[0];
  };
  const standalone = (await exported(local)).uri;
  assert.match(standalone, /^http:\/\/zotero\.org\/users\/local\/[A-Z2-9]{8}\/items\/legacy-item$/);
  assert.deepEqual((await exported(child)).relations['dc:relation'], [standalone]);
  db.close();
  db = openLibrary(root);
  assert.equal((await exported(local)).uri, standalone);
  db.exec("CREATE TABLE zotero_sync_state(id INTEGER PRIMARY KEY,account INTEGER,approved INTEGER);" +
    "INSERT INTO zotero_sync_state VALUES(1,42,0);" +
    "CREATE TABLE zotero_desktop_keys(kind TEXT,source TEXT,desktop TEXT,PRIMARY KEY(kind,source),UNIQUE(kind,desktop));" +
    "CREATE TABLE zotero_sync_bindings(kind TEXT,local TEXT,remote TEXT,PRIMARY KEY(kind,local),UNIQUE(kind,remote));");
  db.prepare("INSERT INTO zotero_desktop_keys VALUES('items',?,?)").run(local,'RESERV22');
  db.prepare("INSERT INTO zotero_desktop_keys VALUES('items',?,?)").run(child,cloud);
  db.prepare("INSERT INTO zotero_sync_bindings VALUES('items',?,?)").run(local,cloud);
  assert.equal((await exported(local)).uri, standalone);
  const request = 'http://nas/users/1/items?format=csljson&itemKey='+local;
  const before = await webRead(new Request(request),db,root);
  const validators = {'If-None-Match':before!.headers.get('etag')!, 'If-Modified-Since-Version':before!.headers.get('last-modified-version')!};
  db.exec('UPDATE zotero_sync_state SET approved=1');
  const after = await webRead(new Request(request,{headers:validators}),db,root);
  assert.equal(after!.status,200);
  assert.equal((await webRead(new Request(request,{headers:{'If-None-Match':after!.headers.get('etag')!}}),db,root))!.status,304);
  const parent = await exported(local), note = await exported(child);
  assert.equal(parent.uri, 'http://zotero.org/users/42/items/' + cloud);
  assert.equal(parent.key,cloud);
  assert.deepEqual(parent.relations['dc:relation'],[foreign.replace('www.','')]);
  assert.equal(note.parentItem, cloud);
  assert.deepEqual(note.relations['dc:relation'], [parent.uri]);
  assert.equal(note.uri, standalone.replace(local,child)); // displaced reservation belongs to the parent
  db.prepare("UPDATE zotero_desktop_keys SET desktop=? WHERE source=?").run('CHILDD22',child);
  assert.equal((await exported(child)).uri, 'http://zotero.org/users/42/items/CHILDD22');
});

test('selected exports keep group scope, full selections, and the native error/retry contract', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'zotpub-selection-'));
  const db = openLibrary(dir);
  t.after(() => { db.close(); rmSync(dir, {recursive: true, force: true}); });
  db.exec("CREATE TABLE zotpub_library_scope(groupID INTEGER PRIMARY KEY, name TEXT); INSERT INTO zotpub_library_scope VALUES(72,'Field team')");
  ensureWebVersions(db);
  const put = db.prepare("INSERT INTO items(id,data,updated) VALUES(?,?,'2025-01-01')");
  const keys = Array.from({length: 100}, (_, i) => 'PAPER2' + String.fromCharCode(65 + Math.floor(i / 10), 65 + i % 10));
  for (const key of keys) put.run(key, JSON.stringify({itemType: 'book', title: key}));
  put.run('OMITTED2', JSON.stringify({itemType: 'book', title: 'Other record'}));
  put.run('TRASHED2', JSON.stringify({itemType: 'book', title: 'Trashed record', deleted: 1}));
  const read = (query: string, method = 'GET', headers?: HeadersInit) =>
    webRead(new Request('http://nas/groups/72/items?' + query, {method, headers}), db, dir);
  let payload: Record<string, any>[] = [], upstreamStatus = 200;
  const translator = t.mock.method(globalThis, 'fetch', async (input: URL | string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.pathname + url.search, '/export?format=bibtex');
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).has('authorization'), false);
    assert.equal(db.isTransaction, false);
    payload = JSON.parse(String(init.body));
    return new Response('translated bytes', {status: upstreamStatus, headers: {'Content-Type': 'application/x-bibtex'}});
  });
  const full = 'format=bibtex&itemKey=' + keys.join(',');
  const result = (await read(full))!;
  assert.equal(result.status, 200);
  assert.equal(await result.text(), 'translated bytes');
  assert.equal(result.headers.get('content-type'), 'application/x-bibtex');
  assert.equal(result.headers.get('total-results'), '100');
  assert.equal(result.headers.get('content-disposition'), 'attachment');
  assert.deepEqual(payload.map(item => item.key).sort(), keys);
  assert.ok(payload.every(item => item.uri === 'http://zotero.org/groups/72/items/' + item.key));
  const version = result.headers.get('last-modified-version')!;
  assert.equal((await read(full, 'GET', {'If-Modified-Since-Version': version}))!.status, 304);
  assert.equal((await read('format=bibtex'))!.status, 400);
  assert.equal((await read(full + ',OMITTED2'))!.status, 400);
  assert.equal((await read('format=bibtex&itemKey=UNKNOWN2,BOOK0000'))!.status, 409);
  assert.equal((await read('format=bibtex&itemKey=TRASHED2'))!.status, 409);
  assert.equal(await webRead(new Request('http://nas/users/1/items?' + full), db, dir), undefined);
  assert.equal(translator.mock.callCount(), 1);
  const page = (await read(full + '&limit=1&start=1'))!;
  assert.equal(page.status,200);
  assert.equal(page.headers.get('Total-Results'),'100');
  assert.equal(payload.length,1);
  for (const query of ['&start=100','&start=101','&limit=0']) {
    for (const method of ['GET','HEAD']) {
      const empty = (await read(full + query,method))!;
      assert.equal(empty.status,200);
      assert.equal(empty.headers.get('Total-Results'),'100');
      assert.equal(empty.headers.get('Content-Type'),'text/plain');
      assert.equal(await empty.text(),'');
    }
  }
  assert.equal(translator.mock.callCount(), 2);
  db.exec('CREATE TABLE zotero_sync_bindings(kind TEXT,local TEXT,remote TEXT,PRIMARY KEY(kind,local),UNIQUE(kind,remote))');
  db.prepare("INSERT INTO zotero_sync_bindings VALUES('items',?,?)").run(keys[0], 'GROUPR22');
  assert.equal((await read(full))!.status,200);
  assert.ok(payload.some(item => item.uri === 'http://zotero.org/groups/72/items/GROUPR22'));
  const trashed = (await read('format=bibtex&itemKey=TRASHED2&includeTrashed=1', 'HEAD'))!;
  assert.equal(trashed.status, 200);
  assert.equal(await trashed.text(), '');
  assert.deepEqual(payload.map(item => item.key), ['TRASHED2']);
  for (const [status, expected] of [[413, 413], [500, 502], [200, 200]]) {
    upstreamStatus = status;
    assert.equal((await read(full))!.status, expected);
  }
});
