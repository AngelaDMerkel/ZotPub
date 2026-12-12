// Optional local check (Node 24+). From the checkout:
//   node .github/scripts/verify-bulk-merge.mjs [pair-count] [baseline-copy]
// A baseline copy is a quiet ZotPub data directory or its library.sqlite file.
// The process opens it read-only and runs every merge in an automatically removed temporary library.
// Use a count such as 1000 for a larger run. This check has no timing threshold.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { initializeConnector } from '../../server/connector.ts';
import { mergeItems } from '../../server/item-merge.ts';
import { openLibrary, transaction } from '../../server/library.ts';
import { cleanDeletedFiles, existingManagedFile } from '../../server/managed-files.ts';
import { NoteLinks } from '../../server/note-links.ts';
import { previewDuplicates } from '../../server/strict-duplicates.ts';
import { currentIndex } from '../../server/web-read.ts';
import { objectVersion, webVersion } from '../../server/web-versions.ts';

const [sizeArg = '100', source] = process.argv.slice(2);
const size = Number(sizeArg);
assert.ok(Number.isSafeInteger(size) && size > 0, 'Pair count must be a positive integer.');

async function cloneBaseline(dir, input) {
  const location = resolve(input);
  const sourcePath = statSync(location).isDirectory() ? join(location, 'library.sqlite') : location;
  const db = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    await backup(db, join(dir, 'library.sqlite'));
  } finally {
    db.close();
  }
  const files = join(dirname(sourcePath), 'files');
  if (existsSync(files)) {
    cpSync(files, join(dir, 'files'), { recursive: true, filter: path => !lstatSync(path).isSymbolicLink() });
  }
}

