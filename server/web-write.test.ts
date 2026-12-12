import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLibrary } from './library.ts';
import { webWrite } from './web-write.ts';
import { ensureWebVersions, objectVersion, webVersion } from './web-versions.ts';

test('Web Library writes, stale edits, batch memberships, trash and out-of-band versions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'library-write-'));
  const db = openLibrary(dir);
  const send = async (method: string, path: string, body?: unknown, version?: number, token?: string) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (version !== undefined) headers['If-Unmodified-Since-Version'] = String(version);
    if (token) headers['Zotero-Write-Token'] = token;
    const result = await webWrite(
      new Request('http://test/users/1/' + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      db,
      dir,
    );
    assert.ok(result);
    return result;
  };
  try {
    ensureWebVersions(db);
    const repeated = await (await send('POST', 'items', [
      { key: 'BATCHA23', itemType: 'book', title: 'First' },
      { key: 'BATCHA23', itemType: 'book', title: 'Stale', version: 0 },
      { key: 'BATCHB23', itemType: 'annotation', parentItem: 'MISSING' },
      { key: 'BATCHB23', itemType: 'note', parentItem: 'BATCHA23', note: 'Second' },
    ])).json();
    assert.equal(repeated.failed[1].code, 412);
    assert.equal(repeated.failed[2].code, 400);
    assert.equal(repeated.successful[0].data.title, 'First');
    assert.equal(repeated.successful[3].data.parentItem, 'BATCHA23');
    const batch = 'items?itemKey=BATCHA23,BATCHB23,0aB1cDeF,tZ37uYyQ,8ECE13BC';
    const batchVersion = webVersion(db);
    assert.equal((await send('DELETE', batch)).status, 428);
    assert.equal((await send('DELETE', batch, undefined, batchVersion-1)).status, 412);
    assert.equal(db.prepare("SELECT count(*) AS n FROM items").get()!.n, 2);
    assert.equal((await send('DELETE', batch, undefined, batchVersion)).status, 204);
    assert.equal(db.prepare("SELECT count(*) AS n FROM items").get()!.n, 0);
    assert.equal((await send('DELETE', 'items/BATCHA23', undefined, webVersion(db))).status, 404);
    const beforeEmpty = webVersion(db);
    assert.equal((await send('DELETE', 'items?itemKey=')).status, 204);
    assert.equal((await send('DELETE', 'items')).status, 400);
    assert.equal(webVersion(db), beforeEmpty);
    const col = await (await send('POST', 'collections', [{ name: 'Inbox' }])).json();
    const collection = col.success['0'];
    const removeCollection = 'collections?collectionKey=' + collection;
    assert.equal((await send('DELETE', removeCollection)).status, 428);
    assert.equal((await send('DELETE', removeCollection, undefined, webVersion(db)-1)).status, 412);
    assert.equal(db.prepare('SELECT id FROM collections').get()!.id, collection);
    assert.equal(col.successful['0'].data.name, 'Inbox');
    const post = await send(
      'POST',
      'items',
      [{ itemType: 'journalArticle', title: 'Before', creators: [], collections: [collection] }],
      undefined,
      'once',
    );
    assert.equal(post.status, 200);
    const created = await post.json(), id = created.success['0'];
    assert.equal(created.successful['0'].data.title, 'Before');
    assert.equal((await send('POST', 'items', [{ itemType: 'book' }], undefined, 'once')).status, 412);
    const version = Number(post.headers.get('Last-Modified-Version'));
    const edit = await send('PATCH', 'items/' + id, { title: 'After', tags: [{ tag: 'topic' }] }, version);
    assert.equal(edit.status, 204);
    assert.equal((await send('PATCH', 'items/' + id, { title: 'Lost edit' }, version)).status, 412);
    const notes = await send('POST', 'items', [{
      itemType: 'note',
      parentItem: id,
      note: '<p>Evidence</p>',
    }]);
    const noteKey = (await notes.json()).success['0'];
    assert.ok(noteKey);
    const image = {
      itemType: 'attachment',
      linkMode: 'embedded_image',
      parentItem: noteKey,
      contentType: 'image/png',
    };
    const imageBatch = await (await send('POST', 'items', [image, { ...image, parentItem: id }])).json();
    assert.equal(imageBatch.successful['0'].data.parentItem, noteKey);
    assert.equal(imageBatch.failed['1'].code, 400);
    assert.equal(
      (await send(
        'PATCH',
        'collections/' + collection,
        { parentCollection: collection },
        objectVersion(db, 'collections', collection),
      )).status,
      400,
    );
    const mixed = await send('POST', 'items', [{ key: id, deleted: 1, collections: [] }, {
      itemType: 'note',
      parentItem: 'UNKNOWN',
    }], webVersion(db));
    assert.equal(mixed.status, 200);
    const result = await mixed.json();
    assert.equal(result.successful['0'].data.deleted, 1);
    assert.equal(result.failed['1'].code, 400);
    assert.equal(db.prepare('SELECT count(*) n FROM memberships WHERE item_id=?').get(id)?.n, 0);
    const externalVersion = webVersion(db);
    db.prepare("UPDATE items SET data=json_set(data,'$.title','Connector edit') WHERE id=?").run(id);
    assert.ok(webVersion(db) > externalVersion);
    assert.equal((await send('PATCH', 'items/' + id, { title: 'Stale' }, externalVersion)).status, 412);
    const restore = await send('PATCH', 'items/' + id, { deleted: 0 }, objectVersion(db, 'items', id));
    assert.equal(restore.status, 204);
    assert.equal((await send('PUT', 'settings/tagColors', { value: [] }, 0)).status, 204);
    assert.equal((await send('PUT', 'settings/tagColors', { value: [] }, 0)).status, 412);
    assert.equal(
      (await send('DELETE', 'items/' + id, undefined, objectVersion(db, 'items', id))).status,
      204,
    );
    assert.equal(db.prepare('SELECT count(*) n FROM items').get()?.n, 0);
    assert.ok(db.prepare("SELECT 1 FROM web_deleted WHERE kind='items' AND key=?").get(id));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('child attachments retain uploaded bytes on edit and trash, and remove managed files on permanent deletion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'library-write-file-'));
  const db = openLibrary(dir);
  const { writeFileSync, existsSync } = await import('node:fs');
  const created = new Date().toISOString();
  try {
    ensureWebVersions(db);
    db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?)').run(
      'PAPER001',
      JSON.stringify({
        itemType: 'journalArticle',
        title: 'Local paper',
        notes: [{ key: 'NOTE0001', note: '<p>Original note</p>' }],
      }),
      created,
    );
    const path = join(dir, 'files', 'paper.pdf');
    writeFileSync(path, '%PDF-fixture');
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(
      'PDF00001',
      'PAPER001',
      'paper.pdf',
      'application/pdf',
      'files/paper.pdf',
    );
    const send = async (key: string, method: string, version: number, body?: unknown) =>
      webWrite(
        new Request('http://local/users/1/items/' + key, {
          method,
          headers: { 'Content-Type': 'application/json', 'If-Unmodified-Since-Version': String(version) },
          body: body ? JSON.stringify(body) : undefined,
        }),
        db,
        dir,
      );
    const { webEntity } = await import('./web-read.ts');
    const noteVersion = webEntity(db, 'items', 'NOTE0001')!.version;
    assert.equal((await send('NOTE0001', 'PATCH', noteVersion, { note: '<p>Revised</p>' }))?.status, 204);
    assert.equal(webEntity(db, 'items', 'NOTE0001')!.data.note, '<p>Revised</p>');
    const version = objectVersion(db, 'items', 'PDF00001');
    assert.equal(
      (await send('PDF00001', 'PATCH', version, {
        title: 'Primary source',
        tags: [{ tag: 'reading' }],
        deleted: 1,
      }))?.status,
      204,
    );
    assert.equal(webEntity(db, 'items', 'PDF00001')!.data.title, 'Primary source');
    assert.ok(existsSync(path));
    assert.equal((await send('PDF00001', 'DELETE', objectVersion(db, 'items', 'PDF00001')))?.status, 204);
    assert.equal(existsSync(path), false);
    assert.equal(db.prepare('SELECT count(*) n FROM web_pending_unlinks').get()?.n, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('annotations keep historical parents and accept new file parents permitted by Zotero', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'library-annotation-parent-'));
  const db = openLibrary(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const send = async (method: string, path: string, data: unknown) =>
    (await webWrite(new Request('http://test/users/1/items' + path, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    }), db, dir))!;
  const post = async (data: Record<string, unknown>[]) => {
    const res = await send('POST', '', data);
    assert.equal(res.status, 200);
    return res.json();
  };
  assert.deepEqual((await post([
    { key: 'ATTACH01', itemType: 'attachment', linkMode: 'linked_url', contentType: 'application/pdf' },
    { key: 'ATTACH02', itemType: 'attachment', linkMode: 'imported_file', contentType: 'application/epub+zip' },
    { key: 'ATTACH03', itemType: 'attachment', linkMode: 'imported_url', contentType: 'text/html' },
    { key: 'ATTACH04', itemType: 'attachment', linkMode: 'imported_file', contentType: 'image/png' },
    { key: 'ATTACH05', itemType: 'attachment', linkMode: 'imported_file', contentType: 'application/pdf' },
  ])).failed, {});
  const data = (parentItem: string, annotationType: string) => ({ itemType: 'annotation', parentItem, annotationType });
  const batch = await post([
    data('ATTACH01', 'highlight'), data('ATTACH02', 'highlight'), data('ATTACH02', 'ink'),
    data('ATTACH03', 'note'), data('ATTACH04', 'image'), data('ATTACH05', 'image'),
  ]);
  assert.deepEqual(Object.keys(batch.success), ['1', '3', '5']);
  assert.deepEqual(Object.values(batch.failed).map((v: {code: number}) => v.code), [400, 400, 400]);

  db.prepare("INSERT INTO items(id,data,updated) VALUES('LEGACY01',?,'2026-01-01')")
    .run(JSON.stringify(data('ATTACH01', 'highlight')));
  const previous = objectVersion(db, 'items', 'LEGACY01');
  assert.equal((await send('PATCH', '/LEGACY01', { version: previous, annotationComment: 'Edited' })).status, 204);
  assert.equal((await send('PATCH', '/LEGACY01', {
    version: objectVersion(db, 'items', 'LEGACY01'), parentItem: 'ATTACH04',
  })).status, 400);
  assert.equal(db.prepare("SELECT data->>'$.annotationComment' AS comment FROM items WHERE id='LEGACY01'").get()?.comment, 'Edited');
});

