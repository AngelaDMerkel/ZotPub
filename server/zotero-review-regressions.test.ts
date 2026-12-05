import test from 'node:test';
import { constants as sqlite, DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { recoverSyncParts } from './zotero-files.ts';
import { NoteLinks } from './note-links.ts';
import { fixture, python } from './test-support/zotero.ts';
import { webEntity } from './web-read.ts';
const a = 'AAAA2222', b = 'BBBB2222', c = 'CCCC2222', d = 'DDDD2222';
type Fixture = ReturnType<typeof fixture>;
const state = (f: Fixture, key: string) => webEntity(f.db, 'items', key)!.data;
function choose(f: Fixture, kind: string, key: string, side: string) {
  const [row] = JSON.parse(python('zotero_sync_review.py', ['--data', f.dir, 'show', kind, key]));
  python('zotero_sync_review.py', [
    '--data',
    f.dir,
    'resolve',
    kind,
    key,
    '--revision',
    row.revision,
    '--keep',
    side,
  ]);
}
test('an incoming key whose NAS spelling is bound to another online book gets its own durable identity', async (t) => {
  const f = fixture(t);
  await f.write({ key: a, itemType: 'book', title: 'First' });
  f.db.exec('CREATE TABLE zotero_import_matches(source TEXT PRIMARY KEY,target TEXT)');
  f.db.prepare('INSERT INTO zotero_import_matches VALUES(?,?)').run(b, a);
  f.cloud.save(b, { itemType: 'book', title: 'First' });
  await f.first();
  f.cloud.save(a, { itemType: 'book', title: 'Second' });
  f.cloud.save(c, { itemType: 'note', parentItem: a, note: 'Second book' });
  await f.run();
  await f.restart();
  await f.run();
  assert.equal(state(f, a).title, 'First');
  assert.notEqual(state(f, c).parentItem, a);
  assert.equal(state(f, state(f, c).parentItem).title, 'Second');
  assert.equal(f.cloud.items.get(b)!.data.title, 'First');
  assert.equal(f.cloud.items.get(a)!.data.title, 'Second');
});
test('foreign account-one relations remain distinct from same-key local relations after edit and restart', async (t) => {
  const f = fixture(t);
  const foreign = 'http://zotero.org/users/1/items/' + b, own = foreign.replace('/1/', '/42/');
  f.cloud.save(a, { itemType: 'book', title: 'Refs', relations: { 'dc:relation': [own, foreign] } });
  await f.first();
  await f.write({ key: a, title: 'New title' });
  await f.restart();
  await f.run();
  assert.deepEqual([...f.cloud.items.get(a)!.data.relations['dc:relation']].sort(), [foreign, own].sort());
});
test('detaching a file-only attachment into a collection saves persistent membership', async (t) => {
  const f = fixture(t);
  await f.write({ key: a, itemType: 'book', title: 'Parent' });
  writeFileSync(join(f.dir, 'files/p.pdf'), 'paper');
  f.db.prepare("INSERT INTO attachments VALUES(?,?,'p.pdf','application/pdf','files/p.pdf')").run(b, a);
  f.cloud.save(c, { name: 'New collection' }, f.cloud.collections);
  await f.first();
  f.cloud.save(b, { ...f.cloud.items.get(b)!.data, parentItem: false, collections: [c] });
  await f.run();
  await f.run();
  assert.deepEqual(state(f, b).collections, [c]);
  assert.deepEqual(f.cloud.items.get(b)!.data.collections, [c]);
});
test('first sync assigns stable identities to historical unkeyed notes and absent annotation parents', async (t) => {
  const f = fixture(t);
  await f.write({ key: a, itemType: 'book', title: 'Source' });
  f.db.prepare("UPDATE items SET data=json_set(data,'$.notes',json(?),'$.annotations',json(?)) WHERE id=?")
    .run(
      JSON.stringify(['Legacy note', { note: 'Second note' }]),
      JSON.stringify([{ key: c, parentItem: b, annotationType: 'highlight', annotationText: 'Mark' }]),
      a,
    );
  const before = f.db.prepare('SELECT data FROM items WHERE id=?').get(a)!.data;
  f.svc.enable(true);
  await f.svc.settle();
  assert.equal(f.db.prepare('SELECT data FROM items WHERE id=?').get(a)!.data, before);
  const result = await f.run();
  assert.equal(result.phase, 'Up to date', result.detail);
  const notes = [...f.cloud.items.values()].filter((r) => r.data.itemType === 'note');
  assert.equal(notes.length, 2);
  assert.equal(f.cloud.items.get(c)!.data.parentItem, b);
  assert.equal(f.cloud.items.get(b)!.data.parentItem, a);
  await f.restart();
  await f.run();
  assert.equal(f.cloud.items.size, 5);
});
test('orphan uploads from unsynced trash are deferred until the parent is restored', async (t) => {
  const f = fixture(t);
  await f.write({ key: a, itemType: 'book', title: 'Trash' });
  await f.write({ key: b, itemType: 'note', parentItem: a, note: 'Keep' });
  await f.write({ key: a, deleted: 1 });
  await f.first();
  assert.equal(f.cloud.items.size, 0);
  await f.write({ key: a, deleted: 0 });
  await f.run();
  assert.equal(f.cloud.items.get(b)!.data.parentItem, a);
});
test('both decisions on a collection deleted online are applied with membership changes', async (t) => {
  for (const side of ['local', 'remote']) {
    const f = fixture(t);
    f.cloud.save(a, { name: 'Shelf' }, f.cloud.collections);
    f.cloud.save(b, { itemType: 'book', title: 'Book' });
    await f.first();
    await f.write({ key: b, collections: [a] });
    f.cloud.removeCollection(a);
    assert.equal((await f.run()).phase, 'Review needed');
    choose(f, 'collections', a, side);
    const res = await f.run();
    assert.equal(res.phase, 'Up to date', res.detail);
    await f.run();
    assert.equal(f.cloud.collections.has(a), side === 'local');
    assert.deepEqual(state(f, b).collections, side === 'local' ? [a] : []);
  }
});
test('a retrieved standalone Connector PDF retains its payload, annotations and online parent', async (t) => {
  const f = fixture(t);
  await f.write({ key: a, itemType: 'attachment', title: 'Standalone', linkMode: 'imported_file' });
  f.db.prepare("INSERT INTO attachments VALUES(?,?,'paper.pdf','application/pdf','files/p.pdf')").run(b, a);
  await f.write({
    key: c,
    itemType: 'annotation',
    parentItem: b,
    annotationType: 'highlight',
    annotationText: 'Mark',
  });
  await f.first();
  f.cloud.save(d, { itemType: 'book', title: 'Retrieved metadata' });
  f.cloud.save(b, { ...f.cloud.items.get(b)!.data, parentItem: d });
  const res = await f.run();
  assert.equal(res.phase, 'Up to date', res.detail);
  await f.restart();
  await f.run();
  assert.equal(state(f, a).parentItem, d);
  assert.equal(f.cloud.items.get(b)!.data.parentItem, d);
  assert.equal(state(f, c).parentItem, b);
  assert(!f.cloud.items.has(a));
});
test('note links remap the PDF key, highlight query and encoded annotation keys together', async (t) => {
  const f = fixture(t);
  await f.write({
    key: 'custom-pdf', itemType: 'attachment', linkMode: 'imported_file',
    filename: 'p.pdf', contentType: 'application/pdf',
  });
  await f.write({
    key: 'custom-ann',
    itemType: 'annotation',
    parentItem: 'custom-pdf',
    annotationType: 'highlight',
  });
  const payload = encodeURIComponent(
    JSON.stringify({ annotationKey: 'custom-ann', attachmentKey: 'custom-pdf' }),
  );
  await f.write({
    key: a,
    itemType: 'note',
    note:
      '<a href="zotero://open-pdf/library/items/custom-pdf?page=2&amp;annotation=custom-ann" data-annotation="' +
      payload + '">Go</a>',
  });
  await f.first();
  const rows = [...f.cloud.items.values()];
  const ann = rows.find((r) => r.data.itemType === 'annotation')!,
    file = rows.find((r) => r.data.itemType === 'attachment')!;
  const html = decodeURIComponent(f.cloud.items.get(a)!.data.note);
  assert(html.includes('annotation=' + ann.key));
  assert(html.includes('"annotationKey":"' + ann.key + '"'));
  assert(html.includes('/items/' + file.key));
  assert(html.includes('"attachmentKey":"' + file.key + '"'));
  assert(!html.includes('custom-'));
});
test('native date provenance distinguishes stored multipart dates from literal subsequent edits', async (t) => {
  const f = fixture(t), value = '2024-03-15 March 15, 2024';
  await f.write({ key: a, itemType: 'case', caseName: 'Case', dateDecided: value });
  f.db.exec('CREATE TABLE zotero_source_dates(id TEXT PRIMARY KEY,fields TEXT)');
  f.db.prepare('INSERT INTO zotero_source_dates VALUES(?,?)').run(a, JSON.stringify({ dateDecided: value }));
  f.cloud.save(a, { itemType: 'case', caseName: 'Case', dateDecided: 'March 15, 2024' });
  assert.equal((await f.first()).phase, 'Up to date');
  await f.write({ key: a, dateDecided: '2025-02-01 literal text' });
  await f.run();
  assert.equal(f.cloud.items.get(a)!.data.dateDecided, '2025-02-01 literal text');
});
test('new online items preserve the historical modification timestamp', async (t) => {
  const f = fixture(t);
  await f.write({ key: a, itemType: 'book', title: 'Old' });
  f.db.prepare('UPDATE items SET updated=? WHERE id=?').run('2011-01-02T03:04:05Z', a);
  await f.first();
  assert.equal(f.cloud.items.get(a)!.data.dateModified, '2011-01-02T03:04:05Z');
});
test('different immutable attachment storage modes retain each side’s representation', async (t) => {
  const f = fixture(t, true);
  await f.write({
    key: a,
    itemType: 'attachment',
    title: 'PDF',
    filename: 'paper.pdf',
    linkMode: 'imported_file',
  });
  f.cloud.save(a, {
    itemType: 'attachment',
    title: 'PDF',
    linkMode: 'linked_file',
    path: 'attachments:paper.pdf',
  });
  await f.first();
  await f.write({ key: a, title: 'Revised' });
  await f.run();
  await f.restart();
  await f.run();
  assert.equal(f.cloud.items.get(a)!.data.title, 'Revised');
  assert.equal(f.cloud.items.get(a)!.data.linkMode, 'linked_file');
  assert.equal(state(f, a).linkMode, 'imported_file');
  assert.equal(f.cloud.storageCalls, 0);
});

function archive(path: string, asset: string) {
  execFileSync('python3', [
    '-c',
    "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('index.html','Primary'); z.writestr('asset',sys.argv[2]); z.close()",
    path,
    asset,
  ]);
}
const checksum = (v: string) => createHash('md5').update(v).digest('hex');
test('snapshot metadata may be renamed independently of its primary archive member', async (t) => {
  const f = fixture(t, true);
  const zip = join(f.dir, 'fixture.zip');
  archive(zip, 'one');
  f.cloud.save(a, {
    itemType: 'attachment',
    linkMode: 'imported_url',
    filename: 'index.html',
    contentType: 'text/html',
    md5: checksum('Primary'),
    mtime: 100,
  });
  f.cloud.compressed.add(a);
  f.cloud.files.set(a, readFileSync(zip));
  await f.first();
  f.cloud.save(a, { ...f.cloud.items.get(a)!.data, filename: 'renamed.html' });
  await f.run();
  await f.restart();
  await f.run();
  assert.equal(f.cloud.items.get(a)!.data.filename, 'renamed.html');
  assert.equal(f.db.prepare('SELECT primaryPath FROM zotero_zip_formats').get()!.primaryPath, 'index.html');
  assert.equal(f.cloud.bodyDownloads, 1);
  // No data changes: neither primary decompression results nor accepted-byte receipts need writing.
  f.db.exec(
    "CREATE TEMP TRIGGER no_hash BEFORE INSERT ON zotero_sync_primary_hashes BEGIN SELECT RAISE(ABORT,'unnecessary rehash');END;CREATE TEMP TRIGGER no_receipt BEFORE INSERT ON zotero_sync_files BEGIN SELECT RAISE(ABORT,'unnecessary receipt');END;",
  );
  const idle = await f.run();
  assert.equal(idle.phase, 'Up to date', idle.detail);
  f.db.exec('DROP TRIGGER no_hash; DROP TRIGGER no_receipt');
  const stored = join(f.dir, String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(a)!.path));
  archive(stored, 'updated secondary');
  const uploaded = await f.run();
  assert.equal(uploaded.phase, 'Up to date', uploaded.detail);
  writeFileSync(zip, f.cloud.files.get(a)!);
  const members = (path: string) =>
    execFileSync(
      'python3',
      ['-c', 'import sys,zipfile;print(zipfile.ZipFile(sys.argv[1]).namelist())', path],
      { encoding: 'utf8' },
    );
  assert.match(members(zip), /renamed.html/);
  assert.match(members(stored), /index.html/);
  const receipt = f.db.prepare('SELECT archiveMD5 FROM zotero_sync_files WHERE key=?').get(a)!;
  assert.equal(receipt.archiveMD5, createHash('md5').update(f.cloud.files.get(a)!).digest('hex'));
  assert.notEqual(receipt.archiveMD5, createHash('md5').update(readFileSync(stored)).digest('hex'));
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date');
  assert.equal(f.cloud.bodyDownloads, 1);
  assert.match(members(stored), /index.html/);
});
test('snapshot review choices expire when only the online secondary resources change', async (t) => {
  const f = fixture(t, true), zip = join(f.dir, 'example.zip');
  archive(zip, 'one');
  const md5 = checksum('Primary');
  f.cloud.save(a, {
    itemType: 'attachment',
    linkMode: 'imported_url',
    filename: 'index.html',
    contentType: 'text/html',
    md5,
    mtime: 100,
  });
  f.cloud.compressed.add(a);
  f.cloud.files.set(a, readFileSync(zip));
  await f.first();
  const local = join(f.dir, String(f.db.prepare('SELECT path FROM attachments').get()!.path));
  archive(local, 'NAS');
  archive(zip, 'web');
  f.cloud.files.set(a, readFileSync(zip));
  f.cloud.save(a, { ...f.cloud.items.get(a)!.data, mtime: 200 });
  assert.match((await f.run()).detail, /Different attachment/);
  choose(f, 'files', a, 'local');
  archive(zip, 'new online asset');
  f.cloud.files.set(a, readFileSync(zip));
  f.cloud.save(a, { ...f.cloud.items.get(a)!.data, mtime: 300 });
  await f.restart();
  assert.match((await f.run()).detail, /Different attachment/);
  assert.equal(f.cloud.bodyUploads, 0);
  assert.deepEqual(f.cloud.files.get(a), readFileSync(zip));
});
test('an expired worker cleans only its own download, leaving a new lease holder’s staged file intact', async (t) => {
  const f = fixture(t, true);
  f.cloud.save(a, {
    itemType: 'attachment',
    linkMode: 'imported_file',
    filename: 'a.pdf',
    contentType: 'application/pdf',
    md5: checksum('x'),
  });
  f.cloud.files.set(a, Buffer.from('x'));
  const part = 'files/other-worker.sync';
  f.onResponse((url) => url.hostname === 'storage.example', () => {
    f.db.prepare("UPDATE zotero_sync_lease SET owner='other',expires=unixepoch()+60").run();
    f.db.prepare('INSERT INTO zotero_sync_parts VALUES(?)').run(part);
    writeFileSync(join(f.dir, part), 'new worker');
  });
  await f.first();
  assert(existsSync(join(f.dir, part)));
  assert.equal(f.db.prepare('SELECT path FROM zotero_sync_parts').get()!.path, part);
});
test('first confirmation includes storage estimates and only accepts the token of the current comparison', async (t) => {
  const f = fixture(t, true);
  await f.write({
    key: a,
    itemType: 'attachment',
    linkMode: 'imported_file',
    contentType: 'application/pdf',
    filename: 'a.pdf',
  });
  writeFileSync(join(f.dir, 'files/a.pdf'), '12345678');
  f.db.prepare("INSERT INTO attachments VALUES(?,?,'a.pdf','application/pdf','files/a.pdf')").run(a, a);
  f.svc.enable(true);
  await f.svc.settle();
  const one = f.svc.status.comparison!;
  assert.equal(one.files!.uploads, 1);
  assert.equal(one.files!.bytes, 8);
  writeFileSync(join(f.dir, 'files/a.pdf'), 'longer content');
  f.svc.run(one.token);
  await f.svc.settle();
  const two = f.svc.status.comparison!;
  assert.notEqual(two.token, one.token);
  assert.equal(two.files!.bytes, 14);
  f.svc.run(one.token);
  await f.svc.settle();
  assert(f.svc.status.review);
  assert.equal(f.cloud.writes.length, 0);
  f.svc.run();
  await f.svc.settle();
  assert(f.svc.status.review);
  f.svc.run(two.token);
  await f.svc.settle();
  assert.equal(f.cloud.bodyUploads, 1);
});
test('a permanently rejected collection is reviewable while unrelated records sync', async (t) => {
  const f = fixture(t);
  await f.write({ key: a, name: 'Rejected shelf' }, 'collections');
  await f.write({ key: b, itemType: 'book', title: 'Needs shelf', collections: [a] });
  f.cloud.save(c, { itemType: 'book', title: 'Online book' });
  await f.write({ key: d, itemType: 'book', title: 'NAS book' });
  f.cloud.rejectAlways.add(a);
  const result = await f.first();
  assert.equal(result.phase, 'Review needed', result.detail);
  assert(!f.cloud.items.has(b));
  assert(f.cloud.items.has(d));
  assert.equal(state(f, c).title, 'Online book');
  const [conflict] = JSON.parse(python('zotero_sync_review.py', ['--data', f.dir, 'show', 'collections', a]));
  assert.match(conflict.reason, /Invalid field/);
  await f.run();
  assert(!f.cloud.collections.has(a));
  f.cloud.rejectAlways.clear();
  await f.write({ key: a, name: 'Corrected shelf' }, 'collections');
  assert.equal((await f.run()).phase, 'Up to date');
  assert(f.cloud.items.has(b));
});

