import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { browserImport, fixture, mockZotero, python } from './test-support/zotero.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { webWrite } from './web-write.ts';
import { webEntity } from './web-read.ts';
import { mergeItems } from './item-merge.ts';
import { syncConfig } from './zotero-client.ts';

test('sync keys honor a custom secret path and a direct key takes precedence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'zotpub-sync-key-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'secret');
  const env = { ZOTERO_API_KEY: ' ', ZOTERO_API_KEY_FILE: path };
  writeFileSync(path, '\n');
  assert.equal(syncConfig(env), undefined);
  writeFileSync(path, ' mounted-key\n');
  assert.equal(syncConfig(env)?.apiKey, 'mounted-key');
  assert.equal(syncConfig({ ...env, ZOTERO_API_KEY: 'direct-key' })?.apiKey, 'direct-key');

  unlinkSync(path);
  const warning = t.mock.method(console, 'warn', () => {});
  assert.equal(syncConfig(env), undefined);
  assert.equal(warning.mock.callCount(), 1);
});

test('configured file access enables transfer by default and honors an explicit opt-out', () => {
  assert.deepEqual(syncConfig({ ZOTERO_API_KEY: ' a ' }), { apiKey: 'a', files: true });
  assert.equal(syncConfig({ ZOTERO_API_KEY: 'a', ZOTERO_SYNC_ATTACHMENT_FILES: 'true' })?.files, true);
  assert.equal(syncConfig({ ZOTERO_API_KEY: 'a', ZOTERO_SYNC_ATTACHMENT_FILES: '0' })?.files, false);
});

test('first-sync review, non-overlapping changes, conflict and account pin survive restart', async (t) => {
  const f = fixture(t), key = 'AAAAAAAA';
  await f.write({ key, itemType: 'book', title: 'Shared', publisher: 'NAS' });
  f.cloud.save(key, { itemType: 'book', title: 'Shared', place: 'Online' });
  assert.equal((await f.first()).phase, 'Up to date');
  assert.equal(f.cloud.items.get(key)!.data.publisher, 'NAS');
  assert.equal(webEntity(f.db, 'items', key)!.data.place, 'Online');
  const writes = f.cloud.writes.length;
  await f.restart();
  await f.run();
  assert.equal(f.cloud.writes.length, writes);
  await f.write({ key, title: 'Local title' });
  f.cloud.save(key, { ...f.cloud.items.get(key)!.data, place: 'New city' });
  assert.equal((await f.run()).phase, 'Up to date');
  assert.equal(f.cloud.items.get(key)!.data.title, 'Local title');
  await f.write({ key, title: 'A' });
  f.cloud.save(key, { ...f.cloud.items.get(key)!.data, title: 'B' });
  assert.equal((await f.run()).phase, 'Up to date');
  assert.equal(webEntity(f.db, 'items', key)!.data.title, 'B');
  const copy = String(f.db.prepare('SELECT copy FROM zotero_sync_conflict_copies WHERE original=?').get(key)!.copy);
  assert.equal(webEntity(f.db, 'items', copy)!.data.title, 'A');
  assert.equal(f.cloud.items.get(copy)!.data.title, 'A');
  assert.equal(f.cloud.items.get(key)!.data.title, 'B');
  f.cloud.setAccount(43);
  assert.match((await f.run()).detail, /different Zotero account/);
});

for (const action of ['edit','trash','remove online','reuse']) {
  test('a repeated conflict verifies its earlier copy after ' + action, async t => {
    const f = fixture(t), key = 'AAAA2222';
    await f.write({ key, itemType:'book', title:'Original' });
    await f.first();
    async function compete(title: string) {
      await f.write({ key, title:'NAS edition' });
      f.cloud.save(key, { ...f.cloud.items.get(key)!.data, title });
      assert.equal((await f.run()).phase, 'Up to date');
    }
    await compete('First online edition');
    const receipt = f.db.prepare("SELECT copy FROM zotero_sync_conflict_copies WHERE original=?");
    const copy = String(receipt.get(key)!.copy);
    if (action === 'edit') await f.write({ key:copy, title:'Edited copy' });
    if (action === 'trash') await f.write({ key:copy, deleted:1 });
    if (action === 'remove online') f.cloud.remove(copy);
    await f.restart();
    await compete('Second online edition');
    const current = String(receipt.get(key)!.copy);
    assert.equal(current === copy, action === 'reuse');
    if (action === 'edit') assert.equal(webEntity(f.db,'items',copy)!.data.title,'Edited copy');
    for (const [id, title] of [[key,'Second online edition'], [current,'NAS edition']]) {
      const data = webEntity(f.db, 'items', id)!.data;
      assert.ok(!data.deleted);
      assert.equal(data.title, title);
      assert.equal(f.cloud.items.get(id)!.data.title, title);
    }
    const writes = f.cloud.writes.length;
    await f.run();
    assert.equal(f.cloud.writes.length, writes);
  });
}

test('overlapping sources keep their distinct keys until a merge propagates to both libraries', async (t) => {
  const f = fixture(t), old = 'AAAAAAAA', keep = 'BBBBBBBB', note = 'CCCCCCCC';
  const data = { itemType: 'journalArticle', title: 'Example', DOI: '10.1234/sample' };
  await f.write({ key: old, ...data });
  await f.write({ key: note, itemType: 'note', parentItem: old, note: 'Local notes' });
  f.cloud.save(keep, data);
  const status = await f.first();
  assert.equal(status.phase, 'Up to date', JSON.stringify(status));
  assert(f.cloud.items.has(old));
  assert.equal(f.cloud.items.get(note)!.data.parentItem, old);
  assert(webEntity(f.db, 'items', keep));
  const items = [keep, old].map((key) => ({ key, version: webEntity(f.db, 'items', key)!.version }));
  await mergeItems(f.db, { items }, f.dir);
  assert.equal((await f.run()).phase, 'Up to date');
  assert.equal(f.cloud.items.get(old)!.data.deleted, 1);
  assert.equal(f.cloud.items.get(note)!.data.parentItem, keep);
  assert.deepEqual(f.cloud.items.get(keep)!.data.relations['dc:replaces'], [
    'http://zotero.org/users/42/items/' + old,
  ]);
  await f.restart();
  await f.run();
  assert.equal(f.cloud.items.get(old)!.data.deleted, 1);
});

