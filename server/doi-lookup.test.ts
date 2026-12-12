import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lookupCitationRecords, lookupDOIs, previewPDFCitation, applyPDFCitation } from './pdf-citation.ts';
import { citationSources, type Evidence } from './citation-evidence.ts';
import { createParentCitation, previewParentCitation } from './parent-citation.ts';
import { citationTitleQuery } from './citation-title.js';
import { currentIndex } from './web-read.ts';
import { fixture } from './test-support/zotero.ts';
import { citationPDF, needsParser } from './test-support/citation-pdf.ts';
import type { LibraryRuntime } from './library-runtime.ts';

const title = 'Long term effects of coastal flooding';
const authors = [{creatorType:'author',firstName:'Mei',lastName:'Chen'}];
const paper = {itemType:'journalArticle',title,creators:authors};
const DOI = '10.5555/coast.17';
const record = {...paper, DOI, publicationTitle:'Coastal Studies', date:'2022'};
const blank: Evidence = {fields:{},identifiers:{},text:'',structuredDOI:false};
const signal = new AbortController().signal;

test('canonicalizes resolver paths, prioritizes the reference DOI and deduplicates cover candidates',()=>{
  const ids = lookupDOIs({DOI:'https://dx.doi.org/10.5555%2FSaved?download=1#p2'},
    {...blank,doiCandidates:[DOI, '10.5555/SAVED','10.5555/other']},
    ['https://doi.org/'+DOI,'https://doi.org/10.5555/abc%23part']);
  assert.deepEqual(ids,['10.5555/saved',DOI,'10.5555/other','10.5555/abc#part']);
  assert.deepEqual(lookupDOIs({},{...blank,fields:{DOI},doiCandidates:[]},[]),[]);
  assert.equal(citationTitleQuery({...paper,title:'Private memo for reader@example.org today'}),undefined);
  assert.equal(citationTitleQuery({...paper,title:'Study with no citation input.pdf'}),undefined);
});

test('a rejected DOI does not block another ranked DOI or let a secondary identifier outrank it',async t=>{
  const calls:string[]=[];
  t.mock.method(globalThis,'fetch',async (_url:URL,init:RequestInit)=>{
    const id=String(init.body);
    calls.push(id);
    return Response.json([id===DOI ? record : {...record,DOI:id,title:'Some other work'}]);
  });
  const evidence={...blank,fields:{title},doiCandidates:['10.5555/unrelated',DOI],identifiers:{PMID:'3456'}};
  const result = await lookupCitationRecords({...paper,PMID:'12345'},evidence,
    ['https://publisher.example/study'],signal,undefined,true,false,{manual:true});
  assert.deepEqual(calls,['10.5555/unrelated',DOI]);
  assert.equal(result.lookup,DOI);
  assert.equal(result.verifiedIdentifier?.publicationTitle,'Coastal Studies');
});

test('a verified standalone DOI label can support manual review without trusting an incidental mention',async t=>{
  t.mock.method(globalThis,'fetch',async()=>Response.json([record]));
  const pdf={...blank,doiCandidates:[DOI]};
  const lookup=(evidence:Evidence)=>lookupCitationRecords({},evidence,[],signal,undefined,false,false,{manual:true});
  assert.equal((await lookup(pdf)).verifiedIdentifier,undefined);
  assert.equal((await lookup({...pdf,labelledDOI:DOI})).verifiedIdentifier?.title,title);
  assert.equal((await lookup({...pdf,labelledDOI:DOI,fields:{title:'A different study'}})).verifiedIdentifier,undefined);
});

test('manual review sends only a title, rechecks the unique DOI, then writes just the selected fields',async t=>{
  const {db,dir,write}=fixture(t);
  const key='PAPER223', library={db,dataDir:dir} as LibraryRuntime;
  await write({...paper,key,extra:'Local notes',abstractNote:'Private abstract'});
  const calls:string[][]=[];
  t.mock.method(globalThis,'fetch',async (url:URL,init:RequestInit)=>{
    calls.push([url.pathname+url.search,String(init.body)]);
    return Response.json(url.searchParams.has('crossref') ?
      [{...record,title:'A different paper'}, {...record,publicationTitle:'Do not import this raw hit'}] : [record]);
  });
  const review=await previewPDFCitation(library,key,signal,true);
  assert.deepEqual(calls,[['/search?text=0&crossref=title',title],['/search?text=0',DOI]]);
  assert.equal(Object.keys(review.options)[0],'DOI');
  assert.equal(review.options.DOI[0].value,DOI);
  assert.equal(review.options.publicationTitle[0].value,record.publicationTitle);
  assert.equal(currentIndex(db).items.get(key)!.data.DOI,undefined);
  applyPDFCitation(library,key,review.token,['DOI'],{DOI:0},true);
  const saved=currentIndex(db).items.get(key)!.data;
  assert.equal(saved.DOI,DOI);
  assert.equal(saved.publicationTitle,undefined);
  assert.equal(saved.abstractNote,'Private abstract');
});

