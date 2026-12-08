import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {connector,initializeConnector} from './connector.ts';
import {openLibrary} from './library.ts';
import {ensureWebVersions} from './web-versions.ts';
import {repairParentedWrappers} from './legacy-parent-files.ts';
import {currentIndex,webEntity} from './web-read.ts';

test('upgrade a parented wrapper without changing its payload or annotation keys',async t=>{
  const root=mkdtempSync(join(tmpdir(),'legacy-pdf-')), db=openLibrary(root);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  ensureWebVersions(db);
  const insert=db.prepare("INSERT INTO items(id,data,updated) VALUES(?,?,'2024-01-01')");
  insert.run('PARENT01',JSON.stringify({itemType:'report',title:'Test report'}));
  insert.run('WRAPPER1',JSON.stringify({itemType:'attachment',parentItem:'PARENT01',title:'Saved version',dateAdded:'2001-02-03T00:00:00Z',tags:['wrapper'],note:'Wrapper note'}));
  db.prepare("INSERT INTO attachments VALUES('PAYLOAD1','WRAPPER1','paper.pdf','application/pdf','files/paper.pdf')").run();
  db.prepare('INSERT INTO web_file_data VALUES(?,?)').run('PAYLOAD1',JSON.stringify({tags:['payload'],note:'Payload note'}));
  insert.run('ANNOT001',JSON.stringify({itemType:'annotation',parentItem:'PAYLOAD1',annotationText:'Passage'}));
  insert.run('NOTE0001',JSON.stringify({itemType:'note',parentItem:'WRAPPER1',note:'Notes'}));
  initializeConnector(db);
  db.exec("INSERT INTO connector_sessions(id,fingerprint,target,note) VALUES('legacy','capture','L1','Notes')");
  db.exec("INSERT INTO connector_items(session_id,source,item_id,added_note,added_note_key) VALUES('legacy','1','WRAPPER1','Notes','NOTE0001')");
  const file=join(root,'files','paper.pdf');writeFileSync(file,'original bytes');
  repairParentedWrappers(db,root);
  repairParentedWrappers(db,root);
  const {items,children}=currentIndex(db), payload=items.get('PAYLOAD1')!.data;
  assert.equal(payload.parentItem,'PARENT01'); assert.equal(payload.title,'Saved version');
  assert.equal(payload.dateAdded,'2001-02-03T00:00:00Z');
  assert.deepEqual(payload.tags.map((x:{tag:string})=>x.tag).sort(),['payload','wrapper']);
  assert.ok(payload.note.includes('Wrapper note') && payload.note.includes('Payload note'));
  assert.equal(items.get('WRAPPER1')!.data.deleted,1);
  assert.equal(items.get('ANNOT001')!.data.parentItem,'PAYLOAD1');
  assert.equal(items.get('NOTE0001')!.data.parentItem,'PARENT01');
  assert.deepEqual(children.get('PAYLOAD1'),['ANNOT001']);
  assert.match(webEntity(db,'items','PARENT01')!.links.attachment.href,/PAYLOAD1$/);
  const updated = await connector(new Request('http://nas/connector/updateSession',{method:'POST',
    body:JSON.stringify({sessionID:'legacy',target:'L1',note:'Revised notes'})}),db,root);
  assert.equal(updated.status,200);
  assert.equal(webEntity(db,'items','NOTE0001')!.data.note,'Revised notes');
  assert.equal(webEntity(db,'items','NOTE0001')!.data.parentItem,'PARENT01');
  assert.equal(readFileSync(file,'utf8'),'original bytes');
});

test('a deferred migration rolls back both notes and continues migrating other attachments', t => {
  const root = mkdtempSync(join(tmpdir(),'legacy-notes-')), db = openLibrary(root);
  t.after(() => { db.close(); rmSync(root,{recursive:true,force:true}); });
  ensureWebVersions(db);
  const insert = db.prepare("INSERT INTO items(id,data,updated) VALUES(?,?,'2020-01-01')");
  insert.run('PARENT01',JSON.stringify({itemType:'report',title:'Reports'}));
  for (const [wrapper,payload,size] of [['WRAPPER1','PAYLOAD1',600000],['WRAPPER2','PAYLOAD2',24]] as const) {
    insert.run(wrapper,JSON.stringify({itemType:'attachment',parentItem:'PARENT01',note:'a'.repeat(size)}));
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(payload,wrapper,payload,'application/pdf','files/' + payload);
    db.prepare('INSERT INTO web_file_data VALUES(?,?)').run(payload,JSON.stringify({note:'b'.repeat(size)}));
    writeFileSync(join(root,'files',payload),payload);
  }
  repairParentedWrappers(db,root);
  const {items,files} = currentIndex(db);
  assert.equal(files.get('PAYLOAD1')!.item_id,'WRAPPER1');
  assert.equal(items.get('WRAPPER1')!.data.note,'a'.repeat(600000));
  assert.equal(items.get('PAYLOAD1')!.data.note,'b'.repeat(600000));
  assert.equal(files.get('PAYLOAD2')!.item_id,'PARENT01');
  assert.equal(items.get('PAYLOAD2')!.data.dateAdded,'2020-01-01');
  for (const key of ['PAYLOAD1','PAYLOAD2']) assert.equal(readFileSync(join(root,'files',key),'utf8'),key);
});
