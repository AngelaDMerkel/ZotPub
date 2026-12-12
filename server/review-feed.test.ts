import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { changeFeed } from './changes.ts';
import { openLibrary } from './library.ts';
import { webRead } from './web-read.ts';
import { objectVersion, webVersion } from './web-versions.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'zotpub-review-list-'));
  const db = openLibrary(dir);
  t.after(() => {
    db.close();
    rmSync(dir, {recursive:true, force:true});
  });
  webVersion(db);
  const create = db.prepare("INSERT INTO items (id,data,updated) VALUES (?,?,'2026-01-01')");
  for (const [key,title,tag] of [['FIRST001','Alpha','field'],['EMPTY001','Bravo','hidden'],['OTHER001','Charlie','paper']]) {
    create.run(key, JSON.stringify({itemType:'journalArticle',title,tags:[tag]}));
  }
  return {dir, db};
}

test('the review snapshot filters items, counts, tags, keys and versions before paging', async t => {
  const {dir, db} = fixture(t);
  const version = webVersion(db);
  const base = 'http://nas/users/1/items/top';
  const query = '?searchKey=nas-metadata-review&sort=title&direction=asc';
  const ready = new Set(['FIRST001','OTHER001']);
  let calls = 0;
  const review = {ready() {
    assert.ok(db.isTransaction);
    calls++;
    return ready;
  }};
  const read = async (path: string, headers?: Record<string, string>) => {
    const previous = calls;
    const result = await webRead(new Request(base + path, {headers}), db, dir, review);
    assert.ok(result);
    assert.equal(calls, previous + 1);
    assert.equal(result.headers.get('Last-Modified-Version'), String(version));
    return result;
  };
  assert.deepEqual(await (await webRead(new Request(base + query), db, dir))!.json(), []);
  assert.equal((await webRead(new Request(base), db, dir, review))!.headers.get('Total-Results'), '3');
  assert.equal(calls, 0);
  const page = await read(query + '&start=1&limit=1');
  assert.equal(page.headers.get('Total-Results'), '2');
  assert.deepEqual((await page.json()).map(row => row.key), ['OTHER001']);
  assert.equal(await (await read(query + '&format=keys')).text(), 'FIRST001\nOTHER001');
  assert.deepEqual(await (await read(query + '&format=versions')).json(), {
    FIRST001:objectVersion(db,'items','FIRST001'), OTHER001:objectVersion(db,'items','OTHER001'),
  });
  assert.deepEqual((await (await read('/tags' + query)).json()).map(row => row.tag), ['field','paper']);
  assert.deepEqual(await (await read('/tags' + query + '&itemQ=Bravo')).json(), []);
  assert.deepEqual(await (await read(query + '&tag=hidden')).json(), []);

  const before = await read(query);
  const tag = before.headers.get('ETag')!;
  const headers = {'If-None-Match':tag, 'If-Modified-Since-Version':String(version)};
  assert.equal((await read(query, headers)).status, 304);
  ready.delete('OTHER001');
  ready.add('EMPTY001');
  const changed = await read(query, headers);
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get('ETag'), tag);
  assert.deepEqual((await changed.json()).map(row => row.key), ['FIRST001','EMPTY001']);
  ready.clear();
  assert.deepEqual(await (await read(query, {'If-Modified-Since-Version':String(version)})).json(), []);
  assert.equal(webVersion(db), version);
});

test('a scoped review event coalesces changes and reconnects without advancing Zotero versions', t => {
  const {db} = fixture(t);
  t.mock.timers.enable({apis:['setInterval']});
  const feed = changeFeed(db), version = webVersion(db);
  t.after(() => feed.close());
  const event = 'event: metadata-review\ndata: changed\n\n';
  function connect() {
    const writes: string[] = [];
    const stream = Object.assign(new EventEmitter(), {
      writeHead() {}, write(value: string) { writes.push(value); }, end() {},
    });
    feed.add(stream as unknown as ServerResponse);
    assert.equal(writes.join(''), 'retry: 1500\ndata: ' + version + '\n\n' + event);
    writes.length = 0;
    return {writes, disconnect: () => stream.emit('close')};
  }
  const first = connect(), second = connect();
  feed.reviewChanged();
  feed.reviewChanged();
  t.mock.timers.tick(999);
  assert.deepEqual(first.writes, []);
  second.disconnect();
  const reconnected = connect();
  t.mock.timers.tick(1);
  assert.deepEqual(first.writes, [event]);
  assert.deepEqual(second.writes, []);
  assert.deepEqual(reconnected.writes, []);
  assert.equal(webVersion(db), version);
  db.exec("UPDATE items SET updated='2026-01-02' WHERE id='FIRST001'");
  feed.reviewChanged();
  t.mock.timers.tick(1000);
  assert.deepEqual(reconnected.writes, ['data: ' + webVersion(db) + '\n\n', event]);
});
