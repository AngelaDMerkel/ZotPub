import { bindGroup } from './library-scope.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, unlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cleanDeletedFiles } from './managed-files.ts';
import { createPdfNaming } from './pdf-naming.ts';
import { connector } from './connector.ts';
import { previewDuplicates } from './strict-duplicates.ts';
import { consolidateAttachments, mergeItems, previewMerge } from './item-merge.ts';
import { automaticMerges } from './automatic-merge.ts';
import { listItems, openLibrary, RequestError } from './library.ts';
import { webEntity, webRead } from './web-read.ts';
import { webWrite } from './web-write.ts';
import { ensureWebVersions, objectVersion, webVersion } from './web-versions.ts';

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'zotero-merge-'));
  const db = openLibrary(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  ensureWebVersions(db);
  const add = (key: string, data: Record<string, unknown>) =>
    db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?)').run(key, JSON.stringify(data), '2025-01-01');
  const item = (key: string) => webEntity(db, 'items', key)!.data;
  const selection = (...keys: string[]) => keys.map(key => ({ key, version: objectVersion(db, 'items', key) }));
  return { dir, db, add, item, selection };
}

test('file-only automation verifies bytes, preserves child keys and keeps unrelated editions separate', async t => {
  const {db,dir,add,item} = fixture(t);
  for (const id of ['A','B']) add(id,{itemType:'journalArticle',title:'A paper',
    ...(id==='A' && {annotations:[{key:'EMBEDDED',parentItem:'F2',annotationText:'Legacy'}]})});
  for (const [id,parent,contents] of [['F1','A','abc'],['F2','A','abc'],['F3','A','def'],['F4','B','abc'],['F5','A','abc']]) {
    writeFileSync(join(dir,'files',id),contents);
    db.prepare("INSERT INTO attachments VALUES(?,?,?,'application/pdf',?)").run(id,parent,id+'.pdf','files/'+id);
  }
  db.exec(`INSERT INTO web_file_data VALUES('F2','{"note":"a note"}'),('F5','{"rights":"different"}');
    INSERT INTO web_settings VALUES('nasTrashDuplicateFiles','true',1)`);
  add('MARK',{itemType:'annotation',parentItem:'F2',annotationText:'keep'});
  const worker = automaticMerges(db,dir,async()=>{cleanDeletedFiles(db,dir);},10);
  try {
    for (let i=0;i<100 && !item('F2').deleted;i++) await new Promise(r=>setTimeout(r,10));
    assert.equal(item('F2').deleted,1);
    assert.equal(item('MARK').parentItem,'F1');
    assert.equal(item('EMBEDDED').parentItem,'F1');
    assert.equal(item('F1').note,'a note');
    assert.match(JSON.stringify(item('F1').relations),/F2/);
    assert.deepEqual(readdirSync(join(dir,'files')).sort(),['F1','F2','F3','F4','F5']);
    assert.equal(readFileSync(join(dir,'files','F2'),'utf8'),'abc');
    assert.deepEqual((await (await webRead(new Request('http://test/users/1/items/trash'),db,dir))!.json()).map(r=>r.key),['F2']);
    const edit=async(method:string,deleted?:number)=>webWrite(new Request('http://test/users/1/items/F2',{
      method,headers:{'Content-Type':'application/json','If-Unmodified-Since-Version':String(objectVersion(db,'items','F2'))},
      body:deleted===undefined?undefined:JSON.stringify({deleted})}),db,dir);
    assert.equal((await edit('PATCH',0))?.status,204);
    assert.equal(await consolidateAttachments(db,dir,'A',async()=>true),false);
    assert.equal(item('F2').deleted,0);
    assert.equal((await edit('PATCH',1))?.status,204);
    assert.equal((await edit('DELETE'))?.status,204);
    cleanDeletedFiles(db,dir);
    assert.equal(item('MARK').parentItem,'F1');
    assert.deepEqual(readdirSync(join(dir,'files')).sort(),['F1','F3','F4','F5']);
    assert.equal(readFileSync(join(dir,'files','F1'),'utf8'),'abc');
    assert.equal(item('F4').parentItem,'B');
    assert.ok(!item('B').deleted);
  } finally { await worker.close(); }
});

test('duplicate file cleanup rechecks authorization, setting, uploads, conflict copies and file changes', async t => {
  const {db,dir,add} = fixture(t);
  add('A',{itemType:'book',title:'Book'});
  for (const id of ['F1','F2']) {
    writeFileSync(join(dir,'files',id),'abc');
    db.prepare("INSERT INTO attachments VALUES(?,'A','a.pdf','application/pdf',?)").run(id,'files/'+id);
  }
  const run=(authorize=async()=>true)=>consolidateAttachments(db,dir,'A',authorize);
  assert.equal(await run(),false);
  db.exec("INSERT INTO web_settings VALUES('nasTrashDuplicateFiles','true',1)");
  assert.equal(await run(async()=>false),false);
  assert.equal(await run(async()=>{ db.exec("UPDATE web_settings SET data='false'"); return true; }),false);
  db.exec(`UPDATE web_settings SET data='true'; CREATE TABLE web_uploads(item,phase,expires);
    INSERT INTO web_uploads VALUES('F1','pending',unixepoch()+300)`);
  await assert.rejects(run(),/replacement/);
  db.exec("DELETE FROM web_uploads; INSERT INTO zotero_sync_preserved_items VALUES('F2')");
  assert.equal(await run(),false);
  db.exec('DELETE FROM zotero_sync_preserved_items');
  await assert.rejects(run(async()=>{ writeFileSync(join(dir,'files','F2'),'def'); return true; }),/changed/);
  assert.equal(db.prepare('SELECT count(*) n FROM attachments').get()!.n,2);
});

test('merge retains selected fields, collections, related links and independently editable children', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  const uri = (id: string) => 'http://zotero.org/users/1/items/' + id;
  const filePath = 'files/paper.pdf';
  writeFileSync(join(dir, filePath), '%PDF-merge-test');
  const otherCreator = [{ creatorType: 'author', lastName: 'Liu' }];
  add('KEEP0001', { itemType: 'book', title: 'Original', creators: [{ name: 'Team' }], tags: ['keep'],
    relations: { 'dc:relation': uri('COPY0001') } });
  add('COPY0001', { itemType: 'book', title: 'Revised', creators: otherCreator, ISBN: '123',
    tags: [{ tag: 'keep', type: 1 }, { tag: 'index' }], inPublications: true,
    relations: { 'dc:relation': [uri('KEEP0001'), uri('LINK0001')], 'dc:replaces': uri('PAST0001') },
    notes: [{ key: 'OLDNOTE1', note: 'legacy note' }, { note: 'Connector note' }],
    annotations: [{ key: 'OLDMARK1', parentItem: 'FILE0001', annotationText: 'highlight' }] });
  add('COPY0002', { itemType: 'book', publisher: 'Press' });
  add('LINK0001', { itemType: 'document', relations: {
    'dc:relation': [uri('COPY0001'), uri('KEEP0001'), 'http://zotero.org/groups/1/items/COPY0001'],
  } });
  add('WEBNOTE1', { itemType: 'note', parentItem: 'COPY0002', note: 'web note' });
  add('IMAGE001', { itemType: 'attachment', parentItem: 'WEBNOTE1', linkMode: 'embedded_image' });
  add('WEBFILE1', { itemType: 'attachment', parentItem: 'COPY0001', title: 'PDF placeholder' });
  db.exec(`INSERT INTO collections VALUES('shelf','Shelf',NULL),('box','Box',NULL);
    INSERT INTO memberships VALUES('KEEP0001','shelf'),('COPY0001','shelf'),('COPY0002','box');
    INSERT INTO attachments VALUES('FILE0001','COPY0001','paper.pdf','application/pdf','files/paper.pdf');
    INSERT INTO web_file_data VALUES('FILE0001','{"parentItem":"COPY0001","title":"PDF overlay"}');
    CREATE TABLE zotero_imported(kind TEXT,id TEXT,PRIMARY KEY(kind,id));
    INSERT INTO zotero_imported VALUES('item','COPY0001')`);

  const items = selection('KEEP0001', 'COPY0001', 'COPY0002');
  const merged = await mergeItems(db, { items, fields: { title: 'COPY0001', creators: 'COPY0001' } }, dir);
  assert.equal(merged.key, 'KEEP0001');
  const kept = item(merged.key);
  assert.equal(kept.title, 'Revised');
  assert.equal(kept.ISBN, '123');
  assert.equal(kept.publisher, 'Press');
  assert.equal(kept.dateAdded, '2025-01-01');
  assert.deepEqual(kept.creators, otherCreator);
  assert.deepEqual(kept.tags, [{ tag: 'keep' }, { tag: 'index' }]);
  assert.deepEqual(new Set(kept.collections), new Set(['shelf', 'box']));
  assert.equal(kept.inPublications, true);
  assert.equal(kept.relations['dc:relation'], uri('LINK0001'));
  assert.deepEqual(new Set(kept.relations['dc:replaces']), new Set(['PAST0001','COPY0001','COPY0002'].map(uri)));
  assert.deepEqual(item('LINK0001').relations['dc:relation'], [uri('KEEP0001'), 'http://zotero.org/groups/1/items/COPY0001']);
  assert.equal(item('COPY0001').deleted, 1);
  assert.equal(item('COPY0002').deleted, 1);
  assert.equal(listItems(db, new URLSearchParams({ collection: 'box' })).total, 1);
  assert.equal(webEntity(db, 'items', 'COPY0001')?.meta.numChildren, 0);
  assert.equal(item('OLDNOTE1').parentItem, merged.key);
  assert.equal(item('WEBNOTE1').parentItem, merged.key);
  assert.equal(item('WEBNOTE1').dateAdded, '2025-01-01');
  assert.equal(item('WEBFILE1').parentItem, merged.key);
  assert.equal(item('FILE0001').parentItem, merged.key);
  assert.equal(item('IMAGE001').parentItem, 'WEBNOTE1');
  assert.equal(item('OLDMARK1').parentItem, 'FILE0001');
  assert.equal(item('FILE0001').title, 'PDF overlay');
  assert.ok(db.prepare("SELECT 1 FROM items WHERE json_extract(data,'$.note')='Connector note' AND json_extract(data,'$.parentItem')=?").get(merged.key));
  assert.ok(db.prepare("SELECT 1 FROM zotero_imported WHERE kind='item' AND id='OLDNOTE1'").get());
  for (const key of ['KEEP0001', 'COPY0001', 'COPY0002', 'FILE0001', 'OLDNOTE1', 'LINK0001', 'WEBNOTE1']) {
    assert.equal(item(key).version, merged.version);
  }
  await assert.rejects(mergeItems(db, { items }, dir), { status: 409 });

  const removal = await webWrite(new Request('http://test/users/1/items/COPY0001', {
    method: 'DELETE', headers: { 'If-Unmodified-Since-Version': String(merged.version) },
  }), db, dir);
  assert.equal(removal?.status, 204);
  assert.equal(item('FILE0001').parentItem, merged.key);
  assert.equal(item('OLDMARK1').annotationText, 'highlight');
  assert.equal(readFileSync(join(dir, filePath), 'utf8'), '%PDF-merge-test');
});

test('invalid and stale selections leave all records and the library clock intact', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  add('A', { itemType: 'book', title: 'First' });
  add('B', { itemType: 'book', title: 'Second' });
  add('C', { itemType: 'annotation' });
  add('D', { itemType: 'attachment' });
  add('E', { itemType: 'note', parentItem: 'A' });
  add('F', { itemType: 'book', deleted: 1 });
  add('G', { itemType: 'book', notes: [{ key: 'E', note: 'Conflicting note' }] });
  const version = webVersion(db);
  await assert.rejects(mergeItems(db, { items: selection('A', 'G') }, dir), { status: 409 });
  assert.equal(JSON.parse(String(db.prepare("SELECT data FROM items WHERE id='G'").get()?.data)).notes.length, 1);
  for (const keys of [['A'], ['A','A'], ['A','C'], ['A','D'], ['A','E'], ['A','F'], ['A','missing']]) {
    await assert.rejects(mergeItems(db, { items: selection(...keys) }, dir), RequestError);
  }
  const items = selection('A', 'B');
  await assert.rejects(mergeItems(db, { items: [items[0], { key: 'B' }] }, dir), { status: 400 });
  await assert.rejects(mergeItems(db, { items: [items[0], { key: 'B', version: 0 }] }, dir), { status: 409 });
  for (const fields of [{ title: 'C' }, { deleted: 'B' }]) {
    await assert.rejects(mergeItems(db, { items, fields }, dir), { status: 400 });
  }
  db.exec("CREATE TRIGGER fail_merge BEFORE UPDATE ON items WHEN new.id='B' BEGIN SELECT raise(ABORT,'test rollback'); END;");
  await assert.rejects(mergeItems(db, { items, fields: { title: 'B' } }, dir), /test rollback/);
  assert.equal(item('A').title, 'First');
  assert.equal(item('B').deleted, undefined);
  assert.equal(webVersion(db), version);
  assert.equal(db.prepare('SELECT batch FROM web_clock').get()?.batch, null);
});

