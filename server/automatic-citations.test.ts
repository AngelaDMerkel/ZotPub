import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { citationPDF, needsParser } from './test-support/citation-pdf.ts';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { automaticCitations } from './automatic-citations.ts';
import { createParentCitation, previewParentCitation } from './parent-citation.ts';
import type { LibraryRuntime } from './library-runtime.ts';
import { openLibrary } from './library.ts';
import { currentIndex } from './web-read.ts';
import { webWrite } from './web-write.ts';
import { createPdfNaming } from './pdf-naming.ts';

const title = 'Coastal migration and transport policy', DOI = '10.5555/coast';
const source = {itemType:'journalArticle',title,DOI};
const record = {...source, date:'2015', language:'en', publicationTitle:'Transport Review',
  creators:[{creatorType:'author',firstName:'Ada',lastName:'Lee'}]};
function pdf(doi=DOI,heading=title) {
  return citationPDF(doi, heading);
}
async function library(t:TestContext) {
  const root = mkdtempSync(join(tmpdir(),'auto-citations-')), db = openLibrary(root);
  const naming = await createPdfNaming(db,root);
  const index = ()=>currentIndex(db);
  const item = (key:string)=>index().items.get(key)!;
  async function request(path:string,method:string,data:any) {
    const response = await webWrite(new Request('http://library/users/1/'+path,{
      method,headers:{'Content-Type':'application/json'},body:JSON.stringify(data),
    }),db,root);
    assert(response?.ok);
    if (method==='POST') assert.deepEqual((await response.json()).failed,{});
  }
  const add=(...records:object[])=>request('items','POST',records);
  const setting=(name:string,value=true)=>request('settings/'+name,'PUT',{value});
  async function standalone(key:string,bytes:Buffer) {
    await add({key,itemType:'attachment',title:'PDF',filename:key+'.pdf',linkMode:'imported_file',contentType:'application/pdf'});
    writeFileSync(join(root,'files',key),bytes);
    db.prepare("INSERT INTO attachments VALUES(?,?,?,'application/pdf',?)").run(key,key,key+'.pdf','files/'+key);
  }
  const workers: ReturnType<typeof automaticCitations>[]=[];
  function start(resolve?:typeof import('./public-pdf.ts').findOpenAccessPDF,authorize=async()=>true,pendingLink?:(key:string)=>boolean,
      download?:typeof import('./public-pdf.ts').downloadPublicPDF) {
    const worker=automaticCitations(db,root,()=>naming.flush(),()=>true,authorize,{interval:600000,resolvePDF:resolve,pendingLink,
      download:download || (async()=>{throw new Error('No public page in this fixture.');})});
    workers.push(worker);
    return worker;
  }
  t.after(async()=>{for(const w of workers) await w.close();db.close();rmSync(root,{recursive:true,force:true});});
  return {root,db,index,item,request,add,setting,standalone,start,naming};
}

