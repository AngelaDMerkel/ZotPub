import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { groupLibraries } from './group-libraries.ts';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { openLibrary } from './library.ts';
import { ensureWebVersions } from './web-versions.ts';

const scopeTable = 'CREATE TABLE zotpub_library_scope(groupID INTEGER PRIMARY KEY,name TEXT NOT NULL)';
const account = 47, file = 'FILE2222', item = 'AAAA2222', upload = 'UPLOAD22';
const md5 = (value: Buffer) => createHash('md5').update(value).digest('hex');
function seed(root: string, id = 0) {
  mkdirSync(root,{recursive:true});
  const db = openLibrary(root);
  try {
    ensureWebVersions(db);
    if (id) {
      db.exec(scopeTable + ';CREATE TABLE zotpub_group_account(account INTEGER PRIMARY KEY)');
      db.prepare('INSERT INTO zotpub_library_scope VALUES(?,?)').run(id,'Group '+id);
      db.prepare('INSERT INTO zotpub_group_account VALUES(?)').run(account);
    } else {
      db.exec(`CREATE TABLE zotpub_groups(id INTEGER PRIMARY KEY,name TEXT NOT NULL,metadata TEXT NOT NULL DEFAULT '{}',
        account INTEGER,writable INTEGER NOT NULL DEFAULT 0,file_writable INTEGER NOT NULL DEFAULT 0)`);
      for (const group of [71,72]) db.prepare('INSERT INTO zotpub_groups VALUES(?,?,?,?,1,1)').run(group,'Group '+group,'{}',account);
    }
    const save = db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?)');
    save.run(item,JSON.stringify({itemType:'book',title:'Book '+id}),'2026-01-01');
    for (const key of [file,upload]) save.run(key,JSON.stringify({itemType:'attachment',filename:'paper.pdf',
      contentType:'application/pdf',linkMode:'imported_file',parentItem:item}),'2026-01-01');
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(file,item,'paper.pdf','application/pdf','files/paper.pdf');
    writeFileSync(join(root,'files/paper.pdf'),'%PDF-'+id);
  } finally { db.close(); }
}