test('manual cross-type merges use the keeper schema, preserve unmappable fields and move children', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  add('WEB', { itemType: 'webpage', title: 'Reader', websiteTitle: 'Reader site', websiteType: 'Review copy',
    creators: [{ creatorType: 'translator', name: 'Translation team' }], extra: 'Reader remark' });
  add('ARTICLE', { itemType: 'journalArticle', title: 'Paper', publicationTitle: 'Journal', DOI: '10.1234/paper',
    extra: 'Citation remark' });
  add('CHILD', { itemType: 'note', parentItem: 'WEB', note: 'My note' });
  await assert.rejects(mergeItems(db, { items: selection('ARTICLE','WEB') }, dir, 'strict'), { status: 409 });
  await mergeItems(db, { items: selection('ARTICLE','WEB'), fields: { publicationTitle: 'WEB', extra: 'ARTICLE' } }, dir);
  const result = item('ARTICLE');
  assert.equal(result.itemType, 'journalArticle');
  assert.equal(result.publicationTitle, 'Reader site');
  assert.equal(result.DOI, '10.1234/paper');
  assert.match(result.extra, /Citation remark/);
  assert.match(result.extra, /Website Type: Review copy/);
  assert.equal(result.websiteType, undefined);
  assert.equal(item('WEB').itemType, 'webpage');
  assert.equal(item('WEB').deleted, 1);
  assert.equal(item('CHILD').parentItem, 'ARTICLE');

  add('CASE', { itemType: 'case', caseName: 'Opinion' });
  add('FILM', { itemType: 'film', title: 'Documentary', date: '2004', creators: [{ creatorType: 'director', name: 'Lee' }] });
  await mergeItems(db, { items: selection('CASE','FILM'), fields: { caseName: 'FILM' } }, dir);
  assert.equal(item('CASE').caseName, 'Documentary');
  assert.equal(item('CASE').dateDecided, '2004');
  assert.deepEqual(item('CASE').creators, [{ creatorType: 'author', name: 'Lee' }]);
  assert.match(item('CASE').extra, /Director: Lee/);
});

test('cross-type merge keeps numeric citation fields and the access date shown for the donor', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  add('BOOK', { itemType: 'book', title: 'Keep', dateAdded: '2020-01-01T00:00:00Z' });
  add('PAPER', { itemType: 'journalArticle', title: 'Paper', volume: 17, issue: 3,
    extra: 0, dateAdded: '2023-01-01T00:00:00Z', accessDate: 'CURRENT_TIMESTAMP' });
  const reviewed = item('PAPER').accessDate;
  await mergeItems(db, { items: selection('BOOK','PAPER'), fields: { volume: 'PAPER', accessDate: 'PAPER' } }, dir);
  const merged = item('BOOK');
  assert.equal(merged.volume, '17');
  assert.equal(merged.accessDate, reviewed);
  assert.match(merged.extra, /^0\nIssue: 3$/);
});

test('manual merge respects the account of imported citation links', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  for (const key of ['KEEP','COPY']) add(key, { itemType: 'book' });
  const foreign = 'http://zotero.org/users/1/items/COPY';
  add('NOTE', { itemType: 'note', note: foreign + ' ' + encodeURIComponent('http://zotero.org/users/42/items/COPY') });
  db.exec("CREATE TABLE zotero_import_values(source TEXT,field TEXT,value TEXT,PRIMARY KEY(source,field,value)); INSERT INTO zotero_import_values VALUES('NOTE','note-accounts','1/COPY'),('NOTE','note-accounts','42/COPY')");
  await mergeItems(db, { items: selection('KEEP','COPY') }, dir);
  assert.equal(item('NOTE').note, foreign + ' ' + encodeURIComponent('http://zotero.org/users/1/items/KEEP'));
});

test('successive merges update only the local occurrence of an identical citation URI', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  for (const key of ['FIRST','SECOND','THIRD']) add(key, { itemType: 'book' });
  const link = (key: string) => 'http://zotero.org/users/1/items/' + key;
  add('NOTE', { itemType: 'note', note: [link('FIRST'),link('FIRST')].join(' ') });
  db.exec("CREATE TABLE zotero_import_values(source TEXT,field TEXT,value TEXT,PRIMARY KEY(source,field,value))");
  db.prepare("INSERT INTO zotero_import_values VALUES('NOTE','note-link-order',?)").run(JSON.stringify({ '1/FIRST': '10' }));
  for (const [keep, old] of [['SECOND','FIRST'],['THIRD','SECOND']]) {
    await mergeItems(db, { items: selection(keep, old) }, dir);
    assert.equal(item('NOTE').note, link(keep) + ' ' + link('FIRST'));
  }
});

test('edited paragraphs retain citation ownership across a merge', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  for (const key of ['COPY','KEEP']) add(key, { itemType: 'book' });
  const paragraph = (key: string, label: string) => '<p><a href="http://zotero.org/users/1/items/' + key + '">\n' + label + '</a></p>';
  const local = paragraph('COPY','Local'), foreign = paragraph('COPY','Foreign');
  add('NOTE', { itemType: 'note', note: local + foreign });
  db.exec("CREATE TABLE zotero_import_values(source TEXT,field TEXT,value TEXT,PRIMARY KEY(source,field,value))");
  db.prepare("INSERT INTO zotero_import_values VALUES('NOTE','note-link-order',?)").run(JSON.stringify({ '1/COPY':'10' }));
  const updatedLocal = paragraph('COPY','Edited local'), updatedForeign = paragraph('COPY','Edited foreign');
  for (const note of [local + local, foreign + local, foreign + updatedLocal, updatedForeign + updatedLocal]) {
    const edit = await webWrite(new Request('http://test/users/1/items/NOTE', { method:'PATCH',
      headers:{'Content-Type':'application/json'}, body:JSON.stringify({version:item('NOTE').version, note}) }),db,dir);
    assert.equal(edit?.status,204);
    if (note === local + local) {
      await assert.rejects(mergeItems(db, { items: selection('KEEP','COPY') }, dir), { status: 409 });
      assert.equal(item('NOTE').note, note);
    }
  }
  await mergeItems(db,{items:selection('KEEP','COPY')},dir);
  assert.equal(item('NOTE').note,updatedForeign + paragraph('KEEP','Edited local'));
});

test('merge deduplicates managed bytes, transfers attachment metadata and renames surviving documents', async (t) => {
  const { db, dir, add, item, selection } = fixture(t);
  const naming = await createPdfNaming(db, dir);
  const uri = (key: string) => 'http://zotero.org/users/1/items/' + key;
  add('A', {
    itemType: 'book',
    title: 'Draft',
    date: '2020',
    creators: [{ creatorType: 'author', lastName: 'Chen' }],
  });
  add('B', { itemType: 'book', title: 'Field guide', date: '2024' });
  add('NOTE', {
    itemType: 'note',
    parentItem: 'B',
    note: '<a href="zotero://open-pdf/library/items/COPY?page=2">p. 2</a> ' + encodeURIComponent(uri('COPY')),
  });
  add('RELATED', { itemType: 'document', relations: { 'dc:relation': uri('COPY') } });
  add('MARK1', { itemType: 'annotation', parentItem: 'KEEP', annotationText: 'First' });
  add('MARK2', { itemType: 'annotation', parentItem: 'COPY', annotationText: 'Second' });
  const file = (id: string, owner: string, name: string, contents: string, mime = 'application/pdf') => {
    writeFileSync(join(dir, 'files', id), contents);
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(id, owner, name, mime, 'files/' + id);
  };
  // The earlier attachment was saved on the record that will go to Trash.
  file('COPY', 'B', 'other.pdf', 'same');
  add('COPY', {
    itemType: 'attachment',
    title: 'Main PDF',
    parentItem: 'B',
    tags: [{ tag: 'from B' }],
    relations: { 'dc:relation': uri('RELATED') },
    note: '<p>Other note</p>',
    annotations: [{ key: 'LEGACY', parentItem: 'COPY', annotationText: 'Older note' }],
  });
  file('KEEP', 'A', 'mine.pdf', 'same');
  // The keeper is a legacy file-only record with a Web API metadata overlay.
  db.prepare('INSERT INTO web_file_data VALUES(?,?)').run(
    'KEEP',
    JSON.stringify({
      title: 'Main PDF',
      tags: [{ tag: 'from A' }],
      note: '<p>Main note</p>',
    }),
  );
  file('SUP1', 'A', 'appendix.pdf', 'aaaa');
  file('SUP2', 'B', 'appendix.pdf', 'bbbb');
  file('EPUB', 'B', 'download.epub', 'epub', 'application/epub+zip');
  await naming.flush();
  const oldPaths = db.prepare('SELECT id,path FROM attachments ORDER BY id').all();
  const input = { items: selection('A', 'B'), fields: { title: 'B', date: 'B' } };
  db.exec(
    "CREATE TRIGGER stop_dedup BEFORE UPDATE ON items WHEN old.id='COPY' AND new.data->>'$.deleted' BEGIN SELECT raise(ABORT,'rollback'); END;",
  );
  await assert.rejects(mergeItems(db, input, dir), /rollback/);
  assert.deepEqual(db.prepare('SELECT id,path FROM attachments ORDER BY id').all(), oldPaths);
  assert.equal(item('MARK2').parentItem, 'COPY');
  assert.equal(db.prepare('SELECT count(*) n FROM web_pending_unlinks').get()?.n, 0);
  db.exec('DROP TRIGGER stop_dedup');

  await mergeItems(db, input, dir);
  cleanDeletedFiles(db, dir);
  await naming.flush();
  assert.equal(item('B').deleted, 1);
  assert.equal(item('COPY').deleted,1);
  assert.equal(item('COPY').parentItem,'A');
  assert.equal(item('KEEP').title, 'Main PDF');
  assert.deepEqual(item('KEEP').tags.map((t: { tag: string }) => t.tag).sort(), ['from A', 'from B']);
  assert.equal(item('KEEP').note, '<p>Main note</p>\n<p>Other note</p>');
  assert.deepEqual(db.prepare("SELECT field FROM zotero_import_values WHERE source='COPY' ORDER BY field").all().map(r => r.field), ['attachment-note', 'tags']);
  assert.equal(item('KEEP').relations['dc:replaces'], uri('COPY'));
  assert.equal(item('RELATED').relations['dc:relation'], uri('KEEP'));
  for (const key of ['MARK1', 'MARK2', 'LEGACY']) assert.equal(item(key).parentItem, 'KEEP');
  assert.match(item('NOTE').note, /items\/KEEP\?page=2/);
  assert.ok(item('NOTE').note.includes(encodeURIComponent(uri('KEEP'))));
  const files = db.prepare('SELECT id,path,name FROM attachments ORDER BY id').all();
  assert.equal(files.length, 5);
  const storage = Object.fromEntries(files.map((row) => [String(row.id), String(row.path)]));
  assert.equal(storage.KEEP, 'files/2024/Chen - 2024 - Field guide [mine].pdf');
  assert.equal(storage.EPUB, 'files/2024/Chen - 2024 - Field guide.epub');
  assert.equal(storage.SUP1, 'files/2024/Chen - 2024 - Field guide [SUP1].pdf');
  assert.equal(storage.SUP2, 'files/2024/Chen - 2024 - Field guide [SUP2].pdf');
  for (const [key, bytes] of Object.entries({ KEEP: 'same', COPY: 'same', SUP1: 'aaaa', SUP2: 'bbbb', EPUB: 'epub' })) {
    assert.equal(readFileSync(join(dir, storage[key]), 'utf8'), bytes);
    assert.equal(item(key).filename, storage[key].split('/').pop());
  }
  const disk = readdirSync(join(dir, 'files'), { recursive: true, withFileTypes: true }).filter((entry) =>
    entry.isFile()
  );
  assert.equal(disk.length, 5);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('with naming disabled, identical copies still combine and missing files are retained', async (t) => {
  const { db, dir, add, item, selection } = fixture(t);
  const naming = await createPdfNaming(db, dir);
  await naming.set(false);
  for (const key of ['A', 'B']) add(key, { itemType: 'book', title: key });
  for (const [key, owner] of [['KEEP', 'A'], ['COPY', 'B'], ['MISSING', 'B']]) {
    if (key !== 'MISSING') writeFileSync(join(dir, 'files', key), 'identical');
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(
      key,
      owner,
      key + '.epub',
      'application/epub+zip',
      'files/' + key,
    );
  }
  await mergeItems(db, { items: selection('A', 'B') }, dir);
  cleanDeletedFiles(db, dir);
  await naming.flush();
  assert.equal(db.prepare("SELECT path FROM attachments WHERE id='KEEP'").get()?.path, 'files/Undated/KEEP.epub');
  assert.equal(item('MISSING').parentItem, 'A');
  assert.equal(item('COPY').deleted,1);
  const copyPath = db.prepare("SELECT path FROM attachments WHERE id='COPY'").get()!.path;
  assert.equal(readFileSync(join(dir,String(copyPath)),'utf8'),'identical');
  assert.equal(readFileSync(join(dir, 'files', 'Undated', 'KEEP.epub'), 'utf8'), 'identical');
});

test('an attachment modified during hashing cancels the merge before deleting any copy', async (t) => {
  const { db, dir, add, item, selection } = fixture(t);
  const contents = Buffer.alloc(512 * 1024, 65);
  for (const id of ['A', 'B']) {
    add(id, { itemType: 'book', title: id });
    writeFileSync(join(dir, 'files', id), contents);
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(
      id + 'pdf',
      id,
      'paper.pdf',
      'application/pdf',
      'files/' + id,
    );
  }
  const merging = mergeItems(db, { items: selection('A', 'B') }, dir);
  writeFileSync(join(dir, 'files', 'B'), Buffer.alloc(contents.length, 66));
  await assert.rejects(merging, { status: 409 });
  assert.equal(item('B').deleted, undefined);
  assert.equal(item('Bpdf').parentItem, 'B');
  assert.equal(db.prepare('SELECT count(*) n FROM attachments').get()?.n, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM web_pending_unlinks').get()?.n, 0);
});

test('moving a managed attachment protects it from merges of its former parent', async (t) => {
  const { db, dir, add, item, selection } = fixture(t);
  for (const id of ['A', 'B', 'C']) add(id, { itemType: 'book', title: id });
  for (const [id, parent] of [['P', 'A'], ['Q', 'B']]) {
    add(id, { itemType: 'attachment', parentItem: parent });
    writeFileSync(join(dir, 'files', id), 'same');
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(
      id,
      parent,
      id,
      'application/pdf',
      'files/' + id,
    );
  }
  const response = await webWrite(
    new Request('http://test/users/1/items/Q', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: item('Q').version, parentItem: 'C' }),
    }),
    db,
    dir,
  );
  assert.equal(response?.status, 204);
  assert.equal(db.prepare("SELECT item_id FROM attachments WHERE id='Q'").get()?.item_id, 'C');
  db.prepare("UPDATE attachments SET item_id='B' WHERE id='Q'").run(); // old installations
  await mergeItems(db, { items: selection('A', 'B') }, dir);
  assert.equal(item('Q').parentItem, 'C');
  assert.equal(db.prepare("SELECT item_id FROM attachments WHERE id='Q'").get()?.item_id, 'C');
  assert.equal(db.prepare('SELECT count(*) n FROM web_pending_unlinks').get()?.n, 0);
});

