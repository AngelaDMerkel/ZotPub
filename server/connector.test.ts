import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { connector } from './connector.ts';
import { ensureWebVersions } from './web-versions.ts';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'nas-connector-test-'));
  const db = new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE items(id TEXT PRIMARY KEY, data TEXT NOT NULL, updated TEXT NOT NULL, version INTEGER DEFAULT 1);
    CREATE TABLE collections(id TEXT PRIMARY KEY, name TEXT NOT NULL, parent_id TEXT);
    CREATE TABLE memberships(item_id TEXT REFERENCES items(id),collection_id TEXT REFERENCES collections(id),PRIMARY KEY(item_id,collection_id));
    CREATE TABLE attachments(id TEXT PRIMARY KEY,item_id TEXT REFERENCES items(id),name TEXT,mime TEXT,path TEXT);
    INSERT INTO collections VALUES ('AAAAAAAA','Acoustics',NULL),('BBBBBBBB','Birds','AAAAAAAA'),('ZZZZZZZZ','Zoology',NULL);
  `);
  function post(action: string, data: unknown) {
    return connector(
      new Request('http://nas/connector/' + action, { method: 'POST', body: JSON.stringify(data) }),
      db,
      dir,
    );
  }
  function upload(action: string, id: string, metadata: unknown, body: string) {
    return connector(
      new Request('http://nas/connector/' + action + '?sessionID=' + id, {
        method: 'POST',
        headers: { 'X-Metadata': JSON.stringify(metadata), 'Content-Type': 'application/pdf' },
        body,
      }),
      db,
      dir,
    );
  }
  return {
    db,
    dir,
    post,
    upload,
    close() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Connector saves citations, target changes and browser-supplied bytes exactly once', async (t) => {
  const f = fixture();
  t.after(f.close);
  const { db, post, upload, dir } = f;
  const ping = await post('ping', {});
  assert.equal(ping.headers.get('x-zotero-connector-api-version'), '3');
  assert.equal((await ping.json()).prefs.downloadAssociatedFiles, true);
  const options = await (await post('getSelectedCollection', {})).json();
  assert.deepEqual(options.targets.map((x: { id: string; level: number }) => [x.id, x.level]), [
    ['L1', 0],
    ['CAAAAAAAA', 1],
    ['CBBBBBBBB', 2],
    ['CZZZZZZZZ', 1],
  ]);
  const article = {
    id: 'source1',
    itemType: 'journalArticle',
    title: 'Bird calls',
    creators: [{ lastName: 'Wren' }],
    tags: [{ tag: 'bird' }],
  };
  const save = { sessionID: 'sess-1', items: [article] };
  assert.equal((await post('saveItems', save)).status, 201);
  assert.equal((await post('saveItems', save)).status, 201);
  assert.equal((await post('saveItems', { ...save, items: [{ ...article, title: 'Changed' }] })).status, 409);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM items').get()?.n, 1);
  const changed = {
    sessionID: 'sess-1',
    target: 'CBBBBBBBB',
    tags: ['bird', 'wetlands'],
    note: 'Observation',
  };
  assert.equal((await post('updateSession', changed)).status, 200);
  assert.equal((await post('updateSession', changed)).status, 200);
  const noteKey = db.prepare("SELECT json_extract(data,'$.notes[0].key') AS key FROM items").get()?.key;
  assert.match(String(noteKey), /^[A-Z0-9]{8}$/);
  assert.equal(db.prepare('SELECT version FROM items').get()?.version, 2);
  assert.equal(db.prepare('SELECT collection_id FROM memberships').get()?.collection_id, 'BBBBBBBB');
  assert.equal((await (await post('getSelectedCollection', {})).json()).id, 'CBBBBBBBB');
  assert.equal((await post('updateSession', { ...changed, note: 'Edited observation' })).status, 200);
  assert.equal(db.prepare("SELECT json_extract(data,'$.notes[0].key') AS key FROM items").get()?.key, noteKey);
  assert.equal((await post('updateSession', { ...changed, target: 'L1', tags: [], note: '' })).status, 200);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memberships').get()?.n, 0);
  const item = JSON.parse(db.prepare('SELECT data FROM items').get()!.data as string);
  assert.deepEqual(item.tags, [{ tag: 'bird' }]);
  assert.deepEqual(item.notes, []);
  const metadata = {
    id: 'att1',
    parentItemID: 'source1',
    url: 'https://example.org/file.pdf',
    title: '=?UTF-8?Q?Caf=C3=A9_PDF?=',
  };
  const pdf = '%PDF-1.7\nTest attachment';
  assert.equal((await upload('saveAttachment', 'sess-1', metadata, pdf)).status, 201);
  assert.equal((await upload('saveAttachment', 'sess-1', metadata, pdf)).status, 201);
  assert.equal((await upload('saveAttachment', 'sess-1', metadata, 'other')).status, 409);
  assert.equal(readdirSync(join(dir, 'files')).length, 1);
  const stored = db.prepare('SELECT * FROM attachments').get()!;
  assert.equal(stored.name, 'file.pdf');
  assert.equal(
    JSON.parse(String(db.prepare('SELECT data FROM web_file_data WHERE key=?').get(stored.id)?.data)).title,
    'Café PDF',
  );
  assert.equal(readFileSync(join(dir, stored.path as string), 'utf8'), pdf);
  assert.equal((await upload('saveAttachment', 'missing', metadata, pdf)).status, 400);
  assert.equal(
    (await upload('saveAttachment', 'sess-1', { ...metadata, parentItemID: 'missing' }, pdf)).status,
    400,
  );
  assert.equal((await post('updateSession', { ...changed, target: 'Cunknown' })).status, 400);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memberships').get()?.n, 0);
});

test('webpage snapshot and standalone PDF saves use stable session keys', async (t) => {
  const f = fixture();
  t.after(f.close);
  const { db, dir, post, upload } = f;
  const page = { sessionID: 's2', title: 'Page', url: 'https://example.org/' };
  assert.equal((await post('saveSnapshot', page)).status, 201);
  const snapshot = { ...page, snapshotContent: '<!DOCTYPE html><title>Captured</title>' };
  assert.equal((await post('saveSingleFile', snapshot)).status, 201);
  assert.equal((await post('saveSingleFile', snapshot)).status, 201);
  const file = db.prepare('SELECT mime,path FROM attachments').get()!;
  assert.equal(file.mime, 'text/html');
  assert.equal(readFileSync(join(dir, file.path as string), 'utf8'), snapshot.snapshotContent);
  const meta = { url: 'https://example.org/study.pdf', title: 'Study' };
  const created = await upload('saveStandaloneAttachment', 's3', meta, '%PDF');
  assert.deepEqual(await created.json(), { canRecognize: false });
  assert.equal((await upload('saveStandaloneAttachment', 's3', meta, '%PDF')).status, 201);
  assert.equal(db.prepare('SELECT count(*) AS n FROM items').get()?.n, 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM attachments').get()?.n, 2);
  assert.equal((await post('unsupported', {})).status, 404);
  assert.equal((await post('saveItems', { sessionID: 's4', items: [{}, {}] })).status, 400);
  assert.equal(
    (await post('saveItems', {
      sessionID: 's4',
      items: [{ id: 1, itemType: 'book' }, { id: 1, itemType: 'webpage' }],
    })).status,
    400,
  );
});

test('citation import preserves translated fields, parent links, collection selection and retry receipts', async t => {
  const f = fixture();
  t.after(f.close);
  const body = 'TY  - JOUR\nTI  - Birds\nER  -\n';
  function send(text: string) {
    return connector(new Request('http://nas/connector/import?session=import-1', {
      method: 'POST', body: text,
    }), f.db, f.dir);
  }
  const translate = t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    assert.equal(url.pathname, '/import');
    assert.equal(options.body, body);
    assert.deepEqual(options.headers, { 'Content-Type': 'text/plain' });
    return Response.json([
      { key: 'TEMPKEY1', itemType: 'journalArticle', title: 'Birds', DOI: '10.1234/birds' },
      { parentItem: 'TEMPKEY1', itemType: 'note', note: '<p>Field note</p>' },
      { key: 'TEMPKEY2', itemType: 'book', title: 'Habitats' },
    ]);
  });
  const [first, concurrent] = await Promise.all([send(body), send(body)]);
  assert.equal(first.status, 201);
  const receipt = await first.json();
  assert.deepEqual(receipt.map((item: { title: string }) => item.title), ['Birds', 'Habitats']);
  assert.deepEqual(await concurrent.json(), receipt);
  const calls = translate.mock.callCount();
  assert.deepEqual(await (await send(body)).json(), receipt);
  assert.equal((await send(body + 'different')).status, 409);
  assert.equal(translate.mock.callCount(), calls);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM items').get()?.n, 3);
  assert.equal(f.db.prepare("SELECT json_extract(data,'$.parentItem') AS parent FROM items WHERE json_extract(data,'$.itemType')='note'").get()?.parent, receipt[0].id);
  assert.equal(JSON.parse(String(f.db.prepare('SELECT data FROM items WHERE id=?').get(receipt[0].id)?.data)).DOI, '10.1234/birds');
  assert.equal((await f.post('updateSession', { sessionID: 'import-1', target: 'CAAAAAAAA' })).status, 200);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM memberships').get()?.n, 2);
});

test('citation import errors leave no partial session or items', async t => {
  const f = fixture();
  t.after(f.close);
  function send() {
    return connector(new Request('http://nas/connector/import?session=retry', {
      method: 'POST', body: 'sample',
    }), f.db, f.dir);
  }
  const translate = t.mock.method(globalThis, 'fetch', async (): Promise<Response> => { throw new TypeError('offline'); });
  assert.equal((await send()).status, 503);
  translate.mock.mockImplementation(async () => new Response('No suitable translators found', { status: 500 }));
  assert.equal((await send()).status, 422);
  translate.mock.mockImplementation(async () => Response.json([
    { itemType: 'book', key: 'TEMPKEY1', title: 'First' },
    { itemType: 'note', parentItem: 'missing', note: 'Second' },
  ]));
  assert.equal((await send()).status, 422);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM items').get()?.n, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM connector_sessions').get()?.n, 0);
});

test('imports retain their initial collection and discard results after cancellation', async t => {
  const f = fixture();
  t.after(f.close);
  await f.post('saveItems', { sessionID: 'other', items: [{ id: 'source', itemType: 'book', title: 'Other' }] });
  await f.post('updateSession', { sessionID: 'other', target: 'CAAAAAAAA' });

  for (const cancel of [false, true]) {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const translate = t.mock.method(globalThis, 'fetch', async (_url: URL, options: RequestInit) => {
      started.resolve();
      await finish.promise;
      assert.equal(options.signal?.aborted, cancel);
      return Response.json([{ itemType: 'book', key: 'TEMP', title: 'Imported' }]);
    });
    const pending = connector(new Request('http://nas/connector/import?session=' + cancel, {
      method: 'POST', body: 'sample', signal: controller.signal,
    }), f.db, f.dir);
    await started.promise;
    await f.post('updateSession', { sessionID: 'other', target: 'CBBBBBBBB' });
    if (cancel) controller.abort();
    finish.resolve();
    const response = await pending;
    translate.mock.restore();
    if (cancel) {
      assert.equal(response.ok, false);
      assert.equal(f.db.prepare("SELECT 1 FROM connector_sessions WHERE id='true'").get(), undefined);
    } else {
      assert.equal(response.status, 201);
      const [saved] = await response.json();
      assert.equal(f.db.prepare('SELECT collection_id FROM memberships WHERE item_id=?').get(saved.id)?.collection_id, 'AAAAAAAA');
    }
  }
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM items WHERE json_extract(data,'$.title')='Imported'").get()?.n, 1);
});

test('upstream translation server imports bibliography files through the connector protocol', {
  skip: !process.env.TRANSLATION_SERVER_URL && 'Set TRANSLATION_SERVER_URL to run against Zotero translation-server',
}, async t => {
  const f = fixture();
  t.after(f.close);
  for (const [mime, text, title] of [
    ['application/x-research-info-systems', 'TY  - JOUR\nTI  - RIS example\nAU  - Lee, Dana\nL1  - https://example.org/article.pdf\nER  -\n', 'RIS example'],
    ['text/x-bibtex', '@article{example, title={BibTeX example}, author={Lee, Dana}, year={2025}}', 'BibTeX example'],
    ['application/x-endnote-refer', '%0 Journal Article\n%T Refer example\n%A Lee, Dana\n', 'Refer example'],
  ]) {
    const response = await connector(new Request('http://nas/connector/import?session=' + encodeURIComponent(title), {
      method: 'POST', headers: { 'Content-Type': mime }, body: text,
    }), f.db, f.dir);
    assert.equal(response.status, 201);
    const [receipt] = await response.json();
    assert.equal(receipt.title, title);
    const saved = JSON.parse(String(f.db.prepare('SELECT data FROM items WHERE id=?').get(receipt.id)?.data));
    assert.equal(saved.creators[0].lastName, 'Lee');
    if (mime === 'application/x-research-info-systems') {
      const child = f.db.prepare("SELECT data FROM items WHERE json_extract(data,'$.parentItem')=?").get(receipt.id);
      const link = JSON.parse(String(child?.data));
      assert.equal(link.itemType, 'attachment');
      assert.equal(link.linkMode, 'linked_url');
      assert.equal(link.url, 'https://example.org/article.pdf');
    }
  }
});

test('the Connector drops trashed destinations, including nested collections and in-flight imports', async t => {
  const f = fixture();
  t.after(f.close);
  ensureWebVersions(f.db);
  await f.post('saveItems', { sessionID: 'one', items: [{ id: '1', itemType: 'book', title: 'First' }] });
  await f.post('updateSession', { sessionID: 'one', target: 'CBBBBBBBB' });
  const translate = t.mock.method(globalThis, 'fetch', async () => {
    f.db.exec(`INSERT INTO web_collection_data VALUES('AAAAAAAA','{"deleted":1}')`);
    return Response.json([{ key: 'BOOK', itemType: 'book', title: 'Deferred' }]);
  });
  const response = await connector(new Request('http://local/connector/import?session=deferred', {
    method: 'POST', body: 'sample',
  }), f.db, f.dir);
  translate.mock.restore();
  assert.equal(response.status, 409);
  assert.equal(f.db.prepare("SELECT 1 FROM connector_sessions WHERE id='deferred'").get(), undefined);
  const selected = await (await f.post('getSelectedCollection', {})).json();
  assert.equal(selected.id, null);
  assert.deepEqual(selected.targets.map((v: { id: string }) => v.id), ['L1', 'CZZZZZZZZ']);
  assert.equal((await f.post('updateSession', { sessionID: 'one', target: 'CBBBBBBBB' })).status, 400);
  await f.post('saveItems', { sessionID: 'two', items: [{ id: '2', itemType: 'book', title: 'Second' }] });
  assert.equal(f.db.prepare("SELECT target FROM connector_sessions WHERE id='two'").get()?.target, 'L1');
  f.db.exec("DELETE FROM web_collection_data WHERE key='AAAAAAAA'");
  assert.equal((await (await f.post('getSelectedCollection', {})).json()).id, 'CBBBBBBBB');
});
