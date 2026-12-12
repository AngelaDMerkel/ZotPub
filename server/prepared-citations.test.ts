import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { LibraryRuntime } from './library-runtime.ts';
import { createParentCitation, openParentReview, prepareParentReview } from './parent-citation.ts';
import { applyPDFCitation, openFieldReview, prepareFieldReview, type translatedRecord } from './pdf-citation.ts';
import { citationPDF, needsParser } from './test-support/citation-pdf.ts';
import { fixture } from './test-support/zotero.ts';
import { currentIndex } from './web-read.ts';

const signal = new AbortController().signal;
const key = 'PAPER222', file = 'FILE2222';
const DOI = '10.5555/coast', title = 'Changes in high water along the coast';
const article = {itemType:'journalArticle',title,DOI,
  creators:[{creatorType:'author',firstName:'Ada',lastName:'Lee'}]};
const none = async () => undefined;

function library(t:TestContext) {
  const {db,dir,write} = fixture(t);
  const catalog = {db,dataDir:dir} as LibraryRuntime;
  const item = (id:string) => currentIndex(db).items.get(id)!.data;
  const changes = () => db.prepare('SELECT total_changes() AS n').get()!.n;
  async function store(id:string, bytes:Buffer|string, parentItem?:string) {
    const pdf = Buffer.isBuffer(bytes);
    const filename = id + (pdf ? '.pdf' : '.html');
    const contentType = pdf ? 'application/pdf' : 'text/html';
    await write({key:id,itemType:'attachment',linkMode:'imported_file',contentType,filename,parentItem});
    const path = join(dir,'files',filename);
    writeFileSync(path,bytes);
    db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(id,parentItem || id,filename,contentType,'files/' + filename);
    return path;
  }
  return {catalog,write,item,store,changes};
}

test('prepared corrections exclude equivalent DOI and byline formats and never issue a token during preparation',async t=>{
  const f = library(t);
  await f.write({...article,key,DOI:'https://doi.org/10.5555%2FCOAST?source=local',
    creators:[{creatorType:'author',name:'Lee,  Ada'}],date:'2018'});
  const calls:string[] = [];
  let record = {...article,date:'2018'};
  const lookup:typeof translatedRecord = async (value,operation)=>{
    assert.equal(operation,'search');
    calls.push(value!);
    return record;
  };
  const before = f.changes();
  assert.equal(await prepareFieldReview(f.catalog,key,signal,lookup),undefined);
  record = {...article,date:'2021'};
  const proposal = await prepareFieldReview(f.catalog,key,signal,lookup);
  assert.ok(proposal && !('token' in proposal) && Object.isFrozen(proposal.options.date));
  assert.deepEqual(Object.keys(proposal.options),['date']);
  assert.deepEqual(calls,[DOI,DOI]);
  const saved = JSON.parse(JSON.stringify(proposal));
  const first = openFieldReview(f.catalog,saved);
  assert.deepEqual(first.current,{date:'2018'});
  const other = openFieldReview(f.catalog,saved);
  assert.notEqual(other.token,first.token);
  assert.equal(calls.length,2);
  // A scan larger than the dialog token cache must not evict an open review.
  for (let i=0;i<100;i++) await prepareFieldReview(f.catalog,key,signal,lookup);
  assert.equal(f.changes(),before);
  applyPDFCitation(f.catalog,key,first.token,['date'],{},true);
  assert.equal(f.item(key).date,'2021');
  assert.throws(()=>openFieldReview(f.catalog,saved),{status:409});
  assert.throws(()=>applyPDFCitation(f.catalog,key,other.token,['date'],{},true),{status:409});
  assert.equal(await prepareFieldReview(f.catalog,key,signal,lookup),undefined);
});

test('only an unchanged Desktop date receipt hides the native sorting prefix in a prepared comparison',async t=>{
  const f = library(t);
  const dateDecided = '2024-03-15 March 15, 2024';
  const source = {itemType:'case',caseName:'Lee v. Chen',DOI};
  await f.write({...source,key,dateDecided});
  const proposal = (date:string) => prepareFieldReview(f.catalog,key,signal,async ()=>({...source,date}));
  assert.ok((await proposal('March 15, 2024'))?.options.dateDecided);
  const db = f.catalog.db;
  db.exec('CREATE TABLE zotero_source_dates(id TEXT PRIMARY KEY,fields TEXT)');
  db.prepare('INSERT INTO zotero_source_dates VALUES(?,?)').run(key,JSON.stringify({dateDecided}));
  const before = f.changes();
  assert.equal(await proposal('March 15, 2024'),undefined);
  const changed = await proposal('March 16, 2024');
  assert.equal(changed?.options.dateDecided[0].value,'March 16, 2024');
  assert.equal(f.item(key).dateDecided,dateDecided);
  assert.equal(f.changes(),before);
  await f.write({key,dateDecided:'2025-02-01 literal text'});
  assert.ok((await proposal('literal text'))?.options.dateDecided);
});

test('recorded dates suppress redundant corrections without hiding other suggestions',async t=>{
  const f = library(t), date = '2008-00-00 2008';
  await f.write({...article,key,date});
  f.catalog.db.exec('CREATE TABLE zotero_source_dates(id TEXT PRIMARY KEY,fields TEXT)');
  f.catalog.db.prepare('INSERT INTO zotero_source_dates VALUES(?,?)').run(key,JSON.stringify({date}));
  const proposal = await prepareFieldReview(f.catalog,key,signal,async ()=>({...article,date:'2008',volume:'4'}));
  assert.ok(proposal);
  assert.deepEqual(openFieldReview(f.catalog,proposal).fields,{volume:'4'});
});