test('moving an embedded image materializes its legacy parent note', async t => {
  const { db, dir, add, item } = fixture(t);
  add('PARENT', { itemType: 'book', notes: [{ key: 'NOTE', note: 'Manuscript', tags: ['draft'] }] });
  add('IMAGE', { itemType: 'attachment', linkMode: 'embedded_image', parentItem: 'PARENT' });
  db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run('IMAGE', 'PARENT', 'image.png', 'image/png', 'files/image.png');
  const response = await webWrite(new Request('http://test/users/1/items/IMAGE', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: item('IMAGE').version, parentItem: 'NOTE' }),
  }), db, dir);
  assert.equal(response?.status, 204);
  assert.equal(db.prepare("SELECT item_id FROM attachments WHERE id='IMAGE'").get()?.item_id, 'NOTE');
  assert.equal(item('NOTE').parentItem, 'PARENT');
  assert.equal(item('NOTE').note, 'Manuscript');
  assert.deepEqual(item('NOTE').tags, [{ tag: 'draft' }]);
  assert.deepEqual(JSON.parse(String(db.prepare("SELECT data FROM items WHERE id='PARENT'").get()?.data)).notes, []);
});

test('mapped title choices also update the canonical title used for naming', async (t) => {
  const { db, dir, add, selection, item } = fixture(t);
  for (const [type, field] of [['case', 'caseName'], ['email', 'subject'], ['statute', 'nameOfAct']]) {
    const a = type + 'A', b = type + 'B';
    add(a, { itemType: type, title: 'Before', [field]: 'Before' });
    add(b, { itemType: type, title: 'After', [field]: 'After' });
    await mergeItems(db, { items: selection(a, b), fields: { [field]: b } }, dir);
    assert.equal(item(a)[field], 'After');
    assert.equal(
      JSON.parse(String(db.prepare('SELECT data FROM items WHERE id=?').get(a)?.data)).title,
      'After',
    );
    const cleared = await webWrite(new Request('http://test/users/1/items/' + a, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [field]: '', version: item(a).version }),
    }), db, dir);
    assert.equal(cleared?.status, 204);
    assert.equal(item(a)[field], '');
    assert.equal(JSON.parse(String(db.prepare('SELECT data FROM items WHERE id=?').get(a)?.data)).title, '');
  }
});

test('a nameless template creator is filled from the other source', async (t) => {
  const { db, dir, add, selection, item } = fixture(t);
  add('A', { itemType: 'book', creators: [{ creatorType: 'author', firstName: ' ', lastName: '' }] });
  add('B', { itemType: 'book', creators: [{ creatorType: 'author', name: 'A. Research Group' }] });
  await mergeItems(db, { items: selection('A', 'B') }, dir);
  assert.deepEqual(item('A').creators, [{ creatorType: 'author', name: 'A. Research Group' }]);
});

test('connector session edits its promoted note on the surviving record', async (t) => {
  const { db, dir, add, item, selection } = fixture(t);
  const send = (route: string, body: unknown) =>
    connector(
      new Request('http://example/connector/' + route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      db,
      dir,
    );
  assert.equal(
    (await send('saveItems', {
      sessionID: 'notes',
      items: [{ id: '1', itemType: 'book', title: 'Imported' }],
    })).status,
    201,
  );
  const source = String(db.prepare('SELECT id FROM items').get()!.id);
  const edit = (note: string) => send('updateSession', { sessionID: 'notes', target: 'L1', note });
  const original = 'zotero://select/library/items/' + source;
  db.prepare("UPDATE items SET data=json_set(data,'$.notes',json(?)) WHERE id=?")
    .run(JSON.stringify([{ key: 'OLDNOTE1', note: original }]), source);
  db.prepare("UPDATE connector_items SET added_note=?,added_note_key='OLDNOTE1' WHERE session_id='notes'").run(original);
  db.prepare("UPDATE connector_sessions SET note=? WHERE id='notes'").run(original);
  await send('saveItems', { sessionID: 'other', items: [{ id: '2', itemType: 'book', title: 'Other' }] });
  const other = String(db.prepare("SELECT item_id FROM connector_items WHERE session_id='other'").get()!.item_id);
  const editOther = (note: string) => send('updateSession', { sessionID: 'other', target: 'L1', note });
  await editOther(original);
  const otherNote = String(db.prepare("SELECT note_key FROM connector_promoted_notes WHERE session_id='other'").get()?.note_key);
  add('KEEP', { itemType: 'book', title: 'Keep' });
  await mergeItems(db, { items: selection('KEEP', source) }, dir);
  const key = String(db.prepare("SELECT note_key FROM connector_promoted_notes WHERE session_id='notes'").get()!.note_key);
  assert.equal(key, 'OLDNOTE1');
  assert.equal(item(key).note, 'zotero://select/library/items/KEEP');
  await send('updateSession', { sessionID: 'notes', target: 'L1', tags: ['research'], note: original });
  assert.equal(item(key).note, 'zotero://select/library/items/KEEP');
  assert.equal(item(otherNote).note, 'zotero://select/library/items/KEEP');
  await editOther('Edited unrelated note');
  assert.deepEqual(item(other).notes, undefined);
  assert.equal(item(otherNote).parentItem, other);
  assert.equal(item(otherNote).note, 'Edited unrelated note');
  await edit('Second');
  assert.equal(item(key).note, 'Second');
  assert.equal(item(key).parentItem, 'KEEP');
  assert.equal(item('KEEP').notes, undefined);
  await edit('');
  assert.equal(item(key).deleted, 1);
  await edit('Third');
  const next = String(db.prepare("SELECT note_key FROM connector_promoted_notes WHERE session_id='notes'").get()!.note_key);
  assert.equal(item(next).note, 'Third');
});

test('connector updates preserve tags and collections contributed by the other merged record', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  const send = (route: string, body: unknown) => connector(new Request('http://test/connector/' + route,
    { method: 'POST', body: JSON.stringify(body) }), db, dir);
  await send('saveItems', { sessionID: 'capture', items: [{ id: '1', itemType: 'book', title: 'Copy' }] });
  const copy = String(db.prepare('SELECT id FROM items').get()!.id);
  add('KEEP', { itemType: 'book', tags: ['shared'] });
  db.exec("INSERT INTO collections VALUES('old','Old',NULL),('new','New',NULL); INSERT INTO memberships VALUES('KEEP','old'),('KEEP','new')");
  const update = (target: string, tags: string[]) => send('updateSession', { sessionID: 'capture', target, tags });
  await update('Cold', ['shared', 'temporary']);
  await mergeItems(db, { items: selection('KEEP', copy) }, dir);
  await update('Cnew', []);
  await update('L1', []);
  assert.deepEqual(item('KEEP').tags, [{ tag: 'shared' }]);
  assert.deepEqual(new Set(item('KEEP').collections), new Set(['old', 'new']));
});

test('two Connector sessions retain shared contributions until both release them', async t => {
  const { db, dir, item, selection } = fixture(t);
  const send = (route: string, body: unknown) => connector(new Request('http://test/connector/' + route,
    { method: 'POST', body: JSON.stringify(body) }), db, dir);
  db.exec("INSERT INTO collections VALUES('x','X',NULL),('y','Y',NULL)");
  const update = (sessionID: string, target: string, tags: string[]) => send('updateSession', { sessionID, target, tags });
  for (const sessionID of ['first', 'second']) {
    await send('saveItems', { sessionID, items: [{ id: '1', itemType: 'book', title: sessionID }] });
    await update(sessionID, 'Cx', ['initial']);
  }
  const keys = db.prepare('SELECT item_id FROM connector_items ORDER BY rowid').all().map(row => String(row.item_id));
  await mergeItems(db, { items: selection(...keys) }, dir);
  for (const [target, tag] of [['Cx','initial'], ['Cy','later']]) {
    await update('first', target, [tag]);
    await update('second', target, [tag]);
    await update('first', 'L1', []);
    assert.deepEqual(item(keys[0]).tags, [{ tag }]);
    assert.deepEqual(item(keys[0]).collections, [target.slice(1)]);
    await update('second', 'L1', []);
    assert.deepEqual(item(keys[0]).tags, []);
    assert.deepEqual(item(keys[0]).collections, []);
  }
});

test('link repairs in oversized legacy notes allow equal or shorter content', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  for (const key of ['A', 'B', 'LONGER']) add(key, { itemType: 'book' });
  const prefix = 'x'.repeat(1048576) + ' zotero://select/library/items/';
  add('NOTE', { itemType: 'note', note: prefix + 'B' });
  await assert.rejects(mergeItems(db, { items: selection('LONGER', 'B') }, dir), { status: 413 });
  assert.equal(item('NOTE').note, prefix + 'B');
  await mergeItems(db, { items: selection('A', 'B') }, dir);
  assert.equal(item('NOTE').note, prefix + 'A');
  assert.equal(item('NOTE').dateAdded, '2025-01-01');
});

test('a near-limit note can repair a link without adding timestamps', async t => {
  const { db, dir, add, selection, item } = fixture(t);
  for (const key of ['A','B']) add(key, { itemType: 'book' });
  const note = { itemType: 'note', note: 'zotero://select/library/items/B ' };
  note.note += 'x'.repeat(1048575 - Buffer.byteLength(JSON.stringify(note)));
  add('NOTE', note);
  await mergeItems(db, { items: selection('A','B') }, dir);
  assert.ok(item('NOTE').note.startsWith('zotero://select/library/items/A '));
  assert.equal(db.prepare("SELECT length(CAST(data AS BLOB)) n FROM items WHERE id='NOTE'").get()?.n, 1048575);
});