test('replacing source metadata preserves independent children and deleting a PDF retires its embedded highlights', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'library-legacy-children-'));
  const db = openLibrary(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  ensureWebVersions(db);
  const source = {
    itemType: 'book', title: 'Before', publisher: 'Old publisher',
    notes: ['Unkeyed note', { key: 'NOTEA234', note: 'Keyed note' }],
    annotations: [
      { key: 'MARKA234', parentItem: 'FILEA234', annotationText: 'A' },
      { parentItem: 'FILEA234', annotationText: 'Unkeyed' },
      { key: 'MARKB234', parentItem: 'FILEB234', annotationText: 'B' },
    ],
  };
  db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?)').run('BOOKA234', JSON.stringify(source), '2025-01-01');
  for (const key of ['FILEA234', 'FILEB234']) {
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(key, 'BOOKA234', key, 'application/pdf', 'files/' + key);
  }
  const send = (key: string, method: string, data?: unknown) => webWrite(new Request('http://local/users/1/items/' + key, {
    method, headers: { 'Content-Type': 'application/json', 'If-Unmodified-Since-Version': String(objectVersion(db, 'items', key)) },
    body: data === undefined ? undefined : JSON.stringify(data),
  }), db, dir);
  const stored = () => JSON.parse(String(db.prepare('SELECT data FROM items WHERE id=?').get('BOOKA234')!.data));
  assert.equal((await send('BOOKA234', 'PUT', { itemType: 'book', title: 'After' }))?.status, 204);
  assert.deepEqual(stored().notes, source.notes);
  assert.deepEqual(stored().annotations, source.annotations);
  assert.equal(stored().publisher, undefined);
  assert.equal((await send('FILEA234', 'DELETE'))?.status, 204);
  assert.deepEqual(stored().notes, source.notes);
  assert.deepEqual(stored().annotations, [source.annotations[2]]);
  const batch = await webWrite(new Request('http://local/users/1/items?itemKey=BOOKA234,NOTEA234,FILEB234', {
    method: 'DELETE', headers: { 'If-Unmodified-Since-Version': String(webVersion(db)) },
  }), db, dir);
  assert.equal(batch?.status, 204);
  const deleted = db.prepare("SELECT key FROM web_deleted WHERE kind='items' ORDER BY key").all().map(r => r.key);
  assert.deepEqual(deleted, ['BOOKA234', 'FILEA234', 'FILEB234', 'MARKA234', 'MARKB234', 'NOTEA234']);
});