test('metadata-only sync includes attachment records and annotations without touching the file API', async (t) => {
  const f = fixture(t), attach = 'DDDDDDDD', note = 'EEEEEEEE';
  f.cloud.save(attach, {
    itemType: 'attachment',
    linkMode: 'imported_file',
    filename: 'paper.pdf',
    contentType: 'application/pdf',
    md5: 'a'.repeat(32),
  });
  f.cloud.save(note, {
    itemType: 'annotation',
    parentItem: attach,
    annotationType: 'highlight',
    annotationText: 'important',
  });
  assert.equal((await f.first()).phase, 'Up to date');
  assert.equal(webEntity(f.db, 'items', note)!.data.parentItem, attach);
  assert.equal(f.cloud.storageCalls, 0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM attachments').get()!.n, 0);
});

test('file sync transfers in both directions, skips acknowledged bytes and preserves conflicting versions', async (t) => {
  const f = fixture(t, true),
    a = 'DDDDDDDD',
    b = 'BBBBBBBB',
    local = Buffer.from('PDF-local'),
    online = Buffer.from('PDF-online');
  await f.write({
    key: a,
    itemType: 'attachment',
    linkMode: 'imported_file',
    filename: 'a.pdf',
    contentType: 'application/pdf',
  });
  writeFileSync(join(f.dir, 'files/a.pdf'), local);
  f.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(
    a,
    a,
    'a.pdf',
    'application/pdf',
    'files/a.pdf',
  );
  const md5 = (buf: Buffer) => createHash('md5').update(buf).digest('hex');
  f.cloud.save(b, {
    itemType: 'attachment',
    linkMode: 'imported_file',
    filename: 'b.pdf',
    contentType: 'application/pdf',
    md5: md5(online),
  });
  f.cloud.files.set(b, online);
  assert.equal((await f.first()).phase, 'Up to date', f.svc.status.detail);
  assert.deepEqual(f.cloud.files.get(a), local);
  const path = join(f.dir, String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(b)!.path));
  assert.deepEqual(readFileSync(path), online);
  const calls = f.cloud.storageCalls;
  await f.run();
  assert.equal(f.cloud.storageCalls, calls);
  writeFileSync(path, 'NAS replacement');
  f.cloud.save(b, { ...f.cloud.items.get(b)!.data, md5: md5(Buffer.from('remote replacement')) });
  f.cloud.files.set(b,Buffer.from('remote replacement'));
  const result = await f.run();
  assert.equal(result.phase,'Up to date',result.detail);
  const copy = String(f.db.prepare('SELECT sibling FROM zotero_sync_file_copies WHERE source=?').get(b)?.sibling);
  const read = (id: string) => readFileSync(join(f.dir,String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(id)?.path)),'utf8');
  assert.equal(read(b),'remote replacement');
  assert.equal(read(copy),'NAS replacement');
  assert.equal(f.cloud.files.get(copy)?.toString(),'NAS replacement');
  assert.match(String(f.cloud.items.get(copy)?.data.title),/NAS version/);
  await f.restart();
  await f.run();
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM zotero_sync_file_copies').get()?.n,1);
});

test('single-document storage ZIPs reconcile CSV and EPUB edits with ordinary NAS files across restart', async t => {
  const f = fixture(t, true), csv = 'DATA2222', book = 'BBBB2222', paper = 'CCCC2222';
  const cases = [[csv, 'data.csv', 'text/csv'], [book, 'book.epub', 'application/epub+zip']];
  function publish(id: string, filename: string, type: string, contents: string, wrapped: boolean, comment = '') {
    const bytes = Buffer.from(contents);
    f.cloud.save(id, {itemType:'attachment',linkMode:'imported_file',filename,contentType:type,
      md5:createHash('md5').update(bytes).digest('hex'),mtime:100});
    if (wrapped) {
      const path = join(f.dir, id + '.zip');
      execFileSync('python3', ['-c',
        'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr(sys.argv[2],sys.argv[3]); z.comment=sys.argv[4].encode(); z.close()',
        path, filename, contents, comment]);
      f.cloud.files.set(id, readFileSync(path));
      f.cloud.compressed.add(id);
    } else {
      f.cloud.files.set(id, bytes);
      f.cloud.compressed.delete(id);
    }
  }
  const path = (id: string) => join(f.dir,String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(id)!.path));
  for (const [id, name, type] of cases) publish(id, name, type, 'base', true);
  publish(paper, 'paper.pdf', 'application/pdf', 'base', false);
  assert.equal((await f.first()).phase, 'Up to date', f.svc.status.detail);
  for (const [id] of cases) assert.equal(readFileSync(path(id), 'utf8'), 'base');
  writeFileSync(path(csv), 'NAS CSV');
  writeFileSync(path(paper), 'NAS PDF');
  publish(paper, 'paper.pdf', 'application/pdf', 'base', true);
  publish(csv, 'data.csv', 'text/csv', 'base', true, 'same file, recompressed');
  publish(book, 'book.epub', 'application/epub+zip', 'incoming EPUB', false);
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  assert.equal(f.cloud.files.get(csv)?.toString(), 'NAS CSV');
  assert.equal(f.cloud.files.get(paper)?.toString(), 'NAS PDF');
  assert.equal(readFileSync(path(book), 'utf8'), 'incoming EPUB');
  writeFileSync(path(csv), 'another NAS CSV');
  publish(csv, 'data.csv', 'text/csv', 'cloud CSV', true);
  publish(book, 'book.epub', 'application/epub+zip', 'second EPUB', true);
  const result = await f.run();
  assert.equal(result.phase,'Up to date',result.detail);
  const copy = String(f.db.prepare('SELECT sibling FROM zotero_sync_file_copies WHERE source=?').get(csv)?.sibling);
  assert.equal(readFileSync(path(copy), 'utf8'), 'another NAS CSV');
  assert.equal(readFileSync(path(csv), 'utf8'), 'cloud CSV');
  assert.equal(readFileSync(path(book), 'utf8'), 'second EPUB');
});

function transportZip(entries: Record<string, Buffer>) {
  const encoded = Object.fromEntries(Object.entries(entries).map(([name, bytes]) => [name, bytes.toString('base64')]));
  return execFileSync('python3', ['-c', [
    'import base64, io, json, sys, zipfile',
    'out = io.BytesIO()',
    'with zipfile.ZipFile(out, "w") as z:',
    '    for name, data in json.load(sys.stdin).items(): z.writestr(zipfile.ZipInfo(name), base64.b64decode(data))',
    'sys.stdout.buffer.write(out.getvalue())',
  ].join('\n')], { input: JSON.stringify(encoded) });
}

function unpackTransport(bytes: Buffer): Record<string, string> {
  return JSON.parse(execFileSync('python3', ['-c', [
    'import base64, io, json, sys, zipfile',
    'with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:',
    '    print(json.dumps({name: base64.b64encode(z.read(name)).decode() for name in z.namelist()}))',
  ].join('\n')], { input: bytes, encoding: 'utf8' }));
}