test('reparenting keeps a valid large child editable and rolls back oversized growth', async t => {
  const { db, dir, add, selection, item } = fixture(t);
  for (const key of ['A','B','LONGER']) add(key, { itemType: 'book' });
  const note = { itemType: 'note', parentItem: 'A', note: '' };
  note.note = 'x'.repeat(1048575 - Buffer.byteLength(JSON.stringify(note)));
  add('CHILD', note);
  await assert.rejects(mergeItems(db, { items: selection('LONGER','A') }, dir), { status: 413 });
  assert.equal(item('CHILD').parentItem, 'A');
  await mergeItems(db, { items: selection('B','A') }, dir);
  assert.equal(item('CHILD').parentItem, 'B');
  assert.equal(db.prepare("SELECT length(CAST(data AS BLOB)) n FROM items WHERE id='CHILD'").get()?.n, 1048575);
});

test('link repair visits every affected note while streaming updates', async t => {
  const { db, dir, add, selection } = fixture(t);
  add('A', { itemType: 'book' });
  add('B', { itemType: 'book' });
  for (let i = 0; i < 150; i++) add('note' + i, { itemType: 'note', note: 'zotero://select/library/items/' + (i % 2 ? 'B' : 'C') });
  await mergeItems(db, { items: selection('A', 'B') }, dir);
  const count = db.prepare("SELECT count(*) n FROM items WHERE json_extract(data,'$.note')=?");
  assert.equal(count.get('zotero://select/library/items/A')?.n, 75);
  assert.equal(count.get('zotero://select/library/items/C')?.n, 75);
});

test('oversized combined attachment notes roll back without removing either file', async (t) => {
  const { db, dir, add, item, selection } = fixture(t);
  for (const k of ['A', 'B']) {
    add(k, { itemType: 'book', title: k });
    add(k + 'PDF', { itemType: 'attachment', parentItem: k, note: k.repeat(580000) });
    writeFileSync(join(dir, 'files', k), 'PDF');
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(
      k + 'PDF',
      k,
      k + '.pdf',
      'application/pdf',
      'files/' + k,
    );
  }
  await assert.rejects(mergeItems(db, { items: selection('A', 'B') }, dir), { status: 413 });
  assert.equal(item('B').deleted, undefined);
  assert.equal(item('BPDF').parentItem, 'B');
  assert.equal(db.prepare('SELECT count(*) n FROM web_pending_unlinks').get()?.n, 0);
});

const article = {
  itemType: 'journalArticle', title: 'Ocean circulation', DOI: '10.1234/Ocean',
  creators: [{ creatorType: 'author', firstName: 'A', lastName: 'Dupré' }], date: '2024-11-08',
};

test('strict preview is read-only and only reviewed article pairs can be applied once', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  add('B', { ...article, pages: '1–9', notes: [{ key: 'N', note: 'Field notes' }] });
  add('A', { ...article, title: ' Ocean   circulation ', DOI: ' https://dx.doi.org/10.1234/ocean ',
    creators: [{ lastName: 'Dupre\u0301', firstName: 'A', creatorType: 'author' }] });
  add('Z', { ...article, deleted: 1 });
  add('CHILD', { itemType: 'attachment', parentItem: 'A', DOI: article.DOI });
  const before = webVersion(db);
  const { eligible, skipped } = await previewDuplicates(db, dir);
  assert.equal(webVersion(db), before);
  assert.deepEqual(skipped, []);
  assert.deepEqual(eligible, [{ doi: '10.1234/ocean', title: 'Ocean circulation', reason: 'Shared identifier and compatible citation fields.', items: selection('A', 'B') }]);
  const items = eligible[0].items;
  await assert.rejects(mergeItems(db, { items: [...items].reverse() }, dir, 'strict'), { status: 409 });
  await assert.rejects(mergeItems(db, { items, fields: { title: 'B' } }, dir, 'strict'), { status: 400 });
  const result = await mergeItems(db, { items }, dir, 'strict');
  assert.equal(result.key, 'A');
  assert.equal(item('A').pages, '1–9');
  assert.equal(item('B').deleted, 1);
  assert.equal(item('N').parentItem, 'A');
  await assert.rejects(mergeItems(db, { items }, dir, 'strict'), { status: 409 });
  assert.deepEqual(await previewDuplicates(db, dir), { eligible: [], skipped: [] });
});

test('strict preview explains ambiguous groups, incomplete identities and citation conflicts', async t => {
  const { db, dir, add, selection } = fixture(t);
  const author = article.creators[0];
  const cases: [string, Record<string, unknown>, Record<string, unknown>, RegExp][] = [
    ['type', {}, { itemType: 'book' }, /same item type/],
    ['title', {}, { title: 'Ocean circulations' }, /Titles/],
    ['missing', { title: '' }, { title: '' }, /Titles/],
    ['role', {}, { creators: [{ ...author, creatorType: 'editor' }] }, /Creators/],
    ['empty', { creators: [{ lastName: 'A' }] }, { creators: [{ lastName: 'A' }] }, /Creators/],
    ['order', { creators: [author, { ...author, lastName: 'B' }] }, { creators: [{ ...author, lastName: 'B' }, author] }, /Creators/],
    ['range', { date: '2023–24' }, { date: '2023–25' }, /years/],
    ['date', {}, { date: '2024' }, /date/],
    ['pages', { pages: '8' }, { pages: '9' }, /pages/],
    ['access', {}, { accessDate: 'CURRENT_TIMESTAMP' }, /access date/],
    ['legacy', {}, { legacyTitle: 'Original' }, /legacyTitle/],
  ];
  for (const [id, a, b] of cases) {
    add(id + 'A', { ...article, DOI: '10.1234/' + id, ...a });
    add(id + 'B', { ...article, DOI: 'doi: 10.1234/' + id, ...b });
  }
  for (const id of ['A','B','C']) add(id, { ...article, itemType: id === 'C' ? 'book' : 'journalArticle' });
  for (const id of ['X','Y']) add(id, { ...article, DOI: 'invalid' });
  const { eligible, skipped } = await previewDuplicates(db, dir);
  assert.deepEqual(eligible, []);
  assert.equal(skipped.length, cases.length + 1);
  for (const [id, , , reason] of cases) {
    assert.match(skipped.find(group => group.doi === '10.1234/' + id)!.reason, reason);
    await assert.rejects(mergeItems(db, { items: selection(id + 'A', id + 'B') }, dir, 'strict'), RequestError);
  }
  assert.match(skipped.find(group => group.keys.length === 3)!.reason, /two records/);
  await assert.rejects(mergeItems(db, { items: selection('X', 'Y') }, dir, 'strict'), { status: 409 });
});

test('strict apply rejects stale metadata and a third DOI owner created while comparing files', async t => {
  const { db, dir, add, item } = fixture(t);
  add('A', article);
  add('B', article);
  for (const key of ['A','B']) {
    writeFileSync(join(dir, 'files', key), '%PDF same');
    db.prepare("INSERT INTO attachments VALUES(?,?,'Full text','application/pdf',?)").run(key + 'F', key, 'files/' + key);
  }
  const { eligible } = await previewDuplicates(db, dir);
  const applying = mergeItems(db, { items: eligible[0].items }, dir, 'strict');
  add('C', { ...article, itemType: 'book' });
  await assert.rejects(applying, { status: 409 });
  assert.ok(!item('B').deleted);
  db.exec("DELETE FROM items WHERE id='C'");
  const revised = (await previewDuplicates(db, dir)).eligible[0];
  db.exec("UPDATE items SET data=json_set(data,'$.pages','15') WHERE id='B'");
  await assert.rejects(mergeItems(db, { items: revised.items }, dir, 'strict'), { status: 409 });
  assert.deepEqual(readFileSync(join(dir, 'files', 'B'), 'utf8'), '%PDF same');
});

test('identical files with conflicting metadata stay intact, including concurrent attachment edits', async t => {
  const { db, dir, add, selection, item } = fixture(t);
  for (const key of ['A','B']) {
    add(key, article);
    writeFileSync(join(dir, 'files', key), '%PDF same');
    db.prepare("INSERT INTO attachments VALUES(?,?,'Article.pdf','application/pdf',?)").run(key + 'F', key, 'files/' + key);
    db.prepare('INSERT INTO web_file_data VALUES(?,?)').run(key + 'F', JSON.stringify({ rights: 'CC0' }));
  }
  const { eligible } = await previewDuplicates(db, dir);
  const merging = mergeItems(db, { items: eligible[0].items }, dir, 'strict');
  db.exec("UPDATE web_file_data SET data=json_set(data,'$.rights','CC BY') WHERE key='BF'");
  await merging;
  assert.equal(item('B').deleted, 1);
  assert.equal(item('AF').rights, 'CC0');
  assert.equal(item('BF').rights, 'CC BY');
  for (const key of ['AF','BF']) assert.equal(item(key).parentItem, 'A');
  for (const key of ['A','B']) assert.equal(readFileSync(join(dir, 'files', key), 'utf8'), '%PDF same');
});

for (const preserveAttachmentMetadata of [undefined, true]) {
  test('manual merge from ' + (preserveAttachmentMetadata ? 'Duplicates' : 'the library') +
      ' keeps distinct licenses, sources and titles on identical files', async t => {
    const { db, dir, add, selection, item } = fixture(t);
    for (const key of ['A', 'B']) {
      add(key, article);
      for (const [field, value] of Object.entries({
        rights: key === 'A' ? 'CC0' : 'CC BY',
        url: 'https://example.org/' + key,
        title: 'Edition ' + key,
      })) {
        const id = key + field;
        writeFileSync(join(dir, 'files', id), '%PDF-' + field);
        db.prepare("INSERT INTO attachments VALUES(?,?,'same.pdf','application/pdf',?)").run(id,key,'files/' + id);
        db.prepare('INSERT INTO web_file_data VALUES(?,?)').run(id, JSON.stringify({[field]:value}));
      }
    }
    await mergeItems(db, { items:selection('A','B'), ...(preserveAttachmentMetadata && {preserveAttachmentMetadata}) },dir);
    cleanDeletedFiles(db,dir);
    for (const key of ['A','B']) {
      assert.equal(item(key + 'rights').rights, key === 'A' ? 'CC0' : 'CC BY');
      assert.equal(item(key + 'url').url, 'https://example.org/' + key);
      assert.equal(item(key + 'title').title, 'Edition ' + key);
      for (const field of ['rights','url','title']) {
        assert.equal(item(key + field).parentItem, 'A');
        assert.equal(readFileSync(join(dir, 'files', key + field), 'utf8'), '%PDF-' + field);
      }
    }
  });
}

test('different attachment bytes preserve both files despite different rights metadata', async t => {
  const { db, dir, add } = fixture(t);
  for (const key of ['A','B']) {
    add(key, article);
    writeFileSync(join(dir, 'files', key), '%PDF' + key);
    db.prepare("INSERT INTO attachments VALUES(?,?,'paper.pdf','application/pdf',?)").run(key + 'F', key, 'files/' + key);
    db.prepare('INSERT INTO web_file_data VALUES(?,?)').run(key + 'F', JSON.stringify({ rights: key }));
  }
  const { eligible } = await previewDuplicates(db, dir);
  await mergeItems(db, { items: eligible[0].items }, dir, 'strict');
  assert.equal(db.prepare("SELECT count(*) AS n FROM attachments WHERE item_id='A'").get()!.n, 2);
});

test('strict identity uses the item type, item-level DOI, or a single valid ISBN on whole books', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  const book = { ...article, DOI: '', itemType: 'book', edition: 'Second' };
  add('BA', { ...book, ISBN: '0-306-40615-2' });
  add('BB', { ...book, ISBN: '9780306406157' });
  for (const k of ['CA','CB']) add(k, { ...book, itemType: 'bookSection', ISBN: '9780306406157' });
  for (const k of ['IA','IB']) add(k, { ...book, ISBN: '9780306406158' });
  for (const k of ['PA','PB']) add(k, { ...article, itemType: 'preprint', DOI: '10.1234/preprint' });
  for (const k of ['SA','SB']) add(k, { itemType: 'statute', nameOfAct: 'An Act', dateEnacted: '2021',
    DOI: '10.1234/act', creators: [{ creatorType: 'author', name: 'Assembly' }] });
  const pairs = (await previewDuplicates(db, dir)).eligible;
  assert.deepEqual(pairs.map(p => p.items[0].key).sort(), ['BA','PA','SA']);
  for (const pair of pairs) await mergeItems(db, { items: pair.items }, dir, 'strict');
  assert.equal(item('BB').deleted, 1);
  await assert.rejects(mergeItems(db, { items: selection('CA','CB') }, dir, 'strict'), { status: 409 });
});