test('manual title discovery declines inconsistent, ambiguous or unconfirmed results',async t=>{
  const other={...record,DOI:'10.5555/other'};
  let candidates:object[]=[], returned:object=record;
  const calls:string[]=[];
  t.mock.method(globalThis,'fetch',async (url:URL,init:RequestInit)=>{
    calls.push(String(init.body));
    return Response.json(url.searchParams.has('crossref') ? candidates : [returned]);
  });
  const search=()=>lookupCitationRecords({...paper,date:'2022'},blank,[],signal,undefined,true,true,{manual:true});
  const wrongPerson={...record,creators:[{...authors[0],firstName:'Emma'}]};
  for (const rejected of [[record,other],[wrongPerson],[{...record,date:'2017'}],
      [{...record,title:title+': part II'}],[{...record,itemType:'book'}],[]]) {
    candidates=rejected;
    calls.length=0;
    assert.equal((await search()).verifiedIdentifier,undefined);
    assert.deepEqual(calls,[title]);
  }
  candidates=[record];
  for (returned of [other,wrongPerson,{...record,title:'Unrelated paper'}]) {
    assert.equal((await search()).verifiedIdentifier,undefined);
  }
});

test('a standalone paper with no DOI gets a reviewed parent from one confirmed Crossref match',needsParser,async t=>{
  const {db,dir,write}=fixture(t);
  const key='FILE2222', library={db,dataDir:dir} as LibraryRuntime;
  const path=join(dir,'files','paper.pdf'), bytes=citationPDF('',title);
  await write({itemType:'attachment',key,linkMode:'imported_file',filename:'paper.pdf',contentType:'application/pdf'});
  writeFileSync(path,bytes);
  db.prepare("INSERT INTO attachments VALUES(?,?,'paper.pdf','application/pdf','files/paper.pdf')").run(key,key);
  const author={creatorType:'author',firstName:'Ada',lastName:'Lee'};
  const calls:string[]=[];
  t.mock.method(globalThis,'fetch',async (url:URL,init:RequestInit)=>{
    calls.push(String(init.body));
    return Response.json([{...record,creators:[author],publicationTitle:url.searchParams.has('crossref') ? '' : 'Verified journal'}]);
  });
  const review=await previewParentCitation(library,[key],signal);
  assert.deepEqual(calls,[title,DOI]);
  assert.equal(review.itemType,'journalArticle');
  assert.equal(review.works[0].identifier,DOI);
  const result=createParentCitation(library,{token:review.token,itemType:review.itemType,choices:{}});
  const index=currentIndex(db);
  assert.equal(index.items.get(result.key)!.data.DOI,DOI);
  assert.equal(index.items.get(result.key)!.data.publicationTitle,'Verified journal');
  assert.equal(index.items.get(key)!.data.parentItem,result.key);
  assert.deepEqual(readFileSync(path),bytes);
});

test('verified DOI fields lead a parent review, with independent PDF values still available',async t=>{
  const {db,dir,write}=fixture(t);
  const key='LINK2222', library={db,dataDir:dir} as LibraryRuntime;
  await write({itemType:'attachment',key,linkMode:'linked_url',url:'https://doi.org/'+DOI});
  t.mock.method(globalThis,'fetch',async (url:URL,init:RequestInit)=>{
    assert.equal(url.pathname,'/search');
    assert.equal(init.body,DOI);
    return Response.json([record]);
  });
  const review=await previewParentCitation(library,[key],signal);
  const parent=createParentCitation(library,{token:review.token,itemType:review.itemType,choices:{}});
  assert.equal(currentIndex(db).items.get(parent.key)!.data.DOI,DOI);
  assert.equal(currentIndex(db).items.get(key)!.data.parentItem,parent.key);
  const alternatives=citationSources(undefined,{...blank,fields:{title,date:'2020'}},record,
    {...record,date:'2021'},key,undefined,DOI);
  assert.equal(alternatives.identity,record);
  assert.deepEqual(alternatives.sources.map(s=>s.fields.date),['2022','2020','2021']);
});
