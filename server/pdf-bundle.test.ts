import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLibrary } from './library.ts';
import { ensureWebVersions, objectVersion } from './web-versions.ts';
import { bundlePayload, pdfBundle } from './pdf-bundle.ts';
import { webWrite } from './web-write.ts';
import { mergeItems } from './item-merge.ts';
import { currentIndex } from './catalog.ts';
import { cleanDeletedFiles } from './managed-files.ts';
import { fixture } from './test-support/zotero.ts';

function addWorkingPdf(db: ReturnType<typeof openLibrary>, root: string, key: string, text?: string, name = 'data/notes.txt') {
  const id = key + 'PDF', path = 'files/' + id + '.pdf', primary = '%PDF-1.4 recorded primary';
  const sha = (data: string) => createHash('sha256').update(data).digest('hex');
  db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?)')
    .run(key, JSON.stringify({itemType: 'book', title: 'Shared paper'}), '2025-01-01');
  writeFileSync(join(root, path), primary);
  db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(id, key, 'document.pdf', 'application/pdf', path);
  if (text !== undefined) {
    const memberPath = 'files/companions/' + id + '/' + name;
    mkdirSync(dirname(join(root, memberPath)), {recursive: true});
    writeFileSync(join(root, memberPath), text);
    const tree = ['document.pdf' + '\0' + sha(primary) + '\n', name + '\0' + sha(text) + '\n'].sort().join('');
    db.prepare('INSERT INTO zotero_pdf_working VALUES(?,?,?,?,?)').run(id, 'document.pdf', '', '', sha(tree));
    db.prepare('INSERT INTO zotero_pdf_members VALUES(?,?,?,?)').run(id, name, memberPath, sha(text));
  }
  return id;
}

function workingMember(db: ReturnType<typeof openLibrary>, id: string): string {
  const bundle = pdfBundle(db, id);
  assert.ok(bundle?.kind === 'working' && bundle.members.length === 1);
  return bundle.members[0].path;
}

test('merges preserve a duplicate bundle in Trash until explicit deletion removes only its files', async t => {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-bundle-merge-')), db = openLibrary(root);
  t.after(() => { db.close(); rmSync(root, {recursive: true, force: true}); });
  ensureWebVersions(db);
  const keep = addWorkingPdf(db, root, 'AAA', 'first');
  const equal = addWorkingPdf(db, root, 'BBB', 'first');
  const different = addWorkingPdf(db, root, 'CCC', 'first');
  const plain = addWorkingPdf(db, root, 'DDD');
  const renamed = addWorkingPdf(db, root, 'EEE', 'first', 'results.txt');
  const differentPath = workingMember(db, different);
  const equalPath = workingMember(db, equal);
  writeFileSync(join(root, differentPath), 'rewritten on the NAS');
  const extra = join(dirname(join(root, differentPath)), 'new.txt');
  writeFileSync(extra, 'added to the working directory');
  const items = ['AAA','BBB','CCC','DDD','EEE'].map(key => ({key, version: objectVersion(db, 'items', key)}));
  await mergeItems(db, {items}, root);
  cleanDeletedFiles(db, root);
  const index = currentIndex(db);
  assert.equal(index.items.get(equal)?.data.deleted, 1);
  assert.equal(index.items.get(equal)?.data.parentItem, 'AAA');
  assert.equal(workingMember(db, equal), equalPath);
  assert.equal(readFileSync(join(root, equalPath), 'utf8'), 'first');
  assert.equal(readFileSync(join(root, index.files.get(equal)!.path), 'utf8'), '%PDF-1.4 recorded primary');
  for (const id of [keep, different, plain, renamed]) assert.ok(!index.items.get(id)!.data.deleted);
  const purge = new Request('http://local/users/1/items/' + equal, {method:'DELETE',
    headers:{'If-Unmodified-Since-Version':String(objectVersion(db, 'items', equal))}});
  assert.equal((await webWrite(purge, db, root))?.status, 204);
  assert.equal(existsSync(join(root, index.files.get(equal)!.path)), false);
  assert.deepEqual(db.prepare('SELECT id FROM attachments ORDER BY id').all().map(r => r.id), [keep, different, plain, renamed]);
  assert.equal(existsSync(join(root, equalPath)), false);
  assert.equal(readFileSync(extra, 'utf8'), 'added to the working directory');
  assert.ok(db.prepare('SELECT 1 FROM zotero_pdf_members WHERE id=? AND member=?').get(different, 'data/new.txt'));
  const keepMember = workingMember(db, keep);
  writeFileSync(join(root, keepMember), 'edited companion');
  writeFileSync(join(root, 'files/' + keep + '.pdf'), '%PDF-1.7 edited primary');
  const paperGroup = String(db.prepare('SELECT path FROM zotero_pdf_directories WHERE id=?').get(keep)!.path);
  writeFileSync(join(root, paperGroup, 'analysis.csv'), '1,2');
  const rendered = await bundlePayload(root, join(root, 'files/' + keep + '.pdf'), pdfBundle(db,keep,root)!);
  try {
    const bytes = execFileSync('python3', ['-c',
      "import sys,zipfile,json; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps([z.read('document.pdf').decode(),z.read('data/notes.txt').decode(),z.read('analysis.csv').decode()]))",
      rendered.path], {encoding: 'utf8'});
    assert.deepEqual(JSON.parse(bytes), ['%PDF-1.7 edited primary','edited companion','1,2']);
  } finally { await rendered.close(); }
  assert.equal(existsSync(rendered.path), false);
  const req = new Request('http://local/users/1/items/' + keep, {method: 'DELETE',
    headers: {'If-Unmodified-Since-Version': String(objectVersion(db, 'items', keep))}});
  assert.equal((await webWrite(req, db, root))?.status, 204);
  assert.equal(existsSync(join(root, keepMember)), false);
  assert.equal(existsSync(join(root, 'files', keep + '.pdf')), false);
  assert.equal(readFileSync(join(root, differentPath), 'utf8'), 'rewritten on the NAS');
});

