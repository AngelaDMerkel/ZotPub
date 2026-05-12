import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { connector } from './connector.ts';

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
  assert.equal(db.prepare('SELECT version FROM items').get()?.version, 2);
  assert.equal(db.prepare('SELECT collection_id FROM memberships').get()?.collection_id, 'BBBBBBBB');
  assert.equal((await (await post('getSelectedCollection', {})).json()).id, 'CBBBBBBBB');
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