test('two books cannot merge across conflicting editions, identifiers or overlapping identifier groups', async t => {
  const { db, dir, add, selection } = fixture(t);
  const book = { ...article, itemType: 'book', DOI: '10.1234/book', ISBN: '9780306406157', edition: '1' };
  add('A', book); add('B', { ...book, edition: '2' });
  await assert.rejects(mergeItems(db, { items: selection('A','B') }, dir, 'strict'), /edition/);
  db.exec("UPDATE items SET data=json_set(data,'$.edition','1','$.DOI','10.1234/other') WHERE id='B'");
  await assert.rejects(mergeItems(db, { items: selection('A','B') }, dir, 'strict'), /DOI/);
  add('C', { ...book, DOI: '10.1234/other', ISBN: '' });
  assert.equal((await previewDuplicates(db, dir)).eligible.length, 0);
  await assert.rejects(mergeItems(db, { items: selection('A','B') }, dir, 'strict'), { status: 409 });
});

test('the Duplicates source exposes near matches through normal search, sorting and pagination', async t => {
  const { db, dir, add } = fixture(t);
  add('A', { ...article, DOI: '', title: 'RÍVER: flooding', date: '2023' });
  add('B', { ...article, title: 'River flooding', date: '2024' });
  add('C', { ...article, title: 'River flooding', DOI: '10.1234/else', date: '2027' });
  add('D', { ...article, title: 'A different article', DOI: '' });
  const url = 'http://test/users/1/items/top?searchKey=nas-duplicates&sort=date&direction=asc';
  const response = await webRead(new Request(url + '&q=flooding&limit=1&start=1'), db, dir);
  assert.equal(response!.headers.get('Total-Results'), '2');
  assert.equal((await response!.json())[0].key, 'B');
  assert.equal(await (await webRead(new Request(url + '&format=keys'), db, dir))!.text(), 'A\nB');
  assert.equal((await previewDuplicates(db, dir)).eligible.length, 0);
  db.exec("UPDATE items SET data=json_set(data,'$.deleted',1) WHERE id='A'");
  assert.equal((await webRead(new Request(url), db, dir))!.headers.get('Total-Results'), '0');
});

test('duplicate review finds sparse Desktop citations without making them automatic merge candidates', async t => {
  const { db, dir, add } = fixture(t);
  const examples = [
    { itemType: 'journalArticle', title: 'A Menaingful Floor for "Meaningful Human Control"', creators: [{ creatorType: 'author', lastName: 'Crootof' }] },
    { itemType: 'document', title: 'Additional Protocol I to the Geneva Convention of 1949' },
    { itemType: 'webpage', title: 'A strengthened EU Civil Protection Mechanism', date: '27 April 2021', url: 'https://ec.europa.eu/press' },
    { itemType: 'webpage', title: 'Autonomous vehicles: United Kingdom | Global law firm | Norton Rose Fulbright', url: 'https://example.org/vehicles?id=1' },
  ];
  for (const [index, data] of examples.entries()) {
    add('L'+index, data);
    add('R'+index, { ...data, creators: data.creators || [], ...(index === 3 && { itemType: 'report' }) });
  }
  add('OTHERURL', { ...examples[3], url: 'https://example.org/vehicles?id=2' });
  add('OTHERDATE', { ...examples[1], date: '2020' });
  add('OTHERBOOK', { ...examples[1], publicationTitle: 'Other collection' });
  const url = 'http://test/users/1/items/top?searchKey=nas-duplicates';
  const list = (await (await webRead(new Request(url), db, dir))!.json()).map(r => r.key);
  assert.equal(list.length, 8);
  for (const i of examples.keys()) {
    const group = await (await webRead(new Request(url+'&format=nas-duplicate-set&anchor=L'+i), db, dir))!.json();
    assert.deepEqual(group.keys.sort(), ['L'+i,'R'+i]);
  }
  assert.deepEqual((await previewDuplicates(db, dir)).eligible, []);
});

test('review recognizes citation variants without joining incompatible works', async () => {
  const { duplicateMatches } = await import('./duplicate-matching.ts');
  const records = new Map();
  const add = (key: string, itemType: string, title: string, fields: Record<string, unknown> = {}) =>
    records.set(key, { data: { itemType, title, ...fields } });
  const author = (firstName: string, lastName: string) => [{ creatorType: 'author', firstName, lastName }];
  add('a','report','Patent law reform', { creators: author('Javier','Miranzo Díaz'), date: '2017' });
  add('b','journalArticle','Patent law reform', { creators: author('Javier Miranzo','Díaz') });
  add('c','report','Patent law reform', { creators: author('Javier','Miranzo Díaz'), date: '2001' });
  add('d','webpage','(PDF) Scheduling construction crews across multiple sites', { url:'https://example.org/paper' });
  add('e','conferencePaper','Scheduling construction crews across multiple sites');
  add('f','webpage','ScienceDirect', { url:'https://www.sciencedirect.com/science/article/pii/B9780128144213000221' });
  add('g','bookSection','Chapter 22', { url:'https://www.sciencedirect.com/science/article/abs/pii/B9780128144213000221' });
  add('h','webpage','Archive', { url:'https://other.org/science/article/pii/B9780128144213000221' });
  const paper = { date:'2013',publicationTitle:'Baltic Region',creators:author('Adrian','Bucałowski') };
  add('i','journalArticle','Civil protection in the EU and the safety of the Baltic Sea region',paper);
  add('j','journalArticle','Civil protection in the EU and the safety of the Baltic region',
    {...paper, creators:author('Bucałowski','Adrian')});
  add('k','journalArticle','Civil protection in the EU and the safety of the Baltic II region',paper);
  assert.deepEqual([...duplicateMatches(records,'a')].sort(), ['a','b']);
  assert.deepEqual([...duplicateMatches(records,'e')].sort(), ['d','e']);
  assert.deepEqual([...duplicateMatches(records,'g')].sort(), ['f','g']);
  assert.deepEqual([...duplicateMatches(records,'j')].sort(), ['i','j']);
});

test('duplicate review selects direct matches beyond a page and advances within the sorted view', async t => {
  const { db, dir, add } = fixture(t);
  const set = (query: string) => webRead(new Request('http://test/users/1/items/top?searchKey=nas-duplicates' +
    '&format=nas-duplicate-set&sort=title&direction=asc&' + query), db, dir).then(r => r!.json());
  add('A', { ...article, DOI: '10.1234/first', title: 'Alpha' });
  add('B', { ...article, DOI: '10.1234/second', title: 'Beta' });
  add('C', { ...article, DOI: '10.1234/second', title: 'Charlie' });
  add('D', { ...article, DOI: '10.1234/first', title: 'Delta' });
  add('E', { ...article, DOI: '10.1234/third', title: 'Delta' });
  add('F', { ...article, DOI: '', title: 'Delta' });
  const first = await set('anchor=A&limit=1');
  assert.deepEqual(new Set(first.keys), new Set(['A', 'D']));
  assert.deepEqual(first.next, { anchor: 'B', position: 0 });
  assert.deepEqual(new Set((await set('anchor=D')).keys), new Set(['A','D','F']));
  assert.deepEqual(new Set((await set('anchor=A&q=Alpha')).keys), new Set(['A','D']));
  assert.equal(await set('anchor=missing'), null);
  const second = await set('anchor=B&position=0');
  assert.deepEqual(new Set(second.keys), new Set(['B', 'C']));
  assert.equal((await set('anchor=missing&position=999')).anchor, 'A');
});

test('an automatic record merge trashes verified duplicate files with independent cleanup off', async t => {
  const {db,dir,add,item,selection}=fixture(t);
  db.exec("INSERT INTO web_settings VALUES('nasAutomaticallyMergeDuplicates','true',1),('nasTrashDuplicateFiles','false',1)");
  for (const key of ['A','B']) {
    add(key,article);
    writeFileSync(join(dir,'files',key),'same');
    db.prepare("INSERT INTO attachments VALUES(?,?,'same.pdf','application/pdf',?)").run(key+'F',key,'files/'+key);
  }
  add('MARK',{itemType:'annotation',parentItem:'BF',annotationText:'Keep'});
  await mergeItems(db,{items:selection('A','B')},dir,'automatic');
  assert.equal(item('BF').deleted,1);
  assert.equal(item('BF').parentItem,'A');
  assert.equal(item('MARK').parentItem,'AF');
  assert.equal(readFileSync(join(dir,'files','B'),'utf8'),'same');
  assert.equal(db.prepare('SELECT count(*) n FROM web_pending_unlinks').get()!.n,0);
});

test('automatic merging can be switched off while identical files are being checked', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  db.exec("INSERT INTO web_settings VALUES('nasAutomaticallyMergeDuplicates','true',1)");
  for (const k of ['A','B']) {
    add(k, article);
    writeFileSync(join(dir,'files',k), 'same');
    db.prepare("INSERT INTO attachments VALUES(?,?,'same','application/pdf',?)").run(k+'F',k,'files/'+k);
  }
  const job = mergeItems(db, { items: selection('A','B') }, dir, 'automatic');
  db.exec("UPDATE web_settings SET data='false' WHERE key='nasAutomaticallyMergeDuplicates'");
  await assert.rejects(job, /off/);
  assert.ok(!item('B').deleted);
  db.exec("INSERT INTO web_file_data VALUES('AF','{\"rights\":\"CC0\"}'),('BF','{\"rights\":\"CC BY\"}')");
  await mergeItems(db, { items: selection('A','B'), preserveAttachmentMetadata: true }, dir);
  assert.equal(db.prepare("SELECT count(*) n FROM attachments WHERE item_id='A'").get()!.n, 2);
});

test('automatic worker handles stored preferences on startup and later saves without an open browser', async t => {
  const { db, dir, add, item } = fixture(t);
  const { automaticMerges } = await import('./automatic-merge.ts');
  const { setTimeout: delay } = await import('node:timers/promises');
  const worker = automaticMerges(db, dir, async () => {}, 10);
  async function waitForMerge(key: string) {
    const deadline = Date.now() + 3000;
    while (!item(key).deleted && Date.now() < deadline) await delay(10);
    assert.equal(item(key).deleted, 1);
  }
  try {
    add('A', article); add('B', article);
    await delay(60);
    assert.ok(!item('B').deleted);
    db.exec("INSERT INTO web_settings VALUES('nasAutomaticallyMergeDuplicates','true',1)");
    await waitForMerge('B');
    add('W', { ...article, DOI: '10.1234/news', itemType: 'newspaperArticle' });
    add('X', { ...article, DOI: '10.1234/news', itemType: 'newspaperArticle' });
    await waitForMerge('X');
    db.exec("UPDATE web_settings SET data='false' WHERE key='nasAutomaticallyMergeDuplicates'");
    add('Y', { ...article, DOI: '10.1234/later' });
    add('Z', { ...article, DOI: '10.1234/later' });
    await delay(60);
    assert.ok(!item('Z').deleted);
  } finally { await worker.close(); }
});

test('strict merges keep legacy mapped titles and recognize unambiguous native Desktop dates', async t => {
  const { db, dir, add, item } = fixture(t);
  const data = { ...article, itemType:'case',title:'Smith v. Lee',caseName:'',dateDecided:'2024-01-00 January 2024' };
  add('A',data);add('B',data);
  const scan=()=>previewDuplicates(db,dir);
  for (const date of ['2023-01-00 January 2024','2024-00-00 2024–25','0000-00-00 n.d.']) {
    db.prepare("UPDATE items SET data=json_set(data,'$.dateDecided',?)").run(date);
    assert.equal((await scan()).eligible.length,0);
  }
  for (const date of ['2024-03-15 15 mars 2024','2024-03-15 3/15/24','2024-01-00 January 2024']) {
    db.prepare("UPDATE items SET data=json_set(data,'$.dateDecided',?)").run(date);
    assert.equal((await scan()).eligible.length,1);
  }
  const {eligible}=await scan();
  await mergeItems(db,{items:eligible[0].items},dir,'strict');
  assert.equal(item('A').caseName,data.title);
  assert.equal(JSON.parse(String(db.prepare("SELECT data FROM items WHERE id='A'").get()!.data)).title,data.title);
  assert.equal(item('A').dateDecided,data.dateDecided);
});

