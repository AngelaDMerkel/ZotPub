import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connector } from './connector.ts';
import { openBoundLibrary } from './bind-library.ts';
import { verifySQLiteStorage } from './sqlite-storage.ts';

test('the two-process WAL check is independent of the catalog and cleans up on failure', t => {
  const root = mkdtempSync(join(tmpdir(),'zotpub-probe-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'.zotpub-new-library'),'');
  const path = process.env.PATH;
  try {
    process.env.PATH = root; // Simulate an unavailable import worker.
    assert.throws(()=>openBoundLibrary(root),{code:'ENOENT'});
    assert.deepEqual(readdirSync(root),['.zotpub-new-library']);
  } finally { process.env.PATH = path; }
  verifySQLiteStorage(root);
  assert.deepEqual(readdirSync(root),['.zotpub-new-library']);
});

test('a fresh bind directory requires explicit initialization, then reopens as the same library', t => {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-mount-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => openBoundLibrary(root), /Check the bind mount/);
  assert.deepEqual(readdirSync(root), []);
  writeFileSync(join(root, '.zotpub-new-library'), '');
  const db = openBoundLibrary(root);
  db.prepare("INSERT INTO collections(id,name) VALUES('EXAMPLE1','Existing collection')").run();
  db.close();
  assert.ok(!readdirSync(root).includes('.zotpub-new-library'));
  const reopened = openBoundLibrary(root);
  assert.equal(reopened.prepare('SELECT name FROM collections').get()?.name, 'Existing collection');
  reopened.exec("CREATE TABLE zotpub_library_scope(groupID INTEGER PRIMARY KEY,name TEXT); INSERT INTO zotpub_library_scope VALUES(13,'Group')");
  reopened.close();
  assert.throws(() => openBoundLibrary(root), /for this library/);
  assert.throws(() => openBoundLibrary(root, 14), /for this library/);
  openBoundLibrary(root, 13).close();
  const wrong = join(root, 'wrong');
  mkdirSync(wrong);
  writeFileSync(join(wrong, 'library.sqlite'), '');
  assert.throws(() => openBoundLibrary(wrong), /recognized ZotPub database/);
});

test('a populated catalog cannot initialize a replacement for missing or symlinked managed storage', t => {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-populated-mount-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'.zotpub-new-library'),'');
  const db = openBoundLibrary(root);
  db.prepare("INSERT INTO items(id,data,updated) VALUES('ITEMAAAA','{}','2025-01-01')").run();
  db.prepare("INSERT INTO attachments VALUES('FILEAAAA','ITEMAAAA','paper.pdf','application/pdf','files/paper.pdf')").run();
  db.close();
  renameSync(join(root,'files'),join(root,'offline'));
  assert.throws(() => openBoundLibrary(root), /Check the bind mount or restore/);
  assert.ok(!readdirSync(root).includes('files'));
  symlinkSync(join(root,'offline'),join(root,'files'));
  assert.throws(() => openBoundLibrary(root), /Check the bind mount or restore/);
});

test('a disconnected files directory cannot be recreated by a Connector save', async t => {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-detached-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  writeFileSync(join(root,'.zotpub-new-library'), '');
  const db = openBoundLibrary(root);
  t.after(() => db.close());
  renameSync(join(root,'files'), join(root,'detached'));
  const upload = () => connector(new Request('http://nas/connector/saveStandaloneAttachment', {
    method:'POST', body:'%PDF-test', headers:{
      'Content-Type':'application/pdf', 'X-Metadata':JSON.stringify({sessionID:'capture',url:'https://example.org/a.pdf'}),
    },
  }), db, root);
  await assert.rejects(upload, {status:503});
  assert(!readdirSync(root).includes('files'));
  assert.equal(db.prepare('SELECT count(*) n FROM items').get()!.n, 0);
  renameSync(join(root,'detached'), join(root,'files'));
  assert.equal((await upload()).status, 201);
});