test('manuscript review reads column bylines and requires independent support for automatic creation',needsParser,async t=>{
  const {db,root,setting,start,standalone,item,index,naming}=await library(t);
  t.mock.method(globalThis,'fetch',async()=>Response.json([]));
  const catalog = {db,dataDir:root,naming} as LibraryRuntime;
  const manuscript = (contact:string) => execFileSync('python3',['-c',`import fitz,sys
doc=fitz.open()
page=doc.new_page()
for x,y,size,line in [(90,95,14.35,'Improving the prediction of coastal'),
                       (213,113,14.35,'floods'),
                       (110,147,12,'Mei Chen'),(260,147,12,'Amy K. Diaz'),
                       (130,174,12,'Department of Earth Sciences'),
                       (130,190,12,sys.argv[1]),(195,235,14,'Abstract'),
                       (70,260,10,'We investigate how high water levels and heavy rain interact in coastal areas.'),
                       (70,275,10,'Our observations show that seasonal changes affect these estimates.'),
                       (70,310,14,'1 Introduction')]:
    page.insert_text((x,y),line,fontsize=size)
sys.stdout.buffer.write(doc.tobytes())`,contact]);
  const unconfirmed = manuscript('info@example.org');
  await standalone('REVIEW23', unconfirmed);
  await setting('nasRetrieveMetadata');
  const worker=start();
  await worker.run();
  assert.ok(!item('REVIEW23').data.parentItem);
  const review=await previewParentCitation(catalog,['REVIEW23'],new AbortController().signal);
  assert.equal(review.works[0].title,'Improving the prediction of coastal floods');
  assert.equal(review.itemType,'document');
  const bytes=manuscript('{mchen, adiaz}@example.org');
  await standalone('CREDIT23',bytes);
  await worker.run();
  const parent=item(item('CREDIT23').data.parentItem).data;
  assert.equal(parent.title,review.works[0].title);
  assert.equal(parent.itemType,'document');
  assert.deepEqual(parent.creators.map((c:any)=>[c.firstName,c.lastName]),[['Mei','Chen'],['Amy K.','Diaz']]);
  assert.match(parent.abstractNote,/these estimates\.$/);
  assert.ok(!parent.DOI && !parent.date);
  assert.deepEqual(readFileSync(join(root,index().files.get('CREDIT23')!.path)),bytes);
  await standalone('REPEAT23',bytes);
  await worker.run();
  assert.ok(!item('REPEAT23').data.parentItem);
  // Another filing should not invalidate the original review by flushing a
  // pending upload rename after the review captured its file stamp.
  const {key}=createParentCitation(catalog,{token:review.token,itemType:review.itemType,choices:{}});
  assert.equal(item('REVIEW23').data.parentItem,key);
  assert.deepEqual(item(key).data.creators,parent.creators);
});

test('download fills an existing reference once, follows naming and respects a later deletion',needsParser,async t=>{
  const {root,db,index,item,add,setting,start}=await library(t);
  await add({key:'ARTICLE1',...record});
  const bytes=pdf();
  let calls=0;
  const resolve=async (doi:string)=>{calls++;assert.equal(doi,DOI);return {bytes,url:'https://example.org/available.pdf',filename:'fulltext.pdf'};};
  const worker=start(resolve);
  await worker.run();
  assert.equal(calls,0);
  await setting('nasDownloadLinkedPDFs');
  await worker.run();
  const children=index().children.get('ARTICLE1')!;
  assert.equal(children?.length,1);
  const key=children[0], file=index().files.get(key)!;
  assert.equal(item(key).data.linkMode,'imported_url');
  assert.equal(item(key).data.parentItem,'ARTICLE1');
  assert.match(item(key).data.filename,/Lee - 2015 - Coastal/);
  assert.deepEqual(readFileSync(join(root,file.path)),bytes);
  await worker.close();
  db.prepare('DELETE FROM attachments WHERE id=?').run(key);
  db.prepare('DELETE FROM items WHERE id=?').run(key);
  await start(resolve).run();
  assert.equal(calls,1);
});

test('a DOI mentioned in prose cannot identify a PDF without a matching heading',needsParser,async t=>{
  const {add,setting,start,index}=await library(t);
  const unrelated=execFileSync('python3',['-c',`import fitz,sys
doc=fitz.open()
page=doc.new_page()
page.insert_text((20,80),'Our findings build on another paper at doi:'+sys.argv[1],fontsize=10)
sys.stdout.buffer.write(doc.tobytes())`,DOI]);
  const url='https://publisher.example/article';
  await add({key:'ARTICLE1',...source,url});
  await setting('nasDownloadLinkedPDFs');
  const worker=start(async()=>({bytes:unrelated,url,filename:'other.pdf'}));
  await worker.run();
  assert.equal(index().files.size,0);
  const [job]=worker.articleJobs();
  await assert.rejects(worker.acceptArticle(job.key,job.token,unrelated),{status:422});
  assert.equal(index().files.size,0);
});

test('rejects unrelated, stale, disabled and unauthorized downloads and remembers failed DOI attempts',needsParser,async t=>{
  const {add,setting,start,index,item}=await library(t);
  await add({key:'ARTICLE1',...source},{key:'ARTICLE2',...source});
  await setting('nasDownloadLinkedPDFs');
  let calls=0;
  const wrong=async()=>{calls++;return {bytes:pdf('10.5555/other'),url:'https://example.org/other.pdf',filename:'other.pdf'};};
  await start(wrong).run();
  await start(wrong).run();
  assert.equal(calls,1);
  assert.equal(index().files.size,0);
  for(const action of ['edited','revoked','disabled']) {
    const doi='10.5555/'+action, key='SOURCE'+calls;
    await add({key,...source,DOI:doi});
    let attempted = false;
    await start(async (requested)=>{
      if (requested!==doi) return;
      attempted=true;
      calls++;
      if(action==='edited') await add({key,version:item(key).version,DOI:''});
      if(action==='disabled') await setting('nasDownloadLinkedPDFs',false);
      return {bytes:pdf(doi),url:'https://example.org/paper.pdf',filename:'paper.pdf'};
    },async()=>action!=='revoked').run();
    assert.ok(attempted);
    assert.equal(index().files.size,0);
  }
});