test('identifier lookups track external writes, deletes and rolled-back edits', async t => {
  const { db, dir, add, selection } = fixture(t);
  const { refreshIdentifiers, uniqueIdentifierPair } = await import('./duplicate-identifiers.ts');
  add('A', article);add('B', article);
  const external=openLibrary(dir);
  try {
    refreshIdentifiers(db);
    assert.ok(uniqueIdentifierPair(db,['A','B']));
    external.prepare("INSERT INTO items(id,data,updated) VALUES('C',?,'2025')").run(JSON.stringify(article));
    await assert.rejects(mergeItems(db,{items:selection('A','B')},dir,'strict'),{status:409});
    external.exec("DELETE FROM items WHERE id='C'");
    refreshIdentifiers(db);
    assert.ok(uniqueIdentifierPair(db,['A','B']));
    db.exec("BEGIN IMMEDIATE; UPDATE items SET data=json_set(data,'$.DOI','10.1234/else') WHERE id='B'");
    refreshIdentifiers(db);
    assert.ok(!uniqueIdentifierPair(db,['A','B']));
    db.exec('ROLLBACK');
    refreshIdentifiers(db);
    assert.ok(uniqueIdentifierPair(db,['A','B']));
  } finally { external.close(); }
});

test('large title buckets and mixed book identifiers preserve wildcard compatibility', async () => {
  const { nearDuplicateKeys } = await import('./duplicate-matching.ts');
  const records = new Map();
  for (let i = 0; i < 12000; i++) records.set(String(i), { data:article });
  const book = { ...article, itemType:'book', title:'Book', DOI:'', ISBN:'' };
  records.set('bookA', {data:{...book, DOI:'10.1234/a',edition:'1'}});
  records.set('bookB', {data:{...book, ISBN:'9780306406157',volume:'3'}});
  records.set('bookC', {data:{...book, DOI:'10.1234/c',ISBN:'9783161484100',edition:'2',volume:'4'}});
  const result=nearDuplicateKeys(records);
  assert.equal(result.size,12002);
  assert.ok(result.has('bookA') && result.has('bookB') && !result.has('bookC'));
});

test('late child creation and moves to a retired source fail without discarding existing edits', async t => {
  const { db, dir, add, selection, item } = fixture(t);
  const { saveItem } = await import('./library.ts');
  add('AAAA0001',article); add('BBBB0001',article);
  add('NOTE0001',{ itemType:'note',parentItem:'BBBB0001',note:'earlier' });
  await mergeItems(db, { items:selection('AAAA0001','BBBB0001') },dir,'strict');
  for (const itemType of ['note','attachment']) {
    const child = { key:'LATE0001',itemType,parentItem:'BBBB0001',title:'late',note:'text' };
    const req = new Request('http://local/users/1/items',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify([child])});
    const result = await (await webWrite(req,db,dir))!.json();
    assert.equal(result.failed['0'].code,409);
    assert.throws(() => saveItem(db,{data:child}), {status:409});
  }
  const moved = new Request('http://local/users/1/items/NOTE0001', {method:'PATCH',
    headers:{'Content-Type':'application/json','If-Unmodified-Since-Version':String(item('NOTE0001').version)},
    body:JSON.stringify({parentItem:'BBBB0001'})});
  assert.equal((await webWrite(moved,db,dir))!.status,409);
  assert.equal(item('NOTE0001').parentItem,'AAAA0001');
  assert.equal(db.prepare("SELECT count(*) n FROM items WHERE data->>'$.parentItem'='BBBB0001'").get()!.n,0);
});

test('a mounted transfer blocks an automatic commit and releases it without a library clock change', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  const { DatabaseSync } = await import('node:sqlite');
  const { automaticMerges } = await import('./automatic-merge.ts');
  const { setTimeout: delay } = await import('node:timers/promises');
  add('A', article); add('B', article);
  db.exec("INSERT INTO web_settings VALUES('nasAutomaticallyMergeDuplicates','true',1)");
  const snapshot = webVersion(db);
  const barrier = new DatabaseSync(join(dir, '.mounted-import-test.sqlite'));
  const job = mergeItems(db, { items: selection('A','B') }, dir, 'automatic');
  barrier.exec('BEGIN EXCLUSIVE');
  await assert.rejects(job, /import is transferring/);
  const worker = automaticMerges(db, dir, async () => {}, 10);
  try {
    await delay(80);
    assert.equal(webVersion(db), snapshot);
    barrier.exec('ROLLBACK');
    const deadline = Date.now() + 3000;
    while (!item('B').deleted && Date.now() < deadline) await delay(10);
    assert.equal(item('B').deleted, 1);
  } finally { barrier.close(); await worker.close(); }
});

test('a pending or ready replacement protects both members of an identical-file group', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  for (const k of ['A','B']) {
    add(k, article);
    writeFileSync(join(dir,'files',k), 'same bytes');
    db.prepare("INSERT INTO attachments VALUES(?,?,'same.pdf','application/pdf',?)").run(k+'F',k,'files/'+k);
  }
  db.exec("CREATE TABLE web_uploads(item TEXT,phase TEXT,expires INTEGER); INSERT INTO web_settings VALUES('nasAutomaticallyMergeDuplicates','true',1)");
  for (const [key, phase] of [['AF','pending'],['BF','ready']]) {
    const job = mergeItems(db,{ items:selection('A','B') },dir,'automatic');
    db.prepare('INSERT INTO web_uploads VALUES(?,?,unixepoch()+3600)').run(key,phase);
    await assert.rejects(job, /replacement is still in progress/);
    assert.equal(db.prepare('SELECT count(*) n FROM attachments').get()!.n, 2);
    assert.equal((await previewDuplicates(db, dir)).eligible.length, 0);
    db.exec('DELETE FROM web_uploads');
  }
  db.exec("INSERT INTO web_uploads VALUES('AF','pending',unixepoch()-1),('BF','committed',unixepoch()+3600)");
  await mergeItems(db,{ items:selection('A','B') },dir,'automatic');
  assert.equal(item('B').deleted, 1);
});

test('automatic file comparisons reuse digests, recheck stamps and still read current metadata', async t => {
  const { db, dir, add, selection } = fixture(t);
  const { compareMergeFiles } = await import('./merge-files.ts');
  const digests = { previous: new Map(), current: new Map() };
  for (const k of ['A','B']) {
    add(k,article);
    writeFileSync(join(dir,'files',k),'PDF1');
    db.prepare("INSERT INTO attachments VALUES(?,?,'same.pdf','application/pdf',?)").run(k+'F',k,'files/'+k);
  }
  const renamed = realpathSync(join(dir,'files','B'));
  const { open } = await import('node:fs/promises');
  const handle = await open(renamed);
  const reads = t.mock.method(Object.getPrototypeOf(handle), 'read');
  await handle.close();
  const first = await compareMergeFiles(db,dir,['A','B'],undefined,digests);
  assert.equal(first.duplicates.length,1);
  const original = digests.current.get(renamed)!;
  digests.previous = digests.current;
  digests.current = new Map();
  const initialReads = reads.mock.callCount();
  assert.ok(initialReads > 0);
  db.exec("INSERT INTO web_file_data VALUES('AF','{\"rights\":\"CC0\"}'),('BF','{\"rights\":\"CC BY\"}')");
  await mergeItems(db,{ items:selection('A','B') },dir,'strict',digests);
  assert.equal(db.prepare("SELECT count(*) n FROM attachments WHERE item_id='A'").get()!.n,2);
  assert.equal(digests.current.get(renamed)!.hash,original.hash);
  assert.equal(reads.mock.callCount(), initialReads);
  writeFileSync(renamed,'PDF2');
  assert.throws(()=>first.verify(), /changed/);
  assert.equal((await compareMergeFiles(db,dir,['A','B'],undefined,digests)).duplicates.length,0);
  assert.notEqual(digests.current.get(renamed)!.hash,original.hash);
});

test('transient file comparison failures retry when the filesystem recovers without a database write', async t => {
  const { db, dir, add, item } = fixture(t);
  const { automaticMerges } = await import('./automatic-merge.ts');
  const { setTimeout: delay } = await import('node:timers/promises');
  for (const k of ['A','B']) {
    add(k,article);
    db.prepare("INSERT INTO attachments VALUES(?,?,'p','application/pdf',?)").run(k+'F',k,'files/'+k);
  }
  const a=join(dir,'files','A'), b=join(dir,'files','B');
  writeFileSync(a,'same'); symlinkSync(a,b);
  db.exec("INSERT INTO web_settings VALUES('nasAutomaticallyMergeDuplicates','true',1)");
  const revision = webVersion(db);
  const worker = automaticMerges(db,dir,async()=>{},10);
  try {
    await delay(100);
    assert.equal(webVersion(db),revision);
    assert.ok(!item('B').deleted);
    unlinkSync(b); writeFileSync(b,'same');
    const deadline=Date.now()+3000;
    while (!item('B').deleted && Date.now()<deadline) await delay(10);
    assert.equal(item('B').deleted,1);
  } finally { await worker.close(); }
});

test('automatic selection keeps the oldest record and skips intentionally distinct sync versions', async t => {
  const { db, dir, add } = fixture(t);
  add('A', { ...article, dateAdded: '2024-04-01T00:00:00Z' });
  add('Z', { ...article, dateAdded: '2019-05-01T00:00:00Z' });
  const first = await previewDuplicates(db, dir);
  assert.deepEqual(first.eligible[0].items.map(i => i.key), ['Z', 'A']);
  db.prepare('INSERT INTO zotero_sync_preserved_items VALUES(?)').run('Z');
  assert.equal((await previewDuplicates(db, dir)).eligible.length, 0);
  await assert.rejects(mergeItems(db, { items: first.eligible[0].items }, dir, 'strict'), /distinct sync versions/);
});

test('group merge rewrites only same-group relations and note links', async t => {
  const { db, dir, add, selection, item } = fixture(t);
  db.exec("CREATE TABLE zotpub_library_scope(groupID INTEGER PRIMARY KEY,name TEXT); INSERT INTO zotpub_library_scope VALUES(42,'Group')");
  bindGroup(db,42,'Group');
  const group = 'http://zotero.org/groups/42/items/';
  const personal = 'http://zotero.org/users/1/items/DONOR';
  add('KEEP', { itemType: 'book', title: 'Group source' });
  add('DONOR', { itemType: 'book', title: 'Alternate' });
  add('NOTE', { itemType: 'note', parentItem: 'DONOR', note: group+'DONOR '+personal+' zotero://select/groups/42/items/DONOR' });
  await mergeItems(db, { items: selection('KEEP','DONOR') }, dir);
  assert.equal(item('KEEP').relations['dc:replaces'], group+'DONOR');
  assert.equal(item('NOTE').note, group+'KEEP '+personal+' zotero://select/groups/42/items/KEEP');
  assert.equal(webEntity(db,'items','KEEP')!.library.type,'group');
  assert.match(webEntity(db,'items','KEEP')!.links.self.href,/groups\/42\/items\/KEEP$/);
});

test('same-library relationships keep version copies distinct on a client without local conflict receipts', async t => {
  const {db,dir,add,selection} = fixture(t);
  const relation = (key: string) => ({ 'dc:relation': 'http://zotero.org/users/1/items/' + key });
  add('ONE', article);
  add('TWO', { ...article, relations: relation('ONE') });
  assert.equal((await previewDuplicates(db,dir)).eligible.length,0);
  for (const [key,parent] of [['FILE1','ONE'],['FILE2','TWO']]) {
    add(key, {itemType:'attachment',linkMode:'imported_file',contentType:'application/pdf',parentItem:parent,
      ...(key === 'FILE2' && {relations:relation('FILE1')})});
    writeFileSync(join(dir,'files',key),'identical contents');
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(key,parent,'paper.pdf','application/pdf','files/'+key);
  }
  await mergeItems(db,{items:selection('ONE','TWO')},dir);
  assert.deepEqual(db.prepare('SELECT id FROM attachments ORDER BY id').all().map(r=>r.id),['FILE1','FILE2']);
});

test('six Oxford chapter captures leave three independent chapters and their own files', async t => {
  const { db, dir, add, item } = fixture(t);
  const titles = ['18. Novelty', '19. Inventive step', '20. Internal requirements for patentability'];
  for (const [i, title] of titles.entries()) {
    const n = 18 + i;
    for (const suffix of ['A', 'B']) {
      const key = 'CH' + n + suffix;
      add(key, { ...article, itemType: 'book', DOI: '', ISBN: '9780191822735', title,
        url: 'https://example.test/text/chapter-' + n, extra: 'Publication Title: Intellectual Property Law' });
      add(key + 'F', { itemType: 'attachment', title: 'Snapshot', parentItem: key, linkMode: 'imported_file' });
      writeFileSync(join(dir, 'files', key), title);
      db.prepare("INSERT INTO attachments VALUES(?,?,'source.html','text/html',?)").run(key + 'F', key, 'files/' + key);
    }
  }
  const listing = () => webRead(new Request('http://test/users/1/items/top?searchKey=nas-duplicates&format=keys'), db, dir);
  assert.equal((await listing())!.headers.get('Total-Results'), '6');
  const preview = await previewDuplicates(db, dir);
  assert.equal(preview.eligible.length, 3);
  for (const pair of preview.eligible) {
    assert.equal(pair.items[0].key.slice(0, 4), pair.items[1].key.slice(0, 4));
    await mergeItems(db, { items: pair.items }, dir, 'strict');
  }
  assert.equal((await listing())!.headers.get('Total-Results'), '0');
  assert.equal((await previewDuplicates(db, dir)).eligible.length, 0);
  for (const [i, title] of titles.entries()) {
    const key = 'CH' + (18+i);
    assert.equal(item(key+'A').title, title);
    assert.equal(item(key+'B').deleted, 1);
    assert.equal(item(key+'AF').parentItem, key+'A');
    assert.equal(item(key+'AF').title, 'Snapshot');
    assert.equal(readFileSync(join(dir, 'files', key+'A'), 'utf8'), title);
  }
});