test('plain, individually wrapped and multi-file transfers retain documents, media and unknown formats', async t => {
  const f = fixture(t, true);
  const cases = [
    ['AAAA2222', 'Résumé.DOCX', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['BBBB2222', 'Deck.PpTx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['CCCC2222', 'Figure.PNG', 'image/png'], ['DDDD2222', 'Audio.MP3', 'audio/mpeg'],
    ['EEEE2222', 'Field.raw-format', 'application/x-lab'], ['FFFF2222', 'README', 'application/octet-stream'],
    ['GGGG2222', 'Page.HTML', 'text/html'],
  ];
  const hash = (bytes: Buffer) => createHash('md5').update(bytes).digest('hex');
  function document(name: string, revision: number) {
    // Office files are ZIP containers even when the storage transport is uncompressed.
    if (/\.(docx|pptx)$/i.test(name)) {
      const part = name.endsWith('DOCX') ? 'word/document.xml' : 'ppt/presentation.xml';
      return transportZip({ '[Content_Types].xml': Buffer.from('<Types/>'), [part]: Buffer.from('<data>' + revision + '</data>') });
    }
    return Buffer.concat([Buffer.from([0, revision, 0xff]), Buffer.from(name)]);
  }
  function publish(id: string, name: string, mime: string, primary: Buffer, transport?: Buffer) {
    f.cloud.save(id, { itemType: 'attachment', linkMode: 'imported_file', contentType: mime, filename: name, md5: hash(primary) });
    f.cloud.files.set(id, transport || primary);
    if (transport) f.cloud.compressed.add(id);
    else f.cloud.compressed.delete(id);
  }
  function path(id: string) {
    return join(f.dir, String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(id)!.path));
  }
  const initial = new Map(cases.map(([id, name]) => [id, document(name, 1)]));
  for (const [id, name, mime] of cases) publish(id, name, mime, initial.get(id)!);
  assert.equal((await f.first()).phase, 'Up to date', f.svc.status.detail);
  for (const [id, name, mime] of cases) {
    assert.deepEqual(readFileSync(path(id)), initial.get(id));
    const item = webEntity(f.db, 'items', id)!.data;
    assert.deepEqual([item.filename, item.contentType, item.md5], [name, mime, hash(initial.get(id)!)]);
    const bytes = document(name, 2);
    publish(id, name, mime, bytes, transportZip({ [name]: bytes }));
  }
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  const edited = new Map(cases.map(([id, name]) => [id, document(name, 3)]));
  for (const [id, name] of cases) {
    assert.equal(f.db.prepare('SELECT format FROM zotero_sync_files WHERE key=?').get(id)?.format, 'wrapped');
    assert.deepEqual(readFileSync(path(id)), document(name, 2));
    writeFileSync(path(id), edited.get(id)!);
  }
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  const companions = { 'Figures/A.dat': Buffer.from([0, 0xff]), 'figures/a.dat': Buffer.from([0xff, 0]) };
  for (const [id, name, mime] of cases) {
    assert.deepEqual(f.cloud.files.get(id), edited.get(id));
    assert.equal(f.cloud.compressed.has(id), false);
    publish(id, name, mime, edited.get(id)!, transportZip({ ['nested/' + name]: edited.get(id)!, ...companions }));
  }
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  const updated = new Map(cases.map(([id, name]) => [id, document(name, 4)]));
  for (const [id] of cases) {
    assert.deepEqual(readFileSync(path(id)), edited.get(id));
    const members = f.db.prepare('SELECT member,path FROM zotero_pdf_members WHERE id=? ORDER BY member').all(id);
    assert.deepEqual(members.map(m => m.member), Object.keys(companions));
    for (const m of members) {
      assert.deepEqual(readFileSync(join(f.dir, String(m.path))), companions[m.member as keyof typeof companions]);
    }
    writeFileSync(join(f.dir, String(members[0].path)), 'edited companion');
    writeFileSync(path(id), updated.get(id)!);
  }
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  for (const [id, name, mime] of cases) {
    const item = f.cloud.items.get(id)!.data;
    assert.deepEqual([item.filename, item.contentType, item.md5], [name, mime, hash(updated.get(id)!)]);
    assert.deepEqual(unpackTransport(f.cloud.files.get(id)!), {
      ['nested/' + name]: updated.get(id)!.toString('base64'),
      'Figures/A.dat': Buffer.from('edited companion').toString('base64'), 'figures/a.dat': companions['figures/a.dat'].toString('base64'),
    });
  }
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM zotero_sync_file_copies').get()?.n, 0);
});

test('older packaged documents keep their original companions when their cloud filename changes', async t => {
  const f = fixture(t, true), key = 'AAAA2222', name = 'Résumé.DOCX', primary = 'nested/Café.DOCX'.normalize('NFD');
  const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const bytes = Buffer.from('primary'), companion = Buffer.from('saved user data');
  const zip = transportZip({ [primary]: bytes, '.zotero-reader-data': companion });
  await f.write({ key, itemType: 'attachment', linkMode: 'imported_file', filename: name, contentType: mime });
  writeFileSync(join(f.dir, 'files/original.zip'), zip);
  f.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(key, key, name + '.zip', 'application/zip', 'files/original.zip');
  f.db.exec('CREATE TABLE IF NOT EXISTS zotero_zip_formats(id TEXT PRIMARY KEY,primaryPath TEXT,contentType TEXT)');
  f.db.prepare('INSERT INTO zotero_zip_formats VALUES(?,?,?)').run(key, primary.normalize('NFC'), mime);
  f.db.prepare('INSERT INTO zotero_sync_snapshot_names VALUES(?,?,?)').run(key, name, mime);
  assert.equal((await f.first()).phase, 'Up to date', f.svc.status.detail);
  const online = f.cloud.items.get(key)!.data;
  assert.deepEqual([online.filename, online.contentType], [name, mime]);
  assert.deepEqual(unpackTransport(f.cloud.files.get(key)!), {
    ['nested/' + name]: bytes.toString('base64'), '.zotero-reader-data': companion.toString('base64'),
  });
  assert.deepEqual(readFileSync(join(f.dir, 'files/original.zip')), zip);
});

test('omission alone retains registered NAS companions, while changed online contents preserve both versions', async t => {
  const f = fixture(t, true), id = 'FFFF2222', path = join(f.dir,'incoming.zip');
  const metadata = {itemType:'attachment',linkMode:'imported_file',filename:'paper.pdf',contentType:'application/pdf',
    md5:createHash('md5').update('pdf').digest('hex')};
  function publish(complete: boolean, data = 'dataset') {
    const entries = {'paper.pdf':'pdf','data.csv':data, ...(complete ? {'supplement.epub':'book'} : {})};
    execFileSync('python3', ['-c', 'import sys,json,zipfile; z=zipfile.ZipFile(sys.argv[1],"w");' +
      '[z.writestr(k,v) for k,v in json.loads(sys.argv[2]).items()]; z.close()', path, JSON.stringify(entries)]);
    f.cloud.save(id, metadata);
    f.cloud.compressed.add(id);
    f.cloud.files.set(id,readFileSync(path));
  }
  publish(true);
  assert.equal((await f.first()).phase, 'Up to date', f.svc.status.detail);
  publish(false);
  await f.restart();
  const held = await f.run();
  assert.match(held.detail,/online package omits registered companions: supplement.epub/);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM zotero_sync_file_copies').get()?.n,0);
  const original = f.db.prepare("SELECT path FROM zotero_pdf_members WHERE id=? AND member='supplement.epub'").get(id);
  assert.equal(readFileSync(join(f.dir,String(original?.path)),'utf8'),'book');
  publish(false,'new online dataset');
  await f.restart();
  const result = await f.run();
  assert.equal(result.phase,'Up to date',result.detail);
  const copy = String(f.db.prepare('SELECT sibling FROM zotero_sync_file_copies WHERE source=?').get(id)?.sibling);
  const ebook = f.db.prepare("SELECT path FROM zotero_pdf_members WHERE id=? AND member='supplement.epub'").get(copy);
  assert.equal(readFileSync(join(f.dir,String(ebook?.path)),'utf8'), 'book');
});

test('publication retry keeps one NAS sibling after the original cloud revision changes', async t => {
  const f = fixture(t,true), id='AAAA4444', name='sample.csv';
  function online(bytes: string) {
    f.cloud.save(id,{itemType:'attachment',linkMode:'imported_file',filename:name,contentType:'text/csv',
      md5:createHash('md5').update(bytes).digest('hex')});
    f.cloud.files.set(id,Buffer.from(bytes));
  }
  online('base');
  await f.first();
  const path = () => join(f.dir,String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(id)?.path));
  writeFileSync(path(),'NAS revision');
  online('first cloud revision');
  f.db.exec(`CREATE TEMP TRIGGER interrupt_original BEFORE UPDATE OF path ON attachments
    WHEN NEW.id='AAAA4444' AND NEW.path<>OLD.path BEGIN SELECT RAISE(ABORT,'publication interrupted'); END`);
  assert.match((await f.run()).detail,/publication interrupted/);
  assert.equal(readFileSync(path(),'utf8'),'NAS revision');
  const sibling = String(f.db.prepare('SELECT sibling FROM zotero_sync_file_copies WHERE source=?').get(id)?.sibling);
  assert.ok(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(sibling));
  f.db.exec('DROP TRIGGER interrupt_original');
  online('second cloud revision');
  await f.restart();
  assert.equal((await f.run()).phase,'Up to date',f.svc.status.detail);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM zotero_sync_file_copies WHERE source=?').get(id)?.n,1);
  assert.equal(f.cloud.files.get(sibling)?.toString(),'NAS revision');
  assert.equal(readFileSync(path(),'utf8'),'second cloud revision');
});