test('a legacy paired catalog upgrades its foreign relations once and accepts later NAS links to the same key', async (t) => {
  const f = fixture(t),
    foreign = 'http://zotero.org/users/1/items/' + b,
    own = foreign.replace('/1/', '/42/');
  f.cloud.save(a, { itemType: 'book', title: 'Ref', relations: { 'dc:relation': foreign } });
  await f.first();
  f.db.prepare("UPDATE items SET data=json_set(data,'$.relations',json(?)) WHERE id=?").run(
    JSON.stringify({ 'dc:relation': [foreign] }),
    a,
  );
  f.db.exec("DELETE FROM zotero_sync_migrations WHERE name='relation-owners'");
  await f.restart();
  await f.run();
  assert.deepEqual(f.cloud.items.get(a)!.data.relations['dc:relation'], foreign);
  await f.write({ key: a, relations: { 'dc:relation': [foreign] } });
  await f.run();
  assert.deepEqual(f.cloud.items.get(a)!.data.relations['dc:relation'], [own]);
});

test('the first comparison distinguishes a matched record, a previous merge, and held duplicate uploads', async (t) => {
  const f = fixture(t);
  const source = { itemType: 'journalArticle', title: 'Coast', DOI: '10.1234/example' };
  await f.write({ key: a, ...source });
  f.cloud.save(b, source);
  const known = {
    itemType: 'book',
    title: 'Merged source',
    relations: { 'dc:replaces': ['http://zotero.org/users/1/items/EEEE2222'] },
  };
  await f.write({ key: c, ...known });
  f.cloud.save(c, { ...known, relations: { 'dc:replaces': ['http://zotero.org/users/42/items/EEEE2222'] } });
  await f.write({
    key: d,
    itemType: 'attachment',
    parentItem: c,
    linkMode: 'imported_file',
    filename: 'shared.pdf',
  });
  f.cloud.save('FFFF2222', {
    itemType: 'attachment',
    parentItem: c,
    linkMode: 'imported_file',
    filename: 'shared.pdf',
  });
  f.svc.enable(true);
  await f.svc.settle();
  const review = f.svc.status.comparison!;
  assert.equal(review.matched, 1);
  assert.equal(review.previousMerges, 1);
  assert.equal(review.duplicateReferences, 1);
  assert.equal(review.duplicateFiles, 1);
  assert.equal(review.files, null);
  assert.deepEqual(f.cloud.writes, []);
});

