import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fixture as syncFixture } from './test-support/zotero.ts';
import { initializeConnector, connector } from './connector.ts';
import { openLibrary } from './library.ts';
import { webEntity, webRead } from './web-read.ts';
import { webWrite } from './web-write.ts';
import { objectVersion, webVersion } from './web-versions.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-delete-tag-')), db = openLibrary(root);
  initializeConnector(db);
  t.after(() => { db.close(); rmSync(root, {recursive:true, force:true}); });
  const api = 'http://test/users/1/';
  const send = (method: string, path: string, version?: number, data?: unknown) => webWrite(new Request(api + path, {
    method, headers: {...(version === undefined ? {} : {'If-Unmodified-Since-Version':String(version)}),
      ...(data === undefined ? {} : {'Content-Type':'application/json'})}, body: JSON.stringify(data),
  }), db, root);
  const del = (name: string, version?: number) => send('DELETE','tags?' + new URLSearchParams({tag:name}),version);
  const row = db.prepare("INSERT INTO items(id,data,updated) VALUES(?,?,'2024-01-01')");
  const add = (key: string, data: object) => row.run(key, JSON.stringify(data));
  const get = async (path: string) => (await webRead(new Request(api + path),db,root))!.json();
  return {root, db, add, send, del, get};
}

test('library-wide tag deletion updates all assignments and color settings at one revision', async t => {
  const {db, add, send, del, get} = fixture(t);
  const name = 'Canopy + soil/湿度 & light', keep = {tag:'Keep',type:1};
  add('PAPER222',{itemType:'book', tags:[name,keep], notes:[{key:'NOTE2222',note:'Original',tags:[name]}],
    annotations:[{key:'MARK2222',parentItem:'FILE2222',annotationType:'highlight',tags:[{tag:name,type:1},keep]}]});
  add('FILE2222',{itemType:'attachment',parentItem:'PAPER222',linkMode:'imported_file',tags:[name]});
  db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run('FILE2222','PAPER222','test.pdf','application/pdf','files/test.pdf');
  db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run('ONLY2222','PAPER222','other.pdf','application/pdf','files/other.pdf');
  for (const key of ['FILE2222','ONLY2222']) {
    db.prepare('INSERT INTO library_file_metadata_write VALUES(?,?)').run(key, JSON.stringify({tags:[{tag:name},keep],title:'File title'}));
  }
  add('TRASH222',{itemType:'book',deleted:1,tags:[{tag:name,type:1}]});
  add('KEPT2222',{itemType:'book',tags:[{tag:name.toUpperCase()},keep]});
  for (let i=0; i<55; i++) add('ref-'+i,{itemType:'book',tags:[{tag:name},'Second']});
  const color = {name:'Keep',color:'#123456'};
  assert.equal((await send('PUT','settings/tagColors',0,{value:[{name,color:'#654321'},color]}))!.status,204);
  const base = webVersion(db), kept = objectVersion(db,'items','KEPT2222');
  assert.equal((await del(name))!.status,428);
  assert.equal((await del(name,base-1))!.status,412);
  assert.equal(webVersion(db),base);
  assert.equal((await get('settings/tagColors')).value.length,2);
  const deleted = await del(name+' || Second',base);
  assert.equal(deleted!.status,204);
  const version = Number(deleted!.headers.get('Last-Modified-Version'));
  assert.equal(version,base+1);
  assert.equal(webEntity(db,'items','KEPT2222')!.version,kept);
  for (const key of ['PAPER222','MARK2222','FILE2222','ONLY2222']) assert.deepEqual(webEntity(db,'items',key)!.data.tags,[keep]);
  for (const key of ['NOTE2222','TRASH222','ref-54']) assert.deepEqual(webEntity(db,'items',key)!.data.tags,[]);
  const changes = await get('items?includeTrashed=1&format=versions&since='+base);
  assert.equal(Object.keys(changes).length,61);
  assert(Object.values(changes).every(v=>v===version));
  assert.deepEqual(await get('settings/tagColors'),{value:[color], version});
  assert.deepEqual((await get('deleted?since='+base)).tags.sort(),[name,'Second'].sort());
  assert.equal((await del(name,version))!.status,204);
  assert.equal(webVersion(db),version);
  assert.equal((await send('PATCH','items/PAPER222',version,{tags:[{tag:name},keep]}))!.status,204);
  assert.deepEqual((await get('deleted?since='+base)).tags,['Second']);
  assert.deepEqual(webEntity(db,'items','MARK2222')!.data.tags,[keep]);
});

