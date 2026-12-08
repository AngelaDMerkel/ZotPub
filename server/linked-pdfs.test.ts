import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openLibrary, libraryTransaction } from './library.ts';
import { itemWrite } from './library-writer.ts';
import { linkedPDFs } from './linked-pdfs.ts';
import { ensureWebVersions } from './web-versions.ts';
import { webEntity } from './web-read.ts';

const bytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\nstartxref\n29\n%%EOF\n');
function fixture(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'linked-pdfs-'));
  const db = openLibrary(dir);
  ensureWebVersions(db);
  t.after(() => { db.close(); rmSync(dir,{force:true,recursive:true}); });
  function put(key: string, data: Record<string,unknown>) {
    libraryTransaction(db,() => itemWrite(db,key,data,false,undefined));
  }
  put('PARENT01',{itemType:'journalArticle',title:'Study'});
  put('LINK0001',{itemType:'attachment',linkMode:'linked_url',title:'Original.pdf',
    url:'https://publisher.example/download/1',parentItem:'PARENT01',contentType:'application/pdf',
    note:'Attachment note',tags:[{tag:'fieldwork'}]});
  const enable = (value: boolean) => db.prepare("INSERT OR REPLACE INTO web_settings VALUES('nasDownloadLinkedPDFs',?,1)").run(String(value));
  return {dir,db,put,enable};
}

test('converts verified linked PDFs atomically, preserving parentage, metadata, child keys and retries', async t => {
  const {dir,db,put,enable} = fixture(t);
  const worker = linkedPDFs(db,dir,async()=>{});
  t.after(()=>worker.close());
  assert.deepEqual(worker.jobs(),[]);
  enable(true);
  const [job] = worker.jobs();
  assert.throws(()=>worker.replace(job.key,job.token,Buffer.from('<html>Sign in</html>')),/complete PDF/);
  assert.throws(()=>worker.replace(job.key,job.token,bytes.subarray(0,-8)),/complete PDF/);
  put(job.key,{title:'Updated.pdf'});
  assert.throws(()=>worker.replace(job.key,job.token,bytes),/changed/);
  const [current] = worker.jobs();
  enable(false);
  assert.throws(()=>worker.replace(current.key,current.token,bytes),/paused/);
  enable(true);
  db.prepare("INSERT INTO items(id,data,updated) VALUES('NOTE0001',?,?)").run(
    JSON.stringify({itemType:'note',parentItem:job.key,note:'Child note'}),new Date().toISOString());
  const damaged = Buffer.from(bytes.toString().replace('startxref\n29','startxref\n12'));
  assert.throws(()=>worker.replace(current.key,current.token,damaged),/complete PDF/);
  const stored = worker.replace(current.key,current.token,bytes,'Publisher edition.pdf');
  assert.notEqual(stored,job.key);
  const item = webEntity(db,'items',stored)!.data;
  assert.equal(item.parentItem,'PARENT01');
  assert.equal(item.linkMode,'imported_url');
  assert.equal(item.url,job.url);
  assert.equal(item.filename,'Publisher edition.pdf');
  assert.equal(item.title,'Updated.pdf');
  assert.equal(item.note,'Attachment note');
  assert.deepEqual(item.tags,[{tag:'fieldwork'}]);
  assert.equal(webEntity(db,'items','NOTE0001')!.data.parentItem,stored);
  assert.equal(webEntity(db,'items',job.key)!.data.deleted,1);
  const file = db.prepare('SELECT path FROM attachments WHERE id=?').get(stored)!;
  assert.deepEqual(readFileSync(join(dir,String(file.path))),bytes);
  assert.throws(()=>worker.replace(current.key,current.token,bytes),/changed/);
  put(job.key,{deleted:0});
  assert.deepEqual(worker.jobs(),[]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM attachments').get()?.n,1);
});

test('background downloads pick up new links and preserve inaccessible, trashed and non-PDF records', async t => {
  const {dir,db,put,enable} = fixture(t);
  let attempts = 0, committed = 0;
  const worker = linkedPDFs(db,dir,async()=>{ committed++; },()=>true,async()=>true,15,
    async url => { attempts++; if (url.endsWith('/1')) throw new Error('403'); return {bytes}; });
  t.after(()=>worker.close());
  enable(true);
  for (const [key,url,mime,deleted] of [
    ['VALID001','https://publisher.example/full.pdf','',0],
    ['HTML0001','https://publisher.example/page','text/html',0],
    ['TRASH001','https://publisher.example/deleted.pdf','application/pdf',1],
  ] as const) put(key,{itemType:'attachment',url,linkMode:'linked_url',title:'Attachment',contentType:mime,deleted});
  for (let i=0; i<100 && !committed; i++) await delay(15);
  assert.equal(committed,1);
  assert.equal(attempts,2);
  assert.deepEqual(worker.jobs().map(j=>j.key),['LINK0001']);
  assert.equal(webEntity(db,'items','VALID001')?.data.deleted,1);
  assert.equal(webEntity(db,'items','HTML0001')?.data.deleted || 0,0);
  put('PARENT01',{deleted:1});
  assert.deepEqual(worker.jobs(),[]);
});

test('a browser upload is bound to its original library and an active write grant', async t => {
  const a = fixture(t), b = fixture(t);
  let writable = true;
  const first = linkedPDFs(a.db,a.dir,async()=>{});
  const second = linkedPDFs(b.db,b.dir,async()=>{},()=>writable);
  t.after(async()=>{ await first.close(); await second.close(); });
  a.enable(true);
  b.enable(true);
  const [original] = first.jobs(), [other] = second.jobs();
  assert.notEqual(original.token,other.token);
  assert.throws(()=>second.replace(original.key,original.token,bytes),/changed/);
  writable = false;
  assert.throws(()=>second.replace(other.key,other.token,bytes),/paused/);
  assert.equal(b.db.prepare('SELECT count(*) AS n FROM attachments').get()?.n,0);
  writable = true;
  b.put('PARENT01',{deleted:1});
  assert.throws(()=>second.replace(other.key,other.token,bytes),/changed/);
});

test('restoring an explicitly standalone link does not create a second stored copy', async t => {
  const {dir,db,put,enable} = fixture(t);
  put('STAND001',{itemType:'attachment',linkMode:'linked_url',parentItem:false,
    url:'https://publisher.example/report.pdf',title:'Report'});
  const worker=linkedPDFs(db,dir,async()=>{});
  t.after(()=>worker.close());
  enable(true);
  const job=worker.selected('STAND001')!;
  worker.replace(job.key,job.token,bytes);
  put(job.key,{deleted:0});
  assert.equal(worker.selected(job.key),undefined);
});

test('an opted-in worker renews an expired group grant before retrieving files',async t=>{
  const {dir,db,enable}=fixture(t);
  let permitted=false, downloads=0, stored=0;
  const worker=linkedPDFs(db,dir,async()=>{stored++;},()=>permitted,async()=>{permitted=true;return true;},10,
    async()=>{assert.equal(permitted,true);downloads++;return {bytes};});
  t.after(()=>worker.close());
  enable(true);
  for(let i=0;i<100 && !stored;i++) await delay(15);
  assert.equal(downloads,1);
  assert.equal(stored,1);
});
