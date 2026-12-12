import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { automaticCitations } from './automatic-citations.ts';
import { needsParser } from './test-support/citation-pdf.ts';
import { fixture } from './test-support/zotero.ts';
import { webEntity } from './web-read.ts';
import { metadataQueue } from './metadata-queue.ts';
import { createParentCitation } from './parent-citation.ts';
import { applyPDFCitation } from './pdf-citation.ts';
import { webVersion } from './web-versions.ts';
import type { LibraryRuntime } from './library-runtime.ts';

const title = 'Changes in high water along the coast', DOI = '10.5555/coast';
const creators = [
  { creatorType:'author', firstName:'Ada', lastName:'Lee' },
  { creatorType:'author', firstName:'Mei', lastName:'Chen' },
];
const record = { itemType:'journalArticle', title, DOI, creators, date:'2023', publicationTitle:'Coastal Studies' };

function paper(imprint: string[], contact = '', prose = '') {
  return execFileSync('python3', ['-B','-c',`import fitz,sys,json
doc=fitz.open()
page=doc.new_page()
page.insert_text((42,72),sys.argv[1],fontsize=20)
page.insert_text((80,110),'Ada Lee',fontsize=13)
page.insert_text((240,110),'Mei Chen',fontsize=13)
for i, line in enumerate(json.loads(sys.argv[2])):
    page.insert_text((42,140+16*i),line)
page.insert_text((42,200),'Abstract',fontsize=14)
page.insert_text((42,225),'We investigate how high water levels and heavy rain interact along the coast.')
page.insert_text((42,242),'Our field observations show that these estimates vary throughout the year.')
page.insert_text((42,280),'1 Introduction',fontsize=14)
page.insert_text((42,305),sys.argv[3])
sys.stdout.buffer.write(doc.tobytes())`, title, JSON.stringify([...imprint,contact].filter(Boolean)), prose]);
}

async function library(t: TestContext) {
  const { db, dir, write } = fixture(t);
  const requests: string[][] = [];
  t.mock.method(globalThis,'fetch',async (input:URL, init:RequestInit) => {
    const url = new URL(input);
    requests.push([url.pathname + url.search, String(init.body)]);
    if (init.body === DOI) return Response.json([record]);
    if (init.body === '123456') return Response.json([{...record, PMID:'123456', DOI:'10.5555/other', title:'A different study'}]);
    return Response.json([]);
  });
  const version = webVersion(db);
  db.prepare("INSERT INTO web_settings VALUES('nasRetrieveMetadata','true',?)").run(version);
  const queue = metadataQueue(db,dir,()=>{},{interval:600000});
  const catalog = {db,dataDir:dir} as LibraryRuntime;
  t.after(()=>queue.close());
  const item = (key:string) => webEntity(db,'items',key)!.data;
  async function attach(bytes:Buffer, parentItem?:string) {
    const key = 'FILE2222', filename = parentItem ? 'article.html' : 'article.pdf';
    const contentType = parentItem ? 'text/html' : 'application/pdf';
    await write({key, itemType:'attachment', linkMode:'imported_file', filename, contentType, parentItem});
    const path = 'files/' + filename;
    writeFileSync(join(dir,path),bytes);
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(key,parentItem || key,filename,contentType,path);
  }
  async function run() {
    const version = webVersion(db);
    const worker = automaticCitations(db,dir,async () => {});
    try { await Promise.all([worker.run(),queue.run()]); } finally { await worker.close(); }
    assert.equal(webVersion(db),version);
  }
  function approveParent() {
    assert.ok(!item('FILE2222').parentItem);
    const review = queue.openParents(['FILE2222']);
    assert.ok(queue.ready().has('FILE2222'));
    const parent = createParentCitation(catalog,{token:review.token,itemType:review.itemType,choices:{}});
    assert.equal(item('FILE2222').parentItem,parent.key);
    assert.ok(!queue.ready().has('FILE2222'));
    return item(parent.key);
  }
  return { write, item, attach, run, requests, queue, catalog, approveParent, bytes:() => {
    const path = db.prepare("SELECT path FROM attachments WHERE id='FILE2222'").get()!.path;
    return readFileSync(join(dir,String(path)));
  }};
}