const dir = mkdtempSync(join(tmpdir(), 'zotpub-bulk-merge-'));
let db;
try {
  if (source) await cloneBaseline(dir, source);
  db = openLibrary(dir);
  initializeConnector(db);
  await verifyMerges();
} finally {
  try {
    if (db?.isOpen) db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function verifyMerges() {
  const at = '2025-01-01T00:00:00.000Z';
  const prefix = 'STRESS' + randomBytes(5).toString('hex').toUpperCase();
  const doiPrefix = '10.93481/zotpub-release-stress-' + prefix.toLowerCase() + '-';
  mkdirSync(join(dir, 'files', prefix.toLowerCase()));

  function hashRows(sql, ...params) {
    const hash = createHash('sha256');
    let rows = 0;
    for (const row of db.prepare(sql).iterate(...params)) {
      rows++;
      hash.update(JSON.stringify(row) + '\n');
    }
    return { rows, sha256: hash.digest('hex') };
  }
  function originalCatalog() {
    const before = prefix + '%';
    return {
      items: hashRows('SELECT * FROM items WHERE id NOT LIKE ? ORDER BY id', before),
      attachments: hashRows('SELECT * FROM attachments WHERE id NOT LIKE ? ORDER BY id', before),
      memberships: hashRows('SELECT * FROM memberships WHERE item_id NOT LIKE ? ORDER BY item_id,collection_id', before),
      foreignKeyViolations: db.prepare('PRAGMA foreign_key_check').all().length,
    };
  }
  async function digest(path) {
    const hash = createHash('sha256');
    let bytes = 0;
    const stream = createReadStream(path);
    for await (const chunk of stream) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    return [bytes, hash.digest('hex')];
  }
  async function originalPayloads() {
    const hash = createHash('sha256');
    let present = 0, missing = 0, bytes = 0;
    const paths = db.prepare('SELECT id,path FROM attachments WHERE id NOT LIKE ? ORDER BY id').all(prefix + '%');
    for (const { id, path } of paths) {
      let absolute;
      try {
        absolute = existingManagedFile(dir, path);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
        missing++;
        continue;
      }
      const [n, value] = await digest(absolute);
      hash.update(JSON.stringify([id, n, value]) + '\n');
      present++;
      bytes += n;
    }
    return { present, missing, bytes, sha256: hash.digest('hex') };
  }
  const initial = originalCatalog();
  const originalFiles = await originalPayloads();
  const beforePreview = await previewDuplicates(db, dir);
  const originalOnly = review => {
    const untouched = pair => !pair.doi.startsWith(doiPrefix);
    return { eligible: review.eligible.filter(untouched), skipped: review.skipped.filter(untouched) };
  };
  const initialPending = Number(db.prepare('SELECT count(*) AS n FROM web_pending_unlinks').get().n);
  const pick = (...keys) => keys.map(key => ({ key, version: objectVersion(db, 'items', key) }));
  const key = (kind, i) => prefix + String(i).padStart(5, '0') + kind;
  const doi = i => doiPrefix + i;
  const uri = id => 'http://zotero.org/users/1/items/' + id;
  const dataPath = (id, ext = 'pdf') => 'files/' + prefix.toLowerCase() + '/' + id + '.' + ext;
  const add = (id, data) => db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?)')
    .run(id, JSON.stringify(data), at);
  const attachment = (id, owner, bytes, extra = {}, ext = 'pdf') => {
    const mediaType = ext === 'pdf' ? 'application/pdf' : 'application/epub+zip';
    const path = dataPath(id, ext);
    if (bytes != null) writeFileSync(join(dir, path), bytes);
    add(id, { itemType: 'attachment', parentItem: owner, title: 'Full Text', filename: 'source.' + ext,
      linkMode: 'imported_file', contentType: mediaType, ...extra });
    db.prepare('INSERT INTO attachments(id,item_id,name,mime,path) VALUES(?,?,?,?,?)')
      .run(id, owner, 'source.' + ext, mediaType, path);
  };
  function article(i, overrides = {}) {
    return { itemType: 'journalArticle', title: 'Synthetic release merge stress reference ' + i,
      creators: [{ creatorType: 'author', firstName: 'A.', lastName: 'Fixture' }], date: '2023', DOI: doi(i), ...overrides };
  }
  const exact = [], rejected = [];
  const rejectCount = Math.max(5, Math.floor(size / 2));
  const sameF = i => '%PDF-1.7\nsynthetic main ' + i + '\n' + 'm'.repeat(64 * 1024);
  const suppF = i => 'synthetic secondary ' + i + '\n' + 's'.repeat(2 * 1024);
  const scopedDraft = (url, label) => '<p><a href="' + url + '">' + label + '</a></p>';
  transaction(db, () => {
    db.exec('CREATE TABLE IF NOT EXISTS zotero_import_values(source TEXT,field TEXT,value TEXT,PRIMARY KEY(source,field,value))');
    const links = new NoteLinks(db);
    const collection = prefix + 'COLL';
    db.prepare('INSERT INTO collections VALUES(?,?,NULL)').run(collection, 'Synthetic stress collection');
    for (let i = 0; i < size; i++) {
      const a = key('A', i), b = key('B', i), main = key('FA', i), copy = key('FB', i),
        note = key('N', i), mark = key('M', i), epub = key('E', i), absent = i % 4 === 0 ? key('X', i) : undefined;
      exact.push({ i, a, b, main, copy, note, mark, epub, absent, collection });
      add(a, article(i, { tags: [{ tag: 'base' }] }));
      add(b, article(i, { pages: '12–19', tags: [{ tag: 'donor' }] }));
      db.prepare('INSERT INTO memberships VALUES(?,?)').run(b, collection);
      attachment(main, a, sameF(i), { note: scopedDraft(uri(b), 'Primary local') });
      attachment(copy, b, sameF(i), { note: scopedDraft(uri(b), 'Copy foreign') });
      links.save(copy, scopedDraft(uri(b), 'Copy foreign'), [false]);
      attachment(epub, b, suppF(i), { title: 'Supplement' }, 'epub');
      if (absent) add(absent, { itemType: 'attachment', parentItem: b, linkMode: 'linked_url', title: 'Metadata only' });
      add(mark, { itemType: 'annotation', parentItem: copy, annotationType: 'highlight', annotationText: 'Keep this highlight' });
      const body = scopedDraft(uri(b), 'Local citation') + scopedDraft(uri(b), 'Foreign citation');
      add(note, { itemType: 'note', parentItem: b, note: body, tags: [{ tag: 'stress' }] });
      links.save(note, body, [true, false]);
    }
    for (let j = 0; j < rejectCount; j++) {
      const i = size + j;
      const a = key('A', i), b = key('B', i), c = j % 5 === 2 ? key('C', i) : undefined;
      const modifications = [
        { title: 'Different title ' + i },
        { creators: [{ creatorType: 'author', firstName: 'B.', lastName: 'Fixture' }] },
        {},
        {},
        { pages: '25–39' },
      ];
      const expected = [/Titles/, /Creators/, /More than two/, /missing/, /pages/][j % 5];
      add(a, article(i, { pages: '12–19' }));
      add(b, article(i, { pages: '12–19', ...modifications[j % 5] }));
      if (c) add(c, article(i));
      if (j % 5 === 3) {
        attachment(key('FA', i), a, sameF(i), { rights: 'CC0' });
        attachment(key('FB', i), b, null, { rights: 'CC BY' });
      }
      rejected.push({ i, a, b, c, expected });
    }
  });

  const before = webVersion(db);
  const preview = await previewDuplicates(db, dir);
  assert.equal(webVersion(db), before, 'Preview changed the library.');
  assert.deepEqual(originalOnly(preview), beforePreview);
  const stressCandidates = preview.eligible.filter(pair => pair.doi.startsWith(doiPrefix));
  const stressSkipped = preview.skipped.filter(pair => pair.doi.startsWith(doiPrefix));
  assert.equal(stressCandidates.length, exact.length);
  assert.equal(stressSkipped.length, rejected.length);
  const byDoi = new Map(stressCandidates.map(pair => [pair.doi, pair]));
  const skipByDoi = new Map(stressSkipped.map(pair => [pair.doi, pair]));
  for (const { i, a, b, expected } of rejected) {
    assert.match(skipByDoi.get(doi(i)).reason, expected);
    await assert.rejects(mergeItems(db, { items: pick(a, b) }, dir, 'strict'), { status: 409 });
  }
  assert.equal(webVersion(db), before, 'A rejected merge changed the library.');
  const roundTripSelections = [];
  for (let offset = 0; offset < exact.length; offset += 6) {
    const batch = exact.slice(offset, offset + 6);
    await Promise.all(batch.map(async ({ i, a, b }) => {
      const candidate = byDoi.get(doi(i));
      assert.deepEqual(candidate.items.map(record => record.key), [a, b]);
      const choices = { items: candidate.items };
      if (i % 11 === 0) {
        const outcomes = await Promise.allSettled([
          mergeItems(db, choices, dir, 'strict'),
          mergeItems(db, choices, dir, 'strict'),
        ]);
        assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
        assert.equal(outcomes.find(outcome => outcome.status === 'rejected').reason.status, 409);
        roundTripSelections.push(choices);
      } else {
        const result = await mergeItems(db, choices, dir, 'strict');
        assert.equal(result.key, a);
      }
    }));
  }
  if (initialPending) {
    // Keep pending cleanup inherited from the baseline isolation fixture unchanged.
    const pending = db.prepare('SELECT count(*) AS n FROM web_pending_unlinks WHERE path NOT LIKE ?')
      .get('files/' + prefix.toLowerCase() + '/%');
    assert.equal(pending.n, initialPending);
  } else {
    cleanDeletedFiles(db, dir);
  }
  function verifyAfterRestart() {
    const index = currentIndex(db), flags = new NoteLinks(db);
    assert.equal(db.prepare('SELECT count(*) AS n FROM web_pending_unlinks').get().n, initialPending);
    const row = id => index.items.get(id)?.data;
    for (const { i, a, b, main, copy, note, mark, epub, absent, collection } of exact) {
      assert.equal(row(a).pages, '12–19');
      assert.deepEqual(row(a).tags, [{ tag: 'base' }, { tag: 'donor' }]);
      assert.ok(row(a).collections.includes(collection));
      const replaces = row(a).relations['dc:replaces'];
      assert.ok((Array.isArray(replaces) ? replaces : [replaces]).includes(uri(b)));
      assert.equal(row(b).deleted, 1);
      assert.equal(row(note).parentItem, a);
      assert.deepEqual(row(note).tags, [{ tag: 'stress' }]);
      assert.equal(row(note).note, scopedDraft(uri(a), 'Local citation') + scopedDraft(uri(b), 'Foreign citation'));
      assert.deepEqual(flags.flags(note, row(note).note), [true, false]);
      assert.equal(row(mark).parentItem, main);
      assert.equal(row(mark).annotationText, 'Keep this highlight');
      assert.equal(row(main).parentItem, a);
      assert.ok(!row(main).deleted);
      assert.equal(row(epub).parentItem, a);
      assert.ok(!row(epub).deleted);
      assert.equal(row(main).note, scopedDraft(uri(a), 'Primary local') + '\n' + scopedDraft(uri(b), 'Copy foreign'));
      assert.deepEqual(flags.flags(main, row(main).note), [true, false]);
      assert.ok(db.prepare("SELECT 1 FROM zotero_import_values WHERE source=? AND field='attachment-note'").get(copy));
      assert.equal(row(copy).deleted, 1);
      assert.equal(row(copy).parentItem, a);
      assert.equal(index.files.get(copy).path, dataPath(copy));
      assert.ok(existsSync(join(dir, dataPath(copy))));
      if (absent) {
        assert.equal(row(absent).parentItem, a);
        assert.equal(existsSync(join(dir, dataPath(absent))), false);
      }
    }
    for (const { a, b, c } of rejected) {
      assert.ok(!row(a).deleted && !row(b).deleted);
      if (c) assert.ok(!row(c).deleted);
    }
  }
  verifyAfterRestart();
  db.close();
  db = openLibrary(dir);
  initializeConnector(db);
  verifyAfterRestart();
  const after = await previewDuplicates(db, dir);
  assert.deepEqual(originalOnly(after), beforePreview);
  assert.equal(after.eligible.filter(pair => pair.doi.startsWith(doiPrefix)).length, 0);
  assert.equal(after.skipped.filter(pair => pair.doi.startsWith(doiPrefix)).length, rejected.length);
  for (const choices of roundTripSelections) {
    await assert.rejects(mergeItems(db, choices, dir, 'strict'), { status: 409 });
  }
  for (const { i, main, copy, epub } of exact) {
    for (const [id, contents] of [[main, sameF(i)], [copy, sameF(i)], [epub, suppF(i)]]) {
      const path = db.prepare('SELECT path FROM attachments WHERE id=?').get(id).path;
      const result = await digest(existingManagedFile(dir, path));
      assert.deepEqual(result, [Buffer.byteLength(contents), createHash('sha256').update(contents).digest('hex')]);
    }
  }
  assert.deepEqual(originalCatalog(), initial);
  assert.deepEqual(await originalPayloads(), originalFiles);
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  console.log(`Verified ${exact.length} strict merges, ${rejected.length} rejections, ${roundTripSelections.length} concurrent replay checks, ${exact.length * 2} active payloads and ${exact.length} retained in Trash.`);
  if (source) console.log(`Baseline preserved in the test copy: ${initial.items.rows} items, ${originalFiles.present} stored payloads.`);
}
