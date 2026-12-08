import assert from 'node:assert/strict';
import test from 'node:test';
import { articleURL, citationSuggestions } from './pdf-citation.ts';

const title = 'Migration strategies for coastal infrastructure';
const parent = {itemType:'journalArticle', title, pages:'18'};
const evidence = {fields:{title:title + ': a field study', pages:'100–117', date:'2014', DOI:'10.1234/example'},
  text:title.toLowerCase(), structuredDOI:false, identifiers:{}};

test('offers the preferred PDF title and only empty fields, withholds an uncorroborated text DOI', () => {
  assert.deepEqual(citationSuggestions(parent,evidence), {title:evidence.fields.title,date:'2014'});
  assert.deepEqual(citationSuggestions({...parent,DOI:'10.1234/another'},evidence), {});
  assert.deepEqual(citationSuggestions({...parent,title:'A different source record'},evidence), {});
});

test('matches identifier translations to the reference and its item type', () => {
  const record = {itemType:'journalArticle',title,DOI:evidence.fields.DOI,publicationTitle:'Coastal Studies',date:'2014-05'};
  const result = citationSuggestions(parent,evidence,record);
  assert.equal(result.DOI,record.DOI);
  assert.equal(result.publicationTitle,record.publicationTitle);
  assert.equal(result.date,'2014-05');
  assert.equal(result.title,evidence.fields.title);
  for (const wrong of [{...record,itemType:'book'}, {...record,title:'An unrelated cited paper'}]) {
    assert.equal(citationSuggestions(parent,evidence,wrong).publicationTitle,undefined);
  }
});

test('an untitled parent cannot inherit a cited reference just because its DOI was on the first page', () => {
  const result = citationSuggestions({...parent,title:''},{...evidence,fields:{DOI:evidence.fields.DOI}},
    {itemType:'journalArticle',title:'A different title',DOI:evidence.fields.DOI,publicationTitle:'Unrelated Journal'});
  assert.deepEqual(result,{});
});

test('a parent DOI lookup cannot lend authority to fields from an unrelated attachment', () => {
  const existing = {...parent, DOI:'10.1234/example'};
  const unrelated = {...evidence, fields:{date:'1985', title:'An unrelated attachment'}, text:'An unrelated attachment'};
  assert.deepEqual(citationSuggestions(existing,unrelated,{...existing, issue:'2'}), {});
});

test('uses the reference landing page before an attachment source page, and skips direct PDF URLs', () => {
  const url = 'https://publisher.example/articles/123?edition=print';
  assert.equal(articleURL(url,'https://repo.example/item/123'),url);
  assert.equal(articleURL('https://repo.example/paper.pdf',url),url);
  assert.equal(articleURL('file:///notes.html', 'https://me:secret@publisher.example/article'),undefined);
});

test('a matching publisher translation supplies missing fields and retains the PDF title choice', () => {
  const page = {itemType:'journalArticle', title, DOI:evidence.fields.DOI, date:'2014-06', volume:'12', issue:'2'};
  const registry = {...page,date:'2014',publicationTitle:'Coastal Studies'};
  const result = citationSuggestions(parent,evidence,registry,page);
  assert.equal(result.date,page.date);
  assert.equal(result.publicationTitle,registry.publicationTitle);
  assert.equal(result.title,evidence.fields.title);
  assert.equal(result.volume,page.volume);
  assert.equal(result.pages,undefined);
  for (const wrong of [{...page,DOI:'10.5678/other'}, {...page,title:'Publisher sign in'}, {...page,itemType:'webpage'}]) {
    assert.equal(citationSuggestions(parent,evidence,{...registry,volume:undefined},wrong).volume,undefined);
  }
});

test('the reference landing page can identify a scan without lending authority to unrelated PDF text', () => {
  const page = {itemType:'journalArticle', title, publicationTitle:'Coastal Studies', date:'2014'};
  const unrelated = {...evidence, fields:{title:'Unrelated notes',issue:'77'}, text:'Unrelated notes'};
  assert.deepEqual(citationSuggestions(parent,unrelated,undefined,page),
    {title, publicationTitle:'Coastal Studies', date:'2014'});
});
