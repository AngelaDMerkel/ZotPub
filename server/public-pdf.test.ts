import assert from 'node:assert/strict';
import test from 'node:test';
import {findOpenAccessPDF} from './public-pdf.ts';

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
