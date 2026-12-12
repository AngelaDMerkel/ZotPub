import assert from 'node:assert/strict';
import test from 'node:test';
import { articleURL } from './pdf-citation.ts';
import { availableCitationFields, citationSources, corroboratedCitation, evidenceOptions, sameCitationWork } from './citation-evidence.ts';
import type { Evidence } from './citation-evidence.ts';

const title = 'Migration strategies for coastal infrastructure';

test('filing by title requires full author evidence and independent publication agreement',()=>{
  const paper = {title,itemType:'report',date:'2023',creators:[{creatorType:'author',firstName:'Ada',lastName:'Lee'}]};
  const file = {title,date:'2023-03-07',creators:[{creatorType:'author',name:'Ada Lee'}]};
  assert.ok(corroboratedCitation(paper,file));
  for (const change of [{date:'2021'},{date:''},{creators:[]},{creators:[{creatorType:'author',name:'Bea Lee'}]},
    {title:title+': a review'},{itemType:'book'}]) assert.equal(corroboratedCitation(paper,{...file,...change}),false);
  const url='https://ssrn.com/abstract=45678';
  const credit={...file,url,date:'',creators:[{creatorType:'author',name:'Dr Ada Lee'}]};
  assert.ok(corroboratedCitation({...paper,url},credit));
  assert.ok(!corroboratedCitation({...paper,url,DOI:'10.5555/different'},credit));
  assert.ok(!corroboratedCitation({...paper,url},{...credit,url:url+'9'}));
});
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
    ['2014-05','Identifier lookup'],['2014','PDF'],['2014-06','Publisher page']]);
  assert.deepEqual(result.publicationTitle[0].sources.map(s=>s.label),['Identifier lookup','Publisher page']);
  assert.equal(result.DOI[0].value,record.DOI);
  assert.deepEqual(result.title.map(option=>option.value),[record.title,evidence.fields.title]);
  assert.equal(result.pages,undefined);
  assert.equal(options(parent,evidence).DOI,undefined);
  for(const wrong of [{...page,DOI:'10.5678/other'},{...page,title:'Publisher sign in'},{...page,itemType:'webpage'}])
    assert.equal(options(parent,evidence,record,wrong).volume,undefined);
});

