import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLibrary } from './library.ts';
import { spawnSync } from 'node:child_process';
import { connector, initializeConnector, recoverConnectorCaptures } from './connector.ts';
import { webEntity } from './web-read.ts';
import { project } from './zotero-data.ts';
import { citationPDF, needsParser } from './test-support/citation-pdf.ts';
import { findOpenAccessPDF } from './public-pdf.ts';
import { ensureWebVersions } from './web-versions.ts';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'nas-connector-test-'));
  const db = openLibrary(dir);
  db.exec(`
    INSERT INTO collections VALUES ('AAAAAAAA','Acoustics',NULL),('BBBBBBBB','Birds','AAAAAAAA'),('ZZZZZZZZ','Zoology',NULL);
  `);
  function post(action: string, data: unknown) {
    return connector(
      new Request('http://nas/connector/' + action, { method: 'POST', body: JSON.stringify(data) }),
      db,
      dir,
    );
  }
  function upload(action: string, id: string, metadata: unknown, body: string, mime = 'application/pdf') {
    return connector(
      new Request('http://nas/connector/' + action + '?sessionID=' + id, {
        method: 'POST',
        headers: { 'X-Metadata': JSON.stringify(metadata), 'Content-Type': mime },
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
  const parent = String(db.prepare("SELECT item_id FROM connector_items WHERE source='source1'").get()?.item_id);
  const noteKey = String(db.prepare('SELECT note_key FROM connector_promoted_notes').get()?.note_key);
  assert.match(String(noteKey), /^[A-Z0-9]{8}$/);
  assert.equal(db.prepare('SELECT version FROM items WHERE id=?').get(parent)?.version, 2);
  assert.equal(db.prepare('SELECT collection_id FROM memberships').get()?.collection_id, 'BBBBBBBB');
  assert.equal((await (await post('getSelectedCollection', {})).json()).id, 'CBBBBBBBB');
  assert.equal((await post('updateSession', { ...changed, note: 'Edited observation' })).status, 200);
  assert.equal(db.prepare('SELECT note_key FROM connector_promoted_notes').get()?.note_key, noteKey);
  assert.equal(webEntity(db, 'items', noteKey)?.data.note, 'Edited observation');
  assert.equal((await post('updateSession', { ...changed, target: 'L1', tags: [], note: '' })).status, 200);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memberships').get()?.n, 0);
  const item = JSON.parse(db.prepare('SELECT data FROM items WHERE id=?').get(parent)!.data as string);
  assert.deepEqual(item.tags, [{ tag: 'bird' }]);
  assert.equal('notes' in item, false);
  assert.equal(webEntity(db, 'items', noteKey)?.data.deleted, 1);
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
  assert.equal(webEntity(db, 'items', String(stored.id))?.data.md5, createHash('md5').update(pdf).digest('hex'));
  assert.equal((await upload('saveAttachment', 'missing', metadata, pdf)).status, 400);
  assert.equal(
    (await upload('saveAttachment', 'sess-1', { ...metadata, parentItemID: 'missing' }, pdf)).status,
    400,
  );
  assert.equal((await post('updateSession', { ...changed, target: 'Cunknown' })).status, 400);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memberships').get()?.n, 0);
});

test('browser capture stores translator notes and link-only attachments as independent children', async t => {
  const { db, post, upload, dir, close } = fixture();
  t.after(close);
  const link = { id: 'link', parentItem: 'ref', title: 'Supplement', snapshot: false, mimeType: 'application/pdf', url: 'https://example.org/supplement' };
  const save = { sessionID: 'capture', items: [{
    id: 'ref', itemType: 'book', title: 'Reference',
    notes: ['Plain note', { note: '<p>Tagged note</p>', tags: [{ tag: 'research', type: 1 }] }],
    attachments: [link, { id: 'file', title: 'File', url: 'https://example.org/file.pdf' }],
  }] };
  assert.equal((await post('saveItems', save)).status, 201);
  const owner = String(db.prepare('SELECT item_id FROM connector_items').get()?.item_id);
  const childKeys = () => db.prepare("SELECT id FROM items WHERE data->>'$.parentItem'=? ORDER BY rowid").all(owner)
    .map(row => String(row.id));
  const keys = childKeys();
  assert.equal(keys.length, 3);
  assert.equal((await post('saveItems', save)).status, 201);
  assert.deepEqual(childKeys(), keys);
  assert.equal(webEntity(db, 'items', keys[0])?.data.note, 'Plain note');
  const tagged = webEntity(db, 'items', keys[1])?.data;
  assert.equal(tagged?.note, '<p>Tagged note</p>');
  assert.deepEqual(tagged?.tags, [{ tag: 'research', type: 1 }]);
  const attachment = webEntity(db, 'items', keys[2]);
  assert.deepEqual(
    [attachment?.data.linkMode, attachment?.data.title, attachment?.data.contentType, attachment?.data.url],
    ['linked_url', 'Supplement', 'application/pdf', link.url],
  );
  assert.equal(attachment?.links.enclosure, undefined);
  assert.equal(Object.hasOwn(JSON.parse(String(db.prepare('SELECT data FROM items WHERE id=?').get(owner)?.data)), 'attachments'), false);
  const binary = { ...link, parentItemID: 'ref' };
  assert.equal((await upload('saveAttachment', 'capture', binary, '%PDF-1.7')).status, 201);
  assert.equal((await upload('saveAttachment', 'capture', binary, '%PDF-1.7')).status, 201);
  assert.equal(db.prepare('SELECT count(*) AS n FROM attachments').get()?.n, 0);
  const real = { ...binary, id: 'file', url: save.items[0].attachments[1].url };
  assert.equal((await upload('saveAttachment', 'capture', real, '%PDF-1.7')).status, 201);
  const stored = db.prepare('SELECT * FROM attachments').get()!;
  assert.equal(stored.item_id, owner);
  assert.equal(readFileSync(join(dir, String(stored.path)), 'utf8'), '%PDF-1.7');
  assert.equal((await post('updateSession', { sessionID: 'capture', target: 'CAAAAAAAA' })).status, 200);
  assert.deepEqual(db.prepare('SELECT item_id FROM memberships').all().map(row => row.item_id), [owner]);
});

test('the EPUB download basename is preserved separately from the translator title', async t => {
  const { db, post, upload, dir, close } = fixture();
  t.after(close);
  await post('saveItems', { sessionID: 'ebook', items: [{ id: 'ref', itemType: 'book', title: 'Book' }] });
  const metadata = { id: 'supplement', parentItemID: 'ref', url: 'https://example.org/Supplement%20B.EPUB?download', title: 'Full Text' };
  assert.equal((await upload('saveAttachment', 'ebook', metadata, 'EPUB bytes', 'application/epub+zip')).status, 201);
  const stored = db.prepare('SELECT * FROM attachments').get()!;
  assert.equal(stored.name, 'Supplement B.EPUB');
  assert.equal(webEntity(db, 'items', String(stored.id))?.data.title, 'Full Text');
  assert.equal(readFileSync(join(dir, String(stored.path)), 'utf8'), 'EPUB bytes');
});

test('capture retains filenames, media types and primary hashes across attachment retries', async t => {
  const { db, post, upload, dir, close } = fixture();
  t.after(close);
  await post('saveItems', { sessionID: 'supp', items: [{ id: 'ref', itemType: 'book', title: 'Book' }] });
  const cases = [
    ['Tables.DOCX', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['Slides.PpTx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['Figure.PNG', 'image/png'], ['Audio.MP3', 'audio/mpeg'],
    ['Data.unknown-format', 'application/x-research'], ['README', 'application/octet-stream'],
    ['Résumé.DOCX', 'application/octet-stream', '=?UTF-8?Q?R=C3=A9sum=C3=A9.DOCX?='],
    ['Protocol.HTM', 'text/html'], ['Supplement.docx', 'application/octet-stream', '../unsafe'],
  ];
  for (const [name, mime, filename] of cases) {
    const url = filename?.startsWith('=?') ? 'https://example.org/download.php?id=1' :
      'https://example.org/' + encodeURIComponent(name) + '?download';
    const meta = { id: name, parentItemID: 'ref', url, title: 'Appendix', filename };
    const bytes = 'Contents of ' + name;
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await upload('saveAttachment', 'supp', meta, bytes, mime)).status, 201);
    }
    const stored = db.prepare('SELECT * FROM attachments WHERE name=?').get(name);
    assert.ok(stored, name);
    const item = webEntity(db, 'items', String(stored.id))!.data;
    assert.deepEqual([item.filename, item.title, item.contentType, item.md5],
      [name, 'Appendix', mime, createHash('md5').update(bytes).digest('hex')]);
    const synced = project('items', item);
    assert.deepEqual([synced.linkMode, synced.url, synced.parentItem], ['imported_url', url, stored.item_id]);
    assert.equal(readFileSync(join(dir, String(stored.path)), 'utf8'), bytes);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM attachments').get()?.n, cases.length);
});

test('startup repairs older capture children while retaining reserved keys and prior session fingerprints', async t => {
  const { db, post, upload, close } = fixture();
  t.after(close);
  const old = { itemType: 'book', title: 'Older capture', notes: [
    'Unkeyed translator note', { key: 'STABLE01', note: 'Existing note' }, { key: 'POPUP001', note: 'Old popup draft' },
  ], attachments: [
    { id: 'link', parentItem: 'ref', snapshot: false, url: 'https://example.org/related' },
    { id: 'invalid', snapshot: false }, { id: 'snap', snapshot: true, url: 'https://example.org/snapshot' },
  ] };
  const fingerprint = createHash('sha256').update(JSON.stringify(['items', [{ source: 'ref', item: old }]])).digest('hex');
  db.exec(`
    CREATE TABLE connector_sessions (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, target TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]', note TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL DEFAULT (unixepoch()));
    CREATE TABLE connector_items (
      session_id TEXT NOT NULL REFERENCES connector_sessions(id) ON DELETE CASCADE, source TEXT NOT NULL,
      item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, added_tags TEXT NOT NULL DEFAULT '[]',
      added_note TEXT NOT NULL DEFAULT '', PRIMARY KEY(session_id,source));
    CREATE TABLE zotero_desktop_keys (kind TEXT,source TEXT,desktop TEXT NOT NULL,PRIMARY KEY(kind,source),UNIQUE(kind,desktop));
    INSERT INTO zotero_desktop_keys VALUES('items','OLDPAPER/note/0','RESERVED');
  `);
  db.prepare("INSERT INTO items VALUES('OLDPAPER',?,'2026-01-01T00:00:00.000Z',1)").run(JSON.stringify(old));
  db.prepare("INSERT INTO connector_sessions(id,fingerprint,target,note) VALUES('old',?,'L1','Old popup draft')").run(fingerprint);
  db.exec("INSERT INTO connector_items(session_id,source,item_id,added_note) VALUES('old','ref','OLDPAPER','Old popup draft')");
  initializeConnector(db);
  const reservation = db.prepare("SELECT source FROM zotero_desktop_keys WHERE desktop='RESERVED'").get();
  const adopted = String(reservation?.source);
  assert.match(adopted, /^[A-Z0-9]{8}$/);
  assert.equal(webEntity(db, 'items', adopted)?.data.note, 'Unkeyed translator note');
  assert.equal(webEntity(db, 'items', 'STABLE01')?.data.note, 'Existing note');
  const raw = JSON.parse(String(db.prepare("SELECT data FROM items WHERE id='OLDPAPER'").get()?.data));
  assert.deepEqual(raw.attachments.map((attachment: { id: string }) => attachment.id), ['invalid', 'snap']);
  const linked = db.prepare("SELECT id FROM items WHERE data->>'$.linkMode'='linked_url'").get();
  assert.equal(webEntity(db, 'items', String(linked?.id))?.data.parentItem, 'OLDPAPER');
  assert.equal((await post('saveItems', { sessionID: 'old', items: [{ id: 'ref', ...old }] })).status, 201);
  assert.equal((await upload('saveAttachment', 'old', { id: 'link', parentItemID: 'ref' }, '%PDF')).status, 201);
  assert.equal(db.prepare('SELECT count(*) AS n FROM attachments').get()?.n, 0);
  assert.equal((await post('updateSession', { sessionID: 'old', target: 'L1', note: 'Changed old draft' })).status, 200);
  assert.ok(db.prepare("SELECT 1 FROM items WHERE id='POPUP001'").get());
  assert.equal(webEntity(db, 'items', 'POPUP001')?.data.note, 'Changed old draft');
  assert.equal(webEntity(db, 'items', 'STABLE01')?.data.note, 'Existing note');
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
  const file = db.prepare('SELECT id,item_id,name,mime,path FROM attachments').get()!;
  assert.equal(file.name, 'Page.html');
  assert.equal(file.mime, 'text/html');
  const child = webEntity(db, 'items', String(file.id))!.data;
  assert.deepEqual([child.linkMode, child.url, child.parentItem], ['imported_url', page.url, file.item_id]);
  assert.equal(readFileSync(join(dir, file.path as string), 'utf8'), snapshot.snapshotContent);
  const meta = { url: 'https://example.org/study.pdf', title: 'Study' };
  const created = await upload('saveStandaloneAttachment', 's3', meta, '%PDF');
  assert.deepEqual(await created.json(), { canRecognize: false });
  assert.equal((await upload('saveStandaloneAttachment', 's3', meta, '%PDF')).status, 201);
  const standalone = db.prepare('SELECT id FROM attachments WHERE id=item_id').get()!;
  const saved = webEntity(db, 'items', String(standalone.id))!.data;
  assert.deepEqual([saved.linkMode, saved.url, saved.parentItem], ['imported_url', meta.url, undefined]);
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
      { key: 'TEMPKEY1', itemType: 'journalArticle', title: 'Birds', DOI: '10.1234/birds', notes: ['Inline note'] },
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
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM items').get()?.n, 4);
  assert.deepEqual(f.db.prepare("SELECT data->>'$.note' AS note FROM items WHERE data->>'$.parentItem'=? ORDER BY rowid")
    .all(receipt[0].id).map(row => row.note), ['Inline note', '<p>Field note</p>']);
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

test('a stopped Connector publisher retires only its abandoned payload before replay', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'zotpub-capture-crash-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const meta = {sessionID:'crash-test',url:'https://example.org/report.pdf',title:'Report'};
  const request = {method:'POST',body:'%PDF fixture',headers:{'Content-Type':'application/pdf','X-Metadata':JSON.stringify(meta)}};
  const endpoint = 'http://nas/connector/saveStandaloneAttachment';
  const child = spawnSync(process.execPath, ['--input-type=module','-e', `
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    const link = fs.linkSync;
    fs.linkSync = (...args) => { link(...args); process.kill(process.pid, 'SIGKILL'); };
    syncBuiltinESMExports();
    const {openLibrary} = await import(${JSON.stringify(new URL('./library.ts', import.meta.url).href)});
    const {connector} = await import(${JSON.stringify(new URL('./connector.ts', import.meta.url).href)});
    await connector(new Request(${JSON.stringify(endpoint)}, ${JSON.stringify(request)}), openLibrary(process.argv[1]), process.argv[1]);
  `, dir]);
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  const db = openLibrary(dir);
  t.after(() => db.close());
  assert.equal(readdirSync(join(dir,'files')).length, 1);
  recoverConnectorCaptures(db, dir);
  assert.equal(readdirSync(join(dir,'files')).length, 0);
  for (let i=0; i<2; i++) assert.equal((await connector(new Request(endpoint,request), db,dir)).status,201);
  assert.equal(db.prepare('SELECT count(*) n FROM attachments').get()!.n,1);
  assert.equal(readdirSync(join(dir,'files')).length,1);
  assert.deepEqual(readdirSync(join(dir,'.connector-staging')),[]);
});

test('a Connector session files the new parent while preserving captured tags, bytes and independent filing', async t => {
  const f = fixture(); t.after(f.close);
  const {createParentCitation,previewParentCitation} = await import('./parent-citation.ts');
  const {webWrite} = await import('./web-write.ts');
  const {db,dir} = f;
  const meta = {url:'https://example.org/paper.pdf',title:'A coastal report'};
  const sessionID = 'parented';
  const capture = () => f.upload('saveStandaloneAttachment',sessionID,meta,'document bytes','application/octet-stream');
  assert.equal((await capture()).status,201);
  const {id,path} = db.prepare('SELECT id,path FROM attachments').get()!;
  const move = (target:string) => f.post('updateSession',{sessionID,target,tags:['coastal']});
  assert.equal((await move('CAAAAAAAA')).status,200);
  const other = await webWrite(new Request('http://lib/users/1/items',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify([{key:'SIBLING1',itemType:'attachment',title:meta.title,linkMode:'linked_file',collections:['AAAAAAAA']}])}),db,dir);
  assert.deepEqual((await other!.json()).failed,{});
  const lib = {db,dataDir:dir} as import('./library-runtime.ts').LibraryRuntime;
  const review = await previewParentCitation(lib,[String(id),'SIBLING1'],new AbortController().signal);
  const parent = createParentCitation(lib,{token:review.token,work:review.works[0].id,itemType:'report',choices:{}});
  assert.equal((await move('CBBBBBBBB')).status,200);
  assert.deepEqual(webEntity(db,'items',parent.key)!.data.collections.sort(),['AAAAAAAA','BBBBBBBB']);
  assert.equal((await move('L1')).status,200);
  assert.deepEqual(webEntity(db,'items',parent.key)!.data.collections,['AAAAAAAA']);
  assert.deepEqual(webEntity(db,'items',String(id))!.data.collections,[]);
  assert.deepEqual(webEntity(db,'items',String(id))!.data.tags.map((tag:{tag:string})=>tag.tag),['coastal']);
  assert.equal((await capture()).status,201);
  assert.equal(db.prepare('SELECT count(*) AS n FROM attachments').get()!.n,1);
  assert.equal(webEntity(db,'items',String(id))!.data.parentItem,parent.key);
  assert.equal(readFileSync(join(dir,String(path)),'utf8'),'document bytes');
  assert.equal((await move('CBBBBBBBB')).status,200);
  const moved = await webWrite(new Request('http://lib/users/1/items',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify([{key:'NEWPAPER',itemType:'report',title:'Another reference',collections:['BBBBBBBB']},
      {key:id,version:webEntity(db,'items',String(id))!.version,parentItem:'NEWPAPER'}])}),db,dir);
  assert.deepEqual((await moved!.json()).failed,{});
  assert.equal((await move('L1')).status,200);
  assert.deepEqual(webEntity(db,'items','NEWPAPER')!.data.collections,['BBBBBBBB']);
});

test('open-access resolution binds a verified file to its capture and replays the same child', needsParser, async t => {
  const {db, dir, post, upload, close} = fixture();
  t.after(close);
  const doi = '10.1234/example', title = 'Field report on the migration of birds';
  await post('saveItems', {sessionID:'oa', items:[
    {id:'article', itemType:'journalArticle', DOI:'https://doi.org/' + doi, title},
    {id:'other', itemType:'book', title:'Independent citation'},
  ]});
  const params = {sessionID:'oa', itemID:'article', attachmentID:'publisher-pdf'};
  assert.equal(await (await post('hasAttachmentResolvers', params)).json(), true);
  assert.equal(await (await post('hasAttachmentResolvers', {...params, itemID:'other'})).json(), false);
  const bytes = citationPDF(doi, title);
  const url = 'https://archive.example/article.pdf';
  let lookups = 0;
  const resolve = async (id: string) => {
    assert.equal(id, doi);
    lookups++;
    return {bytes, url, filename:'Repository copy.pdf'};
  };
  const request = () => new Request('http://nas/connector/saveAttachmentFromResolver', {method:'POST', body:JSON.stringify(params)});
  const [first, concurrent] = await Promise.all([connector(request(), db, dir, resolve), connector(request(), db, dir, resolve)]);
  assert.equal(first.status, 201);
  assert.equal(await first.json(), 'Open-Access PDF');
  assert.equal(concurrent.status, 201);
  const attempts = lookups;
  assert.equal((await connector(request(), db, dir, resolve)).status, 201);
  assert.equal(lookups, attempts);
  const attachments = db.prepare('SELECT id,path FROM attachments').all();
  assert.equal(attachments.length, 1);
  const child = webEntity(db, 'items', String(attachments[0].id))!.data;
  assert.equal(child.parentItem, db.prepare("SELECT item_id FROM connector_items WHERE source='article'").get()!.item_id);
  assert.equal(child.url, url);
  assert.equal(child.filename, 'Repository copy.pdf');
  assert.deepEqual(readFileSync(join(dir, String(attachments[0].path))), bytes);
  // A lost success response followed by a browser fallback cannot add a second file.
  assert.equal((await upload('saveAttachment','oa',{id:params.attachmentID,parentItemID:'article'},'%PDF-1.7\nother')).status,409);
  assert.equal(db.prepare('SELECT count(*) AS n FROM attachments').get()!.n, 1);
});

test('a different paper cannot consume the primary receipt or hide a later matching location', needsParser, async t => {
  const {db, dir, post, close} = fixture();
  t.after(close);
  const title = 'Coastal migration and transport policy', doi = '10.5555/coast';
  await post('saveItems', {sessionID:'article', items:[{id:'ref', itemType:'journalArticle', title, extra:'DOI: ' + doi}]});
  const wrong = citationPDF('10.5555/other', title), right = citationPDF(doi, title);
  const badURL = 'https://archive.example/other.pdf', goodURL = 'https://archive.example/coast.pdf';
  const locations = [{url:badURL}];
  t.mock.method(globalThis, 'fetch', async () => Response.json(locations));
  const resolve: typeof findOpenAccessPDF = (id, signal, _download, accept) => findOpenAccessPDF(id, signal,
    async url => ({url, bytes:url === badURL ? wrong : right, filename:undefined}), accept);
  const request = () => connector(new Request('http://nas/connector/saveAttachmentFromResolver', {
    method:'POST', body:JSON.stringify({sessionID:'article', itemID:'ref', attachmentID:'pdf'}),
  }), db, dir, resolve);
  assert.equal((await request()).status, 404);
  assert.equal(db.prepare('SELECT count(*) n FROM connector_uploads').get()!.n, 0);
  assert.deepEqual(readdirSync(join(dir, 'files')), []);
  locations.push({url:goodURL});
  assert.equal((await request()).status, 201);
  const file = db.prepare('SELECT id,path FROM attachments').get()!;
  const child = webEntity(db, 'items', String(file.id))!.data;
  assert.equal(child.url, goodURL);
  assert.deepEqual(readFileSync(join(dir, String(file.path))), right);
});

test('an unsuccessful resolver leaves the same source ID available for a verified browser PDF', async t => {
  const {db, dir, post, upload, close} = fixture();
  t.after(close);
  await post('saveItems', {sessionID:'fallback',items:[{id:'paper',itemType:'journalArticle',title:'Study',DOI:'10.1234/study'}]});
  const params = {sessionID:'fallback', itemID:'paper', attachmentID:'page-pdf'};
  const request = () => new Request('http://nas/connector/saveAttachmentFromResolver', {method:'POST',body:JSON.stringify(params)});
  assert.equal((await connector(request(), db, dir, async () => undefined)).status, 404);
  assert.equal((await connector(request(), db, dir, async () => {throw Error('Service unavailable');})).status, 404);
  const meta = {parentItemID:'paper',id:'page-pdf',validatePDF:true};
  assert.equal((await upload('saveAttachment','fallback',meta,'%PDF-1.4\ntruncated')).status,422);
  assert.equal(db.prepare('SELECT count(*) AS n FROM attachments').get()!.n, 0);
  const header = '%PDF-1.4\n1 0 obj\n<<>>\nendobj\n';
  const pdf = header + 'xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\nstartxref\n' + header.length + '\n%%EOF\n';
  assert.equal((await upload('saveAttachment','fallback',meta,pdf)).status,201);
  assert.equal((await upload('saveAttachment','fallback',meta,pdf)).status,201);
  assert.equal(db.prepare('SELECT count(*) AS n FROM attachments').get()!.n, 1);
});

test('PDF capture keeps its original DOI through lookup and delayed browser upload', async t => {
  const {webWrite} = await import('./web-write.ts');
  for (const timing of ['before lookup', 'during lookup', 'before upload']) {
    await t.test(timing, async t => {
      const {db, dir, post, upload, close} = fixture();
      t.after(close);
      const sessionID = 'capture';
      await post('saveItems', {sessionID, items:[{id:'paper', itemType:'journalArticle',
        title:'First article', extra:'DOI: https://doi.org/10.1234/First'}]});
      const key = String(db.prepare('SELECT item_id FROM connector_items WHERE session_id=?').get(sessionID)!.item_id);
      const edit = async (fields: Record<string,string>) => {
        const result = await webWrite(new Request('http://nas/users/1/items/'+key, {
          method:'PATCH', headers:{'Content-Type':'application/json','If-Unmodified-Since-Version':String(webEntity(db,'items',key)!.version)},
          body:JSON.stringify(fields),
        }), db, dir);
        assert.equal(result?.status,204);
      };
      const params = {sessionID, itemID:'paper', attachmentID:'pdf'};
      await edit({DOI:'10.1234/FIRST', extra:'', title:'Corrected title'});
      assert.equal(await (await post('hasAttachmentResolvers',params)).json(),true);
      const changeWork = () => edit({DOI:'10.1234/second'});
      if (timing === 'before lookup') await changeWork();
      let searched = '';
      const response = await connector(new Request('http://nas/connector/saveAttachmentFromResolver',{
        method:'POST',body:JSON.stringify(params),
      }), db, dir, async doi => {
        searched = doi;
        if (timing === 'during lookup') await changeWork();
        return undefined;
      });
      assert.equal(searched,timing === 'before lookup' ? '' : '10.1234/first');
      assert.equal(response.status,timing === 'before upload' ? 404 : 409);
      if (timing === 'before upload') await changeWork();
      assert.deepEqual(await (await post('hasAttachmentResolvers',params)).json(),{error:'RESOLVER_ITEM_CHANGED'});
      const late = await upload('saveAttachment', sessionID, {id:'pdf',parentItemID:'paper'}, '%PDF-1.4\noriginal file');
      assert.equal(late.status,409);
      assert.deepEqual(await late.json(),{error:'RESOLVER_ITEM_CHANGED'});
      assert.equal(db.prepare('SELECT count(*) AS n FROM attachments').get()!.n,0);
      assert.deepEqual(readdirSync(join(dir,'files')),[]);
    });
  }
});

test('an already committed PDF upload replays after a DOI edit with its original key and bytes', async t => {
  const {db, dir, post, upload, close} = fixture();
  const {webWrite} = await import('./web-write.ts');
  t.after(close);
  await post('saveItems',{sessionID:'saved',items:[{id:'ref',itemType:'journalArticle',title:'Article',DOI:'10.1234/first'}]});
  const meta = {id:'file',parentItemID:'ref'};
  const bytes = '%PDF-1.4\ncommitted bytes';
  assert.equal((await upload('saveAttachment','saved',meta,bytes)).status,201);
  const stored = db.prepare('SELECT id,item_id,path FROM attachments').get()!;
  const withoutURL = webEntity(db, 'items', String(stored.id))!.data;
  assert.deepEqual([withoutURL.linkMode, withoutURL.url], ['imported_file', undefined]);
  const item = webEntity(db,'items',String(stored.item_id))!;
  const edit = await webWrite(new Request('http://nas/users/1/items/'+stored.item_id, {
    method:'PATCH',headers:{'Content-Type':'application/json','If-Unmodified-Since-Version':String(item.version)},
    body:JSON.stringify({DOI:'10.1234/second'}),
  }), db, dir);
  assert.equal(edit?.status,204);
  assert.equal((await upload('saveAttachment','saved',meta,bytes)).status,201);
  assert.equal((await upload('saveAttachment','saved',{...meta,id:'new-file'},bytes)).status,409);
  assert.deepEqual(db.prepare('SELECT id,item_id,path FROM attachments').all(),[stored]);
  assert.equal(readFileSync(join(dir,String(stored.path)),'utf8'),bytes);
});
