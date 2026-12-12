import assert from 'node:assert/strict';
import test from 'node:test';
import {findOpenAccessPDF} from './public-pdf.ts';
import {doiPage, publisherPage, snapshotPDF} from './publisher-pdf.ts';

test('publisher discovery skips signed URLs, unrelated pages and inconsistent snapshots',()=>{
  const source={itemType:'journalArticle',DOI:'10.5555/paper',title:'Example paper'};
  for(const url of ['https://account:secret@publisher.example/p','https://x.local/p','file:///a.pdf',
    'https://publisher.example/file.pdf?Signature=secret','https://doi.org/10.5555/other'])
    assert.equal(publisherPage({...source,url}),undefined);
  assert.equal(publisherPage({itemType:'webpage',url:'https://example.org/'}),undefined);
  assert.equal(publisherPage({...source,url:'http://publisher.example/abstract#text'}),'https://publisher.example/abstract');
  assert.equal(doiPage('doi:10.5555/Study?a#b'),'https://doi.org/10.5555/study%3Fa%23b');
  assert.equal(doiPage('no DOI'),undefined);
  const evidence={fields:{DOI:'10.5555/other',title:source.title},identifiers:{},text:'',structuredDOI:true,pdfURL:'/paper.pdf'};
  assert.equal(snapshotPDF(source,evidence,'https://example.org'),undefined);
});

test('resolver checks returned locations in order and falls through incomplete PDFs and unavailable hosts', async t => {
  const landing = 'https://archive.example/study';
  const final = landing + '/fulltext.pdf';
  const urls = ['https://unavailable.example/a.pdf', 'https://incomplete.example/b.pdf', landing];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://services.zotero.org/oa/search');
    assert.deepEqual(JSON.parse(String(init.body)), {doi:'10.1234/study'});
    return Response.json([{url:urls[0]}, {url:urls[1],pageURL:landing}, {pageURL:landing}]);
  });
  const tried: string[] = [];
  const bytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\nstartxref\n29\n%%EOF\n');
  const file = await findOpenAccessPDF('10.1234/study',new AbortController().signal, async url => {
    tried.push(url);
    if (url === urls[0]) throw Error('Download unavailable');
    return {url:final, filename:'study.pdf', bytes:url === landing ? bytes : bytes.subarray(0,24)};
  });
  assert.deepEqual(tried, urls);
  assert.deepEqual(file, {url:final, filename:'study.pdf', bytes});
});
