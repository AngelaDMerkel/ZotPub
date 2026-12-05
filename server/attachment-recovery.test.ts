import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openLibrary } from './library.ts';
import { ensureWebVersions } from './web-versions.ts';
import { inspectMissingFiles, restoreMissingFiles } from './pdf-bundle.ts';

const md5 = (path: string) => createHash('md5').update(readFileSync(path)).digest('hex');
function setup(t: TestContext, working = false) {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-file-recovery-'));
  const db = openLibrary(root);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  ensureWebVersions(db);
  const key = 'ATTACH02';
  db.prepare("INSERT INTO items(id,data,updated) VALUES('PARENT01','{\"itemType\":\"book\"}','2025-01-01')").run();
  const primary = 'files/2020/readable paper.pdf';
  db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(key,'PARENT01','original.pdf','application/pdf',primary);
  const path = join(root, 'authenticated-download');
  if (!working) writeFileSync(path, 'verified PDF bytes');
  else {
    db.prepare('INSERT INTO zotero_pdf_working VALUES(?,?,?,?,?)').run(key, 'original.pdf','sha','md5','tree');
    db.prepare('INSERT INTO zotero_pdf_directories VALUES(?,?)').run(key,'files/companions/attachment02');
    for (const member of ['images/1.png', 'notes.txt']) {
      db.prepare('INSERT INTO zotero_pdf_members VALUES(?,?,?,?)').run(key,member,'files/companions/attachment02/' + member,'test');
    }
    execFileSync('python3', ['-c',
      'import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("published.pdf","verified PDF bytes"); z.writestr("images/1.png","image"); z.writestr("notes.txt","notes"); z.close()',path]);
  }
  return {root, db, key, primary, source: {path, md5: md5(path), archivePrimary: working ? 'published.pdf' : undefined}};
}

test('recovers a missing primary and companion directory at registered paths, with concurrent edits and retries', async t => {
  const {db, root, key, primary, source} = setup(t, true);
  const plan = (await inspectMissingFiles(db,root,key))!;
  assert.deepEqual(plan.missing.map(x => x.member), [null,'images/1.png','notes.txt']);
  await restoreMissingFiles(db,root,plan,source);
  assert.equal(readFileSync(join(root,primary),'utf8'),'verified PDF bytes');
  const dir = join(root,'files/companions/attachment02');
  assert.equal(readFileSync(join(dir,'images/1.png'),'utf8'),'image');
  assert.equal(readFileSync(join(dir,'notes.txt'),'utf8'),'notes');
  unlinkSync(join(dir,'images/1.png'));
  writeFileSync(join(root,primary),'edited primary');
  const inode = statSync(join(root,primary)).ino;
  writeFileSync(join(dir,'notes.txt'),'edited note');
  const partial = (await inspectMissingFiles(db,root,key))!;
  assert.deepEqual(partial.missing, [{member:'images/1.png',path:'files/companions/attachment02/images/1.png'}]);
  await restoreMissingFiles(db,root,partial,source,undefined,() => writeFileSync(join(dir,'images/1.png'),'racing local edit'));
  await restoreMissingFiles(db,root,partial,source);
  assert.equal(readFileSync(join(root,primary),'utf8'),'edited primary');
  assert.equal(statSync(join(root,primary)).ino,inode);
  assert.equal(readFileSync(join(dir,'notes.txt'),'utf8'),'edited note');
  assert.equal(readFileSync(join(dir,'images/1.png'),'utf8'),'racing local edit');
  assert.equal(await inspectMissingFiles(db,root,key),null);
  assert.equal(readdirSync(join(root,'files')).some(name => name.startsWith('.pdf-stage-')), false);
});

test('declines unavailable mounts, foreign catalogs, symlinks, permissions and changed owner directories', async t => {
  const {db, root, key, primary, source} = setup(t);
  const folder = dirname(join(root,primary));
  mkdirSync(folder);
  const plan = (await inspectMissingFiles(db,root,key))!;
  await assert.rejects(restoreMissingFiles(db,root,plan,{...source,md5:'0'.repeat(32)}), /checksum/);
  renameSync(folder,folder + '-old');
  mkdirSync(folder);
  await assert.rejects(restoreMissingFiles(db,root,plan,source), /directory changed/);
  rmSync(folder,{recursive:true});
  symlinkSync(folder+'-old',folder);
  await assert.rejects(inspectMissingFiles(db,root,key));
  unlinkSync(folder);
  renameSync(folder+'-old',folder);
  symlinkSync(join(root,'dangling'),join(root,primary));
  await assert.rejects(inspectMissingFiles(db,root,key),/not a regular file/);
  unlinkSync(join(root,primary));
  if (process.getuid?.() !== 0) {
    chmodSync(folder,0);
    try { await assert.rejects(inspectMissingFiles(db,root,key)); }
    finally { chmodSync(folder,0o700); }
  }
  renameSync(join(root,'files'),join(root,'detached'));
  mkdirSync(join(root,'files'));
  await assert.rejects(inspectMissingFiles(db,root,key),/mount changed/);
  rmSync(join(root,'files'),{recursive:true});
  renameSync(join(root,'detached'),join(root,'files'));
  renameSync(join(root,'library.sqlite'),join(root,'old.sqlite'));
  writeFileSync(join(root,'library.sqlite'),'foreign catalog');
  try { await assert.rejects(restoreMissingFiles(db,root,plan,source),/mount changed/); }
  finally {
    unlinkSync(join(root,'library.sqlite'));
    renameSync(join(root,'old.sqlite'),join(root,'library.sqlite'));
  }
  assert.equal(existsSync(join(root,primary)),false);
});