test('an account without file access syncs metadata and reports the permission; restoring access downloads the bytes', async t => {
  const f = fixture(t,true), id = 'AAAA3333', bytes = Buffer.from('online document');
  f.cloud.setFileAccess(false);
  f.cloud.save(id,{itemType:'attachment',linkMode:'imported_file',filename:'paper.pdf',contentType:'application/pdf',
    md5:createHash('md5').update(bytes).digest('hex')});
  f.cloud.files.set(id,bytes);
  const first = await f.first();
  assert.match(first.detail,/file access/);
  assert.equal(f.cloud.storageCalls,0);
  assert.ok(webEntity(f.db,'items',id));
  f.cloud.setFileAccess(true);
  assert.equal((await f.run()).phase,'Up to date',f.svc.status.detail);
  const row = f.db.prepare('SELECT path FROM attachments WHERE id=?').get(id);
  assert.deepEqual(readFileSync(join(f.dir,String(row?.path))),bytes);
});

test('known NAS-only annotations follow the saved NAS version while remote annotations retain the original key', async t => {
  const f = fixture(t,true), id='AAAA3333', local='BBBB3333', remote='CCCC3333';
  const file = (contents: string) => {
    const bytes = Buffer.from(contents);
    f.cloud.save(id,{itemType:'attachment',linkMode:'imported_file',filename:'paper.pdf',contentType:'application/pdf',
      md5:createHash('md5').update(bytes).digest('hex')});
    f.cloud.files.set(id,bytes);
  };
  file('base');
  await f.first();
  const path = String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(id)?.path);
  writeFileSync(join(f.dir,path),'NAS edition');
  const annotation = {itemType:'annotation',annotationType:'highlight',parentItem:id,annotationText:'line'};
  await f.write({key:local,...annotation});
  f.cloud.save(remote,annotation);
  file('cloud edition');
  const result = await f.run();
  assert.equal(result.phase,'Up to date',result.detail);
  const copy = String(f.db.prepare('SELECT sibling FROM zotero_sync_file_copies WHERE source=?').get(id)?.sibling);
  assert.equal(webEntity(f.db,'items',local)?.data.parentItem,copy);
  assert.equal(f.cloud.items.get(local)?.data.parentItem,copy);
  assert.equal(f.cloud.items.get(remote)?.data.parentItem,id);
  assert.equal(webEntity(f.db,'items',remote)?.data.parentItem,id);
});

test('a metadata counterpart retains local bytes when its original cloud record is absent', async t => {
  const f = fixture(t,true), id='AAAA3333', copy='BBBB3333', bytes=Buffer.from('local only');
  await f.first();
  const meta={itemType:'attachment',linkMode:'imported_file',filename:'data.csv',contentType:'text/csv'};
  await f.write({key:id,...meta});
  await f.write({key:copy,...meta});
  writeFileSync(join(f.dir,'files/data.csv'),bytes);
  f.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(id,id,'data.csv','text/csv','files/data.csv');
  f.db.prepare('INSERT INTO zotero_sync_attachment_forks VALUES(?,?)').run(id,copy);
  await f.write({key:id,deleted:1});
  await f.restart(false);
  const result = await f.run();
  assert.equal(result.phase,'Up to date',result.detail);
  const row = f.db.prepare('SELECT path FROM attachments WHERE id=?').get(copy);
  assert.deepEqual(readFileSync(join(f.dir,String(row?.path))),bytes);
  assert.equal(f.db.prepare('SELECT 1 FROM zotero_sync_attachment_forks').get(),undefined);
  assert.equal(f.cloud.storageCalls,0);
});

test('a Desktop library imported after syncing remembers a unique DOI match across later imports and syncs', async (t) => {
  const f = fixture(t), desktop = fixture(t), online = 'AAAA2222', incoming = 'BBBB2222', note = 'CCCC2222';
  const ref = { itemType: 'journalArticle', title: 'Import order', DOI: '10.1234/order' };
  f.cloud.save(online, { ...ref, publicationTitle: 'Online journal' });
  assert.equal((await f.first()).phase, 'Up to date');
  await desktop.write({ key: incoming, ...ref, volume: '6' });
  await desktop.write({ key: note, itemType: 'note', parentItem: incoming, note: 'Imported note' });
  const copy = join(desktop.dir, 'Desktop');
  python('export_zotero.py', ['--data', desktop.dir, '--output', copy]);
  for (let i = 0; i < 2; i++) {
    await browserImport(f, copy, false, true);
    const state = await f.run();
    assert.equal(state.phase, 'Up to date', state.detail);
  }
  assert.equal(f.cloud.items.size, 2);
  assert(!f.cloud.items.has(incoming));
  assert.equal(f.cloud.items.get(online)!.data.volume, '6');
  assert.equal(f.cloud.items.get(note)!.data.parentItem, online);
});

test('a recorded Desktop import match pairs with the existing online key before initial upload', async (t) => {
  const f = fixture(t), local = 'AAAA2222', online = 'BBBB2222', note = 'CCCC2222';
  await f.write({ key: local, itemType: 'book', title: 'Original', publisher: 'NAS' });
  await f.write({ key: note, itemType: 'note', parentItem: local, note: 'Annotation summary' });
  f.db.exec('CREATE TABLE zotero_import_matches(source TEXT PRIMARY KEY,target TEXT NOT NULL)');
  f.db.prepare('INSERT INTO zotero_import_matches VALUES(?,?)').run(online, local);
  f.cloud.save(online, { itemType: 'book', title: 'Original', place: 'Remote' });
  const result = await f.first();
  assert.equal(result.phase, 'Up to date', result.detail);
  assert(!f.cloud.items.has(local));
  assert.equal(f.cloud.items.get(note)!.data.parentItem, online);
  assert.equal(webEntity(f.db, 'items', local)!.data.place, 'Remote');
  await f.restart();
  const before = f.cloud.writes.length;
  await f.run();
  assert.equal(f.cloud.writes.length, before);
});

test('merging synchronized references deduplicates identical files and preserves annotations across sync and restart', async (t) => {
  const f = fixture(t), a = 'AAAA2222', b = 'BBBB2222', fileA = 'CCCC2222', fileB = 'DDDD2222';
  for (const [key, title] of [[a, 'First source'], [b, 'Second source']]) {
    await f.write({ key, itemType: 'journalArticle', title });
  }
  for (const [key, parent, noteKey] of [[fileA, a, 'EEEE2222'], [fileB, b, 'FFFF2222']]) {
    await f.write({
      key,
      parentItem: parent,
      itemType: 'attachment',
      linkMode: 'imported_file',
      filename: 'paper.pdf',
      contentType: 'application/pdf',
    });
    writeFileSync(join(f.dir, 'files', key), 'identical file contents');
    f.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(
      key,
      parent,
      'paper.pdf',
      'application/pdf',
      'files/' + key,
    );
    await f.write({
      key: noteKey,
      parentItem: key,
      itemType: 'annotation',
      annotationType: 'highlight',
      annotationText: noteKey,
    });
  }
  assert.equal((await f.first()).phase, 'Up to date', f.svc.status.detail);
  await mergeItems(f.db, {
    items: [a, b].map((key) => ({ key, version: webEntity(f.db, 'items', key)!.version })),
  }, f.dir);
  const result = await f.run();
  assert.equal(result.phase, 'Up to date', result.detail);
  const files = [...f.cloud.items.values()].filter((r) =>
    r.data.itemType === 'attachment' && !r.data.deleted
  );
  assert.equal(files.length, 1);
  assert.equal(files[0].data.parentItem, a);
  assert.equal(files[0].key, fileA);
  assert.equal(f.cloud.items.get(fileB)!.data.deleted, 1);
  for (const key of ['EEEE2222', 'FFFF2222']) {
    assert.equal(f.cloud.items.get(key)!.data.parentItem, files[0].key);
  }
  const before = f.cloud.writes.length;
  await f.restart();
  await f.run();
  assert.equal(f.cloud.writes.length, before);
  assert.equal(f.cloud.storageCalls, 0);
  assert.equal(webEntity(f.db, 'items', fileB)!.data.deleted, 1);
  for (const id of [fileA, fileB]) {
    assert.equal(readFileSync(join(f.dir, 'files', id), 'utf8'), 'identical file contents');
  }
  for (const key of ['EEEE2222', 'FFFF2222']) {
    const annotation = webEntity(f.db, 'items', key)!.data;
    assert.equal(annotation.parentItem, fileA);
    assert.equal(annotation.annotationText, key);
  }
});

