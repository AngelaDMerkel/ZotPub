import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openLibrary } from './library.ts';
import type { LibraryRuntime } from './library-runtime.ts';
import { needsMetadata } from './metadata-review.ts';
import { applyPDFCitation, previewPDFCitation } from './pdf-citation.ts';
import { currentIndex } from './web-read.ts';
import { webWrite } from './web-write.ts';

test('review filters standalone PDFs and incomplete native bibliographic fields', () => {
  const attachment = {itemType:'attachment', linkMode:'imported_file', filename:'Paper.PDF'};
  assert(needsMetadata(attachment));
  for (const override of [{parentItem:'PARENT01'}, {deleted:1}, {linkMode:'linked_url'}]) {
    assert(!needsMetadata({...attachment,...override}));
  }
  const chapter = {itemType:'bookSection', title:'Introduction', creators:[{name:'A. Smith'}], date:'2022'};
  assert(needsMetadata(chapter));
  assert(!needsMetadata({...chapter, bookTitle:'A history of libraries'}));
  const legalCase = {itemType:'case',caseName:'Smith v. Jones',dateDecided:'2023',creators:[{name:'Court'}]};
  assert(!needsMetadata(legalCase));
  assert(!needsMetadata({itemType:'note',note:'A standalone note'}));
});

test('a DOI works without a file, proposes a populated date, and saves only selected fields', async t => {
  const dir = mkdtempSync(join(tmpdir(),'doi-correction-'));
  const db = openLibrary(dir), lib = {dataDir:dir,db} as LibraryRuntime;
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const key = 'ARTICLE1', DOI = '10.5555/test';
  const title = 'Changes in the library catalog';
  const parent = {key,itemType:'journalArticle',title,DOI,date:'2002-01-01',publicationTitle:'Library Studies',
    creators:[{creatorType:'author',firstName:'A.',lastName:'Smith'}]};
  const added = await webWrite(new Request('http://library/users/1/items',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify([parent])}),db,dir);
  assert.deepEqual((await added!.json()).failed,{});
  let returnedDOI = DOI;
  t.mock.method(globalThis,'fetch',async (url:URL,init:RequestInit)=>{
    assert.equal(url.pathname,'/search');assert.equal(init.body,DOI);
    return Response.json([{...parent,DOI:returnedDOI,date:'2002-08-01',language:'en'}]);
  });
  const preview = () => previewPDFCitation(lib,key,new AbortController().signal,true);
  const before = await preview(), stale = await preview();
  assert.deepEqual(before.current,{date:'2002-01-01',language:''});
  assert.equal(before.options.date[0].value,'2002-08-01');
  assert(!before.options.publicationTitle);
  returnedDOI = '10.5555/other';
  assert.deepEqual((await preview()).options,{});
  returnedDOI = DOI;
  applyPDFCitation(lib,key,before.token,['language'],{language:0},true);
  assert.equal(currentIndex(db).items.get(key)?.data.date,parent.date);
  assert.throws(()=>applyPDFCitation(lib,key,stale.token,['date'],{date:0},true),/changed/);
  const fresh = await preview();
  applyPDFCitation(lib,key,fresh.token,['date'],{date:0},true);
  assert.equal(currentIndex(db).items.get(key)?.data.date,'2002-08-01');
  assert.equal(currentIndex(db).items.get(key)?.data.language,'en');
});