test('literal tag names are unambiguous and failures roll back both records and color', async t => {
  const {db,add,send,get} = fixture(t);
  const literal = 'A || B', tags = ['A',literal,'B'];
  add('BOOK2222',{itemType:'book',tags});
  const color = {name:literal,color:'#654321'};
  await send('PUT','settings/tagColors',0,{value:[color]});
  const base=webVersion(db);
  db.exec("CREATE TRIGGER busy_palette BEFORE DELETE ON web_settings BEGIN SELECT RAISE(ABORT,'injected failure'); END");
  await assert.rejects(send('DELETE','tags',base,[literal]), /injected failure/);
  assert.deepEqual(webEntity(db,'items','BOOK2222')!.data.tags.map((entry: {tag:string}) => entry.tag),tags);
  assert.deepEqual((await get('settings/tagColors')).value,[color]);
  assert.equal(webVersion(db),base);
  assert.deepEqual((await get('deleted?since='+base)).tags,[]);
  db.exec('DROP TRIGGER busy_palette');
  assert.equal((await send('DELETE','tags',base,[literal]))!.status,204);
  assert.deepEqual(webEntity(db,'items','BOOK2222')!.data.tags.map((entry: {tag:string}) => entry.tag),['A','B']);
  assert.deepEqual(await get('deleted?since='+base),{items:[],collections:[],tags:[literal],settings:['tagColors'],searches:[]});
  assert.equal((await send('DELETE','tags?tag=A&tag=B',webVersion(db)))!.status,400);
  assert.equal((await send('DELETE','tags?tag=',webVersion(db)))!.status,400);
});

test('a resumed Connector session does not restore a globally deleted tag', async t => {
  const {db,root,del} = fixture(t);
  const post = (action: string, data: object) => connector(new Request('http://test/connector/'+action,{
    method:'POST',body:JSON.stringify(data),
  }), db,root);
  assert.equal((await post('saveItems',{sessionID:'tag-test',items:[{id:'ref',itemType:'book',title:'Captured'}]})).status,201);
  assert.ok((await post('updateSession',{sessionID:'tag-test',target:'L1',tags:['old','kept']})).ok);
  const key = String(db.prepare('SELECT item_id FROM connector_items').get()!.item_id);
  assert.equal((await del('old',webVersion(db)))!.status,204);
  assert.ok((await post('updateSession',{sessionID:'tag-test',target:'L1',note:'Later note'})).ok);
  assert.deepEqual(webEntity(db,'items',key)!.data.tags,[{tag:'kept'}]);
  const reopened = openLibrary(root);
  t.after(() => reopened.close());
  initializeConnector(reopened);
  const resend = async (tags: string) => {
    const result = await connector(new Request('http://test/connector/updateSession', {
      method:'POST', body:JSON.stringify({sessionID:'tag-test',target:'L1',tags,note:'Changed in the popup'}),
    }), reopened,root);
    assert.equal(result.status,200);
    return webEntity(reopened,'items',key)!.data.tags;
  };
  assert.deepEqual(await resend('old, kept'), [{tag:'kept'}]);
  assert.deepEqual(await resend('old, kept, new'), [{tag:'kept'},{tag:'new'}]);
  assert.deepEqual(await resend('kept'), [{tag:'kept'}]);
  assert.deepEqual(await resend('kept, old'), [{tag:'kept'},{tag:'old'}]);
});

test('sync publishes tag removal on each affected record and converges after restart', async t => {
  const f = syncFixture(t);
  for (const key of ['PAPER222','PAPER333']) {
    await f.write({key,itemType:'book',title:key,tags:[{tag:'remove'},{tag:'keep'}]});
  }
  assert.equal((await f.first()).phase, 'Up to date');
  const res = await webWrite(new Request('http://nas/users/1/tags?tag=remove', {
    method:'DELETE', headers:{'If-Unmodified-Since-Version':String(webVersion(f.db))},
  }), f.db, f.dir);
  assert.equal(res!.status,204);
  assert.equal((await f.run()).phase,'Up to date');
  for (const item of f.cloud.items.values()) assert.deepEqual(item.data.tags,[{tag:'keep'}]);
  const writes = f.cloud.writes.length;
  await f.restart();
  assert.equal((await f.run()).phase,'Up to date');
  assert.equal(f.cloud.writes.length,writes);
});