test('a native date identified from an old import remains comparable after an online edit', async (t) => {
  const f = fixture(t);
  await f.write({ key: a, itemType: 'case', caseName: 'Example', dateDecided: '2024-03-15 March 15, 2024' });
  f.cloud.save(a, { itemType: 'case', caseName: 'Example', dateDecided: 'March 15, 2024' });
  assert.equal((await f.first()).phase, 'Up to date');
  f.cloud.save(a, { ...f.cloud.items.get(a)!.data, dateDecided: 'March 16, 2024' });
  await f.restart();
  const res = await f.run();
  assert.equal(res.phase, 'Up to date', res.detail);
  assert.equal(state(f, a).dateDecided, 'March 16, 2024');
});

test('fresh generated keys avoid the online manifest while earlier Desktop reservations still match', async (t) => {
  const f = fixture(t), collision = 'DDPMG8DJ';
  await f.write({ key: 'custom-paper', itemType: 'book', title: 'Local volume' });
  await f.write({ key: 'exported-paper', itemType: 'book', title: 'Export', publisher: 'Library' });
  f.db.exec(
    "CREATE TABLE zotero_desktop_keys(kind TEXT,source TEXT,desktop TEXT NOT NULL,PRIMARY KEY(kind,source),UNIQUE(kind,desktop));INSERT INTO zotero_desktop_keys VALUES('items','exported-paper','AAAA2222')",
  );
  f.cloud.save(collision, { itemType: 'book', title: 'Other volume' });
  f.cloud.save(a, { itemType: 'book', title: 'Export', place: 'Ottawa' });
  assert.equal((await f.first()).phase, 'Up to date');
  const key =
    f.db.prepare("SELECT desktop FROM zotero_desktop_keys WHERE source='custom-paper'").get()!.desktop;
  assert.notEqual(key, collision);
  assert.equal(f.cloud.items.get(String(key))!.data.title, 'Local volume');
  assert.equal(f.cloud.items.get(collision)!.data.title, 'Other volume');
  assert.equal(f.cloud.items.get(a)!.data.publisher, 'Library');
  assert.equal(state(f, 'exported-paper').place, 'Ottawa');
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date');
  assert.equal(f.cloud.items.size, 3);
});

test('ambiguous import receipts keep an edited local reference and child held across downloads and restart', async (t) => {
  const f = fixture(t);
  await f.write({ key: a, itemType: 'book', title: 'Red wood' });
  await f.write({ key: d, itemType: 'note', parentItem: a, note: 'Comment' });
  f.db.exec(
    "CREATE TABLE zotero_import_matches(source TEXT PRIMARY KEY,target TEXT);INSERT INTO zotero_import_matches VALUES('BBBB2222','AAAA2222'),('CCCC2222','AAAA2222')",
  );
  f.cloud.save(b, { itemType: 'book', title: 'Calcium' });
  f.cloud.save(c, { itemType: 'book', title: 'Sodium' });
  f.svc.enable(true);
  await f.svc.settle();
  assert.equal(f.svc.status.comparison!.duplicateReferences, 1);
  for (let i = 0; i < 2; i++) {
    assert.equal((await f.run()).phase, 'Review needed');
    assert.equal(f.cloud.items.size, 2);
    assert(!f.cloud.items.has(a) && !f.cloud.items.has(d));
    assert.match(
      String(f.db.prepare('SELECT reason FROM zotero_sync_conflicts WHERE key=?').get(a)!.reason),
      /BBBB2222, CCCC2222/,
    );
    await f.restart();
  }
  await f.run();
  await f.run();
  choose(f, 'items', a, 'local');
  assert.equal((await f.run()).phase, 'Up to date');
  assert.equal(f.cloud.items.get(d)!.data.parentItem, a);
});

