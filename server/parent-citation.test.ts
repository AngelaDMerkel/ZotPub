import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openLibrary } from './library.ts';
import type { LibraryRuntime } from './library-runtime.ts';
import { createParentCitation, groupCitationWorks, previewParentCitation } from './parent-citation.ts';
import { currentIndex } from './web-read.ts';
import { webWrite } from './web-write.ts';

test('combine selected attachments once, preserving filing and children and rejecting stale reviews', async t => {
  const dataDir = mkdtempSync(join(tmpdir(),'zotpub-parent-'));
  const db = openLibrary(dataDir);
  t.after(()=>{ db.close(); rmSync(dataDir,{recursive:true,force:true}); });
  const library = {db,dataDir} as LibraryRuntime;
  async function write(kind: string, records: unknown[]) {
    const response = await webWrite(new Request('http://library/users/1/' + kind, {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(records),
    }),db,dataDir);
    assert.deepEqual((await response!.json()).failed,{});
  }
  await write('collections',[{key:'SHELF001',name:'Reports'},{key:'SHELF002',name:'Europe'}]);
  const first = 'ATTACH01', second = 'ATTACH02';
  const reports = [
    {itemType:'report',DOI:'10.5555/network',title:'Network access guidelines',date:'2017',creators:[{creatorType:'author',name:'Standards Council'}]},
    {itemType:'report',DOI:'10.5555/network',title:'Network access guidelines revised',reportNumber:'R-107'},
  ];
  t.mock.method(globalThis,'fetch',async (url: URL, init: RequestInit) => {
    assert.equal(url.pathname,'/web');
    return Response.json([reports[init.body === 'https://publisher.example/first' ? 0 : 1]]);
  });
  await write('items',[
    {key:first,itemType:'attachment',linkMode:'linked_url',title:'First file',note:'Notes on the first file',url:'https://publisher.example/first',collections:['SHELF001']},
    {key:second,itemType:'attachment',linkMode:'linked_url',title:'Second file',url:'https://publisher.example/second',collections:['SHELF002']},
  ]);
  const preview=()=>previewParentCitation(library,[first,second],new AbortController().signal);
  const stale=await preview();
  await write('items',[{key:second,version:currentIndex(db).items.get(second)!.version,title:'Renamed'}]);
  assert.throws(()=>createParentCitation(library,{token:stale.token,itemType:'report',choices:{}}),/changed/);
  assert.equal(currentIndex(db).items.size,2);
  const review=await preview();
  const input={token:review.token,itemType:'report',choices:{title:1}};
  db.exec(`CREATE TEMP TRIGGER parent_write_failure BEFORE UPDATE OF data ON items
    WHEN NEW.id='ATTACH02' AND NEW.data->>'$.parentItem' IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'simulated interruption'); END`);
  assert.throws(()=>createParentCitation(library,input),/simulated interruption/);
  assert.equal(currentIndex(db).items.size,2);
  assert.equal(currentIndex(db).items.get(first)!.data.parentItem,undefined);
  db.exec('DROP TRIGGER parent_write_failure');
  const created=createParentCitation(library,input);
  assert.deepEqual(createParentCitation(library,input),created);
  const {items,children}=currentIndex(db), parent=items.get(created.key)!.data;
  assert.equal(parent.title,reports[1].title);
  assert.equal(parent.reportNumber,'R-107');
  assert.equal(parent.date,'2017');
  assert.deepEqual(parent.creators,reports[0].creators);
  assert.deepEqual(new Set(parent.collections),new Set(['SHELF001','SHELF002']));
  assert.deepEqual(new Set(children.get(created.key)),new Set([first,second]));
  for(const key of [first,second]) assert.deepEqual(items.get(key)!.data.collections,[]);
  assert.equal(items.get(first)!.data.note,'Notes on the first file');
  await assert.rejects(preview(),/standalone/);
});