test('discovery excludes other managed files and preserves a repairable manifest on filename conflicts', t => {
  const root = mkdtempSync(join(tmpdir(), 'working-ownership-')), db = openLibrary(root);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  ensureWebVersions(db);
  const id = addWorkingPdf(db, root, 'KEEP', 'notes');
  const folder = 'files/companions/' + id;
  const other = folder + '/separate.txt';
  writeFileSync(join(root, other), 'another attachment');
  db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run('OTHER', 'KEEP', 'separate.txt', 'text/plain', other);
  const bundle = pdfBundle(db, id, root)!;
  assert.ok(bundle.kind === 'working' && bundle.members.length === 1);
  mkdirSync(join(root, folder, 'document.pdf'));
  writeFileSync(join(root, folder, 'document.pdf', 'figure'), 'conflict');
  assert.throws(() => pdfBundle(db, id, root), {status:409});
  assert.equal(db.prepare('SELECT count(*) AS n FROM zotero_pdf_members WHERE id=?').get(id)?.n, 1);
  assert.equal(readFileSync(join(root, other), 'utf8'), 'another attachment');
});

test('a replacement donor companion cannot acquire a merge deletion receipt', async t => {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-bundle-race-')), db = openLibrary(root);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  ensureWebVersions(db);
  addWorkingPdf(db, root, 'KEEP', 'original');
  addWorkingPdf(db, root, 'DONOR', 'original');
  const donor = workingMember(db, 'DONORPDF'), replacement = join(root,'replacement');
  writeFileSync(replacement, 'external replacement');
  db.function('replace_donor_member', () => { renameSync(replacement, join(root,donor)); return 1; });
  // Simulate a NAS edit after comparison but before recording the deletion receipt.
  db.exec(`CREATE TEMP TRIGGER swap_member AFTER UPDATE OF data ON items
    WHEN old.id='DONOR' AND new.data->>'$.deleted'
    BEGIN SELECT replace_donor_member(); END`);
  const items = ['KEEP', 'DONOR'].map(key => ({ key, version: objectVersion(db, 'items', key) }));
  await assert.rejects(mergeItems(db, {items}, root), {status: 409});
  cleanDeletedFiles(db, root);
  assert.equal(readFileSync(join(root, donor), 'utf8'), 'external replacement');
  assert.equal(workingMember(db, 'DONORPDF'), donor);
});