test('group highlight keys and foreign personal highlights survive bidirectional note conversion', async (t) => {
  const f = fixture(t);
  await f.write({ key: 'custom-ann', itemType: 'book', title: 'Key reservation' });
  const annotation = (uri: string, key: string) =>
    '<p><span data-annotation="' +
    encodeURIComponent(JSON.stringify({ attachmentURI: uri, annotationKey: key })) + '">Text</span></p>';
  const group = 'http://zotero.org/groups/123/items/' + b;
  await f.write({ key: a, itemType: 'note', note: annotation(group, 'custom-ann') });
  assert.equal((await f.first()).phase, 'Up to date');
  assert.equal(f.cloud.items.get(a)!.data.note, annotation(group, 'custom-ann'));
  const cloudKey = String(
    f.db.prepare("SELECT desktop FROM zotero_desktop_keys WHERE source='custom-ann'").get()!.desktop,
  );
  const foreign = 'http://zotero.org/users/1/items/' + b, own = foreign.replace('/1/', '/42/');
  const cloudNote = annotation(group, cloudKey) + annotation(foreign, cloudKey) + annotation(own, cloudKey);
  f.cloud.save(a, { ...f.cloud.items.get(a)!.data, note: cloudNote });
  assert.equal((await f.run()).phase, 'Up to date');
  assert.equal(
    state(f, a).note,
    annotation(group, cloudKey) + annotation(foreign, cloudKey) + annotation(foreign, 'custom-ann'),
  );
  await f.write({ key: a, note: '<p>Edited</p>' + state(f, a).note });
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  assert.equal(f.cloud.items.get(a)!.data.note, '<p>Edited</p>' + cloudNote);
});

test('collection relation endpoints map both the collection key and account and preserve foreign owners', async (t) => {
  const f = fixture(t), local = 'http://zotero.org/users/1/collections/custom-folder';
  await f.write({ key: 'custom-folder', name: 'Target' }, 'collections');
  await f.write({ key: a, name: 'Source', relations: { 'owl:sameAs': [local] } }, 'collections');
  assert.equal((await f.first()).phase, 'Up to date');
  const target = [...f.cloud.collections.values()].find((r) => r.data.name === 'Target')!;
  const own = 'http://zotero.org/users/42/collections/' + target.key, foreign = own.replace('/42/', '/1/');
  assert.deepEqual(f.cloud.collections.get(a)!.data.relations['owl:sameAs'], [own]);
  f.cloud.save(
    a,
    { ...f.cloud.collections.get(a)!.data, relations: { 'owl:sameAs': [own, foreign] } },
    f.cloud.collections,
  );
  await f.run();
  const values = webEntity(f.db, 'collections', a)!.data.relations['owl:sameAs'];
  assert.deepEqual(values.sort(), [local, foreign.replace('://zotero', '://www.zotero')].sort());
  await f.restart();
  await f.write({ key: a, name: 'Edited' }, 'collections');
  await f.run();
  assert.deepEqual(f.cloud.collections.get(a)!.data.relations['owl:sameAs'].sort(), [own, foreign].sort());
});

test('a matching single-file snapshot discovers new archived resources and upgrades a legacy receipt', async (t) => {
  const f = fixture(t, true);
  const info = {
    itemType: 'attachment',
    linkMode: 'imported_url',
    filename: 'index.html',
    contentType: 'text/html',
  };
  await f.write({ key: a, ...info });
  writeFileSync(join(f.dir, 'files/index.html'), 'Primary');
  f.db.prepare("INSERT INTO attachments VALUES(?,?,'index.html','text/html','files/index.html')").run(a, a);
  f.cloud.files.set(a, Buffer.from('Primary'));
  f.cloud.save(a, { ...info, md5: checksum('Primary'), mtime: 100 });
  assert.equal((await f.first()).phase, 'Up to date');
  assert.equal(f.cloud.storageCalls, 1);
  assert.equal(f.cloud.bodyDownloads, 0);
  await f.run();
  assert.equal(f.cloud.storageCalls, 1);
  const zip = join(f.dir, 'online.zip');
  archive(zip, 'style.css contents');
  f.cloud.compressed.add(a);
  f.cloud.files.set(a, readFileSync(zip));
  f.cloud.save(a, { ...f.cloud.items.get(a)!.data, mtime: 200 });
  // An older server would already have acknowledged this mtime on the hash alone.
  f.db.exec('ALTER TABLE zotero_sync_files DROP COLUMN format;UPDATE zotero_sync_files SET mtime=200');
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date');
  const stored = f.db.prepare('SELECT path FROM attachments WHERE id=?').get(a)!;
  assert.deepEqual(readFileSync(join(f.dir, String(stored.path))), readFileSync(zip));
  await f.run();
  assert.equal(f.cloud.bodyDownloads, 1);
  assert.equal(f.cloud.storageCalls, 3); // The manual check reads the archive checksum without fetching its body.
});

test('first sync expands a matching HTML primary into the complete Zotero snapshot', async (t) => {
  const f = fixture(t, true), zip = join(f.dir, 'online.zip');
  const data = {
    itemType: 'attachment',
    linkMode: 'imported_url',
    filename: 'index.html',
    contentType: 'text/html',
  };
  await f.write({ key: a, ...data });
  writeFileSync(join(f.dir, 'files/index.html'), 'Primary');
  f.db.prepare("INSERT INTO attachments VALUES(?,?,'index.html','text/html','files/index.html')").run(a, a);
  archive(zip, 'missing image');
  f.cloud.save(a, { ...data, md5: checksum('Primary'), mtime: 100 });
  f.cloud.compressed.add(a);
  f.cloud.files.set(a, readFileSync(zip));
  assert.equal((await f.first()).phase, 'Up to date');
  const path = String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(a)!.path);
  assert.deepEqual(readFileSync(join(f.dir, path)), readFileSync(zip));
  assert.equal(f.cloud.storageCalls, 1);
  assert.equal(f.cloud.bodyUploads, 0);
});

test('a regular HTML file discovers an online archive even when the primary hash and mtime stay the same', async (t) => {
  const f = fixture(t, true);
  const data = {
    itemType: 'attachment',
    linkMode: 'imported_url',
    filename: 'index.html',
    contentType: 'text/html',
    md5: checksum('Primary'),
    mtime: 100,
  };
  f.cloud.save(a, data);
  f.cloud.files.set(a, Buffer.from('Primary'));
  await f.first();
  const zip = join(f.dir, 'new.zip');
  archive(zip, 'new assets');
  f.cloud.files.set(a, readFileSync(zip));
  f.cloud.compressed.add(a);
  f.cloud.save(a, data);
  assert.equal((await f.run()).phase, 'Up to date');
  const path = String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(a)!.path);
  assert.deepEqual(readFileSync(join(f.dir, path)), readFileSync(zip));
});

test('an unreadable snapshot does not block the next pending file or erase the previous receipt', async (t) => {
  const f = fixture(t, true), zip = join(f.dir, 'online.zip');
  archive(zip, 'asset');
  f.cloud.compressed.add(a);
  f.cloud.save(a, {
    itemType: 'attachment',
    linkMode: 'imported_url',
    filename: 'index.html',
    contentType: 'text/html',
    md5: checksum('Primary'),
    mtime: 100,
  });
  f.cloud.files.set(a, readFileSync(zip));
  assert.equal((await f.first()).phase, 'Up to date');
  const previous = f.db.prepare('SELECT * FROM zotero_sync_files WHERE key=?').get(a);
  const path = String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(a)!.path);
  writeFileSync(join(f.dir, path), 'damaged archive');
  f.cloud.save(b, {
    itemType: 'attachment',
    linkMode: 'imported_file',
    filename: 'b.pdf',
    contentType: 'application/pdf',
    md5: checksum('Healthy PDF'),
  });
  f.cloud.files.set(b, Buffer.from('Healthy PDF'));
  const result = await f.run();
  assert.equal(result.phase, 'Sync paused');
  assert.equal(
    readFileSync(
      join(f.dir, String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(b)!.path)),
      'utf8',
    ),
    'Healthy PDF',
  );
  assert.deepEqual(f.db.prepare('SELECT * FROM zotero_sync_files WHERE key=?').get(a), previous);
  assert.equal(readFileSync(join(f.dir, path), 'utf8'), 'damaged archive');
});