test('chapter DOI and pagination recovered from XMP keep their source in parent review', () => {
  const chapter = {
    itemType:'bookSection', source:'PDF cover', text:'', identifiers:{}, structuredDOI:true,
    fields:{title, bookTitle:'Coastal Studies', DOI:'10.5555/j.ctvabc.5', pages:'10-20'},
    embeddedFields:['DOI','pages'],
  };
  const review = citationSources(undefined,chapter,undefined,undefined,'CHAPTER1');
  const choices = evidenceOptions(review.sources);
  assert.equal(review.identity.DOI, chapter.fields.DOI);
  assert.equal(choices.title[0].sources[0].label, 'PDF cover');
  assert.equal(choices.DOI[0].sources[0].label, 'Embedded metadata');
  assert.equal(choices.pages[0].sources[0].label, 'Embedded metadata');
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

test('normalizes PubMed transport IDs and retains one work returned with companion records',async t=>{
  const {translatedRecord}=await import('./pdf-citation.ts');
  const book={key:'BOOK0001',itemType:'book',title:'Public reference',ISBN:'9783161528149'};
  const note={key:'NOTE0001',parentItem:'BOOK0001',itemType:'note',note:'Catalog note'};
  let records=[note,book] as Record<string,unknown>[], body='';
  t.mock.method(globalThis,'fetch',async (_url:URL,init:RequestInit)=>{body=String(init.body);return Response.json(records);});
  const signal=new AbortController().signal;
  assert.deepEqual(await translatedRecord(book.ISBN,'search',signal),book);
  records=[{...book,DOI:'10.1234/a'},{...book,DOI:'10.1234/b'}];
  assert.equal(await translatedRecord(book.ISBN,'search',signal),undefined);
  records=[{PMID:'33737854',itemType:'journalArticle',title}];
  assert.equal((await translatedRecord('PMID:33737854','search',signal))?.PMID,'33737854');
  assert.equal(body,'33737854');
});

test('only canonical individual article URLs provide fallback identifiers', async ()=>{
  const {articleIdentifier}=await import('./article-identifier.ts');
  assert.equal(articleIdentifier('https://pubmed.ncbi.nlm.nih.gov/33737854/'),'PMID:33737854');
  assert.equal(articleIdentifier('https://www.ncbi.nlm.nih.gov/pmc/articles/PMC7966357/'),'PMCID:PMC7966357');
  assert.equal(articleIdentifier('https://www.sciencedirect.com/science/article/abs/pii/S0048733307001369'),'PII:S0048733307001369');
  assert.equal(articleIdentifier('https://papers.ssrn.com/sol3/papers.cfm?abstract_id=2425100'),'10.2139/ssrn.2425100');
  assert.equal(articleIdentifier('https://doi.org/10.1234%2Fexample'),'10.1234/example');
  assert.equal(articleIdentifier('https://onlinelibrary.wiley.com/doi/abs/10.1111/j.1747-1796.2009.00390.x'),'10.1111/j.1747-1796.2009.00390.x');
  assert.equal(articleIdentifier('https://onlinelibrary.wiley.com/doi/suppl/10.1111/example'),undefined);
  for(const url of ['https://pubmed.ncbi.nlm.nih.gov.evil.example/33737854/', 'https://user@pubmed.ncbi.nlm.nih.gov/33737854/',
    'https://pmc.ncbi.nlm.nih.gov/articles/PMC7966357/figure/F1', 'https://papers.ssrn.com/sol3/papers.cfm?abstract_id=22&abstract_id=33',
    'https://www.sciencedirect.com/search?pii=S0048733307001369']) assert.equal(articleIdentifier(url),undefined);
});

test('an identifier resolved from a saved URL can identify a linked attachment with no PDF',()=>{
  const record={itemType:'journalArticle',title,PMID:'33737854',date:'2021'};
  const signal={fields:{},structuredDOI:false,identifiers:{},text:''};
  const src=citationSources(undefined,signal,record,undefined,'LINK0001','https://pubmed.ncbi.nlm.nih.gov/33737854/','PMID:33737854');
  assert.equal(src.sources[0].label,'Identifier lookup');
  assert.equal(src.sources[0].fields.title,title);
  assert.equal(citationSources(undefined,signal,record,undefined,'LINK0001','https://else.example/33737854','PMID:33737854').sources.length,0);
});

test('only the same verified SSRN work can supply metadata for an older report capture',()=>{
  const doi='10.2139/ssrn.1234567',url='https://papers.ssrn.com/abstract=1234567';
  const paper={itemType:'preprint',title,DOI:doi,date:'2020',repository:'Social Science Research Network',archiveID:'1234567'};
  const reference={itemType:'report',title,DOI:doi,url};
  const result=citationSources(reference,{...evidence,fields:{title}},paper,undefined,'PDF00001',url,doi);
  const fields=result.sources.find(s=>s.label==='Identifier lookup')?.fields;
  assert.equal(fields?.institution,paper.repository);assert.equal(fields?.reportNumber,paper.archiveID);
  assert.equal(fields?.date,'2020');
  assert.ok(!citationSources({...reference,DOI:'10.5555/another'},evidence,paper,undefined,'PDF00001',url,doi).sources.some(s=>s.label==='Identifier lookup'));
});

test('a container ISBN cannot replace a different-titled work, even if both carry the same number',()=>{
  const isbn='9783642035159',ref={itemType:'book',title:'Field studies on crisis management',ISBN:isbn};
  const container={itemType:'book',title:'Electronic government proceedings',ISBN:isbn,date:'2009'};
  assert.ok(!citationSources(ref,{...evidence,fields:{title:ref.title}},container,undefined,'BOOK0002',undefined,isbn)
    .sources.some(s=>s.label==='Identifier lookup'));
});

test('an exact DOI and display heading corroborate a reference in a multi-article issue without donating neighboring fields',()=>{
  const doi='10.1234/selected', reference={...parent,DOI:doi};
  const mixed={...evidence,headings:[title],fields:{title:'Another article in the issue',DOI:'10.1234/other',volume:'99'}};
  const record={itemType:'journalArticle',title,DOI:doi,date:'2012'};
  const result=citationSources(reference,mixed,record,undefined,'FILE',undefined,doi).sources;
  assert.deepEqual(result.map(s=>s.label),['Identifier lookup']);assert.equal(result[0].fields.date,'2012');
  assert.ok(!result[0].fields.volume);
  assert.deepEqual(citationSources(reference,{...mixed,headings:[]},record,undefined,'FILE',undefined,doi).sources,[]);
});
test('a failed primary landing page does not hide a corroborated attachment page',async t=>{
  const {lookupCitationRecords}=await import('./pdf-citation.ts');
  const seen:string[]=[];
  t.mock.method(globalThis,'fetch',async(_url:URL,init:RequestInit)=>{
    const url=String(init.body);seen.push(url);return Response.json(url.includes('blocked')?
      [{itemType:'webpage',title:'Redirecting...'}]:[{itemType:'journalArticle',title,date:'2019'}]);
  });
  const list=['https://blocked.example/paper','https://repo.example/paper'];
  const r=await lookupCitationRecords(parent,{fields:{title},identifiers:{},text:title,structuredDOI:false},list,new AbortController().signal);
  assert.equal(r.pageURL,list[1]);assert.equal(r.pageRecord?.date,'2019');assert.deepEqual(seen,list);
});

test('an ISBN or arXiv lookup must identify the requested edition or preprint', async t => {
  const {lookupCitationRecords} = await import('./pdf-citation.ts');
  let record:Record<string, string> = {itemType:'book',title,ISBN:'9783161528149'};
  t.mock.method(globalThis,'fetch',async()=>Response.json([record]));
  const ev = {...evidence,structuredDOI:false,fields:{title},identifiers:{ISBN:'9780141439518'}};
  const signal = new AbortController().signal;
  const book = () => lookupCitationRecords({},ev,[],signal);
  assert.equal((await book()).verifiedIdentifier,undefined);
  record.ISBN = '9783161528149; 0-14-143951-3';
  assert.equal((await book()).verifiedIdentifier?.ISBN,'0-14-143951-3');
  const arxiv = (version='') => lookupCitationRecords({},{...ev,identifiers:{}},['https://arxiv.org/abs/2401.11111'+version],signal);
  record = {itemType:'preprint',title,url:'https://arxiv.org/abs/2401.99999',archiveID:'2401.99999'};
  const wrong = await arxiv(); assert.equal(wrong.verifiedIdentifier,undefined); assert.equal(wrong.pageRecord,undefined);
  record.url = 'https://arxiv.org/abs/2401.11111v2';
  assert.equal((await arxiv()).verifiedIdentifier,undefined);
  record.archiveID = 'arXiv:2401.11111 [cs.CV]';
  assert.equal((await arxiv('v2')).verifiedIdentifier?.title,title);
  assert.equal((await arxiv('v1')).verifiedIdentifier,undefined);
});