test('linked downloads get the first attempt and an existing PDF or recovery placeholder blocks DOI retrieval',needsParser,async t=>{
  const {add,setting,start,index,item}=await library(t);
  await add({key:'ARTICLE1',...record},{key:'PDFLINK1',itemType:'attachment',linkMode:'linked_url',
    url:'https://example.org/file.pdf',parentItem:'ARTICLE1',contentType:'application/pdf'});
  await setting('nasDownloadLinkedPDFs');
  let calls=0;
  const resolve=async()=>{calls++;return {bytes:pdf(),filename:'file.pdf',url:'https://example.org/another.pdf'};};
  await start(resolve,async()=>true,id=>id==='PDFLINK1').run();
  assert.equal(calls,0);
  await start(resolve,async()=>true,()=>false).run();
  assert.equal(calls,1);
  assert.equal(index().files.size,1);
  assert.equal(item('PDFLINK1').data.linkMode,'linked_url');
  await add({key:'ARTICLE2',...record},{key:'ARTICLE3',...record,DOI:'10.5555/other'},
    {key:'MISSING1',itemType:'attachment',linkMode:'imported_file',parentItem:'ARTICLE3',contentType:'application/pdf',filename:'lost.pdf'});
  await start(resolve).run();
  assert.equal(calls,1);
});

test('saved publisher metadata finds an article without a DOI and preserves the snapshot',needsParser,async t=>{
  const {root,db,add,index,item,start,setting}=await library(t);
  const {DOI:_,...article}=record;
  await add({key:'ARTICLE1',...article,url:'https://publisher.example/study'});
  await add({key:'SNAPSHOT',itemType:'attachment',parentItem:'ARTICLE1',filename:'paper.html',contentType:'text/html',linkMode:'imported_url'});
  const html='<meta name="citation_title" content="'+title+'"><meta name="citation_pdf_url" content="/full.pdf">';
  writeFileSync(join(root,'files','snapshot'),html);
  db.exec("INSERT INTO attachments VALUES('SNAPSHOT','ARTICLE1','paper.html','text/html','files/snapshot')");
  const bytes=pdf(''),seen:string[]=[];
  const worker=start(undefined,undefined,undefined,async(url)=>{
    seen.push(url); return {url,bytes,filename:'full.pdf'};
  });
  await setting('nasDownloadLinkedPDFs');
  await worker.run();
  assert.deepEqual(seen,['https://publisher.example/full.pdf']);
  assert.equal(item('SNAPSHOT').data.parentItem,'ARTICLE1');
  const key=index().children.get('ARTICLE1')!.find(k=>k!=='SNAPSHOT')!;
  assert.equal(item(key).data.contentType,'application/pdf');
  assert.deepEqual(readFileSync(join(root,index().files.get(key)!.path)),bytes);
  assert.equal(readFileSync(join(root,index().files.get('SNAPSHOT')!.path),'utf8'),html);
});

test('a wrong repository paper falls through to publisher lookup without overwriting the citation',needsParser,async t=>{
  const {add,index,item,start,setting}=await library(t);
  const url='https://publisher.example/article';
  await add({key:'ARTICLE1',...record,url});
  const worker=start(async()=>({bytes:pdf('10.5555/other'),url:'https://archive.example',filename:'wrong.pdf'}),
    undefined,undefined,async(page,signal,landing)=>{
      assert.equal(page,url);assert.equal(landing,true);
      return {bytes:pdf(),url:page+'/article.pdf',filename:'right.pdf'};
    });
  await setting('nasDownloadLinkedPDFs');
  await worker.run();
  assert.equal(index().files.size,1);
  assert.equal(item(index().children.get('ARTICLE1')![0]).data.url,url+'/article.pdf');
  assert.equal(item('ARTICLE1').data.url,url);
});