test('editing an attachment with imported metadata updates the values the library actually displays', async t => {
  const { webEntity } = await import('./web-read.ts');
  const dir = mkdtempSync(join(tmpdir(), 'library-file-overlay-'));
  const db = openLibrary(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  ensureWebVersions(db);
  db.exec(`INSERT INTO items(id,data,updated) VALUES
    ('FILEA234','{"itemType":"attachment","title":"Original","linkMode":"imported_file"}','2025-01-01'),
    ('BOOKA234','{"itemType":"book"}','2025-01-01');
    INSERT INTO attachments VALUES('FILEA234','BOOKA234','article.pdf','application/pdf','files/article');
    INSERT INTO web_file_data VALUES('FILEA234','{"title":"Imported title","note":"Imported note","tags":[{"tag":"field"}]}');`);
  const edit = (method: string, fields: object) => webWrite(new Request('http://local/users/1/items/FILEA234', {
    method, headers: { 'Content-Type': 'application/json', 'If-Unmodified-Since-Version': String(objectVersion(db, 'items', 'FILEA234')) },
    body: JSON.stringify(fields),
  }), db, dir);
  assert.equal((await edit('PATCH', { title: 'Edited' }))?.status, 204);
  const saved = webEntity(db, 'items', 'FILEA234')!.data;
  assert.equal(saved.title, 'Edited');
  assert.equal(saved.parentItem, 'BOOKA234');
  assert.equal(saved.note, 'Imported note');
  assert.deepEqual(saved.tags, [{tag: 'field'}]);
  assert.equal((await edit('PUT', { itemType: 'attachment', linkMode: 'imported_file', title: 'Standalone' }))?.status, 204);
  const replaced = webEntity(db, 'items', 'FILEA234')!.data;
  assert.equal(replaced.title, 'Standalone');
  assert.equal(replaced.note, undefined);
  assert.deepEqual(replaced.tags, []);
  assert.equal(replaced.parentItem, undefined);
  assert.equal(db.prepare('SELECT item_id FROM attachments').get()?.item_id, 'FILEA234');
});

test('deleting a former owner preserves a highlight and managed bytes that now belong to another source', async t => {
  const { webEntity } = await import('./web-read.ts');
  const { writeFileSync, readFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'library-moved-children-'));
  const db = openLibrary(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  ensureWebVersions(db);
  db.exec(`INSERT INTO items(id,data,updated) VALUES
    ('OLD','{"itemType":"book","annotations":[{"annotationText":"Keep","parentItem":"PDF"}]}','2025-01-01'),
    ('LIVE','{"itemType":"book"}','2025-01-01');
    INSERT INTO attachments VALUES('PDF','OLD','file.pdf','application/pdf','files/paper');
    INSERT INTO web_file_data VALUES('PDF','{"parentItem":"LIVE"}');
    CREATE TABLE zotero_desktop_keys(kind TEXT,source TEXT,desktop TEXT,PRIMARY KEY(kind,source));
    INSERT INTO zotero_desktop_keys VALUES('items','OLD/annotation/0','MARKA234');`);
  writeFileSync(join(dir, 'files/paper'), '%PDF-test');
  const res = await webWrite(new Request('http://local/users/1/items/OLD', {
    method: 'DELETE', headers: { 'If-Unmodified-Since-Version': String(objectVersion(db, 'items', 'OLD')) },
  }), db, dir);
  assert.equal(res?.status, 204);
  assert.equal(db.prepare("SELECT item_id FROM attachments WHERE id='PDF'").get()?.item_id, 'LIVE');
  assert.equal(readFileSync(join(dir, 'files/paper'), 'utf8'), '%PDF-test');
  const annotation = db.prepare("SELECT source FROM zotero_desktop_keys WHERE desktop='MARKA234'").get()!;
  const item = webEntity(db, 'items', String(annotation.source))!.data;
  assert.equal(item.annotationText, 'Keep');
  assert.equal(item.parentItem, 'PDF');
});
