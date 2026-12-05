import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLibrary } from './library.ts';
import { ensureWebVersions, objectVersion } from './web-versions.ts';
import { bundlePayload, pdfBundle } from './pdf-bundle.ts';
import { webWrite } from './web-write.ts';
import { mergeItems } from './item-merge.ts';
import { cleanDeletedFiles } from './managed-files.ts';
import { fixture } from './test-support/zotero.ts';

test('a merge only coalesces identical complete PDF bundles and cleanup preserves the surviving companions', async t => {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-bundle-merge-')), db = openLibrary(root);
  t.after(() => { db.close(); rmSync(root, {recursive:true,force:true}); });
  ensureWebVersions(db);
  const primary = Buffer.from('%PDF-1.4 recorded primary');
  const addSource = db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?)');
  function add(key: string, companion?: string, copy?: string) {
    addSource.run(key, JSON.stringify({itemType:'book',title:'Shared paper'}),'2025-01-01');
    const id = key+'PDF', relative = 'files/'+id+'.pdf';
    writeFileSync(join(root,relative),primary);
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(id,key,'document.pdf','application/pdf',relative);
    if (companion !== undefined) {
      const path = 'files/'+id+'.zip', absolute=join(root,path);
      if (copy) writeFileSync(absolute,readFileSync(join(root,copy)));
      else execFileSync('python3', ['-c',
        "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],'x'); z.writestr('document.pdf',sys.argv[2]); z.writestr('data/notes.txt',sys.argv[3]); z.close()",
        absolute,primary.toString(),companion]);
      db.prepare('INSERT INTO zotero_pdf_bundles VALUES(?,?,?,?,?)').run(id,'document.pdf',path,
        createHash('sha256').update(readFileSync(absolute)).digest('hex'),createHash('md5').update(primary).digest('hex'));
    }
    return id;
  }
  const keep=add('AAA','first'), equal=add('BBB','first','files/AAAPDF.zip'), different=add('CCC','different'), plain=add('DDD');
  const select = (key: string) => ({key,version:objectVersion(db,'items',key)});
  await mergeItems(db,{items:['AAA','BBB','CCC','DDD'].map(select)},root);
  cleanDeletedFiles(db,root);
  assert.deepEqual(db.prepare('SELECT id FROM attachments ORDER BY id').all().map(r=>r.id),[keep,different,plain]);
  assert.equal(existsSync(join(root,'files/'+equal+'.zip')),false);
  for (const id of [keep,different]) assert.ok(existsSync(join(root,pdfBundle(db,id)!.path)));
  writeFileSync(join(root,'files/'+keep+'.pdf'),'%PDF-1.7 edited primary');
  const rendered = await bundlePayload(root,join(root,'files/'+keep+'.pdf'),pdfBundle(db,keep)!);
  try {
    const bytes = execFileSync('python3',['-c',
      "import sys,zipfile,json; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps([z.read('document.pdf').decode(),z.read('data/notes.txt').decode()]))",
      rendered.path],{encoding:'utf8'});
    assert.deepEqual(JSON.parse(bytes),['%PDF-1.7 edited primary','first']);
  } finally { await rendered.close(); }
  const req = new Request('http://local/users/1/items/'+keep,{method:'DELETE',
    headers:{'If-Unmodified-Since-Version':String(objectVersion(db,'items',keep))}});
  assert.equal((await webWrite(req,db,root))?.status,204);
  assert.equal(existsSync(join(root,'files/'+keep+'.zip')),false);
  assert.equal(existsSync(join(root,'files/'+keep+'.pdf')),false);
  assert.ok(existsSync(join(root,'files/'+different+'.zip')));
});


test('a replacement donor archive cannot acquire a merge deletion receipt', async t => {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-bundle-race-')), db = openLibrary(root);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  ensureWebVersions(db);
  const primary = '%PDF-1.4 verified primary';
  const keeperArchive = join(root, 'files', 'KEEP.zip');
  execFileSync('python3', ['-c',
    'import sys, zipfile; z=zipfile.ZipFile(sys.argv[1],"x"); z.writestr("document.pdf",sys.argv[2]); z.writestr("companion.txt","original"); z.close()',
    keeperArchive, primary]);
  const archive = readFileSync(keeperArchive);
  for (const key of ['KEEP', 'DONOR']) {
    const pdf = 'files/' + key + '.pdf', zip = 'files/' + key + '.zip';
    writeFileSync(join(root, pdf), primary);
    if (key === 'DONOR') writeFileSync(join(root, zip), archive);
    db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?)')
      .run(key, JSON.stringify({ itemType: 'book', title: key }), '2025-01-01');
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(key + 'PDF', key, 'document.pdf', 'application/pdf', pdf);
    db.prepare('INSERT INTO zotero_pdf_bundles VALUES(?,?,?,?,?)')
      .run(key + 'PDF', 'document.pdf', zip, createHash('sha256').update(archive).digest('hex'),
        createHash('md5').update(primary).digest('hex'));
  }
  const newPath = join(root, 'files', 'replacement.zip'), donorPath = join(root, 'files', 'DONOR.zip');
  const replacement = 'Unverified provider replacement';
  writeFileSync(newPath, replacement);
  db.function('replace_donor_archive', () => {
    renameSync(newPath, donorPath);
    return 1;
  });
  // Swap the donor after checking both archives but before scheduling deletion.
  db.exec(`CREATE TEMP TRIGGER swap_archive AFTER UPDATE OF data ON items
    WHEN old.id='DONOR' AND new.data->>'$.deleted'
    BEGIN SELECT replace_donor_archive(); END`);
  const items = ['KEEP', 'DONOR'].map(key => ({ key, version: objectVersion(db, 'items', key) }));
  await assert.rejects(mergeItems(db, { items }, root), { status: 409 });
  cleanDeletedFiles(db, root);
  assert.equal(readFileSync(donorPath, 'utf8'), replacement);
  assert.equal(db.prepare("SELECT path FROM attachments WHERE id='DONORPDF'").get()?.path, 'files/DONOR.pdf');
  assert.equal(pdfBundle(db, 'DONORPDF')?.path, 'files/DONOR.zip');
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
  assert.deepEqual(readFileSync(join(f.dir, pdfBundle(f.db, id)!.path)), readFileSync(zip));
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
  const archive = pdfBundle(f.db, id)!;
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
          renameSync(pending, join(f.dir, archive.path));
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
  assert.equal(pdfBundle(f.db, id)?.path, archive.path);
  assert.equal(readFileSync(join(f.dir, String(original)), 'utf8'), primary);
  assert.equal(readFileSync(join(f.dir, archive.path), 'utf8'), 'external replacement');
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
