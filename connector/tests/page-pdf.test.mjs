import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';

const Zotero = {};
runInNewContext(readFileSync(new URL('../page-pdf.js', import.meta.url), 'utf8'), {Zotero, URL});

test('the open-access copy can replace an identified article PDF and preserves independent files', () => {
  const article = {mimeType:'application/pdf', title:'Publisher Full Text PDF'};
  const supplement = {mimeType:'application/pdf', title:'Supplementary Full Text PDF'};
  const table = {mimeType:'application/pdf', title:'Table 1'};
  const epub = {mimeType:'application/epub+zip', title:'Full Text'};
  const linked = {...article, snapshot:false};
  const primary = attachments => Zotero.PagePDF.primary({title:'Study', attachments});
  assert.equal(primary([supplement, table, epub, linked, article]), article);
  assert.equal(primary([supplement, table, epub, linked]), undefined);
  assert.equal(primary([table]), undefined);
  assert.equal(primary([article, {...article}]), undefined);
});

test('frame detection ignores ambiguous files, fragments and PDF responses from an unrelated frame', () => {
  const page = 'https://reader.example/study';
  function find(sources, frames = []) {
    const elements = sources.map(src => ({
      localName:'iframe', getAttribute:name => name === 'src' ? src : null, closest:() => null,
    }));
    const doc = {baseURI:page, location:{href:page}, querySelectorAll:() => [], body:{querySelectorAll:() => elements}};
    return [...Zotero.PagePDF.findURLs(doc, frames)];
  }
  assert.deepEqual(find(['/file.pdf#view=Fit', '/file.pdf']), ['https://reader.example/file.pdf']);
  assert.deepEqual(find(['/file.pdf', '/other.pdf']), []);
  assert.deepEqual(find(['/reader'], ['https://reader.example/old']), []);
  assert.deepEqual(find(['/reader'], ['https://reader.example/reader']), ['https://reader.example/reader']);
});
