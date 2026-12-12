import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { currentIndex, reviewTransaction } from './catalog.ts';
import { openLibrary, transaction } from './catalog-storage.ts';
import { webVersion } from './web-versions.ts';

test('receipt commits reuse a catalog snapshot while edits and rollbacks remain visible', t => {
  const root = mkdtempSync(join(tmpdir(),'catalog-index-'));
  const db = openLibrary(root);
  t.after(() => { db.close(); rmSync(root,{recursive:true,force:true}); });
  webVersion(db);
  db.exec(`CREATE TABLE receipts(id INTEGER PRIMARY KEY);
    INSERT INTO items(id,data,updated) VALUES('BOOK2222','{"itemType":"book","title":"Original"}','2025-05-01')`);
  const title = () => currentIndex(db).items.get('BOOK2222')!.data.title;
  const edit = db.prepare("UPDATE items SET data=json_set(data,'$.title',?) WHERE id='BOOK2222'");
  const before = currentIndex(db);
  reviewTransaction(db,()=>db.exec('INSERT INTO receipts DEFAULT VALUES'));
  assert.equal(currentIndex(db),before);
  assert.throws(()=>reviewTransaction(db,()=>edit.run('Invalid')),/cannot edit/);
  assert.equal(title(),'Original');
  assert.throws(()=>transaction(db,()=>{
    db.exec('UPDATE web_clock SET batch=version+1');
    edit.run('First');
    assert.equal(title(),'First');
    edit.run('Second');
    assert.equal(title(),'Second');
    throw new Error('Interrupted');
  }),/Interrupted/);
  assert.equal(title(),'Original');
  const peer = openLibrary(root);
  try {
    peer.exec("UPDATE items SET data=json_set(data,'$.title','Imported')");
    reviewTransaction(db,()=>db.exec('DELETE FROM receipts'));
    assert.equal(title(),'Imported');
  } finally { peer.close(); }
  db.exec(`INSERT INTO attachments VALUES('FILE2222','BOOK2222','x.pdf','application/pdf','files/x.pdf')`);
  const withFile=currentIndex(db);
  db.prepare('INSERT INTO web_file_hashes VALUES(?,?,?)').run('FILE2222','files/x.pdf','a'.repeat(32));
  assert.notEqual(currentIndex(db),withFile);
  assert.equal(currentIndex(db).items.get('FILE2222')!.data.md5,'a'.repeat(32));
});
