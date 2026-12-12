import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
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

async function reviewLibrary(t: TestContext, item: Record<string, unknown>) {
  const dataDir = mkdtempSync(join(tmpdir(), 'citation-review-'));
  const db = openLibrary(dataDir);
  t.after(() => { db.close(); rmSync(dataDir, {recursive:true, force:true}); });
  const added = await webWrite(new Request('http://library/users/1/items', {method:'POST',
    headers:{'Content-Type':'application/json'}, body:JSON.stringify([item])}), db, dataDir);
  assert.deepEqual((await added!.json()).failed, {});
  return {db, dataDir} as LibraryRuntime;
}

test('a DOI works without a file, proposes a populated date, and saves only selected fields', async t => {
  const key = 'ARTICLE1', DOI = '10.5555/test';
  const title = 'Changes in the library catalog';
  const parent = {key,itemType:'journalArticle',title,DOI,date:'2002-01-01',publicationTitle:'Library Studies',
    creators:[{creatorType:'author',firstName:'A.',lastName:'Smith'}]};
  const lib = await reviewLibrary(t, parent);
  const {db} = lib;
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

test('reference lookup skips a wrong-type DOI result and uses the matching PMID', async t => {
  const parent = {key:'ARTICLE1', itemType:'journalArticle', title:'A history of library catalogs',
    DOI:'10.5555/lookup', PMID:'12345'};
  const library = await reviewLibrary(t, parent);
  let returnedDOI = parent.DOI;
  t.mock.method(globalThis, 'fetch', async (url:URL, init:RequestInit) => {
    assert.equal(url.pathname, '/search');
    if (init.body === parent.DOI) return Response.json([{...parent, itemType:'preprint', date:'2009'}]);
    assert.equal(init.body, parent.PMID);
    return Response.json([{...parent, DOI:returnedDOI, date:'2018', language:'en'}]);
  });
  const preview = () => previewPDFCitation(library, parent.key, new AbortController().signal, true);
  const review = await preview();
  assert.equal(review.options.date[0].value, '2018');
  assert.equal(review.options.date[0].sources[0].origin, 'PMID:12345');
  returnedDOI = '10.5555/unrelated';
  assert.deepEqual((await preview()).options, {});
});

test('an untitled webpage accepts only a verified match for its saved URL', async t => {
  const parent = {key:'WEBPAGE1', itemType:'webpage', title:'', url:'https://publisher.example/issue?id=7'};
  const library = await reviewLibrary(t, parent);
  let page = {...parent, title:'Library catalog'};
  t.mock.method(globalThis, 'fetch', async (url:URL, init:RequestInit) => {
    assert.equal(url.pathname, '/web');
    assert.equal(init.body, parent.url);
    return Response.json([page]);
  });
  const preview = () => previewPDFCitation(library, parent.key, new AbortController().signal, true);
  const review = await preview();
  assert.deepEqual(Object.keys(review.options), ['title']);
  assert.equal(review.options.title[0].value, page.title);
  for (const other of [{...page, url:'https://publisher.example/issue?id=8'}, {...page, url:''},
                       {...page, title:'Just a moment…'}]) {
    page = other;
    assert.deepEqual((await preview()).options, {});
  }
});