test('retiring a conflicted attachment clears its file review entry with transfers disabled', async (t) => {
  const f = fixture(t, true);
  const data = {
    itemType: 'attachment',
    linkMode: 'imported_file',
    filename: 'p.pdf',
    contentType: 'application/pdf',
  };
  f.cloud.save(a, { ...data, md5: checksum('one') });
  f.cloud.files.set(a, Buffer.from('one'));
  await f.first();
  const path = String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(a)!.path);
  writeFileSync(join(f.dir, path), 'local');
  f.cloud.save(a, { ...f.cloud.items.get(a)!.data, md5: checksum('two') });
  f.cloud.files.set(a, Buffer.from('two'));
  assert.match((await f.run()).detail, /Different attachment/);
  assert.equal(JSON.parse(python('zotero_sync_review.py', ['--data', f.dir, 'list', 'files'])).length, 1);
  await f.restart(false);
  f.cloud.remove(a);
  assert.equal((await f.run()).phase, 'Up to date');
  assert.deepEqual(JSON.parse(python('zotero_sync_review.py', ['--data', f.dir, 'list', 'files'])), []);
  assert.equal(readFileSync(join(f.dir, path), 'utf8'), 'local');
});

test('a clean metadata-only 304 skips cache reads and planning and still picks up either side changing', async (t) => {
  const f = fixture(t);
  f.cloud.save(a, { itemType: 'book', title: 'Online' });
  await f.first();
  await f.run();
  const reads = new Set<string>();
  f.db.setAuthorizer((op, table) => {
    if (op === sqlite.SQLITE_READ && table) reads.add(table);
    return sqlite.SQLITE_OK;
  });
  assert.equal((await f.run()).phase, 'Up to date');
  assert(!reads.has('zotero_sync_cache'));
  assert(!reads.has('zotero_sync_base'));
  f.db.setAuthorizer(null);
  await f.write({ key: a, title: 'NAS change' });
  await f.run();
  assert.equal(f.cloud.items.get(a)!.data.title, 'NAS change');
  f.cloud.save(a, { ...f.cloud.items.get(a)!.data, title: 'Online change' });
  await f.run();
  assert.equal(state(f, a).title, 'Online change');
});

test('a changed remote timestamp does not prevent uploading a local edit to a regular PDF', async (t) => {
  const f = fixture(t, true);
  const data = {
    itemType: 'attachment',
    linkMode: 'imported_file',
    filename: 'file.pdf',
    contentType: 'application/pdf',
    md5: checksum('Original'),
    mtime: 100,
  };
  f.cloud.save(a, data);
  f.cloud.files.set(a, Buffer.from('Original'));
  await f.first();
  const path = String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(a)!.path);
  writeFileSync(join(f.dir, path), 'New NAS content');
  f.cloud.save(a, { ...data, mtime: 200 });
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  assert.equal(f.cloud.files.get(a)!.toString(), 'New NAS content');
});

test('a local HTML edit cannot overwrite newly packaged remote assets with the same primary hash and time', async (t) => {
  const f = fixture(t, true);
  const data = {
    itemType: 'attachment',
    linkMode: 'imported_url',
    filename: 'index.html',
    contentType: 'text/html',
    md5: checksum('Primary'),
    mtime: 100,
  };
  f.cloud.save(a, data);
  f.cloud.files.set(a, Buffer.from('Primary'));
  await f.first();
  const path = String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(a)!.path);
  writeFileSync(join(f.dir, path), 'Edited local HTML');
  const zip = join(f.dir, 'new.zip');
  archive(zip, 'Added online');
  f.cloud.save(a, data);
  f.cloud.compressed.add(a);
  f.cloud.files.set(a, readFileSync(zip));
  assert.match((await f.run()).detail, /Different attachment contents/);
  assert.equal(readFileSync(join(f.dir, path), 'utf8'), 'Edited local HTML');
  assert.deepEqual(f.cloud.files.get(a), readFileSync(zip));
  assert.equal(f.cloud.bodyUploads, 0);
  choose(f, 'files', a, 'remote');
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date');
  assert.deepEqual(
    readFileSync(join(f.dir, String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(a)!.path))),
    readFileSync(zip),
  );
});

test('a regular PDF discovers supplemental files on a new object revision even with the same mtime', async (t) => {
  const f = fixture(t, true);
  const data = {
    itemType: 'attachment',
    linkMode: 'imported_file',
    filename: 'main.pdf',
    contentType: 'application/pdf',
    md5: checksum('Primary'),
    mtime: 100,
  };
  f.cloud.save(a, data);
  f.cloud.files.set(a, Buffer.from('Primary'));
  await f.first();
  const zip = join(f.dir, 'supplements.zip');
  execFileSync('python3', [
    '-c',
    "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],'w');z.writestr('main.pdf','Primary');z.writestr('extra.txt','new');z.close()",
    zip,
  ]);
  f.cloud.files.set(a, readFileSync(zip));
  f.cloud.compressed.add(a);
  f.cloud.save(a, data);
  assert.equal((await f.run()).phase, 'Up to date');
  const stored = String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(a)!.path);
  assert.equal(readFileSync(join(f.dir, stored), 'utf8'), 'Primary');
  const member = String(f.db.prepare('SELECT path FROM zotero_pdf_members WHERE id=? AND member=?').get(a,'extra.txt')!.path);
  assert.equal(readFileSync(join(f.dir, member), 'utf8'), 'new');
  assert.equal(f.cloud.bodyUploads, 0);
  assert.equal((await f.run()).phase, 'Up to date');
  assert.equal(f.cloud.bodyUploads, 0);
  writeFileSync(join(f.dir, member), 'edited supplement');

  writeFileSync(join(f.dir, stored), 'Edited primary');
  assert.equal((await f.run()).phase, 'Up to date');
  const uploaded = join(f.dir, 'published.zip');
  writeFileSync(uploaded, f.cloud.files.get(a)!);
  const unpacked = execFileSync('python3', ['-c',
    "import sys,zipfile,json; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps({n:z.read(n).decode() for n in z.namelist()}))",
    uploaded], {encoding:'utf8'});
  assert.deepEqual(JSON.parse(unpacked), {'main.pdf':'Edited primary','extra.txt':'edited supplement'});
  const uploads = f.cloud.bodyUploads;
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date');
  assert.equal(f.cloud.bodyUploads, uploads);
  assert.equal(f.db.prepare('SELECT md5 FROM web_file_hashes WHERE item=?').get(a)?.md5, checksum('Edited primary'));

});

test('recompression, legacy receipts and companion edits compare the logical PDF bundle', async t => {
  const f = fixture(t, true), zip = join(f.dir, 'remote.zip'), primary = 'Working PDF';
  function publish(asset: string, comment: string) {
    execFileSync('python3', ['-c',
      "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED); z.writestr('paper.pdf',sys.argv[2]); z.writestr('data/notes.txt',sys.argv[3]); z.comment=sys.argv[4].encode(); z.close()",
      zip, primary, asset, comment]);
    f.cloud.files.set(a, readFileSync(zip));
  }
  const data = { itemType: 'attachment', linkMode: 'imported_file', filename: 'paper.pdf',
    contentType: 'application/pdf', md5: checksum(primary), mtime: 100 };
  f.cloud.save(a, data);
  f.cloud.compressed.add(a);
  publish('source', 'original');
  assert.equal((await f.first()).phase, 'Up to date', f.svc.status.detail);
  const member = String(f.db.prepare('SELECT path FROM zotero_pdf_members WHERE id=?').get(a)!.path);
  const path = join(f.dir, member);
  assert.equal(readFileSync(path, 'utf8'), 'source');
  assert.equal(readdirSync(join(f.dir, 'files'), {recursive:true}).some(n => String(n).endsWith('.zip')), false);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM zotero_sync_bundle_stages').get()!.n, 0);
  // The old receipt names the received ZIP. A changed ZIP encoding still
  // represents exactly the same logical files and needs no upload or replacement.
  f.db.prepare(`UPDATE zotero_sync_files SET format='archive',
    sha=(SELECT source_sha256 FROM zotero_pdf_working WHERE id=?) WHERE key=?`).run(a, a);
  publish('source', 'recompressed');
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  assert.equal(f.cloud.bodyUploads, 0);
  assert.equal(f.db.prepare('SELECT path FROM zotero_pdf_members WHERE id=?').get(a)!.path, member);
  assert.equal(f.db.prepare('SELECT archiveMD5 FROM zotero_sync_files WHERE key=?').get(a)!.archiveMD5,
    createHash('md5').update(f.cloud.files.get(a)!).digest('hex'));

  writeFileSync(path, 'local-only');
  publish('source', 'another encoding');
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  assert.equal(f.cloud.bodyUploads, 1);
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  assert.equal(f.cloud.bodyUploads, 1);
  writeFileSync(path, 'local conflict');
  publish('remote conflict', 'new source');
  assert.match((await f.run()).detail, /Different attachment/);
  choose(f, 'files', a, 'remote');
  writeFileSync(path, 'new local edit invalidates choice');
  await f.restart();
  assert.match((await f.run()).detail, /Different attachment/);
  assert.equal(f.db.prepare('SELECT choice FROM zotero_sync_file_conflicts WHERE key=?').get(a)?.choice, null);
  choose(f, 'files', a, 'remote');
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  const replacement = String(f.db.prepare('SELECT path FROM zotero_pdf_members WHERE id=?').get(a)!.path);
  assert.equal(readFileSync(join(f.dir, replacement), 'utf8'), 'remote conflict');
  assert.equal(existsSync(path), false);
});