test('the selected work governs defaults and borrowing requires an explicit choice', async t => {
  const dataDir = mkdtempSync(join(tmpdir(),'zotpub-sources-')), db=openLibrary(dataDir);
  t.after(()=>{db.close();rmSync(dataDir,{recursive:true,force:true});});
  const library={db,dataDir} as LibraryRuntime;
  const docs=['A','B'].map((letter,i)=>({itemType:'journalArticle',title:'Coastal planning project '+letter,
    DOI:'10.5555/'+letter.toLowerCase(),date:String(2019+i),...(i?{issue:'7'}:{volume:'12'})}));
  t.mock.method(globalThis,'fetch',async (_url: URL, init: RequestInit)=>Response.json([docs[String(init.body).endsWith('A')?0:1]]));
  await webWrite(new Request('http://library/users/1/items',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(docs.map((_,i)=>({key:'SOURCE0'+(i+1),itemType:'attachment',linkMode:'linked_url',url:'https://publisher.example/'+(i?'B':'A')})))}),db,dataDir);
  const keys=['SOURCE01','SOURCE02'];
  const review=await previewParentCitation(library,keys,new AbortController().signal);
  assert.equal(review.works.length,2);
  const input={token:review.token,itemType:'journalArticle',choices:{}};
  assert.throws(()=>createParentCitation(library,input),/Choose the work/);
  const chosen=review.works.find(w=>w.identifier==='10.5555/b')!.id;
  const {key}=createParentCitation(library,{...input,work:chosen,choices:{volume:1}});
  const parent=currentIndex(db).items.get(key)!.data;
  assert.equal(parent.title,docs[1].title); assert.equal(parent.DOI,docs[1].DOI);
  assert.equal(parent.date,docs[1].date); assert.equal(parent.issue,'7'); assert.equal(parent.volume,'12');
  assert.throws(()=>createParentCitation(library,{...input,work:keys[0]}),/already created/);
});

test('a title-only record cannot join or bridge two different editions in any selection order', () => {
  const title = 'An introduction to coastal law';
  const records = ['1', '', '2'].map((edition,i) => {
    const key = 'SOURCE0' + i, itemType = 'book';
    const fields = {title,...(edition && {edition})};
    const source = {key,itemType,label:'Publisher page',fields};
    return {key,itemType,identity:{itemType,...fields},sources:[source],fallback:{key,itemType,label:'Attachment',fields:{title}}};
  });
  for (const a of records) for (const b of records.filter(r=>r!==a)) {
    const c = records.find(r=>r!==a && r!==b)!;
    const result = groupCitationWorks([a,b,c]);
    assert.equal(result.works.length,3);
    assert.ok(result.sources.every(source=>source.work === source.key));
  }
  // A DOI on the undated, edition-less record does not tell us which of the
  // two other records it describes. Two copies bearing that DOI do agree.
  const bridge = {...records[1],identity:{...records[1].identity,DOI:'10.1234/book'}};
  const copy = {...bridge,key:'COPY',sources:bridge.sources.map(source=>({...source,key:'COPY'}))};
  const reviewed = groupCitationWorks([bridge,records[2],copy,records[0]]);
  assert.equal(reviewed.works.length,3);
  assert.equal(reviewed.sources.find(s=>s.key==='COPY')!.work,reviewed.sources.find(s=>s.key===bridge.key)!.work);
});


test('a matched article supplies the parent type when another attachment has only a title', () => {
  const title = 'Shared coasts and changing climates';
  const docs = ['document','journalArticle'].map((itemType,i)=>{
    const key = 'ATTACH0' + i;
    const fields = {title,...(i ? {publicationTitle:'Coastal Studies',volume:'33'} : {})};
    return {key,itemType,identity:{itemType,...fields},sources:[{key,itemType,label:'Publisher page',fields}],
      fallback:{key,itemType:'document',label:'Filename',fields:{title}}};
  });
  const {works} = groupCitationWorks(docs);
  assert.equal(works.length,1);
  assert.equal(works[0].itemType,'journalArticle');
});

test('missing registered bytes identify the attachment without changing the selection', async t => {
  const dataDir = mkdtempSync(join(tmpdir(),'missing-citation-')), db=openLibrary(dataDir);
  t.after(()=>{db.close();rmSync(dataDir,{recursive:true,force:true});});
  const lib = {dataDir,db} as LibraryRuntime, signal = new AbortController().signal;
  const items = [{key:'MISSING1',itemType:'attachment',linkMode:'imported_file',filename:'research.pdf',contentType:'application/pdf'},
    {key:'SIBLING1',itemType:'attachment',linkMode:'linked_file',title:'Notes on the research'}];
  await webWrite(new Request('http://lib/users/1/items',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(items)}),db,dataDir);
  db.prepare("INSERT INTO attachments VALUES('MISSING1','MISSING1','research.pdf','application/pdf','files/research.pdf')").run();
  await assert.rejects(previewParentCitation(lib,items.map(item=>item.key),signal),{status:409,message:/research\.pdf.*MISSING1.*missing/});
  assert.equal(currentIndex(db).items.get('MISSING1')!.data.parentItem,undefined);
  assert.equal(currentIndex(db).items.get('SIBLING1')!.data.parentItem,undefined);
});