test('background metadata keeps a two-author manuscript title local',needsParser,async t => {
  const f = await library(t);
  const pdf = paper([], '{alee,mchen}@example.org');
  await f.attach(pdf);
  await f.run();
  assert.deepEqual(f.requests,[]);
  const parent = f.approveParent();
  assert.equal(parent.title,title);
  assert.deepEqual(parent.creators,creators);
  assert.ok(!parent.DOI);
  assert.deepEqual(f.bytes(),pdf);
});

test('background lookup uses a wrapped cover DOI before a conflicting PMID',needsParser,async t => {
  const f = await library(t);
  const pdf = paper(['DOI: 10.5555/', 'COAST', 'PMID: 123456']);
  await f.attach(pdf);
  await f.run();
  assert.deepEqual(f.requests,[['/search?text=0', DOI]]);
  const parent = f.approveParent();
  assert.equal(parent.DOI,DOI);
  assert.equal(parent.publicationTitle,record.publicationTitle);
  assert.deepEqual(f.bytes(),pdf);
});

test('a saved snapshot proposes changes without applying them until approval',needsParser,async t => {
  const f = await library(t);
  await f.write({key:'PAPER222', itemType:'journalArticle',title});
  const html = Buffer.from(`<head><meta name="citation_title" content="${title}"><meta name="citation_doi" content="${DOI}"></head>`);
  await f.attach(html, 'PAPER222');
  await f.run();
  assert.deepEqual(f.requests,[['/search?text=0',DOI]]);
  assert.ok(!f.item('PAPER222').DOI && !f.item('PAPER222').publicationTitle);
  const proposal = f.queue.openFields('PAPER222');
  assert.equal(proposal.fields.DOI,DOI);
  assert.equal(proposal.fields.publicationTitle,record.publicationTitle);
  applyPDFCitation(f.catalog,proposal.key,proposal.token,['DOI'],{},true);
  assert.equal(f.item('PAPER222').DOI,DOI);
  assert.ok(!f.item('PAPER222').publicationTitle);
  assert.equal(f.item('FILE2222').parentItem,'PAPER222');
  assert.deepEqual(f.bytes(),html);
});

test('a DOI in Extra works without a file and leaves the existing text intact',async t => {
  const f = await library(t);
  const extra = 'Local notes\nDOI: https://doi.org/10.5555%2FCOAST?source=import';
  await f.write({key:'PAPER222', itemType:'journalArticle',title,extra});
  await f.run();
  assert.deepEqual(f.requests,[['/search?text=0',DOI]]);
  assert.equal(f.queue.openFields('PAPER222').fields.publicationTitle,record.publicationTitle);
  assert.ok(!f.item('PAPER222').publicationTitle);
  assert.equal(f.item('PAPER222').extra,extra);
});

test('unresolved identifiers never trigger a background title search',async t => {
  const f = await library(t);
  const unresolved = '10.5555/unresolved';
  await f.write({key:'PAPER222', itemType:'journalArticle', title, creators, DOI:unresolved});
  await f.run();
  assert.deepEqual(f.requests,[['/search?text=0',unresolved]]);
  assert.equal(f.item('PAPER222').DOI, unresolved);
  assert.ok(!f.item('PAPER222').publicationTitle);
  assert.equal(f.queue.ready().size,0);
});

test('a DOI mentioned in prose cannot file a PDF under another work with the same title',needsParser,async t => {
  const f = await library(t);
  await f.write({key:'PAPER222', ...record, creators:[{creatorType:'author',name:'Other team'}],
    volume:'12', pages:'1–10', language:'en'});
  await f.attach(paper([], '', 'Our methods build on a different study at doi:' + DOI));
  await f.run();
  assert.ok(!f.item('FILE2222').parentItem);
  assert.deepEqual(f.requests,[['/search?text=0',DOI]]);
  assert.ok(!f.queue.openParents(['FILE2222']).sources.some(source=>source.fields.DOI));
});
