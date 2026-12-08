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
  assert.deepEqual(find(['/reader'], [{sourceURL:'https://reader.example/old', url:'https://cdn.example/other'}]), []);
  assert.deepEqual(find(['/reader'], [{sourceURL:'https://reader.example/reader', url:'https://cdn.example/full#p=2'}]), ['https://cdn.example/full']);
});

test('a unique advertised URL identifies a translator PDF with a site-specific title', () => {
  const full = {mimeType:'application/pdf', title:'Journal download', url:'/reader#page=1'};
  const supplement = {...full, title:'Supporting material', url:'/extra'};
  const primary = urls => Zotero.PagePDF.primary({title:'Study', attachments:[full, supplement]}, urls, 'https://article.example/study');
  assert.equal(primary(['https://article.example/reader']), full);
  assert.equal(primary(['https://article.example/extra']), undefined);
});

test('navigation while the frame list is pending cannot supply a PDF from the next article', async () => {
  const original = 'https://article.example/first';
  const doc = {location:{href:original}};
  Zotero.Connector_Browser = {async getPDFChildFrames() {
    doc.location.href = 'https://article.example/second';
    return [];
  }};
  assert.deepEqual([...await Zotero.PagePDF.pageURLs(doc, original)], []);
  const page = {};
  runInNewContext(readFileSync(new URL('../page-pdf.js', import.meta.url), 'utf8'), {Zotero:page, location:doc.location, URL});
  assert.equal(await page.PagePDF.save([original + '.pdf'], {attachments:[]}, 's', assert.fail, original), false);
});