test('preparing references never sends titles or publisher URLs and checks changes during lookup',async t=>{
  const f = library(t);
  const calls:unknown[] = [];
  t.mock.method(globalThis,'fetch',async (...args:unknown[])=>{ calls.push(args); return Response.json([]); });
  await f.write({...article,key,DOI:'',url:'https://publisher.example/study'});
  assert.equal(await prepareFieldReview(f.catalog,key,signal,async (...args)=>{ calls.push(args); return undefined; }),undefined);
  assert.deepEqual(calls,[]);
  await f.write({key,DOI});
  await assert.rejects(prepareFieldReview(f.catalog,key,signal,async ()=>{
    await f.write({key,title:'Changed while preparing'});
    return {...article,date:'2021'};
  }),{status:409});
});

test('matching item keys and revisions cannot reuse another catalog’s proposal',async t=>{
  const one = library(t), two = library(t);
  for (const f of [one,two]) await f.write({...article,key});
  const prepared = await prepareFieldReview(one.catalog,key,signal,async ()=>({...article,date:'2021'}));
  assert.ok(prepared);
  assert.throws(()=>openFieldReview(two.catalog,prepared),{status:409});
});

test('local snapshot proposals require new data and recheck both the file and parent versions',needsParser,async t=>{
  const f = library(t);
  await f.write({key,itemType:'journalArticle',title});
  const head = `<head><meta name="citation_title" content="${title}">`;
  const path = await f.store(file,head + '</head>',key);
  assert.equal(await prepareFieldReview(f.catalog,file,signal,none),undefined);
  writeFileSync(path,head + '<meta name="citation_volume" content="18"></head>');
  const prepared = await prepareFieldReview(f.catalog,file,signal,none);
  assert.ok(prepared?.stamp);
  const review = openFieldReview(f.catalog,prepared);
  assert.equal(review.parent,key);
  assert.deepEqual(review.fields,{volume:'18'});
  writeFileSync(path,head + '<meta name="citation_volume" content="19"></head>');
  assert.throws(()=>openFieldReview(f.catalog,prepared),{status:409});
  assert.throws(()=>applyPDFCitation(f.catalog,file,review.token,['volume'],{},true),{status:409});
  const updated = await prepareFieldReview(f.catalog,file,signal,none);
  assert.ok(updated);
  await f.write({key,volume:'20'});
  assert.throws(()=>openFieldReview(f.catalog,updated),{status:409});
});

test('standalone review rejects filename-only and title-only fallback',needsParser,async t=>{
  const f = library(t);
  const path = await f.store(file,'<head></head>');
  assert.equal(await prepareParentReview(f.catalog,file,signal,none),undefined);
  writeFileSync(path,`<head><meta name="citation_title" content="${title}"></head>`);
  assert.equal(await prepareParentReview(f.catalog,file,signal,none),undefined);
});

test('a standalone local proposal requires a current, fully registered file when opened',needsParser,async t=>{
  const f = library(t);
  const path = await f.store(file,`<head><meta name="citation_title" content="${title}">
    <meta name="citation_author" content="Lee, Ada"></head>`);
  const calls:unknown[] = [];
  t.mock.method(globalThis,'fetch',async (...args:unknown[])=>{ calls.push(args); return Response.json([]); });
  const prepared = await prepareParentReview(f.catalog,file,signal,none);
  assert.ok(prepared?.file?.stamp);
  assert.deepEqual(calls,[]);
  f.catalog.db.exec(`CREATE TABLE web_uploads(item,phase,expires);
    INSERT INTO web_uploads VALUES('FILE2222','ready',unixepoch()+60)`);
  assert.throws(()=>openParentReview(f.catalog,[prepared]),{status:409});
  f.catalog.db.exec("UPDATE web_uploads SET phase='committed'");
  const review = openParentReview(f.catalog,[prepared]);
  writeFileSync(path,'<head></head>');
  assert.throws(()=>openParentReview(f.catalog,[prepared]),{status:409});
  assert.throws(()=>createParentCitation(f.catalog,{token:review.token,itemType:review.itemType,choices:{}}),{status:409});
  assert.ok(!f.item(file).parentItem);
});

test('prepared PDFs group matching works, preserve their keys and never retrieve fresh evidence on open',needsParser,async t=>{
  const f = library(t), pdf = citationPDF(DOI,title);
  const second = 'FILE3333';
  const path = await f.store(file,pdf);
  await f.store(second,pdf);
  const before = f.changes();
  const calls:string[] = [];
  const lookup:typeof translatedRecord = async (value,op)=>{
    assert.equal(op,'search');
    calls.push(value!);
    return {...article,date:'2022',text:'Do not retain a raw provider response'};
  };
  const prepared = await Promise.all([file,second].map(id=>prepareParentReview(f.catalog,id,signal,lookup)));
  assert.ok(prepared.every(p=>p?.file?.stamp && !('token' in p)));
  const json = JSON.stringify(prepared);
  assert.ok(!json.includes('raw provider') && !json.includes('%PDF'));
  const saved = JSON.parse(json);
  assert.throws(()=>openParentReview(f.catalog,[saved[0],saved[0]]),{status:409});
  const review = openParentReview(f.catalog,saved);
  assert.equal(review.works.length,1);
  assert.equal(review.works[0].identifier,DOI);
  assert.notEqual(review.token,openParentReview(f.catalog,saved).token);
  assert.deepEqual(calls,[DOI,DOI]);
  assert.equal(f.changes(),before);
  const parent = createParentCitation(f.catalog,{token:review.token,itemType:review.itemType,choices:{}});
  assert.equal(f.item(parent.key).DOI,DOI);
  for (const id of [file,second]) assert.equal(f.item(id).parentItem,parent.key);
  assert.deepEqual(readFileSync(path),pdf);
  assert.throws(()=>openParentReview(f.catalog,saved),{status:409});
});