test('an online file edit survives a concurrent permanent NAS deletion with its bytes and cloud annotations intact', async t => {
  const f = fixture(t, true), pdf = 'SURVIVE2', note = 'SURVIVE3';
  const bytes = Buffer.from('%PDF online content'), modified = Buffer.from('%PDF new cloud edition');
  const digest = (value: Buffer) => createHash('md5').update(value).digest('hex');
  f.cloud.save(pdf, { itemType: 'attachment', title: 'Original', linkMode: 'imported_file',
    filename: 'keep.pdf', contentType: 'application/pdf', md5: digest(bytes), mtime: 1000 });
  f.cloud.files.set(pdf, bytes);
  await f.first();
  const del = await webWrite(new Request('http://test/users/1/items/' + pdf, { method: 'DELETE',
    headers: { 'If-Unmodified-Since-Version': String(webEntity(f.db, 'items', pdf)!.version) } }), f.db, f.dir);
  assert.equal(del!.status, 204);
  f.cloud.save(pdf, { ...f.cloud.items.get(pdf)!.data, md5: digest(modified), mtime: 2000 });
  f.cloud.files.set(pdf, modified);
  f.cloud.save(note, { itemType: 'annotation', parentItem: pdf, annotationType: 'highlight', annotationText: 'New mark' });
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  const copy = String(f.db.prepare('SELECT copy FROM zotero_sync_conflict_copies WHERE original=?').get(pdf)!.copy);
  assert.equal(webEntity(f.db, 'items', pdf), null);
  assert.equal(webEntity(f.db, 'items', copy)!.data.title, 'Original');
  assert.equal(webEntity(f.db, 'items', note)!.data.parentItem, copy);
  assert.equal(f.cloud.items.get(note)!.data.parentItem, pdf);
  assert(!f.cloud.items.get(pdf)!.data.deleted);
  const path = String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(copy)!.path);
  assert.deepEqual(readFileSync(join(f.dir, path)), modified);
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  assert.equal(f.cloud.items.size, 2);
  assert.deepEqual(f.cloud.files.get(pdf), modified);
});

test('a local file-only edit survives an ordinary online removal under a new attachment key', async t => {
  const f = fixture(t, true), pdf = 'SURVIVE4';
  const bytes = Buffer.from('%PDF initial'), replacement = Buffer.from('%PDF local changes');
  f.cloud.save(pdf, { itemType: 'attachment', title: 'Source', linkMode: 'imported_file', filename: 'keep.pdf',
    contentType: 'application/pdf', md5: createHash('md5').update(bytes).digest('hex'), mtime: 1000 });
  f.cloud.files.set(pdf, bytes);
  await f.first();
  const local = String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(pdf)!.path);
  writeFileSync(join(f.dir, local), replacement);
  f.cloud.remove(pdf);
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  const copy = String(f.db.prepare('SELECT copy FROM zotero_sync_conflict_copies WHERE original=?').get(pdf)!.copy);
  assert.equal(webEntity(f.db, 'items', pdf)!.data.deleted, 1);
  assert(!f.cloud.items.has(pdf));
  assert.deepEqual(f.cloud.files.get(copy), replacement);
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  assert.equal(f.cloud.items.size, 1);
});

test('emptying online trash retains the managed NAS file', async (t) => {
  const f = fixture(t), a = 'AAAA2222';
  await f.write({
    key: a,
    itemType: 'attachment',
    filename: 'notes.pdf',
    contentType: 'application/pdf',
    linkMode: 'imported_file',
  });
  writeFileSync(join(f.dir, 'files/a.pdf'), 'NAS bytes');
  f.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(
    a,
    a,
    'notes.pdf',
    'application/pdf',
    'files/a.pdf',
  );
  await f.first();
  f.cloud.remove(a);
  const state = await f.run();
  assert.equal(state.phase, 'Up to date', state.detail);
  assert.equal(webEntity(f.db, 'items', a)!.data.deleted, 1);
  assert.equal(readFileSync(join(f.dir, 'files/a.pdf'), 'utf8'), 'NAS bytes');
  await f.run();
  assert(!f.cloud.items.has(a));
  assert.equal(f.cloud.storageCalls, 0);
});

test('resolving a same-field conflict retains the independent edits from both sides', async (t) => {
  const f = fixture(t), key = 'AAAA2222';
  await f.write({ key, itemType: 'book', title: 'Book' });
  await f.first();
  await f.write({ key, title: 'NAS title', publisher: 'NAS press' });
  f.cloud.save(key, { ...f.cloud.items.get(key)!.data, title: 'Web title', place: 'Remote city' });
  const result = await f.run();
  assert.equal(result.phase, 'Up to date', result.detail);
  const copy = String(f.db.prepare('SELECT copy FROM zotero_sync_conflict_copies WHERE original=?').get(key)!.copy);
  for (const [id, title] of [[key, 'Web title'], [copy, 'NAS title']]) {
    const online = f.cloud.items.get(id)!.data, local = webEntity(f.db, 'items', id)!.data;
    assert.equal(online.title, title);
    assert.equal(local.title, title);
    assert.equal(online.publisher, 'NAS press');
    assert.equal(local.place, 'Remote city');
  }
  const writes = f.cloud.writes.length;
  await f.restart();
  await f.run();
  assert.equal(f.cloud.writes.length, writes);
  assert.equal(f.cloud.items.size, 2);
});

test('two clients preserve both editions across a lost cloud acknowledgment and restart', async t => {
  const first = fixture(t), second = fixture(t, false, 86400000, first.cloud), key = 'EDITKEY2';
  await first.write({ key, itemType: 'book', title: 'Original' });
  await first.first();
  second.svc.enable(true);
  await second.svc.settle();
  await second.run();
  await first.write({ key, title: 'Field edition', publisher: 'NAS press' });
  await second.write({ key, title: 'City edition', place: 'Boston' });
  await second.run();
  first.onResponse((url, init) => url.pathname.endsWith('/items') && init.method === 'POST', () => {
    throw new Error('Interrupted after cloud acceptance');
  });
  assert.match((await first.run()).detail, /Interrupted/);
  await first.restart();
  assert.equal((await first.run()).phase, 'Up to date');
  assert.equal((await second.run()).phase, 'Up to date');
  const copy = String(first.db.prepare('SELECT copy FROM zotero_sync_conflict_copies WHERE original=?').get(key)!.copy);
  for (const client of [first, second]) {
    const original = webEntity(client.db, 'items', key)!, counterpart = webEntity(client.db, 'items', copy)!;
    assert.equal(original.data.title, 'City edition');
    assert.equal(counterpart.data.title, 'Field edition');
    assert.equal(original.data.publisher, 'NAS press');
    assert.equal(counterpart.data.place, 'Boston');
  }
  assert.equal(first.cloud.items.size, 2);
});