test('automatic worker merges exact captures and retains distinct DOI representations for review', async t => {
  const { db, dir, add, item } = fixture(t);
  const { automaticMerges } = await import('./automatic-merge.ts');
  const { setTimeout: delay } = await import('node:timers/promises');
  const data = { ...article, date: '1998/ed', url: 'https://example.test/journal/1' };
  for (const suffix of ['A','B']) {
    add('journal'+suffix, { ...data, creators: [] });
    add('reader'+suffix, { ...data, itemType: 'webpage', title: 'Ocean | Reader', url: 'https://example.test/reader/1', creators: [] });
    for (const [format, mime, bytes] of [['PDF', 'application/pdf', 'PDF '+suffix], ['HTML', 'text/html', 'Snapshot']]) {
      const child = 'reader'+format+suffix;
      add(child, { itemType:'attachment', title:format, parentItem:'reader'+suffix, linkMode:'imported_file' });
      writeFileSync(join(dir, 'files', child), bytes);
      db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(child, 'reader'+suffix, format, mime, 'files/'+child);
    }
    add('ihl'+suffix, { ...data, itemType: 'book', DOI: '10.1234/ihl', title: 'IHL', creators: [], url: 'https://example.test/chapter/ihl' });
    add('blog'+suffix, { ...data, itemType: 'blogPost', title: 'Rolling the Marble', DOI: '', url: 'https://example.test/news?id=1#story' });
    add('blogFile'+suffix, { itemType: 'attachment', title: 'Snapshot', parentItem: 'blog'+suffix, linkMode: 'imported_url' });
    writeFileSync(join(dir, 'files', 'snapshot'+suffix), 'Snapshot '+suffix);
    db.prepare("INSERT INTO attachments VALUES(?,?,'story.html','text/html',?)").run('blogFile'+suffix,'blog'+suffix,'files/snapshot'+suffix);
  }
  add('publisher', { ...data, title: 'Defect reduction', DOI:'10.1234/defect', date:'2023' });
  add('researchgate', { ...data, title:'(PDF) Defect reduction', DOI:'10.1234/defect', creators:[], date:'2026', url:'https://example.test/rg' });
  const reviewKeys = async () => (await (await webRead(new Request('http://test/users/1/items/top?searchKey=nas-duplicates&format=keys'),db,dir))!.text()).split('\n').sort();
  const preview = await previewDuplicates(db,dir);
  assert.deepEqual(preview.eligible.map(p=>p.items[0].key).sort(), ['blogA','ihlA','journalA','readerA']);
  db.exec("INSERT INTO web_settings VALUES('nasAutomaticallyMergeDuplicates','true',1),('nasTrashDuplicateFiles','true',2)");
  const worker = automaticMerges(db, dir, async () => {}, 10);
  try {
    const deadline = Date.now()+3000;
    while (!item('readerB').deleted && Date.now()<deadline) await delay(15);
  } finally { await worker.close(); }
  for (const base of ['blog','ihl','journal','reader']) {
    assert.equal(item(base+'B').deleted,1);
    assert.equal(item(base+'A').relations['dc:replaces'],'http://zotero.org/users/1/items/'+base+'B');
  }
  for (const suffix of ['A','B']) {
    assert.equal(item('blogFile'+suffix).parentItem, 'blogA');
    assert.equal(readFileSync(join(dir,'files','snapshot'+suffix),'utf8'),'Snapshot '+suffix);
  }
  assert.equal(item('readerHTMLB').deleted,1);
  assert.equal(item('readerHTMLB').parentItem,'readerA');
  assert.equal(readFileSync(join(dir,'files','readerHTMLB'),'utf8'),'Snapshot');
  const files = db.prepare('SELECT id,mime,path FROM attachments WHERE item_id=? ORDER BY id').all('readerA').filter(f=>!item(String(f.id)).deleted);
  assert.deepEqual(files.map(f=>[f.id, f.mime, readFileSync(join(dir,String(f.path)),'utf8')]), [
    ['readerHTMLA','text/html','Snapshot'],
    ['readerPDFA','application/pdf','PDF A'],
    ['readerPDFB','application/pdf','PDF B'],
  ]);
  assert.deepEqual(await reviewKeys(), ['journalA','publisher','readerA','researchgate']);
  assert.equal((await previewDuplicates(db,dir)).eligible.length,0);
});

test('URL matches retain meaningful citation differences and recheck ambiguity before commit', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  const data = { ...article, DOI: '', url:'https://example.test/doc?id=1#part' };
  add('A', data);
  for (const changes of [{url:'https://example.test/doc?id=2#part'}, {url:'https://example.test/doc?id=1#other'},
    {pages:'1–4'}, {extra:'different'}, {date:''}, {creators:[]}, {title:'Another work'}]) {
    add('B', {...data,...changes});
    assert.equal((await previewDuplicates(db,dir)).eligible.length,0);
    await assert.rejects(mergeItems(db,{ items:selection('A','B') },dir,'strict'),{status:409});
    db.exec("DELETE FROM items WHERE id='B'");
  }
  add('B',data);
  assert.equal((await previewDuplicates(db,dir)).eligible.length,1);
  const applying=mergeItems(db,{ items:selection('A','B') },dir,'strict');
  add('C',data);
  await assert.rejects(applying,{status:409});
  assert.equal((await previewDuplicates(db,dir)).eligible.length,0);
  assert.ok(!item('B').deleted);
});

test('first-time uploads and missing registered files defer source merges until the files are ready', async t => {
  const { db, dir, add, selection, item } = fixture(t);
  const capture = { ...article, DOI: '', url: 'https://example.test/paper' };
  add('A', capture); add('B', capture);
  add('FILE', { itemType:'attachment', parentItem:'B', linkMode:'imported_file', filename:'paper.pdf' });
  db.exec("CREATE TABLE web_uploads(item TEXT,phase TEXT,expires INTEGER); INSERT INTO web_uploads VALUES('FILE','pending',unixepoch()+3600)");
  const merge = () => mergeItems(db, {items:selection('A','B')}, dir, 'strict');
  await assert.rejects(merge(), /replacement/);
  assert.match((await previewDuplicates(db,dir)).skipped[0].reason, /replacement/);
  db.exec("DELETE FROM web_uploads; INSERT INTO attachments VALUES('FILE','B','paper.pdf','application/pdf','files/paper.pdf')");
  await assert.rejects(merge(), /missing/);
  assert.ok(!item('B').deleted);
  writeFileSync(join(dir,'files/paper.pdf'),'PDF bytes');
  await merge();
  assert.equal(item('FILE').parentItem,'A');
  assert.equal(readFileSync(join(dir,'files/paper.pdf'),'utf8'),'PDF bytes');
});

test('a third plausible capture at another URL blocks preview and a previously eligible commit', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  const data = { ...article, DOI: '', url: 'https://journal.test/paper' };
  add('A', data);
  add('B', data);
  const pair = (await previewDuplicates(db, dir)).eligible[0];
  const merging = mergeItems(db, { items: pair.items }, dir, 'strict');
  add('C', { ...data, url: 'https://archive.test/paper' });
  await assert.rejects(merging, { status: 409 });
  const check = async () => {
    const preview = await previewDuplicates(db, dir);
    assert.equal(preview.eligible.length, 0);
    assert.deepEqual(preview.skipped.map(g => g.keys), [['A', 'B', 'C']]);
    assert.match(preview.skipped[0].reason, /plausible/);
    const list = await webRead(new Request('http://test/users/1/items/top?searchKey=nas-duplicates&format=keys'), db, dir);
    assert.deepEqual((await list!.text()).split('\n').sort(), ['A', 'B', 'C']);
    assert.ok(!item('B').deleted);
  };
  await check();
  // Exact bibliographic matches also need review for an unparsed date and a
  // creator role that is absent from the broader author/year title search.
  db.exec(`UPDATE items SET data=json_set(data,'$.date','n.d.','$.creators[0].creatorType','editor')`);
  await check();
  db.exec("UPDATE items SET data=json_set(data,'$.deleted',1) WHERE id='C'");
  await mergeItems(db, { items: selection('A','B') }, dir, 'strict');
  assert.equal(item('B').deleted, 1);
});

test('a shared landing page does not veto a unique DOI or hide an unrelated annual report', async t => {
  const { db, dir, add, item } = fixture(t);
  const report = { ...article, itemType: 'report', title: 'Annual report', url: 'https://example.test/reports' };
  add('A', report);
  add('B', report);
  add('C', { ...report, DOI: '10.1234/different', date: '1994', creators: [{ creatorType:'author', name:'Other press' }] });
  const preview = await previewDuplicates(db, dir);
  assert.deepEqual(preview.eligible.map(p => p.items.map(i => i.key)), [['A','B']]);
  assert.deepEqual(preview.skipped, []);
  await mergeItems(db, { items: preview.eligible[0].items }, dir, 'strict');
  assert.ok(!item('C').deleted);
});

test('authorless captures accept equivalent DOI spellings and retain the keeper citation', async t => {
  const { db, dir, add, item } = fixture(t);
  const data = { ...article, creators: [], DOI: '10.1234/report', url: 'https://example.test/report' };
  add('A', data);
  add('B', { ...data, DOI: 'https://doi.org/10.1234/REPORT' });
  const preview = await previewDuplicates(db, dir);
  assert.equal(preview.eligible.length, 1);
  await mergeItems(db, { items: preview.eligible[0].items }, dir, 'strict');
  assert.equal(item('A').DOI, '10.1234/report');
  assert.equal(item('B').deleted, 1);
});

test('chapter ordinals compare numerically across title and URL spellings', async t => {
  const { db, dir, add } = fixture(t);
  for (const [key, titleNumber, urlNumber] of [['A','01','01'], ['B','1','1'], ['C','02','2']]) {
    add(key, { ...article, itemType: 'book', DOI: '', ISBN: '9780191822735',
      title: titleNumber + '. Novelty', url: 'https://example.test/chapter-' + urlNumber });
  }
  const list = await webRead(new Request('http://test/users/1/items/top?searchKey=nas-duplicates&format=keys'), db, dir);
  assert.deepEqual((await list!.text()).split('\n').sort(), ['A','B']);
  const preview = await previewDuplicates(db, dir);
  assert.deepEqual(preview.skipped.map(p => p.keys), [['A','B']]);
  assert.equal(preview.eligible.length, 0);
});

test('protected attachments must have their files even though their keys cannot be consolidated', async t => {
  const { db, dir, add, item, selection } = fixture(t);
  for (const parent of ['A','B']) {
    add(parent, article);
    add('F'+parent, { itemType:'attachment', parentItem:parent, linkMode:'imported_file', title:'Full text' });
    db.prepare("INSERT INTO attachments VALUES(?,?,'full.pdf','application/pdf',?)").run('F'+parent, parent, 'files/'+parent);
  }
  db.exec("INSERT INTO zotero_sync_preserved_items VALUES('FB')");
  writeFileSync(join(dir,'files/A'), 'PDF');
  const merge = () => mergeItems(db, { items: selection('A','B') }, dir, 'strict');
  assert.match((await previewDuplicates(db,dir)).skipped[0].reason, /missing/);
  await assert.rejects(merge(), /missing/);
  writeFileSync(join(dir,'files/B'), 'PDF');
  db.prepare("INSERT INTO zotero_pdf_bundles VALUES('FB','full.pdf','files/transport.zip',?,?)").run('0'.repeat(64), '0'.repeat(32));
  await assert.rejects(merge(), /missing/);
  assert.ok(!item('B').deleted);
  db.exec("DELETE FROM zotero_pdf_bundles WHERE id='FB'");
  assert.equal((await previewDuplicates(db,dir)).eligible.length, 1);
  await merge();
  for (const key of ['A','B']) {
    assert.equal(item('F'+key).parentItem,'A');
    assert.equal(readFileSync(join(dir,'files',key),'utf8'),'PDF');
  }
});

