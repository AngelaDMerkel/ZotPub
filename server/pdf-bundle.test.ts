import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLibrary } from './library.ts';
import { ensureWebVersions, objectVersion } from './web-versions.ts';
import { bundlePayload, pdfBundle } from './pdf-bundle.ts';
import { webWrite } from './web-write.ts';
import { mergeItems } from './item-merge.ts';
import { cleanDeletedFiles } from './managed-files.ts';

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
