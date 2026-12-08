import assert from 'node:assert/strict';
import test from 'node:test';
import { articleURL } from './pdf-citation.ts';
import { availableCitationFields, citationSources, evidenceOptions, sameCitationWork } from './citation-evidence.ts';
import type { Evidence } from './citation-evidence.ts';

const title = 'Migration strategies for coastal infrastructure';
const parent = {itemType:'journalArticle', title, pages:'18'};
const evidence = {fields:{title:title + ': a field study', pages:'100–117', date:'2014', DOI:'10.1234/example'},
  text:title.toLowerCase(), structuredDOI:false, identifiers:{}};

function options(p: Record<string,any>, pdf:Evidence, id?:Record<string,any>, web?:Record<string,any>) {
  return evidenceOptions(citationSources(p,pdf,id,web,'PDF00001','https://publisher.example/study',id?.DOI).sources);
}

test('matches work identity independently of citations mentioned in PDF prose', () => {
  const wrong = {...evidence,structuredDOI:true,fields:{...evidence.fields,title:'Entirely different work'}};
  const registry = {itemType:'journalArticle',...wrong.fields,publicationTitle:'Wrong journal'};
  assert.deepEqual(options(parent,wrong,registry),{});
  assert.deepEqual(options({...parent,title:''},{...evidence,fields:{DOI:evidence.fields.DOI}},registry),{});
  assert.deepEqual(options({...parent,DOI:'10.1234/another'},wrong),{});
  assert.equal(sameCitationWork({title:'Introduction',itemType:'bookSection'},{title:'Introduction',itemType:'bookSection'}),false);
  assert.equal(sameCitationWork({title:'Survey of regional policy part I'},{title:'Survey of regional policy part II'}),false);
});

test('retains independently verified publisher evidence when the printed DOI identifies a cited work', () => {
  const existing={...parent,DOI:'10.1234/another'};
  const page={...existing,date:'2021',issue:'12'};
  const result=options(existing,evidence,undefined,page);
  assert.equal(result.issue[0].value,'12');
  assert.deepEqual(result.date.map(o=>o.value),['2014','2021']);
  assert.equal(result.DOI,undefined);
  const wrongPDF={...evidence,fields:{title:'Unrelated material',date:'1993'},text:'unrelated material'};
  assert.deepEqual(options(existing,wrongPDF,page),{});
  assert.deepEqual(options(existing,wrongPDF,undefined,page).date.map(o=>o.value),['2021']);
});

test('records each distinct choice with its attachment and source, and preserves the existing title and pages', () => {
  const record={itemType:'journalArticle',title,DOI:evidence.fields.DOI,publicationTitle:'Coastal Studies',date:'2014-05'};
  const page={...record,date:'2014-06',volume:'12',issue:'2'};
  const result=options(parent,evidence,record,page);
  assert.deepEqual(result.date.map(o=>[o.value,o.sources[0].label]),[
    ['2014','PDF'],['2014-06','Publisher page'],['2014-05','Identifier lookup']]);
  assert.deepEqual(result.publicationTitle[0].sources.map(s=>s.label),['Publisher page','Identifier lookup']);
  assert.equal(result.DOI[0].value,record.DOI);
  assert.equal(result.title[0].value,evidence.fields.title);
  assert.equal(result.pages,undefined);
  assert.equal(options(parent,evidence).DOI,undefined);
  for(const wrong of [{...page,DOI:'10.5678/other'},{...page,title:'Publisher sign in'},{...page,itemType:'webpage'}])
    assert.equal(options(parent,evidence,record,wrong).volume,undefined);
});

test('keeps native citation fields and projects generic PDF values onto the target schema', () => {
  const native={caseName:'Legal ruling',court:'Tribunal',dateDecided:'2016-06-07',docketNumber:'R-10'};
  assert.deepEqual(availableCitationFields({itemType:'case'},native),native);
  assert.deepEqual(availableCitationFields({itemType:'case',dateDecided:'2018'},{title:'Legal ruling',date:'2016',authority:'Tribunal'}),
    {caseName:'Legal ruling',court:'Tribunal'});
  assert.deepEqual(availableCitationFields({itemType:'report'},{publisher:'Council',reportType:'Guidelines'}),{institution:'Council',reportType:'Guidelines'});
  assert.deepEqual(availableCitationFields({itemType:'patent'},{date:'2020',filingDate:'2019'}),{filingDate:'2019',issueDate:'2020'});
});

test('uses the reference landing page before an attachment source page, and skips direct PDF URLs', () => {
  const url = 'https://publisher.example/articles/123?edition=print';
  assert.equal(articleURL(url,'https://repo.example/item/123'),url);
  assert.equal(articleURL('https://repo.example/paper.pdf',url),url);
  assert.equal(articleURL('file:///notes.html', 'https://me:secret@publisher.example/article'),undefined);
});


test('an apply cannot use a stale PDF during an authorized file replacement', async t=>{
  const {openLibrary} = await import('./library.ts');
  const {webWrite} = await import('./web-write.ts');
  const {previewPDFCitation,applyPDFCitation} = await import('./pdf-citation.ts');
  const {mkdtempSync,rmSync,writeFileSync} = await import('node:fs');
  const {join} = await import('node:path');
  const {tmpdir} = await import('node:os');
  const dataDir=mkdtempSync(join(tmpdir(),'citation-upload-')),db=openLibrary(dataDir);
  t.after(()=>{db.close();rmSync(dataDir,{recursive:true,force:true});});
  const records=[{key:'PARENT01',itemType:'journalArticle',title,url:'https://publisher.example/work'},
    {key:'PDF00001',itemType:'attachment',parentItem:'PARENT01',title:'Original',contentType:'application/pdf',
      filename:'source.pdf',linkMode:'imported_file'}];
  const created=await webWrite(new Request('http://lib/users/1/items',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(records)}),db,dataDir);
  assert.deepEqual((await created!.json()).failed,{});
  db.prepare("INSERT INTO attachments VALUES('PDF00001','PARENT01','source.pdf','application/pdf','files/source.pdf')").run();
  writeFileSync(join(dataDir,'files','source.pdf'),'An unreadable scan with a valid publisher page.');
  t.mock.method(globalThis,'fetch',async ()=>Response.json([{itemType:'journalArticle',title,date:'2017'}]));
  const library={db,dataDir} as import('./library-runtime.ts').LibraryRuntime;
  const review=await previewPDFCitation(library,'PDF00001',new AbortController().signal);
  assert.equal(review.options.date[0].value,'2017');
  db.exec("CREATE TABLE web_uploads(item TEXT,phase TEXT,expires INTEGER); INSERT INTO web_uploads VALUES('PDF00001','ready',unixepoch()+60)");
  assert.throws(()=>applyPDFCitation(library,'PDF00001',review.token,['date']),/replacement PDF/);
  assert.equal(db.prepare("SELECT data->>'$.date' AS date FROM items WHERE id='PARENT01'").get()!.date,null);
});