test('group discovery, settings, files, range reads and upload capabilities stay within the verified group', async t => {
  const root = mkdtempSync(join(tmpdir(),'zotpub-group-http-')), secret = 'a'.repeat(48);
  t.after(() => rmSync(root,{recursive:true,force:true}));
  for (const id of [0,71,72]) seed(id ? join(root,'groups',String(id)) : root,id);
  const grants = join(root,'grants.json');
  function grant(userID: number, write: boolean) { writeFileSync(grants,JSON.stringify({userID,write})); }
  grant(account,true);
  const stub = join(root,'fake-cloud.mjs');
  writeFileSync(stub,`import {readFileSync} from 'node:fs';
    globalThis.fetch = async value => {
      const u = new URL(value), {userID,write} = JSON.parse(readFileSync(process.env.TEST_GROUP_GRANTS,'utf8'));
      if(u.origin!=='https://api.zotero.org') throw new Error('Unexpected service');
      if(u.pathname==='/keys/current') return Response.json({userID,access:{user:{library:true,write:true,notes:true,files:true},
        groups:{all:{library:true,write}}}});
      if(u.pathname==='/users/'+userID+'/groups') return Response.json({71:1,72:2,73:3});
      const id=Number(/^\\/groups\\/(\\d+)$/.exec(u.pathname)?.[1]);
      if(id) return Response.json({id,version:id,data:{id,name:'Group '+id,members:[userID],type:'Private',
        libraryReading:'members',libraryEditing:write?'members':'admins',fileEditing:'members'}});
      throw new Error('Unexpected external request: '+u.pathname);
    };`);
  const child = spawn(process.execPath,['--import',stub,fileURLToPath(new URL('./http.ts',import.meta.url))],{
    env:{...process.env,APP_DATA:root,LIBRARY_TOKEN:secret,PORT:'0',BIND_HOST:'127.0.0.1',APP_ORIGIN:'',
      ZOTERO_API_KEY:'fixture',TEST_GROUP_GRANTS:grants},stdio:['ignore','pipe','pipe']});
  const exited = once(child,'exit');
  t.after(async () => { if (child.exitCode===null) child.kill('SIGTERM'); await exited; });
  const line = await Promise.race([once(child.stdout,'data').then(([value]) => String(value)),exited.then(() => '')]);
  const port = /port (\d+)/.exec(line)?.[1];
  assert.ok(port,line);
  const origin='http://127.0.0.1:'+port;
  const get = (path:string,init:RequestInit = {}) => fetch(origin+path,{...init,
    headers:{authorization:'Bearer '+secret,...(init.headers as Record<string,string> || {})}});
  const list=await get('/zapi/users/1/groups');
  assert.equal(list.headers.get('Total-Results'),'2');
  assert.deepEqual((await list.json()).map((g:{id:number})=>g.id),[71,72]);
  assert.equal((await get('/zapi/groups/73/items')).status,404);
  assert.equal((await (await get('/zapi/keys/current')).json()).access.groups['71'].write,true);
  let signedGroupFile = '';
  for (const id of [0,71,72]) {
    const api = '/zapi/'+(id?'groups/'+id:'users/1');
    const result=await (await get(api+'/items/'+item)).json();
    assert.equal(result.data.title,'Book '+id);
    assert.equal(result.library.type,id?'group':'user');
    const attachment=await (await get(api+'/items/'+file)).json();
    const href=attachment.links.enclosure.href;
    assert.equal(href,(id?'/groups/'+id:'')+'/files/'+file);
    if (id === 71) {
      const transfer = await get(api+'/items/'+file+'/file', {redirect:'manual'});
      signedGroupFile = transfer.headers.get('location')!;
      assert.equal((await fetch(signedGroupFile)).status, 200);
      assert.equal((await fetch(signedGroupFile.replace('/groups/71/', '/groups/72/'))).status, 401);
    }
    const range=await get(href,{headers:{range:'bytes=5-'}});
    assert.equal(range.status,206);
    assert.equal(await range.text(),String(id));
  }
  assert.match(await (await get('/groups/71/group_71/items/'+item)).text(),/zotero-web-library-config/);
  const format = {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'Group collection'})};
  assert.equal((await get('/groups/71/api/collections',format)).status,201);
  assert.equal((await (await get('/api/collections')).json()).length,0);
  assert.equal((await (await get('/groups/72/api/collections')).json()).length,0);
  const linkKey = 'legacy-pdf_1';
  const link = {key:linkKey,itemType:'attachment',title:'Group PDF',parentItem:item,linkMode:'linked_url',
    contentType:'application/pdf',url:'https://publisher.example/fulltext'};
  const make = await get('/zapi/groups/71/items',{...format,body:JSON.stringify([link])});
  assert.deepEqual((await make.json()).failed,{});
  await get('/zapi/groups/71/settings/nasDownloadLinkedPDFs',{...format,method:'PUT',body:JSON.stringify({value:true})});
  const selected = '/api/linked-pdfs/'+linkKey;
  assert.deepEqual(await (await get('/connector/linkedPDFs')).json(),[]);
  assert.equal((await get('/groups/72'+selected)).status,204);
  const selectedJob = await (await get('/groups/71'+selected)).json();
  assert.equal(selectedJob.key,linkKey);
  assert.equal(selectedJob.url,link.url);
  const bytes = Buffer.from('%PDF-1.7 private group');
  const reg=await get('/zapi/groups/71/items/'+upload+'/file',{method:'POST',headers:{'If-None-Match':'*',
    'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({filename:'draft.pdf',md5:md5(bytes),
      filesize:String(bytes.length),mtime:'123'})});
  assert.equal(reg.status,200,await reg.clone().text());
  const auth=await reg.json(), url=new URL(auth.url,origin);
  assert.match(url.pathname,/^\/zapi\/groups\/71\//);
  const send = (path:string) => fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/pdf'},body:bytes});
  assert.equal((await send(url.pathname.replace('groups/71','groups/72'))).status,404);
  assert.equal((await send(url.pathname.replace('groups/71','users/1'))).status,404);
  assert.equal((await send(url.pathname)).status,201);
  const done=await get('/zapi/groups/71/items/'+upload+'/file',{method:'POST',headers:{'If-None-Match':'*','Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({upload:auth.uploadKey})});
  assert.equal(done.status,204);
  assert.deepEqual(Buffer.from(await (await get('/groups/71/files/'+upload)).arrayBuffer()),bytes);
  assert.equal((await get('/groups/72/files/'+upload)).status,404);
  const tag = 'Shared label', color = [{name:tag,color:'#123456'}];
  for (const scope of ['users/1','groups/71','groups/72']) {
    const url = '/zapi/'+scope+'/items/'+item;
    const {version} = await (await get(url)).json();
    assert.equal((await get(url,{method:'PATCH',headers:{'Content-Type':'application/json','If-Unmodified-Since-Version':String(version)},
      body:JSON.stringify({tags:[{tag}]})})).status,204);
    assert.equal((await get('/zapi/'+scope+'/settings/tagColors',{method:'PUT',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({value:color})})).status,204);
  }
  async function deleteGroupTag(id: number) {
    const url='/zapi/groups/'+id+'/tags';
    const version=(await get(url)).headers.get('Last-Modified-Version')!;
    return get(url+'?'+new URLSearchParams({tag}),{method:'DELETE',headers:{'If-Unmodified-Since-Version':version}});
  }
  assert.equal((await deleteGroupTag(71)).status,204);
  assert.deepEqual((await (await get('/zapi/groups/71/items/'+item)).json()).data.tags,[]);
  assert.equal((await get('/zapi/groups/71/settings/tagColors')).status,404);
  grant(account,false);
  assert.equal((await deleteGroupTag(72)).status,403);
  for (const scope of ['users/1','groups/72']) {
    assert.deepEqual((await (await get('/zapi/'+scope+'/items/'+item)).json()).data.tags,[{tag}]);
    assert.deepEqual((await (await get('/zapi/'+scope+'/settings/tagColors')).json()).value,color);
  }
  assert.equal((await get('/groups/71/api/collections',format)).status,403);
  assert.equal((await get('/zapi/groups/71/items/'+item)).status,200);
  assert.equal((await (await get('/zapi/groups/71')).json()).data.libraryEditing,'none');
  grant(123,true);
  assert.equal((await get('/groups/71/api/collections',format)).status,403);
  assert.equal((await get('/groups/71/files/'+file)).status,403);
  assert.equal((await fetch(signedGroupFile)).status,403);
});

test('group publication bypasses unrelated discovery and late grants cannot override revocation', {timeout:10000}, async t => {
  const root=mkdtempSync(join(tmpdir(),'zotpub-group-verify-'));
  seed(root);
  for (const id of [71,72]) seed(join(root,'groups',String(id)),id);
  const db=openLibrary(root);
  const slow = Promise.withResolvers<void>(), blocked = Promise.withResolvers<void>();
  const stale = Promise.withResolvers<void>(), inFlight = Promise.withResolvers<void>();
  let hold71 = false, files71 = true;
  const requests:string[] = [];
  const cloud:typeof fetch = async value=>{
    const path=new URL(String(value)).pathname;
    requests.push(path);
    if (path==='/keys/current') return Response.json({userID:account,access:{groups:{all:{library:true,write:true}}}});
    if (path==='/users/47/groups') return Response.json({71:1,72:2});
    const id=Number(path.split('/').at(-1));
    assert.ok([71,72].includes(id));
    const data = {id,name:'Group '+id,members:[account],libraryReading:'members',libraryEditing:'members',
      fileEditing:id===71 && !files71 ? 'admins' : 'members'};
    if (id===72) { blocked.resolve(); await slow.promise; }
    if (id===71 && hold71) { inFlight.resolve(); await stale.promise; }
    return Response.json({id,version:1,data});
  };
  const manager=groupLibraries(db,root,{apiKey:'fixture',files:true},undefined,cloud);
  t.after(async()=>{
    slow.resolve(); stale.resolve();
    await manager.close(); manager.closeDatabases(); db.close();
    rmSync(root,{recursive:true,force:true});
  });
  const discovery=manager.verifiedImport();
  await blocked.promise;
  const count=requests.length;
  const runtime=await manager.require(71,'filesWrite');
  assert.equal(runtime.dataDir,join(root,'groups','71'));
  const check=await manager.verifiedImport({id:71,account});
  assert.deepEqual(check?.groups.map(g=>g.id),[71]);
  assert.deepEqual(requests.slice(count),['/keys/current','/groups/71','/keys/current','/groups/71']);
  files71=false;
  await assert.rejects(manager.require(71,'write'),{status:403});
  slow.resolve();
  assert.equal((await discovery)?.groups.find(g=>g.id===71)?.filesWrite,false);
  assert.equal((await manager.list()).find(e=>e.group.id===71)?.writable,false);
  assert.equal((await manager.require(72,'write')).dataDir,join(root,'groups','72'));

  files71=true;
  hold71=true;
  const pending=manager.require(71,'write');
  await inFlight.promise;
  const remaining={id:72,name:'Group 72',version:1,permissions:{read:true,write:true,filesRead:true,filesWrite:true}};
  manager.verified([remaining],account);
  stale.resolve();
  await assert.rejects(pending,{status:403});
  await assert.rejects(manager.require(71,'read'),{status:403});
  assert.deepEqual((await manager.list()).map(e=>e.group.id),[72]);
});

test('a background metadata lookup cannot publish after the exact group loses file permission', async t => {
  const root=mkdtempSync(join(tmpdir(),'zotpub-group-review-')), dir=join(root,'groups','71');
  seed(root);
  seed(dir,71);
  const db=openLibrary(root), groupDB=openLibrary(dir);
  const record={itemType:'journalArticle',title:'Freshwater ecosystem changes and research methods',DOI:'10.1234/water'};
  groupDB.exec('DELETE FROM attachments; DELETE FROM items');
  groupDB.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?)').run(item,JSON.stringify(record),'2026-01-01');
  groupDB.close();
  const paths:string[]=[];
  let editable=true;
  const cloud:typeof fetch=async input=>{
    const path=new URL(String(input)).pathname;
    paths.push(path);
    if (path==='/keys/current') return Response.json({userID:account,access:{groups:{71:{library:true,write:true}}}});
    assert.equal(path,'/groups/71');
    return Response.json({id:71,version:1,data:{id:71,name:'Current',members:[account],libraryEditing:'members',
      fileEditing:editable?'members':'admins'}});
  };
  const manager=groupLibraries(db,root,{apiKey:'fixture',files:true},undefined,cloud);
  t.after(async()=>{
    await manager.close(); manager.closeDatabases(); db.close();
    rmSync(root,{recursive:true,force:true});
  });
  t.mock.method(globalThis,'fetch',async (_url:unknown,init:RequestInit)=>{
    assert.equal(init.body,record.DOI);
    editable=false;
    return Response.json([{...record,date:'2025'}]);
  });
  const runtime=await manager.require(71,'read');
  await runtime.metadataReview.run();
  assert.equal(editable,false);
  assert.deepEqual(paths,['/keys/current','/groups/71','/keys/current','/groups/71']);
  assert.equal(runtime.db.prepare('SELECT item FROM nas_metadata_reviews').get(),undefined);
  assert.equal(runtime.metadataReview.ready().size,0);
  await assert.rejects(manager.require(71,'filesWrite'),{status:403});
});

test('only the paired, approved personal switch starts the registered group worker and revocation stops it', async t => {
  const root=mkdtempSync(join(tmpdir(),'zotpub-group-workers-')), dir=join(root,'groups','71');
  t.after(() => rmSync(root,{recursive:true,force:true}));
  seed(root);
  mkdirSync(dir,{recursive:true});
  const groupDB=openLibrary(dir);
  ensureWebVersions(groupDB);
  groupDB.exec(scopeTable);
  groupDB.prepare('INSERT INTO zotpub_library_scope VALUES(71,?)').run('Group 71');
  groupDB.close();
  const db=openLibrary(root);
  t.after(() => db.close());
  db.exec("CREATE TABLE zotero_sync_state(id INTEGER PRIMARY KEY,enabled INTEGER,approved INTEGER,account INTEGER);INSERT INTO zotero_sync_state VALUES(1,0,1,47)");
  const grant={id:71,name:'Group 71',version:1,permissions:{read:true,write:true,filesRead:true,filesWrite:true}};
  const remote='REMATE22',requests:string[]=[];
  let version = 1;
  const cloud:typeof fetch=async input=>{
    const u=new URL(String(input));
    requests.push(u.pathname);
    if(u.pathname==='/keys/current') return Response.json({userID:account,access:{user:{library:true,write:true,notes:true,files:true},
      groups:{all:{library:true,write:true}}}});
    if(u.pathname==='/groups/71') return Response.json({id:71,version:1,data:{id:71,name:'Group 71',members:[account],libraryEditing:'members',fileEditing:'members'}});
    assert.match(u.pathname,/^\/groups\/71\/(collections|items)$/);
    const books=u.pathname.endsWith('/items');
    const value = u.searchParams.get('format')==='versions' ? books ? {[remote]:version} : {} :
      [{key:remote,version,data:{key:remote,itemType:'book',title:'Group remote '+version}}];
    return Response.json(value,{headers:{'Last-Modified-Version':String(version)}});
  };
  const manager=groupLibraries(db,root,{apiKey:'fixture',files:true},async()=>({userID:account,groups:[grant]}),cloud);
  t.after(async()=>{await manager.close();manager.closeDatabases();});
  manager.verified([grant],account);
  assert.deepEqual(manager.inheritedGroups(),[{id:71,name:'Group 71'}]);
  db.exec('INSERT INTO zotpub_group_preferences VALUES(71,0,NULL)');
  assert.deepEqual(manager.inheritedGroups(),[]);
  db.exec('DELETE FROM zotpub_group_preferences WHERE id=71');
  const runtime=await manager.require(71,'read');
  assert.equal(runtime.zoteroSync?.status.enabled,false);
  db.exec('UPDATE zotero_sync_state SET enabled=1');
  manager.updateOpened();
  await runtime.zoteroSync?.settle();
  assert.equal(runtime.zoteroSync?.status.phase,'Up to date',runtime.zoteroSync?.status.detail);
  assert.equal(runtime.db.prepare("SELECT json_extract(data,'$.title') AS title FROM items WHERE id=?").get(remote)?.title,'Group remote 1');
  assert.equal(db.prepare('SELECT 1 FROM items WHERE id=?').get(remote),undefined);
  assert.ok(requests.includes('/groups/71/collections'));
  version++;
  manager.verified([{...grant,permissions:{...grant.permissions,filesWrite:false}}],account);
  assert.deepEqual(manager.inheritedGroups(),[]);
  assert.equal(runtime.zoteroSync?.status.enabled,false);
  assert.match(manager.status(71)?.detail || '',/read and write/);
  assert.equal((await manager.require(71,'read')).db,runtime.db);
  assert.equal(runtime.db.prepare("SELECT json_extract(data,'$.title') AS title FROM items WHERE id=?").get(remote)?.title,'Group remote 1');
  manager.verified([grant],account);
  await runtime.zoteroSync?.settle();
  assert.equal(runtime.zoteroSync?.status.enabled,true);
  assert.equal(runtime.db.prepare("SELECT json_extract(data,'$.title') AS title FROM items WHERE id=?").get(remote)?.title,'Group remote 2');
  manager.verified([],account);
  assert.equal(runtime.zoteroSync?.status.enabled,false);
  await assert.rejects(manager.require(71,'read'),/lacks access/);
  manager.verified([grant],999);
  assert.deepEqual(manager.inheritedGroups(),[]);
  assert.equal(runtime.zoteroSync?.status.enabled,false);
});

test('a group-only key enables and confirms its imported group without approving My Library', async t => {
  const root=mkdtempSync(join(tmpdir(),'zotpub-group-only-')), dir=join(root,'groups','71'), secret='k'.repeat(48);
  t.after(() => rmSync(root,{recursive:true,force:true}));
  seed(root);
  mkdirSync(dir,{recursive:true});
  const db=openLibrary(dir);
  ensureWebVersions(db);
  db.exec(scopeTable);
  db.prepare('INSERT INTO zotpub_library_scope VALUES(71,?)').run('Group 71');
  db.close();
  const stub=join(root,'group-only.mjs'), log=join(root,'requests');
  writeFileSync(log,'');
  writeFileSync(stub,`import {appendFileSync} from 'node:fs';
    globalThis.fetch=async (input,init={}) => {
      const u=new URL(input);
      appendFileSync(process.env.REQUEST_LOG,(init.method || 'GET')+' '+u.pathname+'\\n');
      if(u.origin!=='https://api.zotero.org') throw new Error('Unexpected remote endpoint');
      if(u.pathname==='/keys/current') return Response.json({userID:47,username:'group-user',
        access:{user:{library:false,notes:false,write:false,files:false},groups:{71:{library:true,write:true}}}});
      if(u.pathname==='/users/47/groups') return Response.json({71:1});
      if(u.pathname==='/groups/71') return Response.json({id:71,version:1,data:{id:71,name:'Group 71',
        members:[47],libraryReading:'members',libraryEditing:'members',fileEditing:'members'}});
      if(!['/groups/71/items','/groups/71/collections'].includes(u.pathname) || (init.method && init.method!=='GET'))
        throw new Error('Unexpected remote operation '+u.pathname);
      const items=u.pathname.endsWith('/items');
      const data=u.searchParams.get('format')==='versions' ? items?{PAPER222:1}:{} :
        [{key:'PAPER222',version:1,data:{key:'PAPER222',itemType:'book',title:'Only in the group'}}];
      return Response.json(data,{headers:{'Last-Modified-Version':'1'}});
    };`);
  async function start() {
    const child=spawn(process.execPath,['--import',stub,fileURLToPath(new URL('./http.ts',import.meta.url))],{
      env:{...process.env,APP_DATA:root,LIBRARY_TOKEN:secret,PORT:'0',BIND_HOST:'127.0.0.1',APP_ORIGIN:'',
        ZOTERO_API_KEY:'group-only-fixture',REQUEST_LOG:log},stdio:['ignore','pipe','pipe']});
    const exited=once(child,'exit');
    const stop=async()=>{if(child.exitCode===null && !child.killed)child.kill('SIGTERM');await exited;};
    t.after(stop);
    const line=await Promise.race([once(child.stdout,'data').then(([msg])=>String(msg)),exited.then(()=>'')]);
    const port=/port (\d+)/.exec(line)?.[1];
    assert.ok(port,line);
    return {stop, request:(path:string,method='GET',body?:unknown)=>fetch('http://127.0.0.1:'+port+path,{method,
      headers:{authorization:'Bearer '+secret,...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined})};
  }
  let live=await start();
  const endpoint='/groups/71/api/zotero-sync', groupItem='/zapi/groups/71/items/PAPER222';
  async function settled() {
    const deadline=Date.now()+5000;
    for (;;) {
      const state=await (await live.request(endpoint)).json();
      if(!state.busy || Date.now()>=deadline) return state;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
  }
  assert.equal((await (await live.request(endpoint)).json()).enabled,false);
  assert.equal((await live.request(groupItem)).status,404);
  assert.equal((await live.request(endpoint,'PUT',{enabled:true})).status,200);
  const first=await settled();
  assert.equal(first.phase,'Review first sync',first.detail);
  assert.equal(first.comparison.downloads,1);
  assert.equal((await live.request(groupItem)).status,404);
  await live.request(endpoint,'POST',{reviewToken:'unrelated-token'});
  assert.equal((await settled()).review,true);
  await live.request(endpoint,'POST',{reviewToken:first.comparison.token});
  assert.equal((await settled()).phase,'Up to date');
  assert.equal((await (await live.request(groupItem)).json()).data.title,'Only in the group');
  await live.stop();
  live=await start();
  const restored=await settled();
  assert.equal(restored.enabled,true);
  assert.equal(restored.review,false);
  const personal=await (await live.request('/api/zotero-sync')).json();
  assert.equal(personal.enabled,false);
  assert.equal((await live.request('/zapi/users/1/items/PAPER222')).status,404);
  const catalog=openLibrary(root);
  const localGroup=openLibrary(dir);
  try {
    assert.deepEqual({...catalog.prepare('SELECT account,approved,enabled FROM zotero_sync_state WHERE id=1').get()},
      {account:null,approved:0,enabled:0});
    assert.deepEqual({...localGroup.prepare('SELECT account,approved,enabled FROM zotero_sync_state WHERE id=1').get()},
      {account:47,approved:1,enabled:1});
  } finally { catalog.close(); localGroup.close(); }
  assert.doesNotMatch(readFileSync(log,'utf8'),/\/users\/47\/(items|collections)/);
});
