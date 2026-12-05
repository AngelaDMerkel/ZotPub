import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './test-support/zotero.ts';
import { webEntity } from './web-read.ts';

test('a metadata-only sync reports a missing stored file and clears the notice after a backup restore', async t => {
  const f = fixture(t), key = 'BACK2222', filename = 'research.csv';
  await f.write({key,itemType:'attachment',filename,contentType:'text/csv',linkMode:'imported_file'});
  const path = join(f.dir,'files',filename);
  writeFileSync(path,'plot,value');
  f.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(key,key,filename,'text/csv','files/'+filename);
  assert.equal((await f.first()).phase,'Up to date');
  unlinkSync(path);
  const missing = await f.run();
  assert.equal(missing.phase,'Review needed');
  assert.match(missing.detail,/BACK2222.*research[.]csv.*NAS backup/);
  assert(!existsSync(path));
  assert.equal(f.cloud.items.get(key)!.data.deleted,undefined);
  writeFileSync(path,'plot,value');
  assert.equal((await f.run()).phase,'Up to date');
});

test('a remote deletion wins over a missing local snapshot member without resurrecting the attachment', async t => {
  const f = fixture(t,true), key = 'SNAP2233', contents = 'original HTML';
  const raw = execFileSync('python3',['-c',
    "import io,sys,zipfile; o=io.BytesIO(); z=zipfile.ZipFile(o,'w'); z.writestr('index.html','original HTML'); z.writestr('styles/theme.css','body{}'); z.close(); sys.stdout.buffer.write(o.getvalue())"]);
  f.cloud.files.set(key,raw);
  f.cloud.compressed.add(key);
  f.cloud.save(key,{itemType:'attachment',filename:'index.html',contentType:'text/html',linkMode:'imported_file',
    md5:createHash('md5').update(contents).digest('hex'),mtime:100});
  const initial = await f.first();
  assert.equal(initial.phase,'Up to date',initial.detail);
  const member = f.db.prepare('SELECT path FROM zotero_pdf_members WHERE id=?').get(key)!;
  const path = join(f.dir,String(member.path));
  assert.equal(readFileSync(path,'utf8'),'body{}');
  unlinkSync(path);
  f.cloud.remove(key);
  const deleted = await f.run();
  assert.equal(deleted.phase,'Up to date',deleted.detail);
  assert.equal(webEntity(f.db,'items',key)?.data.deleted,1);
  assert.equal(existsSync(path),false);
  assert.equal(f.cloud.items.size,0);
  await f.restart();
  await f.run();
  assert.equal(f.cloud.items.size,0);
  assert.equal(existsSync(path),false);
});