test('a publisher page reached through the canonical DOI can supply the missing document',needsParser,async t=>{
  const {add,index,item,start,setting}=await library(t);
  await add({key:'ARTICLE1',...record});
  const seen:string[]=[];
  const worker=start(async()=>undefined,undefined,undefined,async(url)=>{
    seen.push(url);
    return {bytes:pdf(),url:'https://publisher.example/download',filename:'paper.pdf'};
  });
  await setting('nasDownloadLinkedPDFs');
  await worker.run();
  assert.deepEqual(seen,['https://doi.org/'+DOI]);
  assert.equal(item(index().children.get('ARTICLE1')![0]).data.url,'https://publisher.example/download');
});

test('an unchanged snapshot without a PDF declaration is parked until the source changes',async t=>{
  const {root,db,add,item,start,setting}=await library(t);
  await add({key:'ARTICLE1',itemType:'journalArticle',title});
  await add({key:'SNAPSHOT',itemType:'attachment',filename:'paper.html',contentType:'text/html',
    parentItem:'ARTICLE1',linkMode:'imported_file'});
  writeFileSync(join(root,'files','snapshot'),'<meta name="citation_title" content="'+title+'">');
  db.exec("INSERT INTO attachments VALUES('SNAPSHOT','ARTICLE1','paper.html','text/html','files/snapshot')");
  const calls:string[]=[];
  const worker=start(async(doi)=>{calls.push(doi);return undefined;});
  await setting('nasDownloadLinkedPDFs');
  await worker.run();
  assert.equal(db.prepare("SELECT retry FROM nas_citation_attempts WHERE task='pdf'").get()?.retry,-2);
  await add({key:'ARTICLE1',DOI,version:item('ARTICLE1').version});
  await worker.run();
  assert.deepEqual(calls,[DOI]);
});

test('browser-assisted discovery is bound to the article, version, setting and current files',needsParser,async t=>{
  const {add,index,item,setting,start}=await library(t);
  const url='https://publisher.example/study';
  await add({key:'ARTICLE1',...record,url});
  const worker=start();
  assert.deepEqual(worker.articleJobs(),[]);
  await setting('nasDownloadLinkedPDFs');
  const [job]=worker.articleJobs();
  assert.equal(job.url,url);
  await add({key:'ARTICLE1',version:item('ARTICLE1').version,volume:'8'});
  const bytes=pdf();
  await assert.rejects(worker.acceptArticle(job.key,job.token,bytes),{status:409});
  const [fresh]=worker.articleJobs();
  await assert.rejects(worker.acceptArticle(fresh.key,fresh.token,pdf('10.5555/other')),{status:422});
  const stored=await worker.acceptArticle(fresh.key,fresh.token,bytes);
  assert.equal(item(stored).data.parentItem,fresh.key);
  assert.deepEqual(worker.articleJobs(),[]);
  await assert.rejects(worker.acceptArticle(fresh.key,fresh.token,bytes),{status:409});
  assert.equal(index().files.size,1);
});

test('an identifier lookup is shared across a batch but cannot overwrite an intervening edit',async t=>{
  const {add,setting,start,item}=await library(t);
  await add({key:'ARTICLE1',...source},{key:'ARTICLE2',...source});
  await setting('nasRetrieveMetadata');
  let reads=0;
  t.mock.method(globalThis,'fetch',async()=>{
    reads++;
    await add({key:'ARTICLE1',version:item('ARTICLE1').version,date:'2019'});
    return Response.json([record]);
  });
  const worker=start();
  await worker.run();
  assert.equal(reads,1);
  assert.equal(item('ARTICLE1').data.date,'2019');
  assert.ok(!item('ARTICLE1').data.publicationTitle);
  assert.equal(item('ARTICLE2').data.date,'2015');
});

