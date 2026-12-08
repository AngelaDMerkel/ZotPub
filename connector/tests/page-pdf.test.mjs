import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';

const source = readFileSync(new URL('../page-pdf.js', import.meta.url), 'utf8');
const Zotero = {};
runInNewContext(source, {Zotero, URL});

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
  runInNewContext(source, {Zotero:page, location:doc.location, URL});
  assert.equal(await page.PagePDF.save([original + '.pdf'], {attachments:[]}, 's', assert.fail, original), false);
});

test('an embedded companion cannot displace a translator-identified article PDF', () => {
  const data = title => ({mimeType:'application/pdf', title, url:'https://archive.example/' + encodeURIComponent(title) + '.pdf'});
  const article = data('Full Text PDF');
  for (const title of ['Table 1', 'Fig. S2', 'Appendix', 'Measurements']) {
    const companion = data(title);
    const item = {title:'Field study', attachments:[companion, article]};
    assert.equal(Zotero.PagePDF.primary(item, [companion.url]), article);
  }
  const table = data('Table 1');
  assert.equal(Zotero.PagePDF.primary({title:'Study',attachments:[table]}, [table.url]), undefined);
  const measurements = data('Measurements'), sites = data('Sites');
  const multiple = {title:'Study', attachments:[measurements, sites]};
  assert.equal(Zotero.PagePDF.primary(multiple, [sites.url]), undefined);
  const pageURL = 'https://archive.example/study';
  const doc = {baseURI:pageURL, location:{href:pageURL}, querySelectorAll:selector =>
    selector.includes('citation_pdf_url') ? [{content:measurements.url}] : []};
  assert.equal(Zotero.PagePDF.primary(multiple, [measurements.url, sites.url], pageURL, doc), measurements);
});

test('retrying an advertised companion from the tab preserves its upload identity and label', async () => {
  const pageURL = 'https://archive.example/study';
  const input = {id:'table-file', parentItem:'paper', mimeType:'application/pdf', title:'Table 1', url:'/table.pdf#page=1'};
  const url = 'https://archive.example/table.pdf';
  const transfers = [], page = {href:pageURL};
  const Zotero = {ItemSaver:{async saveAttachmentToZotero(file, session) {
    transfers.push({file, session});
    if (!file.pagePDFSource) throw Error('Publisher session required');
  }}};
  runInNewContext(source, {Zotero, URL, location:page});
  await Zotero.PagePDF.saveTranslatorAttachment(input, 's', [url], pageURL);
  assert.deepEqual(transfers.map(({file, session}) => [file.id,file.parentItem,file.title,file.url,file.pagePDFSource,session]), [
    ['table-file','paper','Table 1',input.url,undefined,'s'], ['table-file','paper','Table 1',url,pageURL,'s'],
  ]);
  assert.equal(await Zotero.PagePDF.save([url], {id:'paper', attachments:[input]}, 's', assert.fail, pageURL), false);
  page.href += '/next';
  await assert.rejects(Zotero.PagePDF.saveTranslatorAttachment(input,'s',[url],pageURL), /Publisher session required/);
  assert.equal(transfers.length,3);
});