test('recovery of an interrupted cloud intake removes its companions and preserves a replacement PDF', async t => {
  const f = fixture(t, true);
  await f.first();
  const root = realpathSync(f.dir), token = 'interrupted-cloud-download';
  const stage = 'files/companions/' + token, primary = 'files/import-pdf-' + token + '.pdf';
  const source = 'files/interrupted.zip';
  execFileSync('python3', ['-c',
    "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],'x'); z.writestr('paper.pdf','Original PDF'); z.writestr('aux.txt','Original companion'); z.close()",
    join(root, source)]);
  f.db.prepare('INSERT INTO zotero_sync_parts VALUES(?)').run(source);
  const receipt = lstatSync(join(root, source), { bigint: true });
  f.db.prepare('INSERT INTO zotero_sync_part_owners(path,identity) VALUES(?,?)')
    .run(source, [receipt.dev, receipt.ino, receipt.birthtimeNs].join(':'));
  f.db.prepare('INSERT INTO zotero_sync_bundle_stages VALUES(?)').run(stage);
  const staged = JSON.parse(python('pdf_bundle.py',
    ['--extract', join(root, source), 'paper.pdf', join(root, primary), root, a, '--stage-dir', stage]));
  const member = join(root, staged.members[0].path);
  assert.equal(readFileSync(member, 'utf8'), 'Original companion');
  const replacement = join(root, 'replacement.pdf');
  writeFileSync(replacement, 'external replacement');
  renameSync(replacement, join(root, primary));
  f.svc.enable(false);
  f.db.prepare("INSERT INTO zotero_sync_lease VALUES(1,'live-sync',unixepoch()+60)").run();
  assert.equal(await recoverSyncParts(f.db, root), false);
  assert.equal(existsSync(member), true);
  assert.equal(existsSync(join(root, source)), true);
  f.db.exec('UPDATE zotero_sync_lease SET expires=unixepoch()-1');
  assert.equal(await recoverSyncParts(f.db, root), true);
  assert.equal(f.db.prepare('SELECT owner FROM zotero_sync_lease').get(), undefined);
  assert.equal(readFileSync(join(root, primary), 'utf8'), 'external replacement');
  assert.equal(existsSync(member), false);
  assert.equal(existsSync(join(root, source)), false);
  assert.equal(existsSync(join(root, 'files/.pdf-stage-' + token)), false);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM zotero_sync_parts').get()!.n, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM zotero_sync_bundle_stages').get()!.n, 0);
});

test('an unverifiable interrupted directory stays journaled while independent files sync', async t => {
  const f = fixture(t, true);
  await f.first();
  const token = 'foreign-directory-at-stage-path';
  const stage = 'files/companions/' + token;
  const hidden = join(f.dir, 'files/.pdf-stage-' + token);
  mkdirSync(hidden);
  writeFileSync(join(hidden, 'owner'), 'unrelated file at the same path');
  f.db.prepare('INSERT INTO zotero_sync_bundle_stages VALUES(?)').run(stage);
  const logged = t.mock.method(console, 'warn', () => {});
  assert.equal(await recoverSyncParts(f.db, f.dir), true);
  assert.match(String(logged.mock.calls[0].arguments[0]), /Unverified PDF staging directory/);
  logged.mock.restore();
  const bytes = Buffer.from('%PDF-1.7 independent attachment');
  f.cloud.files.set(a, bytes);
  f.cloud.save(a, {
    itemType: 'attachment', filename: 'independent.pdf', linkMode: 'imported_file', contentType: 'application/pdf',
    md5: createHash('md5').update(bytes).digest('hex'), mtime: 100,
  });
  assert.match((await f.run()).detail, /Unverified PDF staging directory/);
  const saved = f.db.prepare('SELECT path FROM attachments WHERE id=?').get(a);
  assert.deepEqual(readFileSync(join(f.dir, String(saved!.path))), bytes);
  assert.ok(f.db.prepare('SELECT path FROM zotero_sync_bundle_stages WHERE path=?').get(stage));
  assert.equal(readFileSync(join(hidden, 'owner'), 'utf8'), 'unrelated file at the same path');
});

test('a plain remote PDF cannot implicitly discard a local bundle’s companions', async t => {
  const f = fixture(t, true), zip = join(f.dir, 'complete.zip');
  const primary = '%PDF-1.4 published';
  execFileSync('python3', ['-c',
    "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],'x'); z.writestr('paper.pdf',sys.argv[2]); z.writestr('data/observations.csv','ok'); z.close()",
    zip, primary]);
  f.cloud.compressed.add(a);
  f.cloud.files.set(a, readFileSync(zip));
  const data = { itemType: 'attachment', linkMode: 'imported_file', filename: 'paper.pdf',
    contentType: 'application/pdf', md5: checksum(primary), mtime: 100 };
  f.cloud.save(a, data);
  assert.equal((await f.first()).phase, 'Up to date');
  const member = String(f.db.prepare('SELECT path FROM zotero_pdf_members WHERE id=?').get(a)!.path);
  const replacement = '%PDF-1.7 online edit';
  f.cloud.compressed.delete(a);
  f.cloud.files.set(a, Buffer.from(replacement));
  f.cloud.save(a, { ...data, md5: checksum(replacement), mtime: 200 });
  assert.match((await f.run()).detail, /Different attachment contents/);
  assert.equal(readFileSync(join(f.dir, member), 'utf8'), 'ok');
  const path = String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(a)!.path);
  assert.equal(readFileSync(join(f.dir, path), 'utf8'), primary);
  f.db.prepare("UPDATE zotero_sync_file_conflicts SET choice='remote' WHERE key=?").run(a);
  await f.restart();
  const resolved = await f.run();
  assert.equal(resolved.phase, 'Up to date', resolved.detail);
  assert.equal(f.db.prepare('SELECT 1 FROM zotero_pdf_working WHERE id=?').get(a), undefined);
  assert.equal(existsSync(join(f.dir, member)), false);
  const current = String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(a)!.path);
  assert.equal(readFileSync(join(f.dir, current), 'utf8'), replacement);
});

test('ambiguous legacy collection ownership requires a choice and preserves the selected destination', async (t) => {
  for (const side of ['local', 'remote']) {
    const f = fixture(t), uri = 'http://zotero.org/users/1/collections/' + b;
    f.cloud.save(b, { name: 'Matching local key' }, f.cloud.collections);
    f.cloud.save(a, { name: 'Shelf', relations: { 'owl:sameAs': [uri] } }, f.cloud.collections);
    await f.first();
    f.db.prepare("UPDATE web_collection_data SET data=json_set(data,'$.relations',json(?)) WHERE key=?").run(
      JSON.stringify({ 'owl:sameAs': [uri] }),
      a,
    );
    f.db.exec("DELETE FROM zotero_sync_migrations WHERE name='collection-relation-owners'");
    await f.restart();
    const pending = await f.run();
    assert.equal(pending.phase, 'Review needed', pending.detail);
    assert.deepEqual(f.cloud.collections.get(a)!.data.relations['owl:sameAs'], [uri]);
    choose(f, 'collections', a, side);
    assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
    const expected = side === 'local' ? uri.replace('/1/', '/42/') : uri;
    assert.deepEqual(f.cloud.collections.get(a)!.data.relations['owl:sameAs'], [expected]);
    await f.restart();
    assert.equal((await f.run()).phase, 'Up to date');
    assert.deepEqual(f.cloud.collections.get(a)!.data.relations['owl:sameAs'], [expected]);
  }
});