test('a cloud PDF bundle with a decomposed member remains verifiable after reopen', async t => {
  const f = fixture(t, true), id = 'ATTACH22', zip = join(f.dir, 'cloud.zip');
  const primary = '%PDF-1.4 cloud primary', member = 'e\u0301/document.pdf';
  execFileSync('python3', ['-c',
    'import sys, zipfile; z=zipfile.ZipFile(sys.argv[1],"x"); z.writestr(sys.argv[2],sys.argv[3]); z.writestr("aux.txt","verified"); z.close()',
    zip, member, primary]);
  f.cloud.save(id, {
    itemType: 'attachment', linkMode: 'imported_file', filename: 'document.pdf', contentType: 'application/pdf',
    md5: createHash('md5').update(primary).digest('hex'),
  });
  f.cloud.compressed.add(id);
  f.cloud.files.set(id, readFileSync(zip));
  assert.equal((await f.first()).phase, 'Up to date');
  assert.equal(pdfBundle(f.db, id)?.primary_path, member);
  assert.equal(readFileSync(join(f.dir, workingMember(f.db, id)), 'utf8'), 'verified');
  assert.equal(f.db.prepare('SELECT 1 FROM zotero_pdf_bundles WHERE id=?').get(id), undefined);
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date');
  const dbPath = join(f.dir, 'library.sqlite');
  const scripts = fileURLToPath(new URL('../scripts/', import.meta.url));
  const signature = execFileSync('python3', ['-c', `import json, sqlite3, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from pdf_bundle import current_signature
with sqlite3.connect(sys.argv[2]) as db:
    print(json.dumps(current_signature(db, Path(sys.argv[3]), sys.argv[4])))
`, scripts, dbPath, f.dir, id], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.deepEqual(JSON.parse(signature), ['é', [['aux.txt', createHash('sha256').update('verified').digest('hex')]]]);
});

test('a replacement during cloud publication leaves the managed pair and replacement intact', async t => {
  const f = fixture(t, true), id = 'ATTACH22', zip = join(f.dir, 'cloud.zip'), primary = '%PDF-1.4 cloud primary';
  function storage(companion: string) {
    execFileSync('python3', ['-c',
      'import sys, zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("paper.pdf",sys.argv[2]); z.writestr("companion.txt",sys.argv[3]); z.close()',
      zip, primary, companion]);
    f.cloud.files.set(id, readFileSync(zip));
  }
  const metadata = {
    itemType: 'attachment', linkMode: 'imported_file', filename: 'paper.pdf', contentType: 'application/pdf',
    md5: createHash('md5').update(primary).digest('hex'), mtime: 100,
  };
  f.cloud.compressed.add(id);
  storage('original');
  f.cloud.save(id, metadata);
  assert.equal((await f.first()).phase, 'Up to date');
  const companionPath = workingMember(f.db, id);
  const getPrimary = f.db.prepare('SELECT path FROM attachments WHERE id=?');
  const original = getPrimary.get(id)?.path;
  const pending = join(f.dir, 'files', 'replacement.zip');
  writeFileSync(pending, 'external replacement');

  const prepare = f.db.prepare.bind(f.db);
  let swapped = false;
  t.mock.method(f.db, 'prepare', (sql: string) => {
    const statement = prepare(sql);
    if (sql === 'SELECT path FROM attachments WHERE id=?') {
      const get = statement.get.bind(statement);
      t.mock.method(statement, 'get', (key: string) => {
        const row = get(key);
        if (!swapped && key === id) {
          // This lookup follows verification and precedes queuing the old files.
          swapped = true;
          renameSync(pending, join(f.dir, companionPath));
        }
        return row;
      });
    }
    return statement;
  });
  storage('new online companion');
  f.cloud.save(id, { ...metadata, mtime: 200 });
  const result = await f.run();
  assert.ok(swapped);
  assert.equal(result.phase, 'Waiting to sync', result.detail);
  cleanDeletedFiles(f.db, f.dir);
  assert.equal(getPrimary.get(id)?.path, original);
  assert.equal(workingMember(f.db, id), companionPath);
  assert.equal(readFileSync(join(f.dir, String(original)), 'utf8'), primary);
  assert.equal(readFileSync(join(f.dir, companionPath), 'utf8'), 'external replacement');
});

test('sync restores a missing companion and includes independently added NAS files', async t => {
  const f = fixture(t, true), id = 'ATTACH22', zip = join(f.dir, 'original.zip'), primary = '%PDF-working';
  execFileSync('python3', ['-c',
    'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("paper.pdf",sys.argv[2]); z.writestr("notes.txt","source")',
    zip, primary]);
  f.cloud.save(id, { itemType:'attachment', linkMode:'imported_file', filename:'paper.pdf', contentType:'application/pdf',
    md5:createHash('md5').update(primary).digest('hex') });
  f.cloud.compressed.add(id);
  f.cloud.files.set(id, readFileSync(zip));
  assert.equal((await f.first()).phase, 'Up to date');
  const member = join(f.dir, workingMember(f.db, id)), folder = dirname(member);
  mkdirSync(join(folder, 'new'));
  writeFileSync(join(folder, 'new', 'results.csv'), 'added');
  symlinkSync(zip, join(folder, 'external'));
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  const online = f.cloud.files.get(id)!;
  const local = join(f.dir, 'sent.zip');
  writeFileSync(local, online);
  const names = execFileSync('python3', ['-c',
    'import sys,zipfile,json; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps(sorted(z.namelist())))', local], {encoding:'utf8'});
  assert.deepEqual(JSON.parse(names), ['new/results.csv', 'notes.txt', 'paper.pdf']);
  unlinkSync(member);
  writeFileSync(join(folder, 'another.csv'), 'newer');
  await f.restart();
  const repaired = await f.run();
  assert.equal(repaired.phase, 'Up to date', repaired.detail);
  assert.equal(readFileSync(member,'utf8'), 'source');
  assert.equal(readFileSync(join(folder,'another.csv'),'utf8'), 'newer');
  writeFileSync(local, f.cloud.files.get(id)!);
  const recovered = execFileSync('python3', ['-c',
    "import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps({n:z.read(n).decode() for n in z.namelist()}))", local], {encoding:'utf8'});
  assert.deepEqual(JSON.parse(recovered), {'paper.pdf':primary, 'notes.txt':'source','new/results.csv':'added','another.csv':'newer'});
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  assert.notDeepEqual(f.cloud.files.get(id), online);
});

test('a compressed EPUB with companion files syncs as an editable EPUB', async t => {
  const f = fixture(t, true), id = 'BBBB2222', zip = join(f.dir, 'archive.zip'), primary = 'EPUB contents';
  execFileSync('python3', ['-c',
    'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("paper.epub",sys.argv[2]); z.writestr("data/notes.csv","1,2")',
    zip, primary]);
  f.cloud.compressed.add(id);
  f.cloud.files.set(id, readFileSync(zip));
  f.cloud.save(id, { itemType:'attachment', linkMode:'imported_file', contentType:'application/epub+zip', filename:'paper.epub',
    md5:createHash('md5').update(primary).digest('hex') });
  assert.equal((await f.first()).phase, 'Up to date', f.svc.status.detail);
  const file = f.db.prepare('SELECT mime,path FROM attachments WHERE id=?').get(id)!;
  assert.equal(file.mime, 'application/epub+zip');
  assert.equal(readFileSync(join(f.dir, String(file.path)), 'utf8'), primary);
  const member = workingMember(f.db, id);
  writeFileSync(join(f.dir, member), '3,4');
  await f.restart();
  assert.equal((await f.run()).phase, 'Up to date', f.svc.status.detail);
  assert.equal(f.cloud.bodyUploads, 1);
  writeFileSync(zip, f.cloud.files.get(id)!);
  assert.equal(execFileSync('python3', ['-c',
    'import sys,zipfile; print(zipfile.ZipFile(sys.argv[1]).read("data/notes.csv").decode())', zip], {encoding:'utf8'}).trim(), '3,4');
});

test('cloud transfer preserves the original package when a PDF bundle layout cannot be materialized', async t => {
  const f = fixture(t, true), id = 'ATTACH22', zip = join(f.dir, 'cloud.zip'), primary = '%PDF-1.4 cloud primary';
  execFileSync('python3', ['-c',
    'import sys, zipfile; z=zipfile.ZipFile(sys.argv[1],"x"); z.writestr("paper.pdf",sys.argv[2]); z.writestr("data","file"); z.writestr("data/note.txt","child"); z.close()',
    zip, primary]);
  const archive = readFileSync(zip);
  f.cloud.compressed.add(id);
  f.cloud.files.set(id, archive);
  f.cloud.save(id, {
    itemType: 'attachment', linkMode: 'imported_file', filename: 'paper.pdf', contentType: 'application/pdf',
    md5: createHash('md5').update(primary).digest('hex'),
  });
  assert.match((await f.first()).detail, /paths collide between a file and a directory/);
  assert.equal(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(id), undefined);
  assert.equal(pdfBundle(f.db, id), undefined);
  assert.deepEqual(f.cloud.files.get(id), archive);
});