test('an interrupted verified transfer cleans its temporary slots after restart and retries', async t => {
  const {db,root,key,primary,source} = setup(t);
  const plan = (await inspectMissingFiles(db,root,key))!;
  const abort = new AbortController();
  await assert.rejects(restoreMissingFiles(db,root,plan,source,abort.signal,undefined,async () => abort.abort()), /abort/i);
  const script = fileURLToPath(new URL('../scripts/pdf_bundle.py',import.meta.url));
  execFileSync('python3',[script,'--migrate','--data',root], {env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}});
  assert.equal(readdirSync(join(root,'files')).some(name=>name.startsWith('.pdf-stage-')),false);
  assert.equal(existsSync(join(root,primary)),false);
  await restoreMissingFiles(db,root,plan,source);
  assert.equal(readFileSync(join(root,primary),'utf8'),'verified PDF bytes');
});

test('refuses changed staged bytes and restores both parts of an original legacy archive', async t => {
  const {db,root,key,primary,source} = setup(t);
  const plan = (await inspectMissingFiles(db,root,key))!;
  await assert.rejects(restoreMissingFiles(db,root,plan,source,undefined,undefined,async () => {
    const stage = readdirSync(join(root,'files')).find(name=>name.startsWith('.pdf-stage-repair-'))!;
    writeFileSync(join(root,'files',stage,'0'),'different bytes');
  }), /staged recovery bytes changed/);
  assert.equal(existsSync(join(root,primary)),false);

  const relative = 'files/original.zip';
  execFileSync('python3',['-c',
    'import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("paper.pdf","pdf"); z.writestr("notes.txt","notes"); z.close()',source.path]);
  const raw = readFileSync(source.path), sha = createHash('sha256').update(raw).digest('hex');
  db.prepare('INSERT INTO zotero_pdf_bundles VALUES(?,?,?,?,?)').run(key,'paper.pdf',relative,sha,'ignored');
  const legacy = (await inspectMissingFiles(db,root,key))!;
  assert.equal(legacy.kind,'legacy');
  assert.deepEqual(legacy.missing.map(x => x.member),[null,'']);
  await restoreMissingFiles(db,root,legacy,{...source,md5:md5(source.path),archivePrimary:'paper.pdf'});
  assert.equal(readFileSync(join(root,primary),'utf8'),'pdf');
  assert.deepEqual(readFileSync(join(root,relative)),raw);
});

test('a retry retires abandoned scratch and preserves a concurrent restorer’s active stage', async t => {
  const {db,root,key,primary,source} = setup(t);
  const scripts = fileURLToPath(new URL('../scripts/',import.meta.url));
  execFileSync('python3',['-B','-c',`import sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
import pdf_bundle
token='repair-'+'a'*32
with pdf_bundle.stage_folder(Path(sys.argv[2]),token,create=True) as fd:
    pdf_bundle.mark_stage(fd,token)
    with pdf_bundle.open_new(fd,'0') as f: f.write(b'incomplete')
`,scripts,root]);
  const orphan = join(root,'files','.pdf-stage-repair-'+'a'.repeat(32));
  const plan = (await inspectMissingFiles(db,root,key))!;
  let activeStage: string | undefined;
  await restoreMissingFiles(db,root,plan,source,undefined,undefined,async () => {
    assert.equal(existsSync(orphan),false);
    activeStage = readdirSync(join(root,'files')).find(name=>name.startsWith('.pdf-stage-repair-'));
    assert.ok(activeStage);
    await restoreMissingFiles(db,root,plan,source);
    assert.ok(existsSync(join(root,'files',activeStage)));
  });
  assert.equal(readFileSync(join(root,primary),'utf8'),'verified PDF bytes');
  assert.equal(existsSync(join(root,'files',activeStage!)),false);
});
