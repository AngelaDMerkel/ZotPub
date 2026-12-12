import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openLibrary } from './library.ts';
import { mockZotero } from './test-support/zotero.ts';
import { webEntity } from './web-read.ts';
import { webWrite } from './web-write.ts';
import { groupPermissions, verifyGroupAccess, ZoteroClient, type Fields } from './zotero-client.ts';
import { attachmentSync } from './zotero-files.ts';
import { createZoteroSync } from './zotero-sync.ts';

const grant = { library: true, write: true };
const member = { id: 19, name: 'Research group', owner: 7, members: [42], libraryEditing: 'members', fileEditing: 'members' };
function fixture() {
  const cloud = mockZotero(), requests: string[] = [];
  const key: Fields = { userID: 42, username: 'paired', access: { groups: { all: grant } } };
  const group = structuredClone(member);
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input)), path = url.pathname;
    requests.push((init.method || 'GET') + ' ' + path);
    if (url.hostname === 'storage.example') return cloud.fetcher(input, init);
    assert.equal(url.origin, 'https://api.zotero.org');
    if (path === '/keys/current') return Response.json(key);
    if (path === '/users/42/groups') return Response.json({ 19: 5, 20: 3 });
    if (path === '/groups/19') return Response.json({ id: 19, version: 5, data: group });
    if (path === '/groups/20') return Response.json({ id: 20, version: 3, data: { ...member, id: 20, members: [] } });
    assert(path.startsWith('/groups/19/'), 'request escaped group scope: ' + path);
    // The upstream test service models one standard library. Only this verified
    // group namespace is forwarded to it, including file authorizations.
    url.pathname = path.replace('/groups/19/', '/users/42/');
    return cloud.fetcher(url, init);
  };
  return { cloud, key, group, fetcher, requests };
}
test('group discovery intersects explicit and all-group grants with current role and file policy', async () => {
  const f = fixture();
  const access = await verifyGroupAccess({ apiKey: 'fixture', files: false }, new AbortController().signal, f.fetcher);
  assert.equal(access.userID, 42);
  assert.deepEqual(access.groups.map(g => g.id), [19]);
  assert.deepEqual(access.groups[0].permissions, { read: true, write: true, filesRead: true, filesWrite: true });
  for (const [grants, data, editable, files] of [
    [{ groups: { all: grant, 19: { library: true } } }, member, false, false],
    [{ groups: { 19: grant } }, { ...member, fileEditing: 'admins' }, true, false],
    [{ groups: { all: grant } }, { ...member, libraryEditing: 'admins' }, false, false],
    [{ groups: { all: grant } }, { ...member, admins: [42], libraryEditing: 'admins', fileEditing: 'none' }, true, false],
  ] as const) {
    const permissions = groupPermissions(grants, data, 42);
    assert(permissions.read);
    assert.equal(permissions.write, editable);
    assert.equal(permissions.filesWrite, files);
  }
});

test('direct publication checks bind the paired account, numeric ID, key grant and file policy', async () => {
  const f=fixture();
  const verify=(id:number, account:number)=>verifyGroupAccess({apiKey:'fixture',files:false},
    new AbortController().signal,f.fetcher,{id,account});
  await assert.rejects(verify(0,42));
  await assert.rejects(verify(19,0));
  assert.deepEqual(f.requests,[]);
  assert.deepEqual((await verify(19,99)).groups,[]);
  assert.deepEqual(f.requests.splice(0),['GET /keys/current']);
  f.group.fileEditing='admins';
  assert.equal((await verify(19,42)).groups[0].permissions.filesWrite,false);
  assert.deepEqual(f.requests.splice(0),['GET /keys/current','GET /groups/19']);
  f.key.access.groups[19]={library:false};
  await assert.rejects(verify(19,42),{status:403});
  assert.deepEqual(f.requests.splice(0),['GET /keys/current']);
  delete f.key.access.groups[19];
  f.group.id=20;
  await assert.rejects(verify(19,42),/invalid group metadata/);
  f.group.id=19;
  f.group.members=[];
  await assert.rejects(verify(19,42),{status:403});
});