test('an online merge before first sync cannot resurrect a retired key with unrelated metadata', async (t) => {
  const f = fixture(t), old = 'AAAA2222', keep = 'BBBB2222';
  await f.write({ key: old, itemType: 'book', title: 'Former title' });
  f.cloud.save(keep, {
    itemType: 'book',
    title: 'New title',
    relations: { 'dc:replaces': 'http://zotero.org/users/42/items/' + old },
  });
  const result = await f.first();
  assert.equal(result.phase, 'Up to date');
  assert(!f.cloud.items.has(old));
  const copy = String(f.db.prepare('SELECT copy FROM zotero_sync_conflict_copies WHERE original=?').get(old)!.copy);
  assert.equal(f.cloud.items.get(copy)!.data.title, 'Former title');
  assert.equal(webEntity(f.db, 'items', old)!.data.deleted, 1);
  assert.equal(webEntity(f.db, 'items', keep)!.data.title, 'New title');
});

test('changed first-sync plans require fresh confirmation before any online writes', async (t) => {
  const f = fixture(t), key = 'AAAA2222';
  await f.write({ key, itemType: 'book', title: 'Local' });
  f.svc.enable(true);
  await f.svc.settle();
  assert(f.svc.status.review);
  f.cloud.save('BBBB2222', { itemType: 'book', title: 'Later remote addition' });
  const pending = await f.run();
  assert(pending.review);
  assert.deepEqual(f.cloud.writes, []);
  assert.equal((await f.run()).phase, 'Up to date');
  assert.equal(f.cloud.items.get(key)!.data.title, 'Local');
});

test('storage authorization can reuse identical bytes for independent attachment records', async (t) => {
  const f = fixture(t, true);
  for (const [key, name] of [['AAAA2222', 'original.pdf'], ['BBBB2222', 'renamed.pdf']]) {
    await f.write({
      key,
      itemType: 'attachment',
      filename: name,
      contentType: 'application/pdf',
      linkMode: 'imported_file',
    });
    writeFileSync(join(f.dir, 'files', name), 'same PDF');
    f.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(
      key,
      key,
      name,
      'application/pdf',
      'files/' + name,
    );
  }
  const result = await f.first();
  assert.equal(result.phase, 'Up to date', result.detail);
  assert.equal(f.cloud.files.size, 2);
  assert.equal(f.cloud.bodyUploads, 1);
  await f.run();
  assert.equal(f.cloud.bodyUploads, 1);
});

test('cloud HTML keeps nested relative references and rebuilds the snapshot from editable files', async t => {
  const f = fixture(t, true), key = 'AAAA2222', name = 'Index.HTML', member = 'pages/' + name;
  const primary = Buffer.from('<link rel="stylesheet" href="../style/Main.css"><img src="https://example.org/image.png">');
  const entries = { [member]: primary, 'style/Main.css': Buffer.from('p { color: red }'), 'images/Figure.PNG': Buffer.from([0, 128, 255]) };
  const md5 = createHash('md5').update(primary).digest('hex');
  f.cloud.save(key, { itemType: 'attachment', linkMode: 'imported_url', contentType: 'text/html', filename: name,
    url: 'https://example.org/saved', md5, mtime: 1600000000000 });
  f.cloud.files.set(key, transportZip(entries));
  f.cloud.compressed.add(key);
  assert.equal((await f.first()).phase, 'Up to date', f.svc.status.detail);
  const row = f.db.prepare('SELECT name,mime,path FROM attachments WHERE id=?').get(key)!;
  assert.deepEqual([row.name, row.mime, readFileSync(join(f.dir, String(row.path)))], [name, 'text/html', primary]);
  assert.deepEqual([webEntity(f.db, 'items', key)!.data.md5, webEntity(f.db, 'items', key)!.data.url],
    [md5, 'https://example.org/saved']);
  assert.equal(f.db.prepare('SELECT primary_path FROM zotero_pdf_working WHERE id=?').get(key)?.primary_path, member);
  assert.equal(f.db.prepare('SELECT 1 FROM zotero_zip_formats WHERE id=?').get(key), undefined);
  const companions = f.db.prepare('SELECT member,path FROM zotero_pdf_members WHERE id=?').all(key);
  assert.equal(companions.length, 2);
  const files = readdirSync(join(f.dir, 'files'), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
  assert.deepEqual(files.map(entry => join(entry.parentPath, entry.name)).sort(),
    [row, ...companions].map(r => join(f.dir, String(r.path))).sort());
  for (const m of companions) assert.deepEqual(readFileSync(join(f.dir, String(m.path))), entries[String(m.member)]);
  // An equivalent upstream ZIP can have a different wire checksum and entry order.
  const reordered = transportZip(Object.fromEntries(Object.entries(entries).reverse()));
  assert.notDeepEqual(reordered, f.cloud.files.get(key));
  f.cloud.files.set(key, reordered);
  const css = companions.find(m => m.member === 'style/Main.css')!;
  entries['style/Main.css'] = Buffer.from('p { color: green }');
  writeFileSync(join(f.dir, String(css.path)), entries['style/Main.css']);
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  assert.deepEqual(unpackTransport(f.cloud.files.get(key)!), unpackTransport(transportZip(entries)));
  assert.equal(f.cloud.items.get(key)!.data.md5, md5);
  assert.equal(f.db.prepare('SELECT 1 FROM zotero_sync_file_copies WHERE source=?').get(key), undefined);
});

test('matching stored file downloads reuse verified NAS bytes while keeping annotations and file edits independent', async (t) => {
  const f = fixture(t, true),
    pdf = Buffer.from('shared PDF'),
    md5 = createHash('md5').update(pdf).digest('hex');
  for (const key of ['AAAA2222', 'BBBB2222']) {
    f.cloud.save(key, {
      itemType: 'attachment',
      linkMode: 'imported_file',
      filename: key + '.pdf',
      md5,
      contentType: 'application/pdf',
    });
    f.cloud.files.set(key, pdf);
  }
  const state = await f.first();
  assert.equal(state.phase, 'Up to date', state.detail);
  assert.equal(f.cloud.bodyDownloads, 1);
  const files = f.db.prepare('SELECT path FROM attachments ORDER BY id').all().map((r) =>
    join(f.dir, String(r.path))
  );
  assert.equal(files.length, 2);
  writeFileSync(files[0], 'revised PDF');
  assert.deepEqual(readFileSync(files[1]), pdf);
});

test('missing plain, wrapped, and HTML bundle files recover in place and upload a surviving edit', async t => {
  const f = fixture(t,true);
  const regular = 'AAAA2222', wrapped = 'BBBB2222', snapshot = 'CCCC2222';
  const docx = transportZip({'word/document.xml':Buffer.from('original document')});
  const blob = Buffer.from([0,255,9]), html = Buffer.from('<img src="figure.svg">');
  const figure = Buffer.from('<svg/>'), notes = Buffer.from('draft');
  function publish(key: string, filename: string, type: string, bytes: Buffer, members?: Record<string,Buffer>) {
    f.cloud.save(key,{itemType:'attachment',linkMode:'imported_file',filename,contentType:type,
      md5:createHash('md5').update(bytes).digest('hex'),mtime:22});
    f.cloud.files.set(key,members ? transportZip(members) : bytes);
    if (members) f.cloud.compressed.add(key);
  }
  publish(regular,'paper.docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document',docx);
  publish(wrapped,'binary','application/octet-stream',blob,{'data/binary':blob});
  publish(snapshot,'index.html','text/html',html,{'index.html':html,'figure.svg':figure,'notes.txt':notes});
  assert.equal((await f.first()).phase,'Up to date',f.svc.status.detail);
  const path = (key: string) => join(f.dir,String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(key)?.path));
  const member = (name: string) => join(f.dir,String(f.db.prepare('SELECT path FROM zotero_pdf_members WHERE id=? AND member=?').get(snapshot,name)?.path));
  const files = [path(regular),path(wrapped),path(snapshot),member('figure.svg')];
  f.cloud.files.set(wrapped,transportZip({'new-folder/binary':blob}));
  writeFileSync(member('notes.txt'),'edited locally');
  for (const file of files) unlinkSync(file);
  await f.restart();
  assert.equal((await f.run()).phase,'Up to date',f.svc.status.detail);
  for (const [i, bytes] of [docx,blob,html,figure].entries()) assert.deepEqual(readFileSync(files[i]),bytes);
  assert.equal(readFileSync(member('notes.txt'),'utf8'),'edited locally');
  assert.equal(unpackTransport(f.cloud.files.get(snapshot)!)['notes.txt'],Buffer.from('edited locally').toString('base64'));
  const uploads = f.cloud.bodyUploads, downloads = f.cloud.bodyDownloads;
  await f.restart();
  assert.equal((await f.run()).phase,'Up to date',f.svc.status.detail);
  assert.equal(f.cloud.bodyUploads,uploads);
  assert.equal(f.cloud.bodyDownloads,downloads);
});