for (const mode of ['strict', 'manual'] as const) {
  test(mode + ' merge keeps the separately licensed PDF and combines the two matching copies', async t => {
    const { db, dir, add, item, selection } = fixture(t);
    add('A',article); add('B',article);
    for (const [key, parent, rights] of [['F1','A','CC BY'],['F2','A','CC0'],['F3','B','CC0']]) {
      add(key,{ itemType:'attachment', parentItem:parent, linkMode:'imported_file', title:'PDF', rights });
      writeFileSync(join(dir,'files',key),'identical');
      db.prepare("INSERT INTO attachments VALUES(?,?,'paper.pdf','application/pdf',?)").run(key, parent, 'files/'+key);
    }
    add('MARK1',{itemType:'annotation', parentItem:'F1', annotationText:'Licensed copy'});
    add('MARK3',{itemType:'annotation', parentItem:'F3', annotationText:'Other annotation'});
    const request = mode === 'manual' ? { items:selection('A','B'), preserveAttachmentMetadata:true } : { items:selection('A','B') };
    await mergeItems(db,request,dir,mode);
    const children = await webRead(new Request('http://test/users/1/items/A/children?format=keys'),db,dir);
    assert.deepEqual((await children!.text()).split('\n').sort(), ['F1','F2']);
    assert.equal(item('F1').rights,'CC BY');
    assert.equal(item('F2').rights,'CC0');
    assert.equal(item('MARK1').parentItem,'F1');
    assert.equal(item('MARK3').parentItem,'F2');
    assert.equal(item('F2').relations['dc:replaces'],'http://zotero.org/users/1/items/F3');
    cleanDeletedFiles(db,dir);
    assert.equal(item('F3').deleted,1);
    assert.deepEqual(readdirSync(join(dir,'files')).sort(),['F1','F2','F3']);
    for (const key of ['F1','F2','F3']) assert.equal(readFileSync(join(dir,'files',key),'utf8'),'identical');
  });
}

test('pending replacement checks honor the effective owner of a registered attachment', async t => {
  const { db, dir, add } = fixture(t);
  for (const key of ['A','B']) add(key,article);
  add('C',{ ...article, title:'Unrelated', DOI:'10.1234/other' });
  add('FILE',{ itemType:'attachment', parentItem:'B', linkMode:'imported_file' });
  db.exec(`INSERT INTO attachments VALUES('FILE','B','source.pdf','application/pdf','files/source.pdf');
    INSERT INTO web_file_data VALUES('FILE','{"parentItem":"C"}');
    CREATE TABLE web_uploads(item TEXT,phase TEXT,expires INTEGER);
    INSERT INTO web_uploads VALUES('FILE','pending',unixepoch()+3600)`);
  writeFileSync(join(dir,'files/source.pdf'),'stored bytes');
  assert.equal((await previewDuplicates(db,dir)).eligible.length,1);
  db.exec("UPDATE web_file_data SET data='{}' WHERE key='FILE'");
  assert.match((await previewDuplicates(db,dir)).skipped[0].reason,/replacement/);
});

test('a different volume on the same book landing page does not block two matching copies', async t => {
  const { db, dir, add, item } = fixture(t);
  const volume = { ...article, DOI:'', itemType:'book', title:'Collected letters', volume:'1', url:'https://example.test/letters' };
  add('A', volume);
  add('B', volume);
  add('C', { ...volume, volume:'2' });
  const preview = await previewDuplicates(db,dir);
  assert.deepEqual(preview.eligible.map(p=>p.items.map(i=>i.key)), [['A','B']]);
  assert.deepEqual(preview.skipped, []);
  await mergeItems(db, { items:preview.eligible[0].items }, dir, 'strict');
  assert.equal(item('C').volume, '2');
  assert.ok(!item('C').deleted);
});

test('a punctuation-only title cannot establish an exact capture without an identifier', async t => {
  const { db, dir, add, selection } = fixture(t);
  const placeholder = { ...article, title:'…', DOI:'', url:'https://example.test/publications' };
  add('A', placeholder);
  add('B', placeholder);
  assert.equal((await previewDuplicates(db, dir)).eligible.length, 0);
  await assert.rejects(mergeItems(db, {items:selection('A','B')}, dir, 'strict'), {status:409});
});

for (const mode of ['strict', 'manual'] as const) {
  test(mode + ' merge reduces repeated article captures to one PDF, snapshot and link', async t => {
    const { db, dir, add, item, selection } = fixture(t);
    const early = '2021-01-11 21:00:32', late = '2021-01-11 21:00:44';
    db.exec('CREATE TABLE pdf_naming_originals(id TEXT PRIMARY KEY,name TEXT NOT NULL)');
    for (const parent of ['A','B']) {
      add(parent, article);
      for (const [key, original, title, date, mime] of [
        ['PDF'+parent, 'article.pdf', parent === 'A' ? 'PDF' : 'article.pdf', early, 'application/pdf'],
        ['FIRST'+parent, 'fulltext.html', 'Snapshot', early, 'text/html'],
        ['LAST'+parent, 'fulltext.html', 'Snapshot', late, 'text/html'],
      ]) {
        const filename = 'Citation [' + key + '].' + original.split('.').pop();
        add(key, { itemType:'attachment', parentItem:parent, linkMode:'imported_url', contentType:mime,
          title, filename, url:'https://example.test/' + original, accessDate:date,
          ...(mime === 'application/pdf' && { note:'<p>Contents</p>' }) });
        writeFileSync(join(dir,'files',filename),original);
        db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(key,parent,filename,mime,'files/'+filename);
        db.prepare('INSERT INTO pdf_naming_originals VALUES(?,?)').run(key,original);
      }
      add('LINK'+parent, { itemType:'attachment', parentItem:parent, linkMode:'linked_url',
        title:'PubMed entry', url:'https://pubmed.ncbi.nlm.nih.gov/27733281/', tags:[parent], note:'<p>'+parent+'</p>' });
    }
    add('HIGHLIGHT', { itemType:'annotation', parentItem:'PDFB', annotationText:'Marked on the other copy' });
    add('REF', { itemType:'note', parentItem:'LINKB', note:'zotero://select/library/items/LINKB' });
    const input = { items:selection('A','B'), ...(mode === 'manual' && { preserveAttachmentMetadata:true }) };
    await mergeItems(db,input,dir,mode);
    const children = await webRead(new Request('http://test/users/1/items/A/children?format=keys'),db,dir);
    assert.deepEqual((await children!.text()).split('\n').sort(), ['FIRSTA','LINKA','PDFA']);
    assert.equal(item('FIRSTA').accessDate, early);
    assert.equal(item('FIRSTA').note, '<p>Also accessed on '+late+'</p>');
    assert.equal(item('PDFA').note, '<p>Contents</p>');
    assert.equal(item('HIGHLIGHT').parentItem, 'PDFA');
    assert.equal(item('LINKA').note, '<p>A</p>\n<p>B</p>');
    assert.deepEqual(item('LINKA').tags, [{tag:'A'},{tag:'B'}]);
    assert.equal(item('LINKA').relations['dc:replaces'], 'http://zotero.org/users/1/items/LINKB');
    assert.equal(item('REF').parentItem,'LINKA');
    assert.equal(item('REF').note,'zotero://select/library/items/LINKA');
    cleanDeletedFiles(db,dir);
    assert.deepEqual(readdirSync(join(dir,'files')).sort(), ['Citation [FIRSTA].html','Citation [FIRSTB].html',
      'Citation [LASTA].html','Citation [LASTB].html','Citation [PDFA].pdf','Citation [PDFB].pdf']);
    for (const id of ['FIRSTB','LASTA','LASTB','PDFB','LINKB']) assert.equal(item(id).deleted,1);
    assert.equal(readFileSync(join(dir,'files',item('PDFB').filename),'utf8'),'article.pdf');
    assert.equal(readFileSync(join(dir,'files',item('FIRSTA').filename),'utf8'),'fulltext.html');
    assert.equal(readFileSync(join(dir,'files',item('PDFA').filename),'utf8'),'article.pdf');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  });
}

test('the merge count is read-only, bound to the keeper and rechecked before moving copies to Trash', async t => {
  const {db,dir,add,selection,item}=fixture(t);
  for (const id of ['A','B']) {
    add(id,article);
    writeFileSync(join(dir,'files',id),'same');
    db.prepare("INSERT INTO attachments VALUES(?,?,'article.pdf','application/pdf',?)").run(id+'file',id,'files/'+id);
  }
  const items=selection('A','B'), version=webVersion(db), signal=new AbortController().signal;
  const review=await previewMerge(db,{items},dir,signal);
  assert.equal(review.count,1);
  assert.equal(webVersion(db),version);
  await assert.rejects(mergeItems(db,{items:selection('B','A'),reviewToken:review.token},dir),{status:409});
  writeFileSync(join(dir,'files','B'),'different');
  await assert.rejects(mergeItems(db,{items,reviewToken:review.token},dir),{status:409});
  assert.ok(!item('B').deleted && !item('Bfile').deleted);
  assert.equal((await previewMerge(db,{items},dir,signal)).count,0);
  writeFileSync(join(dir,'files','B'),'same');
  const fresh=await previewMerge(db,{items},dir,signal);
  await mergeItems(db,{items,reviewToken:fresh.token},dir);
  assert.equal(item('Bfile').deleted,1);
  assert.equal(item('Bfile').parentItem,'A');
  assert.equal(readFileSync(join(dir,'files','B'),'utf8'),'same');
  assert.equal(db.prepare('SELECT count(*) n FROM web_pending_unlinks').get()!.n,0);
});

test('matching links retain different destinations, labels, protected editions and file wrappers', async t => {
  const { db, dir, add, selection } = fixture(t);
  add('A',article); add('B',article);
  const url = 'https://example.test/paper';
  const link = (key: string, parentItem: string, fields: Record<string,unknown> = {}) =>
    add(key,{itemType:'attachment', linkMode:'linked_url', parentItem, url, title:'Entry', ...fields});
  link('KEEP','A'); link('COPY','B');
  link('FRAGMENT','B',{url:url+'#appendix'});
  link('QUERY','B',{url:url+'?edition=2'});
  link('LABEL','B',{title:'Reviewer copy'});
  link('PROTECTED','B');
  db.prepare('INSERT INTO zotero_sync_preserved_items VALUES(?)').run('PROTECTED');
  link('RELATED1','A',{relations:{'dc:relation':'http://zotero.org/users/1/items/RELATED2'}});
  link('RELATED2','B');
  link('WRAPPER','B');
  db.prepare("INSERT INTO attachments VALUES('PAYLOAD','WRAPPER','source.html','text/html','files/source.html')").run();
  writeFileSync(join(dir,'files','source.html'),'snapshot');
  await mergeItems(db,{items:selection('A','B')},dir,'strict');
  const result = await webRead(new Request('http://test/users/1/items/A/children?format=keys'),db,dir);
  assert.deepEqual((await result!.text()).split('\n').sort(), ['FRAGMENT','KEEP','LABEL','PROTECTED','QUERY','RELATED1','RELATED2','WRAPPER']);
  assert.equal(webEntity(db,'items','PAYLOAD')!.data.parentItem,'WRAPPER');
  assert.equal(readFileSync(join(dir,'files','source.html'),'utf8'),'snapshot');
});

test('a Connector can edit its existing note after its linked URL is merged', async t => {
  const {db,dir,add,item,selection} = fixture(t);
  const send = (route: string, body: unknown) => connector(new Request('http://test/connector/'+route,
    {method:'POST',body:JSON.stringify(body)}),db,dir);
  const link = { id:'entry',itemType:'attachment',linkMode:'linked_url',title:'Entry',url:'https://example.org/entry' };
  for (const parentItem of ['A','B']) {
    add(parentItem,article);
    assert.equal((await send('saveItems',{sessionID:parentItem,items:[{...link,parentItem}]})).status,201);
  }
  const donor = db.prepare("SELECT item_id FROM connector_items WHERE session_id='B'").get()!.item_id;
  db.prepare("UPDATE items SET data=json_set(data,'$.notes',json(?)) WHERE id=?")
    .run(JSON.stringify([{key:'DRAFT222',note:'Original draft'}]),donor);
  db.exec("UPDATE connector_items SET added_note='Original draft',added_note_key='DRAFT222' WHERE session_id='B'");
  await mergeItems(db,{items:selection('A','B')},dir);
  const binding = db.prepare("SELECT note_key FROM connector_promoted_notes WHERE session_id='B'").get();
  assert.equal(binding?.note_key,'DRAFT222');
  await send('updateSession',{sessionID:'B',target:'L1',note:'Edited draft'});
  assert.equal(item('DRAFT222').note,'Edited draft');
  assert.equal(db.prepare("SELECT count(*) n FROM items WHERE data->>'$.itemType'='note'").get()!.n,1);
});