test('a change to the groups inheriting personal sync requires a new confirmation', async t => {
  const root = mkdtempSync(join(tmpdir(),'personal-sync-')), db = openLibrary(root), cloud = mockZotero();
  let groups = [{id:19, name:'Research group'}];
  const sync = createZoteroSync(db,root,{apiKey:'fixture',files:false},
    {fetcher:cloud.fetcher, inheritedGroups:() => groups})!;
  t.after(async () => { await sync.close(); db.close(); rmSync(root,{recursive:true,force:true}); });
  cloud.save('AAAA2222', {itemType:'book',title:'Online'});
  sync.enable(true);
  await sync.settle();
  const before = sync.status.comparison!;
  assert.deepEqual(before.inheritedGroups,groups);
  groups = [{id:20,name:'Different group'}];
  sync.run(before.token);
  await sync.settle();
  const after = sync.status.comparison!;
  assert.deepEqual(after.inheritedGroups,groups);
  assert.notEqual(after.token,before.token);
  assert.equal(webEntity(db,'items','AAAA2222'), null);
  sync.run(after.token);
  await sync.settle();
  assert.equal(sync.status.phase,'Up to date',sync.status.detail);
  assert.equal(webEntity(db,'items','AAAA2222')!.data.title,'Online');
});

test('group sync isolates metadata, file URLs, relations, key mappings, read-only members and revoked access', async t => {
  const root = mkdtempSync(join(tmpdir(), 'group-sync-')), db = openLibrary(root), f = fixture();
  const config = { apiKey: 'fixture', groupID: 19, files: true };
  const access: boolean[] = [];
  const options = { fetcher: f.fetcher, confirmGroupOnFirstSync: true, files: attachmentSync(db, root),
    onGroupAccess: (permissions: { read: boolean }) => { access.push(permissions.read); } };
  db.exec("CREATE TABLE zotpub_library_scope(groupID INTEGER PRIMARY KEY,name TEXT NOT NULL); INSERT INTO zotpub_library_scope VALUES(19,'Research group')");
  const sync = createZoteroSync(db, root, config, options)!;
  t.after(async () => { await sync.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const write = async (data: Fields) => {
    const res = await webWrite(new Request('http://local/groups/19/items', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ version: webEntity(db, 'items', data.key)?.version || 0, ...data }]),
    }), db, root);
    assert.deepEqual((await res!.json()).failed, {});
  };
  await write({ key: 'custom-parent', itemType: 'book', title: 'Group original' });
  const prefix = 'http://zotero.org/groups/19/items/';
  const foreign = 'http://zotero.org/groups/20/items/custom-parent', personal = 'http://zotero.org/users/1/items/custom-parent';
  await write({ key: 'ANNTATE2', itemType: 'note', parentItem: 'custom-parent', note: [prefix + 'custom-parent', foreign, personal].join(' '),
    relations: { 'dc:relation': [prefix + 'custom-parent', foreign, personal] } });
  await write({ key: 'GRPPDF22', itemType: 'attachment', parentItem: 'custom-parent', linkMode: 'imported_file', contentType: 'application/pdf', filename: 'sample.pdf' });
  db.prepare("INSERT INTO attachments VALUES('GRPPDF22','custom-parent','sample.pdf','application/pdf','files/sample.pdf')").run();
  writeFileSync(join(root, 'files/sample.pdf'), '%PDF group');
  sync.enable(true);
  await sync.settle();
  assert.equal(sync.status.phase, 'Up to date', sync.status.detail);
  const parent = String(db.prepare("SELECT desktop FROM zotero_desktop_keys WHERE source='custom-parent'").get()!.desktop);
  const remote = f.cloud.items.get('ANNTATE2')!.data;
  assert.equal(remote.parentItem, parent);
  assert.equal(remote.note, [prefix + parent, foreign, personal].join(' '));
  assert.deepEqual(new Set(remote.relations['dc:relation']), new Set([prefix + parent, foreign, personal]));
  assert.deepEqual(f.cloud.files.get('GRPPDF22'), Buffer.from('%PDF group'));
  assert(f.requests.includes('POST /groups/19/items/GRPPDF22/file'));
  assert.throws(() => createZoteroSync(db, root, { ...config, groupID: 20 }, options), /different Zotero sync scope/);
  assert.throws(() => createZoteroSync(db, root, { apiKey: 'fixture', files: false }, options), /different Zotero sync scope/);

  const run = async () => { sync.run(); await sync.settle(); };
  f.key.access.groups.all = { library: true };
  unlinkSync(join(root,'files/sample.pdf'));
  const transfers = f.requests.length;
  await run();
  assert.equal(readFileSync(join(root,'files/sample.pdf'),'utf8'),'%PDF group');
  const repair = f.requests.slice(transfers);
  assert.ok(repair.includes('GET /groups/19/items/GRPPDF22/file'));
  assert.ok(repair.includes('GET /groups/19/items'));
  assert.ok(!repair.some(request => request.includes('/users/') || request.startsWith('POST ')));
  await write({ key: 'custom-parent', title: 'Pending NAS edit' });
  f.cloud.save('REMETE22', { itemType: 'book', title: 'Allowed download' });
  const before = f.cloud.writes.length;
  await run();
  assert.equal(f.cloud.writes.length, before);
  assert.equal(webEntity(db, 'items', 'REMETE22')!.data.title, 'Allowed download');
  assert.equal(webEntity(db, 'items', 'custom-parent')!.data.title, 'Pending NAS edit');
  assert.match(sync.status.detail, /read-only/);
  f.group.members = [];
  const count = f.requests.length;
  await run();
  assert.deepEqual(f.requests.slice(count), ['GET /keys/current', 'GET /groups/19']);
  assert.equal(access.at(-1), false);
  assert.equal(readFileSync(join(root, 'files/sample.pdf'), 'utf8'), '%PDF group');
  const client = new ZoteroClient(config, new AbortController().signal, f.fetcher);
  await assert.rejects(client.identify(), /no longer has access/);
  await assert.rejects(client.request('/items', { method: 'POST', body: '[]' }), /does not grant/);
});