test('missing bytes retain their receipt on a checksum mismatch and recover across metadata edits', async t => {
  const f = fixture(t,true), id = 'AAAA2222', name = 'dataset.dat', original = Buffer.from('verified');
  const data = {itemType:'attachment',linkMode:'imported_file',filename:name,contentType:'application/octet-stream',
    md5:createHash('md5').update(original).digest('hex'),mtime:1};
  f.cloud.save(id,data);
  f.cloud.files.set(id,original);
  assert.equal((await f.first()).phase,'Up to date',f.svc.status.detail);
  assert.equal((await f.run()).phase,'Up to date',f.svc.status.detail);
  const relative = String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(id)?.path);
  const path = join(f.dir,relative);
  const receipt = () => f.db.prepare('SELECT * FROM zotero_sync_files WHERE key=?').get(id);
  const agreed = receipt();
  unlinkSync(path);
  f.cloud.files.delete(id);
  assert.match((await f.run()).detail,/NAS backup/);
  f.cloud.files.set(id,Buffer.from('invalid replacement'));
  await f.restart();
  assert.match((await f.run()).detail,/NAS backup/);
  assert.equal(existsSync(path),false);
  f.cloud.files.set(id,original);
  f.db.prepare('UPDATE zotero_sync_digests SET sha=? WHERE key=?').run(createHash('sha256').update('unpublished edit').digest('hex'),id);
  await f.restart();
  assert.match((await f.run()).detail,/NAS backup/);
  assert.deepEqual(receipt(),agreed);
  assert.equal(existsSync(path),false);
  f.db.prepare('DELETE FROM zotero_sync_digests WHERE key=?').run(id);
  f.cloud.save(id,{...data,title:'changed record',mtime:2});
  await f.restart();
  assert.equal((await f.run()).phase,'Up to date',f.svc.status.detail);
  assert.deepEqual(readFileSync(path),original);
  assert.equal(webEntity(f.db,'items',id)?.data.title,'changed record');
  assert.equal(receipt()?.version,f.cloud.items.get(id)?.version);
  assert.equal(receipt()?.sha,agreed?.sha);
  assert.equal(f.cloud.bodyUploads,0);
});

test('missing companion requires a NAS backup after an observed edit or a changed online ZIP', async t => {
  const f = fixture(t,true), id = 'AAAA2222', html = Buffer.from('page'), name = 'page.htm';
  const data = {itemType:'attachment',linkMode:'imported_url',filename:name,contentType:'text/html',
    md5:createHash('md5').update(html).digest('hex')};
  f.cloud.save(id,data);
  f.cloud.compressed.add(id);
  const archive = transportZip({[name]:html, 'pict.png':Buffer.from('picture'), 'keep.txt':Buffer.from('keep')});
  f.cloud.files.set(id,archive);
  assert.equal((await f.first()).phase,'Up to date',f.svc.status.detail);
  const member = (name: string) => join(f.dir,String(f.db.prepare('SELECT path FROM zotero_pdf_members WHERE id=? AND member=?').get(id,name)?.path));
  const path = member('pict.png'), survivor = member('keep.txt');
  writeFileSync(path,'edited picture');
  f.onResponse((url,init) => url.pathname.endsWith('/file') && init.method !== 'POST', () => {
    throw new Error('The storage service is offline.');
  });
  assert.match((await f.run()).detail,/offline/);
  unlinkSync(path);
  await f.restart();
  assert.match((await f.run()).detail,/NAS backup/);
  assert.equal(existsSync(path),false);
  f.cloud.files.set(id,transportZip({[name]:html, 'keep.txt':Buffer.from('changed')})); // Same item version and primary MD5
  await f.restart();
  assert.match((await f.run()).detail,/NAS backup/);
  assert.equal(readFileSync(survivor,'utf8'),'keep');
  assert.equal(f.cloud.bodyUploads,0);
});

test('verified missing working files survive recompression and independent cloud edits', async t => {
  const f = fixture(t,true), id = 'AAAA2222', html = Buffer.from('page');
  const old = {'page.html':html,'keep.txt':Buffer.from('same'),'figure.png':Buffer.from('figure')};
  const data = {itemType:'attachment',linkMode:'imported_url',filename:'page.html',contentType:'text/html',
    md5:createHash('md5').update(html).digest('hex')};
  f.cloud.save(id,data);
  f.cloud.compressed.add(id);
  f.cloud.files.set(id,transportZip(old));
  assert.equal((await f.first()).phase,'Up to date',f.svc.status.detail);
  const member = (name: string) => join(f.dir,String(f.db.prepare('SELECT path FROM zotero_pdf_members WHERE id=? AND member=?').get(id,name)?.path));
  const keep = member('keep.txt'), figure = member('figure.png');
  const wire = transportZip({'figure.png':old['figure.png'],'keep.txt':old['keep.txt'],'page.html':html});
  assert.notDeepEqual(wire,f.cloud.files.get(id));
  f.cloud.files.set(id,wire);
  unlinkSync(keep);
  await f.restart();
  assert.equal((await f.run()).phase,'Up to date',f.svc.status.detail);
  assert.equal(readFileSync(keep,'utf8'),'same');

  unlinkSync(keep);
  unlinkSync(figure);
  const next = {...old,'page.html':Buffer.from('new page'),'figure.png':Buffer.from('new online picture')};
  f.cloud.files.set(id,transportZip(next));
  f.cloud.save(id,{...data,md5:createHash('md5').update(next['page.html']).digest('hex'),mtime:1234});
  const receipt = () => f.db.prepare('SELECT * FROM zotero_sync_files WHERE key=?').get(id);
  const agreed = receipt();
  await f.restart();
  const hold = (await f.run()).detail;
  assert.match(hold,/NAS backup/);
  assert.ok(hold.includes('figure.png'));
  assert.ok(!hold.includes('keep.txt'));
  assert.equal(readFileSync(keep,'utf8'),'same');
  assert.equal(existsSync(figure),false);
  assert.deepEqual(receipt(),agreed);
  assert.equal(f.cloud.bodyUploads,0);
  // A matching copy returns for the last missing member. The independent
  // online primary edit can now sync normally with the complete attachment.
  f.cloud.files.set(id,transportZip({...next,'figure.png':old['figure.png']}));
  await f.restart();
  assert.equal((await f.run()).phase,'Up to date',f.svc.status.detail);
  assert.deepEqual(readFileSync(member('figure.png')),old['figure.png']);
  const primary = join(f.dir,String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(id)?.path));
  assert.deepEqual(readFileSync(primary),next['page.html']);
  assert.equal(readFileSync(member('keep.txt'),'utf8'),'same');
  assert.equal(f.cloud.bodyUploads,0);
});