async function pairedSnapshot(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t, true);
  const zip = join(f.dir, 'cloud.zip');
  function online(asset: string) {
    archive(zip, asset);
    const bytes = readFileSync(zip);
    f.cloud.files.set(a, bytes);
    return bytes;
  }
  online('base');
  f.cloud.compressed.add(a);
  f.cloud.save(a, {
    itemType: 'attachment',
    linkMode: 'imported_url',
    contentType: 'text/html',
    filename: 'index.html',
    md5: checksum('Primary'),
    mtime: 100,
  });
  assert.equal((await f.first()).phase, 'Up to date', f.svc.status.detail);
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  const stored = () =>
    join(f.dir, String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(a)!.path));
  return { f, online, stored };
}

test('an archive-only storage update downloads after a library revision with identical item metadata', async (t) => {
  const { f, online, stored } = await pairedSnapshot(t);
  const originalVersion = f.cloud.items.get(a)!.version;
  const calls = f.cloud.storageCalls, downloads = f.cloud.bodyDownloads;
  f.svc.enable(true);
  await f.svc.settle();
  assert.equal(f.cloud.storageCalls, calls, 'an idle background pass should use the verified receipt');
  const updated = online('new!');
  f.cloud.save(b, { itemType: 'book', title: 'Another change in the online library' });
  f.svc.enable(true);
  await f.svc.settle();
  assert.equal(f.svc.status.phase, 'Up to date', f.svc.status.detail);
  assert.deepEqual(readFileSync(stored()), updated);
  assert.equal(f.cloud.items.get(a)!.version, originalVersion);
  assert.equal(f.cloud.items.get(a)!.data.mtime, 100);
  assert.equal(f.cloud.bodyDownloads, downloads + 1);
  f.svc.enable(true);
  await f.svc.settle();
  assert.equal(f.cloud.bodyDownloads, downloads + 1);
  assert.equal(f.cloud.bodyUploads, 0);
});

test('ZIP conflicts pin the complete online archive and both review choices protect secondary-only edits', async (t) => {
  for (const side of ['local', 'remote']) {
    const { f, online, stored } = await pairedSnapshot(t);
    archive(stored(), 'NAS!');
    const nas = readFileSync(stored());
    online('web1');
    const version = f.cloud.items.get(a)!.version;
    assert.match((await f.run()).detail, /Different attachment/);
    choose(f, 'files', a, side);
    const replacement = online('web2');
    await f.restart();
    assert.match((await f.run()).detail, /Different attachment/);
    assert.equal(f.cloud.items.get(a)!.version, version);
    assert.deepEqual(readFileSync(stored()), nas);
    assert.deepEqual(f.cloud.files.get(a), replacement);
    assert.equal(f.cloud.bodyUploads, 0);
    assert.equal(
      f.db.prepare('SELECT choice FROM zotero_sync_file_conflicts WHERE key=?').get(a)!.choice,
      null,
    );
    choose(f, 'files', a, side);
    await f.restart();
    assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
    const expected = side === 'local' ? nas : replacement;
    assert.deepEqual(f.cloud.files.get(a), expected);
    assert.deepEqual(readFileSync(stored()), expected);
    assert.equal(f.db.prepare('SELECT key FROM zotero_sync_file_conflicts WHERE key=?').get(a), undefined);
  }
});

test('the upload registration rechecks an online ZIP modified while the local upload was in flight', async (t) => {
  const { f, online, stored } = await pairedSnapshot(t);
  archive(stored(), 'local');
  const nas = readFileSync(stored());
  f.onResponse((url, init) => url.hostname === 'storage.example' && init.method === 'POST', () => {
    online('remote during transfer');
  });
  assert.match((await f.run()).detail, /online attachment changed/i);
  assert.deepEqual(readFileSync(stored()), nas);
  assert.notDeepEqual(f.cloud.files.get(a), nas);
  assert.equal(f.cloud.bodyUploads, 1);
  await f.restart();
  assert.match((await f.run()).detail, /Different attachment/);
});

test('a pre-upgrade ZIP receipt safely recognizes unchanged remote bytes before a local-only upload', async (t) => {
  const { f, stored } = await pairedSnapshot(t);
  f.db.exec(
    'ALTER TABLE zotero_sync_files DROP COLUMN archiveMD5;ALTER TABLE zotero_sync_files DROP COLUMN archiveRevision',
  );
  archive(stored(), 'local-only edit');
  const nas = readFileSync(stored());
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  assert.deepEqual(f.cloud.files.get(a), nas);
  assert.equal(
    f.db.prepare('SELECT archiveMD5 FROM zotero_sync_files WHERE key=?').get(a)!.archiveMD5,
    createHash('md5').update(nas).digest('hex'),
  );
});

test('a missing archive checksum falls back to bounded byte verification and a corrupt ZIP is never published', async (t) => {
  const { f, online, stored } = await pairedSnapshot(t);
  const updated = online('asset without a header');
  const fileRedirect = (url: URL) => url.hostname === 'api.zotero.org' && url.pathname.endsWith('/file');
  f.onResponse(fileRedirect, (response) => {
    response.headers.delete('Zotero-File-MD5');
  });
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  assert.deepEqual(readFileSync(stored()), updated);
  const primaryOnly = online('primary-only header');
  f.onResponse(fileRedirect, (response) => {
    response.headers.set('Zotero-File-MD5', checksum('Primary'));
  });
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  assert.deepEqual(readFileSync(stored()), primaryOnly);
  online('different asset');
  f.onResponse(fileRedirect, (response) => {
    response.headers.set('Zotero-File-MD5', '0'.repeat(32));
  });
  assert.match((await f.run()).detail, /checksum mismatch/);
  assert.deepEqual(readFileSync(stored()), primaryOnly);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM zotero_sync_parts').get()!.n, 0);
});

test('first sync holds a live NAS predecessor and its new note while the online predecessor is in Trash', async (t) => {
  const f = fixture(t);
  await f.write({ key: a, itemType: 'book', title: 'Original', publisher: 'NAS addition' });
  await f.write({ key: c, itemType: 'note', parentItem: a, note: 'Field notes' });
  f.cloud.save(a, { itemType: 'book', title: 'Original', deleted: 1 });
  f.cloud.save(b, {
    itemType: 'book',
    title: 'Survivor',
    relations: { 'dc:replaces': 'http://zotero.org/users/42/items/' + a },
  });
  assert.equal((await f.first()).phase, 'Review needed');
  assert(!state(f, a).deleted);
  assert(!f.cloud.items.has(c));
  assert.equal(f.cloud.items.get(a)!.data.publisher, undefined);
  choose(f, 'items', a, 'remote');
  await f.run();
  assert(!f.cloud.items.has(c));
  await f.write({ key: c, parentItem: b });
  assert.equal((await f.run()).phase, 'Up to date');
  assert.equal(f.cloud.items.get(c)!.data.parentItem, b);
});

