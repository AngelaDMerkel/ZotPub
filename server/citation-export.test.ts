import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openLibrary } from './library.ts';
import { webRead } from './web-read.ts';
import { ensureWebVersions } from './web-versions.ts';

test('selected exports keep group scope, full selections, and the native error/retry contract', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'zotpub-selection-'));
  const db = openLibrary(dir);
  t.after(() => { db.close(); rmSync(dir, {recursive: true, force: true}); });
  db.exec("CREATE TABLE zotpub_library_scope(groupID INTEGER PRIMARY KEY, name TEXT); INSERT INTO zotpub_library_scope VALUES(72,'Field team')");
  ensureWebVersions(db);
  const put = db.prepare("INSERT INTO items(id,data,updated) VALUES(?,?,'2025-01-01')");
  const keys = Array.from({length: 100}, (_, i) => 'BOOK' + String(i).padStart(4, '0'));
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
  const trashed = (await read('format=bibtex&itemKey=TRASHED2&includeTrashed=1', 'HEAD'))!;
  assert.equal(trashed.status, 200);
  assert.equal(await trashed.text(), '');
  assert.deepEqual(payload.map(item => item.key), ['TRASHED2']);
  for (const [status, expected] of [[413, 413], [500, 502], [200, 200]]) {
    upstreamStatus = status;
    assert.equal((await read(full))!.status, expected);
  }
});