test('a primary MD5 alone cannot restore a lost working primary when the common tree diverges', async t => {
  const f = fixture(t,true), key = 'AAAA2222', primary = Buffer.from('same primary');
  const online = (style: string) => f.cloud.files.set(key,transportZip({'index.html':primary,'style.css':Buffer.from(style)}));
  f.cloud.save(key,{itemType:'attachment',linkMode:'imported_url',filename:'index.html',contentType:'text/html',
    md5:createHash('md5').update(primary).digest('hex')});
  f.cloud.compressed.add(key);
  online('initial');
  assert.equal((await f.first()).phase,'Up to date',f.svc.status.detail);
  // A pre-upgrade catalog records the aggregate tree and the primary's MD5.
  f.db.prepare('DELETE FROM zotero_sync_member_hashes WHERE id=?').run(key);
  const path = join(f.dir,String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(key)?.path));
  unlinkSync(path);
  online('different');
  await f.restart();
  assert.match((await f.run()).detail,/NAS backup/);
  assert.equal(existsSync(path),false);
  assert.equal(f.cloud.bodyUploads,0);
  online('initial');
  await f.restart();
  assert.equal((await f.run()).phase,'Up to date',f.svc.status.detail);
  assert.deepEqual(readFileSync(path),primary);
});

test('a concurrent NAS occupant, revoked file access, or online Trash takes precedence over missing-file recovery', async t => {
  const f = fixture(t,true), id = 'AAAA2222', parent = 'BBBB2222', bytes = Buffer.from('cloud');
  f.cloud.save(parent,{itemType:'book',title:'parent'});
  const data = {itemType:'attachment',parentItem:parent,linkMode:'imported_file',filename:'data.csv',contentType:'text/csv',
    md5:createHash('md5').update(bytes).digest('hex')};
  f.cloud.save(id,data);
  f.cloud.files.set(id,bytes);
  assert.equal((await f.first()).phase,'Up to date',f.svc.status.detail);
  const path = join(f.dir,String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(id)?.path));
  unlinkSync(path);
  f.onResponse(url => url.hostname === 'storage.example', () => writeFileSync(path,'concurrent local file',{flag:'wx'}));
  await f.run();
  assert.equal(readFileSync(path,'utf8'),'concurrent local file');
  const uploads = f.cloud.bodyUploads;
  unlinkSync(path);
  await f.restart();
  f.onResponse(url => url.hostname === 'storage.example', () => f.cloud.setFileAccess(false));
  assert.match((await f.run()).detail,/NAS backup/);
  assert.equal(existsSync(path),false);
  f.cloud.setFileAccess(true);
  await f.restart();
  f.onResponse(url => url.hostname === 'storage.example', () => f.cloud.save(parent,{itemType:'book',title:'parent',deleted:1}));
  await f.run();
  assert.equal(existsSync(path),false);
  await f.restart();
  await f.run();
  assert.equal(existsSync(path),false);
  assert.equal(f.cloud.bodyUploads,uploads);
});

test('old raw transport ZIPs and separate legacy PDF archives recover their original bytes and paths', async t => {
  const f = fixture(t,true), opaque = 'AAAA2222', legacy = 'BBBB2222';
  const html = Buffer.from('page'), pdf = Buffer.from('pdf');
  const pageArchive = transportZip({'index.html':html,'extra.txt':Buffer.from('extra')});
  const pdfArchive = transportZip({'paper.pdf':pdf,'figure.svg':Buffer.from('figure')});
  const row = f.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)');
  const paths = ['files/original-page.zip','files/original.pdf','files/original-pdf.zip'];
  const bytes = [pageArchive,pdf,pdfArchive];
  paths.forEach((path,i) => writeFileSync(join(f.dir,path),bytes[i]));
  await f.write({key:opaque,itemType:'attachment',linkMode:'imported_url',filename:'index.html',contentType:'text/html'});
  row.run(opaque,opaque,'index.html.zip','application/zip',paths[0]);
  f.db.exec('CREATE TABLE zotero_zip_formats(id TEXT PRIMARY KEY,primaryPath TEXT,contentType TEXT)');
  f.db.prepare('INSERT INTO zotero_zip_formats VALUES(?,?,?)').run(opaque,'index.html','text/html');
  await f.write({key:legacy,itemType:'attachment',linkMode:'imported_file',filename:'paper.pdf',contentType:'application/pdf'});
  row.run(legacy,legacy,'paper.pdf','application/pdf',paths[1]);
  f.db.prepare('INSERT INTO zotero_pdf_bundles VALUES(?,?,?,?,?)').run(legacy,'paper.pdf',paths[2],
    createHash('sha256').update(pdfArchive).digest('hex'),createHash('md5').update(pdf).digest('hex'));
  assert.equal((await f.first()).phase,'Up to date',f.svc.status.detail);
  assert.equal((await f.run()).phase,'Up to date',f.svc.status.detail);
  const uploads = f.cloud.bodyUploads;
  paths.forEach(path => unlinkSync(join(f.dir,path)));
  await f.restart();
  assert.equal((await f.run()).phase,'Up to date',f.svc.status.detail);
  paths.forEach((path,i) => assert.deepEqual(readFileSync(join(f.dir,path)),bytes[i]));
  assert.equal(f.cloud.bodyUploads,uploads);
});

test('upload quota preserves an edited NAS file while another attachment recovers from storage', async t => {
  const cloud = mockZotero(), source = cloud.fetcher;
  const edited = 'AAAA2222', missing = 'BBBB2222', original = Buffer.from('common bytes');
  cloud.fetcher = (input, init) => new URL(String(input)).pathname.endsWith('/' + edited + '/file') && init?.method === 'POST'
    ? Promise.resolve(new Response(null,{status:413})) : source(input,init);
  const f = fixture(t,true,86400000,cloud);
  for (const key of [edited,missing]) {
    cloud.save(key,{itemType:'attachment',linkMode:'imported_file',filename:key + '.bin',contentType:'application/octet-stream',
      md5:createHash('md5').update(original).digest('hex')});
    cloud.files.set(key,original);
  }
  assert.equal((await f.first()).phase,'Up to date',f.svc.status.detail);
  const path = (key: string) => join(f.dir,String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(key)?.path));
  writeFileSync(path(edited),'pending upload');
  unlinkSync(path(missing));
  assert.match((await f.run()).detail,/quota/);
  assert.equal(readFileSync(path(edited),'utf8'),'pending upload');
  assert.deepEqual(readFileSync(path(missing)),original);
  assert.deepEqual(cloud.files.get(edited),original);
  assert.equal(cloud.bodyUploads,0);
});