test('a locked database defers the background worker and polling recovers after the import commits', async (t) => {
  const f = fixture(t, false, 15);
  f.cloud.save(a, { itemType: 'book', title: 'Remote' });
  f.db.exec('PRAGMA busy_timeout=1;UPDATE zotero_sync_state SET enabled=1');
  const writer = new DatabaseSync(join(f.dir, 'library.sqlite'));
  try {
    writer.exec('BEGIN IMMEDIATE');
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal(f.svc.status.phase, 'Waiting to sync');
    assert.equal(f.svc.status.busy, false);
  } finally {
    writer.close();
  }
  for (let i = 0; i < 100 && !f.svc.status.review; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert(f.svc.status.review);
});

test('an expired worker cannot rewind a new lease holder’s checkpoint, cache or conflict choice', async (t) => {
  const f = fixture(t);
  f.cloud.save(a, { itemType: 'book', title: 'Initial' });
  await f.first();
  f.cloud.save(a, { itemType: 'book', title: 'Old snapshot' });
  f.onResponse((url) => url.searchParams.has('itemKey'), () => {
    f.db.exec(
      "UPDATE zotero_sync_lease SET owner='replacement',expires=unixepoch()+60;UPDATE zotero_sync_checkpoint SET version=99",
    );
    f.db.prepare('UPDATE zotero_sync_cache SET version=99,data=? WHERE key=?').run(
      JSON.stringify({ itemType: 'book', title: 'New snapshot' }),
      a,
    );
    f.db.prepare(
      "INSERT OR REPLACE INTO zotero_sync_conflicts VALUES('items',?,'new','Different title','{}','{}','local')",
    ).run(a);
  });
  await f.run();
  assert.equal(f.db.prepare('SELECT version FROM zotero_sync_checkpoint').get()!.version, 99);
  assert.equal(f.db.prepare('SELECT version FROM zotero_sync_cache WHERE key=?').get(a)!.version, 99);
  assert.equal(f.db.prepare('SELECT choice FROM zotero_sync_conflicts WHERE key=?').get(a)!.choice, 'local');
});

test('ambiguous citation links hold only their note and editing it resumes sync', async (t) => {
  const f = fixture(t);
  const para = (label: string) =>
    '<p><a href="http://zotero.org/users/1/items/' + b + '">' + label + '</a></p>';
  const before = para('Personal') + para('Foreign');
  await f.write({ key: a, itemType: 'note', note: before });
  new NoteLinks(f.db).save(a, before, [true, false]);
  await f.write({ key: a, note: para('Personal') + para('Personal') });
  await f.write({ key: c, itemType: 'book', title: 'Independent' });
  assert.equal((await f.first()).phase, 'Review needed');
  assert(!f.cloud.items.has(a));
  assert.equal(f.cloud.items.get(c)!.data.title, 'Independent');
  assert.match(
    String(f.db.prepare('SELECT reason FROM zotero_sync_conflicts WHERE key=?').get(a)!.reason),
    /Edit the note/,
  );
  await f.write({ key: a, note: 'Corrected note' });
  assert.equal((await f.run()).phase, 'Up to date');
  assert.equal(f.cloud.items.get(a)!.data.note, 'Corrected note');
});

test('a differing online primary still pins the ZIP when the NAS copy is plain', async (t) => {
  const f = fixture(t, true);
  const data = {
    itemType: 'attachment',
    linkMode: 'imported_url',
    filename: 'index.html',
    contentType: 'text/html',
    md5: checksum('plain'),
    mtime: 100,
  };
  f.cloud.save(a, data);
  f.cloud.files.set(a, Buffer.from('plain'));
  await f.first();
  const path = join(f.dir, String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(a)!.path));
  writeFileSync(path, 'edited NAS');
  const zip = join(f.dir, 'online.zip');
  archive(zip, 'asset 1');
  f.cloud.compressed.add(a);
  f.cloud.files.set(a, readFileSync(zip));
  f.cloud.save(a, { ...data, md5: checksum('Primary') });
  assert.match((await f.run()).detail, /Different attachment/);
  choose(f, 'files', a, 'local');
  archive(zip, 'asset 2');
  const newest = readFileSync(zip);
  f.cloud.files.set(a, newest);
  await f.restart();
  assert.match((await f.run()).detail, /Different attachment/);
  assert.deepEqual(f.cloud.files.get(a), newest);
  assert.equal(f.cloud.bodyUploads, 0);
  assert.equal(readFileSync(path, 'utf8'), 'edited NAS');
});

test('a verified NAS PDF seeds missing Zotero Storage while a different WebDAV checksum is preserved', async (t) => {
  for (const matches of [true, false]) {
    const f = fixture(t, true);
    const info = {
      itemType: 'attachment',
      linkMode: 'imported_file',
      filename: 'paper.pdf',
      contentType: 'application/pdf',
    };
    await f.write({ key: a, ...info });
    writeFileSync(join(f.dir, 'files/paper.pdf'), 'NAS');
    f.db.prepare("INSERT INTO attachments VALUES(?,?,'paper.pdf','application/pdf','files/paper.pdf')").run(
      a,
      a,
    );
    f.cloud.save(a, { ...info, md5: checksum(matches ? 'NAS' : 'Elsewhere'), mtime: 100 });
    const result = await f.first();
    if (matches) {
      assert.equal(result.phase, 'Up to date', result.detail);
      assert.equal(f.cloud.files.get(a)!.toString(), 'NAS');
      await f.run();
      assert.equal(f.cloud.bodyUploads, 1);
    } else {
      assert.match(result.detail, /cannot verify/);
      assert.equal(f.cloud.bodyUploads, 0);
      assert(!f.cloud.files.has(a));
    }
  }
});

test('a confirmed library applies a clean online merge and protects edits below an unchanged attachment', async (t) => {
  for (const newNote of [false, true]) {
    for (const emptied of [false, true]) {
      const f = fixture(t);
      f.cloud.save(a, { itemType: 'book', title: 'Retired' });
      f.cloud.save(c, {
        itemType: 'attachment',
        parentItem: a,
        linkMode: 'imported_file',
        filename: 'p.pdf',
        contentType: 'application/pdf',
      });
      await f.first();
      await f.run();
      if (newNote) {
        await f.write({
          key: d,
          itemType: 'annotation',
          parentItem: c,
          annotationType: 'highlight',
          annotationText: 'NAS',
        });
      }
      f.cloud.save(b, {
        itemType: 'book',
        title: 'Survivor',
        relations: { 'dc:replaces': 'http://zotero.org/users/42/items/' + a },
      });
      if (emptied) f.cloud.remove(a);
      else f.cloud.save(a, { ...f.cloud.items.get(a)!.data, deleted: 1 });
      const result = await f.run();
      assert.equal(result.phase, newNote ? 'Review needed' : 'Up to date', result.detail);
      assert.equal(Boolean(state(f, a).deleted), !newNote);
      assert(!f.cloud.items.has(d));
    }
  }
});

test('merge review checks companion edits and accepts a previously verified clean working PDF', async t => {
  for (const edit of [false, true]) {
    const f = fixture(t, true), zip = join(f.dir, 'source.zip');
    f.cloud.save(a, { itemType: 'book', title: 'Old' });
    f.cloud.save(c, { itemType: 'attachment', parentItem: a, linkMode: 'imported_file',
      filename: 'p.pdf', contentType: 'application/pdf', md5: checksum('Primary') });
    execFileSync('python3', ['-c',
      "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('p.pdf','Primary'); z.writestr('notes.txt','Original'); z.close()", zip]);
    f.cloud.compressed.add(c);
    f.cloud.files.set(c, readFileSync(zip));
    assert.equal((await f.first()).phase, 'Up to date', f.svc.status.detail);
    await f.run();
    const path = String(f.db.prepare('SELECT path FROM zotero_pdf_members WHERE id=?').get(c)!.path);
    if (edit) writeFileSync(join(f.dir, path), 'Updated companion');
    f.cloud.save(b, { itemType: 'book', title: 'Survivor', relations: { 'dc:replaces': 'http://zotero.org/users/42/items/' + a } });
    f.cloud.save(a, { ...f.cloud.items.get(a)!.data, deleted: 1 });
    f.cloud.remove(c);
    const result = await f.run();
    assert.equal(result.phase, edit ? 'Review needed' : 'Up to date', result.detail);
    assert.equal(Boolean(state(f, a).deleted), !edit);
  }
});

test('merge review protects a changed PDF and expires the parent decision when those bytes change again', async (t) => {
  const f = fixture(t, true);
  f.cloud.save(a, { itemType: 'book', title: 'Old' });
  f.cloud.save(c, {
    itemType: 'attachment',
    parentItem: a,
    linkMode: 'imported_file',
    filename: 'p.pdf',
    contentType: 'application/pdf',
    md5: checksum('First'),
  });
  f.cloud.files.set(c, Buffer.from('First'));
  await f.first();
  await f.run();
  const path = join(f.dir, String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(c)!.path));
  writeFileSync(path, 'Edited locally');
  f.cloud.save(b, {
    itemType: 'book',
    title: 'Survivor',
    relations: { 'dc:replaces': 'http://zotero.org/users/42/items/' + a },
  });
  f.cloud.save(a, { ...f.cloud.items.get(a)!.data, deleted: 1 });
  f.cloud.remove(c);
  assert.equal((await f.run()).phase, 'Review needed');
  assert(!state(f, a).deleted && !state(f, c).deleted);
  choose(f, 'items', a, 'remote');
  writeFileSync(path, 'Newer local bytes');
  assert.equal((await f.run()).phase, 'Review needed');
  assert(!state(f, a).deleted && !state(f, c).deleted);
  assert.equal(readFileSync(path, 'utf8'), 'Newer local bytes');
  const current = f.db.prepare("SELECT choice FROM zotero_sync_conflicts WHERE kind='items' AND key=?").get(
    a,
  );
  assert.equal(current!.choice, null);
});