test('a group merge redirects its own note links and ignores another group claiming the same key', async t => {
  const root = mkdtempSync(join(tmpdir(), 'group-merge-')), db = openLibrary(root), f = fixture();
  const old = 'AAAA2222', keep = 'BBBB2222', other = 'CCCC2222', note = 'DDDD2222';
  const uri = (group: number, key: string) => 'http://zotero.org/groups/' + group + '/items/' + key;
  const foreign = uri(20, old);
  db.exec("CREATE TABLE zotpub_library_scope(groupID INTEGER PRIMARY KEY,name TEXT NOT NULL); INSERT INTO zotpub_library_scope VALUES(19,'Research group')");
  const svc = createZoteroSync(db,root,{apiKey:'fixture',groupID:19,files:false},
    {fetcher:f.fetcher, confirmGroupOnFirstSync:true})!;
  t.after(async () => { await svc.close(); db.close(); rmSync(root,{recursive:true,force:true}); });
  f.cloud.save(old,{itemType:'book',title:'Old'});
  svc.enable(true);
  await svc.settle();
  assert.equal(svc.status.phase,'Up to date',svc.status.detail);
  const write = await webWrite(new Request('http://local/groups/19/items', { method:'POST',
    headers:{'Content-Type':'application/json'}, body:JSON.stringify([{version:0,key:note,itemType:'note',
      parentItem:old,note:uri(19,old)+' '+foreign,relations:{'dc:relation':[uri(19,old),foreign]}}]) }), db,root);
  assert.deepEqual((await write!.json()).failed,{});
  f.cloud.save(keep,{itemType:'book',title:'Keeper',relations:{'dc:replaces':uri(19,old)}});
  f.cloud.save(other,{itemType:'book',title:'Independent',relations:{'dc:replaces':foreign}});
  f.cloud.remove(old);
  svc.run();
  await svc.settle();
  assert.equal(svc.status.phase,'Up to date',svc.status.detail);
  const saved = f.cloud.items.get(note)!.data;
  assert.equal(saved.parentItem,keep);
  assert.equal(saved.note,uri(19,keep)+' '+foreign);
  assert.deepEqual(new Set(saved.relations['dc:relation']),new Set([uri(19,keep),foreign]));
  assert.equal(webEntity(db,'items',note)!.data.note,saved.note);
});