test('a printed title, full author and date file one work locally, with ambiguous copies left for review',needsParser,async t=>{
  const {add,setting,start,standalone,item}=await library(t);
  const bytes=execFileSync('python3',['-c',`import fitz,sys
doc=fitz.open()
p=doc.new_page()
p.insert_text((42,70),sys.argv[1],fontsize=22)
p.insert_text((42,106),'By Ada Lee',fontsize=13)
p.insert_text((42,130),'Published: 2015')
sys.stdout.buffer.write(doc.tobytes())`,title]);
  const {DOI:_,...local}=record;
  await add({key:'ARTICLE1',...local});
  await standalone('FIRSTPDF',bytes);
  await setting('nasRetrieveMetadata');
  const worker=start();
  await worker.run();
  assert.equal(item('FIRSTPDF').data.parentItem,'ARTICLE1');
  await add({key:'ARTICLE2',...local});
  await standalone('SECONDPF',bytes);
  await worker.run();
  assert.ok(!item('SECONDPF').data.parentItem);
});

test('an independent verified identifier can fill a gap without borrowing fields from a different PDF',needsParser,async t=>{
  const {add,setting,start,standalone,item}=await library(t);
  await add({key:'ARTICLE1',...source});
  await standalone('WRONGPDF',pdf('10.5555/other','An unrelated transport study'));
  await add({key:'WRONGPDF',version:item('WRONGPDF').version,parentItem:'ARTICLE1'});
  const lookups:unknown[]=[];
  t.mock.method(globalThis,'fetch',async(url:URL,init:RequestInit)=>{
    lookups.push(init.body);
    return Response.json([record]);
  });
  await setting('nasRetrieveMetadata');
  await start().run();
  assert.deepEqual(lookups,[DOI]);
  assert.equal(item('ARTICLE1').data.publicationTitle,record.publicationTitle);
  assert.equal(item('ARTICLE1').data.DOI,DOI);
  assert.equal(item('ARTICLE1').data.title,title);
  assert.equal(item('WRONGPDF').data.parentItem,'ARTICLE1');
});

test('standalone files reuse a unique local citation and keep the file key, annotations and bytes',needsParser,async t=>{
  const {root,add,setting,start,standalone,index,item}=await library(t);
  t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:503}));
  const bytes=pdf();
  await standalone('ARTICLEP',bytes);
  await add({key:'ARTICLE1',...record},{key:'HIGHLIGH',itemType:'annotation',parentItem:'ARTICLEP',annotationType:'highlight',annotationText:'Keep'});
  await setting('nasRetrieveMetadata');
  const worker=start();
  await worker.run();
  assert.equal(item('ARTICLEP').data.parentItem,'ARTICLE1');
  assert.equal(item('HIGHLIGH').data.parentItem,'ARTICLEP');
  assert.deepEqual(readFileSync(join(root,index().files.get('ARTICLEP')!.path)),bytes);
  await add({key:'ARTICLEP',version:item('ARTICLEP').version,parentItem:false});
  await start().run();
  assert.ok(!item('ARTICLEP').data.parentItem);
});

test('metadata lookup creates one verified parent, fills blanks and leaves ambiguous or cleared fields alone',needsParser,async t=>{
  const {add,setting,start,standalone,index,item}=await library(t);
  t.mock.method(globalThis,'fetch',async (url:URL,init:RequestInit)=>{
    assert.equal(url.pathname,'/search');
    return Response.json([{...record,DOI:init.body}]);
  });
  await standalone('DOCUMENT',pdf());
  await setting('nasRetrieveMetadata');
  const worker=start();
  await worker.run();
  const parent=item('DOCUMENT').data.parentItem;
  assert.ok(parent);
  assert.equal(item(parent).data.DOI,DOI);
  assert.equal(item(parent).data.itemType,'journalArticle');
  await standalone('SECOND01',pdf());
  await worker.run();
  assert.equal(item('SECOND01').data.parentItem,parent);
  await add({key:'ARTICLE2',...source});
  await standalone('THIRD001',pdf());
  await worker.run();
  assert.ok(!item('THIRD001').data.parentItem);
  assert.equal([...index().items.values()].filter(r=>r.data.itemType==='journalArticle').length,2);
  await add({key:'ARTICLE3',...source,DOI:'10.5555/else',date:'2016'});
  await worker.run();
  assert.equal(item('ARTICLE3').data.date,'2016');
  assert.equal(item('ARTICLE3').data.publicationTitle,record.publicationTitle);
  await add({key:'ARTICLE3',version:item('ARTICLE3').version,publicationTitle:''});
  await start().run();
  assert.ok(!item('ARTICLE3').data.publicationTitle);
});
