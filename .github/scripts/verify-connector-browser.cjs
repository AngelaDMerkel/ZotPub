// Packaged acceptance check. Run with Node 24, Docker, Playwright, and Chrome for Testing.
// Set CONNECTOR_HEADED=1 to also exercise focus changes between native Chrome windows.
// LIBRARY_IMAGE=<built image> CONNECTOR_DIR=<unpacked extension> CHROME_EXECUTABLE=<binary>
// PLAYWRIGHT_MODULE=<installed module path, defaults to playwright> node .github/scripts/verify-connector-browser.cjs
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const { LIBRARY_IMAGE, CONNECTOR_DIR, CHROME_EXECUTABLE, ACCEPTANCE_SCREENSHOT } = process.env;
assert.ok(LIBRARY_IMAGE && CONNECTOR_DIR && CHROME_EXECUTABLE,
  'Set LIBRARY_IMAGE, CONNECTOR_DIR, and CHROME_EXECUTABLE');
const headed = process.env.CONNECTOR_HEADED === '1';
const extension = resolve(CONNECTOR_DIR);
assert.ok(existsSync(join(extension, 'manifest.json')), 'Unpack the Connector build first');
assert.ok(!existsSync(join(extension, 'nas-endpoint.json')), 'Use an unpaired Connector build');
const token = randomBytes(32).toString('hex');
const run = mkdtempSync(join(tmpdir(), 'zotpub-browser-check-'));
const data = join(run, 'data');
const title = 'Canopy field observations';
const originalNote = 'Notes from the Connector capture';
const revisedNote = 'Revised notes from the Connector capture';
const sections = ['Canopy studies', 'Field reports'];
const api = '/zapi/users/1';
const headers = { Authorization: 'Bearer ' + token };

function samplePdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Contents 4 0 R >>',
    '<< /Length 0 >>\nstream\n\nendstream',
  ];
  let source = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = source.length;
    source += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  return Buffer.from(source + 'xref\n0 5\n0000000000 65535 f \n' + offsets.join('') +
    `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${source.length}\n%%EOF\n`);
}

async function poll(read, description) {
  for (let i = 0; i < 120; i++) {
    const result = await read();
    if (result) return result;
    await delay(150);
  }
  throw new Error(description);
}

const pdf = samplePdf();
let pdfRequests = 0;
const chapterURL = 'https://www.jstor.org/content/oa_chapter_edited/j.ctvr7fdrv.1?seq=1';
const chapterDownload = '/content/pdf/oa_chapter_edited/j.ctvr7fdrv.1?request=chapter&acceptTC=1';
const fallbackTitle = 'Article with a stale PDF link';
const plainTitle = 'Article with a PDF alternate';
const site = createServer((req, res) => {
  if (req.url === '/publisher') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'publisher_access=yes; SameSite=Strict; HttpOnly' })
      .end('<title>Publisher session</title>');
  } else if (req.url === '/protected.pdf') {
    if (req.headers.cookie?.includes('publisher_access=yes') && !req.headers.authorization) {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="publisher-original.pdf"' }).end(pdf);
    } else res.writeHead(403).end();
  } else if (req.url === '/stale.pdf') {
    res.writeHead(200, { 'Content-Type': 'application/pdf' }).end('<html>Sign in</html>');
  } else if (req.url === '/fallback') {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><title>${fallbackTitle}</title>
      <meta name="citation_journal_title" content="Field studies"><meta name="citation_title" content="${fallbackTitle}">
      <meta name="citation_pdf_url" content="/stale.pdf"><a href="${chapterDownload}">Download</a>`);
  } else if (req.url === '/embedded-reader') {
    res.writeHead(302, {Location:'http://localhost:' + site.address().port + chapterDownload}).end();
  } else if (req.url === '/embedded') {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><title>Embedded article PDF</title>
      <meta name="citation_journal_title" content="Field studies"><meta name="citation_title" content="Embedded article PDF">
      <iframe src="/embedded-reader#view=FitH"></iframe>`);
  } else if (req.url === '/index') {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><title>Proceedings</title>
      <a href="/one.pdf">Download PDF</a><a href="/two.pdf">Download PDF</a>
      <iframe src="/one.pdf"></iframe><iframe src="/two.pdf"></iframe>`);
  } else if (req.url === '/plain') {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><title>${plainTitle}</title>
      <link rel="alternate" type="application/pdf" href="${chapterDownload}"><p>Article text</p>`);
  } else if (req.url === '/article.pdf' || req.url === chapterDownload) {
    pdfRequests++;
    res.writeHead(200, { 'Content-Type': 'application/pdf' }).end(pdf);
  } else if (req.url === '/article' || req.url === '/library') {
    const pdfURL = 'http://127.0.0.1:' + site.address().port + '/article.pdf';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!DOCTYPE html>
      <html lang="en"><head><title>${title}</title>
      <meta name="citation_title" content="${title}"><meta name="citation_author" content="Chen, Leah">
      <meta name="citation_journal_title" content="Field studies">
      <meta name="citation_date" content="2024/04/12"><meta name="citation_pdf_url" content="${pdfURL}">
      </head><body><h1>${title}</h1><a href="/article.pdf">Download paper</a></body></html>`);
  } else res.writeHead(404).end();
});

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', env: { ...process.env, LIBRARY_TOKEN: token } }).trim();
}

async function main() {
  let container, context;
  try {
    mkdirSync(data);
    const volume = process.platform === 'darwin';
    const storage = volume ? ['-v','/data'] : ['--user', `${process.getuid()}:${process.getgid()}`,
      '--mount', `type=bind,source=${data},target=/data`];
    container = docker('run', '-d', '-p', '127.0.0.1::8080', '-e', 'LIBRARY_TOKEN', ...storage, LIBRARY_IMAGE);
    const origin = 'http://' + docker('port', container, '8080/tcp');
    await poll(async () => (await fetch(origin + '/health').catch(() => undefined))?.ok, 'ZotPub did not start');
    async function request(path, method = 'GET', body) {
      const result = await fetch(origin + path, {
        method, headers: { ...headers, ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      assert.ok(result.ok, `${method} ${path}: ${result.status}`);
      return result;
    }
    const rows = async path => (await request(api + path)).json();
    const collections = await (await request(api + '/collections', 'POST', sections.map(name => ({ name })))).json();
    assert.deepEqual(collections.failed, {});
    await request('/api/settings/rename-source-files', 'PUT', { enabled: true });
    site.listen(0, '127.0.0.1');
    await once(site, 'listening');

    context = await chromium.launchPersistentContext(join(run, 'profile'), {
      executablePath: CHROME_EXECUTABLE, headless: !headed, viewport: { width: 1280, height: 800 },
      args: [
        '--load-extension=' + extension, '--disable-extensions-except=' + extension,
        '--disable-background-networking', '--disable-component-update', '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
      ],
    });
    context.setDefaultTimeout(10000);
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await worker.evaluate(async () => {
      await Zotero.initDeferred.promise;
      await Zotero.Translators.init();
    });
    const prefs = await context.newPage();
    await prefs.goto(worker.url().split('/').slice(0, 3).join('/') + '/preferences/preferences.html');
    const disconnected = prefs.getByText('Not connected', { exact: true });
    await disconnected.waitFor({ timeout: 2500 }).catch(async () => {
      await prefs.reload();
      await disconnected.waitFor();
    });
    await prefs.getByLabel('Server address').fill(origin);
    await prefs.getByLabel('Library token').fill(token);
    await prefs.getByRole('button', { name: 'Connect', exact: true }).click();
    await prefs.getByText('Connected', { exact: true }).waitFor();

    const article = await context.newPage();
    const articleURL = 'http://127.0.0.1:' + site.address().port + '/article';
    await article.goto(articleURL);
    const tabId = await poll(() => worker.evaluate(async url => {
      const tab = (await browser.tabs.query({})).find(entry => entry.url === url);
      return tab && Zotero.Connector_Browser.getTabInfo(tab.id)?.translators?.length ? tab.id : null;
    }, articleURL), 'No citation translator was detected');
    // Invoke the pinned extension's handler for the same browser action as its toolbar button.
    await worker.evaluate(async id => Zotero.Connector_Browser.onZoteroButtonElementClick(await browser.tabs.get(id)), tabId);
    const popup = await poll(() => article.frames().find(frame => frame.url().includes('/progressWindow/progressWindow.html')),
      'Capture panel did not open');
    await popup.locator('.ProgressWindow-disclosure').click();
    const noteInput = popup.locator('textarea.ProgressWindow-noteEditor');
    const getCapture = async () => (await rows('/items/top')).find(row => row.data.title === title);
    const capture = await poll(getCapture, 'Translated article was not saved');
    assert.equal(capture.data.itemType, 'journalArticle');
    assert.equal(capture.data.creators[0].lastName, 'Chen');
    const children = () => rows('/items/' + capture.key + '/children');
    async function select(name, key) {
      await popup.getByRole('tree').getByText(name, { exact: true }).click();
      await poll(async () => (await rows('/items/' + capture.key)).data.collections.includes(key),
        'Collection selection was not persisted');
    }
    async function note(text) {
      await noteInput.fill(text);
      await noteInput.press('Tab');
      return poll(async () => (await children()).find(row => row.data.itemType === 'note' && row.data.note.includes(text)),
        'Capture note was not persisted');
    }
    await select(sections[0], collections.success[0]);
    const firstNote = await note(originalNote);
    await select(sections[1], collections.success[1]);
    assert.equal((await note(revisedNote)).key, firstNote.key);
    await popup.getByRole('button', { name: 'Done', exact: true }).click();

    const attachment = await poll(async () => (await children()).find(row => row.data.contentType === 'application/pdf'),
      'Captured PDF was not saved');
    assert.ok(pdfRequests > 0);
    assert.equal(attachment.data.parentItem, capture.key);
    assert.deepEqual((await rows('/items/' + capture.key)).data.collections, [collections.success[1]]);
    for (const key of [firstNote.key, attachment.key]) {
      assert.equal((await rows('/items/' + key)).data.parentItem, capture.key);
    }
    const expectedName = 'Chen - 2024 - ' + title + '.pdf';
    assert.equal(attachment.data.filename, expectedName);
    const onDisk = volume ? execFileSync('docker',['exec',container,'cat',join('/data/files/2024',expectedName)]) :
      readFileSync(join(data,'files','2024',expectedName));
    assert.deepEqual(onDisk, pdf);
    assert.deepEqual(Buffer.from(await (await request('/files/' + attachment.key)).arrayBuffer()), pdf);
    assert.deepEqual((await rows('/items/top')).map(row => row.key), [capture.key]);

    await context.setHTTPCredentials({ username: 'library', password: token });
    const library = await context.newPage();
    await library.goto(origin + '/library');
    async function checkLibraryCapture(page) {
      const url = page.url();
      const tabId = await poll(() => worker.evaluate(async url => {
        const tab = (await chrome.tabs.query({})).find(t => t.url === url);
        if (!tab || await chrome.action.isEnabled(tab.id)) return;
        const title = await chrome.action.getTitle({tabId: tab.id});
        return title === Zotero.getString('extensionIsDisabled', [ZOTERO_CONFIG.CLIENT_NAME]) && tab.id;
      }, url), 'Connector toolbar stayed active on ' + url);
      const before = (await rows('/items/top')).map(row => row.key);
      await worker.evaluate(async id => {
        await Zotero.Connector_Browser.onZoteroButtonElementClick(await chrome.tabs.get(id));
      }, tabId);
      assert.ok(!page.frames().some(frame => frame.url().includes('/progressWindow/progressWindow.html')));
      assert.deepEqual((await rows('/items/top')).map(row => row.key), before);
    }
    await checkLibraryCapture(library);
    await library.getByText(sections[1], { exact: true }).first().click();
    await library.getByText(title, { exact: true }).first().click();
    await checkLibraryCapture(library);
    await library.getByText('Attachments', { exact: true }).first().click();
    await library.getByText(expectedName, { exact: true }).first().waitFor();
    if (ACCEPTANCE_SCREENSHOT) await library.screenshot({ path: ACCEPTANCE_SCREENSHOT });
    // Use the shipped picker and reader. A populated srcdoc alone does not prove
    // that theme initialization completed and the reader made the frame visible.
    const snapshotName = 'Field specimen.html';
    const marker = 'snapshot-fixture-code';
    const snapshot = '<!doctype html><h1>Observed field specimen</h1><script>console.info("' + marker + '")</script>' +
      '<svg xmlns="http://www.w3.org/2000/svg" onload="console.info(&quot;' + marker + '&quot;)" width="0" height="0"></svg>';
    await library.getByTitle('New Item', {exact:true}).first().click();
    await library.locator('.dropdown-menu .btn-file').filter({hasText:'Upload File'}).locator('input').setInputFiles({
      name:snapshotName, mimeType:'text/html', buffer:Buffer.from(snapshot),
    });
    await poll(async () => (await rows('/items/top')).find(row => row.data.title === snapshotName && row.links.enclosure),
      'Snapshot upload did not finish');
    await library.keyboard.press('Escape');
    const readerPromise = context.waitForEvent('page');
    await library.getByText(snapshotName, {exact:true}).first().dblclick();
    const viewer = await readerPromise;
    const logs = [];
    viewer.on('console', message => logs.push({type:message.type(), text:message.text()}));
    const reader = viewer.frameLocator('iframe[src$="/reader/reader.html"]');
    const snapshotFrame = reader.frameLocator('.primary-view iframe.loaded');
    await snapshotFrame.getByRole('heading', {name:'Observed field specimen'}).waitFor({state:'visible'});
    assert.ok(logs.some(entry => /inline script.*Content Security Policy/i.test(entry.text)));
    assert.ok(logs.some(entry => /event handler.*Content Security Policy/i.test(entry.text)));
    assert.ok(!logs.some(entry => entry.type === 'info' && entry.text === marker));
    await checkLibraryCapture(viewer);
    // The same tab and route on another origin can capture again.
    const publisherLibraryURL = new URL('/library', articleURL).href;
    await viewer.goto(publisherLibraryURL);
    await poll(() => worker.evaluate(async url => {
      const tab = (await chrome.tabs.query({})).find(t => t.url === url);
      return tab && Zotero.Connector_Browser.getTabInfo(tab.id)?.translators?.length && chrome.action.isEnabled(tab.id);
    }, publisherLibraryURL), 'Publisher capture did not resume after leaving the reader');
    await viewer.close();
    // The live JSTOR reader exposes a canonical URL and a scripted download button.
    // Exercise detection without relying on network access or publisher challenge pages.
    async function detectChapter(canonical) {
      const chapter = await context.newPage();
      await chapter.route(chapterURL, route => route.fulfill({ contentType: 'text/html', body:
        `<!doctype html><title>Front Matter on JSTOR</title><link rel="canonical" href="${canonical}">
         <meta property="og:type" content="website"><meta property="og:title" content="Front Matter on JSTOR">
         <h1>Front Matter</h1><button>Download</button>` }));
      await chapter.goto(chapterURL);
      const labels = await poll(() => worker.evaluate(async url => {
        const tab = (await browser.tabs.query({})).find(t => t.url === url);
        const translators = tab && Zotero.Connector_Browser.getTabInfo(tab.id)?.translators;
        return translators?.length && translators.map(t => t.label);
      }, chapterURL), 'No translator detected for the reader page');
      await chapter.close();
      return labels;
    }
    assert.equal((await detectChapter('/stable/j.ctvr7fdrv.1'))[0], 'JSTOR');
    assert.ok(!(await detectChapter('https://elsewhere.example/stable/j.ctvr7fdrv.1')).includes('JSTOR'));

    for (const [pathname, expectedTitle] of [['/fallback', fallbackTitle], ['/plain', plainTitle], ['/embedded', 'Embedded article PDF']]) {
      const page = await context.newPage();
      const url = new URL(pathname, articleURL).href;
      await page.goto(url);
      const id = await poll(() => worker.evaluate(async ({url, expectArticle}) => {
        const tab = (await browser.tabs.query({})).find(t => t.url === url);
        const info = tab && Zotero.Connector_Browser.getTabInfo(tab.id);
        return Array.isArray(info?.translators) && (!expectArticle || info.translators.length > 0) && tab.id;
      }, {url, expectArticle:pathname === '/embedded'}), 'Translator detection did not finish for ' + pathname);
      await worker.evaluate(async id => Zotero.Connector_Browser.onZoteroButtonElementClick(await browser.tabs.get(id)), id);
      const parent = await poll(async () => (await rows('/items/top')).find(row => row.data.title === expectedTitle),
        'Missing citation for ' + pathname);
      const child = await poll(async () => (await rows('/items/' + parent.key + '/children'))
        .find(row => row.data.contentType === 'application/pdf'), 'Missing PDF for ' + pathname);
      assert.equal(child.data.parentItem, parent.key);
      assert.deepEqual(Buffer.from(await (await request('/files/' + child.key)).arrayBuffer()), pdf);
      await page.close();
    }
    const index = await context.newPage();
    await index.goto(new URL('/index', articleURL).href);
    const ambiguous = await worker.evaluate(async url => {
      const tab = (await browser.tabs.query({})).find(t => t.url === url);
      const [check] = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, func: () => Zotero.PagePDF.findURLs(document),
      });
      return check.result;
    }, index.url());
    assert.deepEqual(ambiguous, []);
    await request('/api/settings/rename-source-files', 'PUT', {enabled:false});
    const protectedURL = new URL('/protected.pdf', articleURL).href;
    const link = await (await request(api+'/items','POST',[{
      itemType:'attachment', linkMode:'linked_url', parentItem:capture.key, title:'Publisher edition.pdf',
      contentType:'application/pdf', url:protectedURL,
    }])).json();
    assert.deepEqual(link.failed,{});
    await index.goto(new URL('/publisher', articleURL).href);
    await library.locator('.settings-toggle').filter({visible:true}).first().click();
    const settings = library.getByRole('dialog',{name:'Settings'});
    await settings.getByText('Automatically Download PDFs',{exact:true}).click();
    await poll(async () => (await rows('/settings')).nasDownloadLinkedPDFs?.value === true,'PDF setting did not persist');
    if (process.env.LINKED_PDF_SCREENSHOT) await settings.screenshot({path:process.env.LINKED_PDF_SCREENSHOT,animations:'disabled'});
    const alarm = await worker.evaluate(() => chrome.alarms.get('nas-linked-pdfs'));
    assert.equal(alarm.periodInMinutes,1);
    await worker.evaluate(() => chrome.alarms.create('nas-linked-pdfs',{when:Date.now()+100}));
    const stored = await poll(async () => (await children()).find(row =>
      row.data.linkMode === 'imported_url' && row.data.url === protectedURL), 'Protected PDF was not converted');
    assert.notEqual(stored.key,link.success[0]);
    assert.equal((await rows('/items/'+link.success[0])).data.deleted,1);
    assert.equal(stored.data.parentItem,capture.key);
    assert.equal(stored.data.filename,'publisher-original.pdf');
    assert.deepEqual(Buffer.from(await (await request('/files/'+stored.key)).arrayBuffer()),pdf);
    // No saved PDF link. Discover the file in a matching publisher tab, then
    // check that the NAS independently recognizes the title and byline.
    const articlePage = 'https://publisher.example/study';
    const articleName = 'Seasonal changes in coastal forests';
    const articleBytes = execFileSync('docker',['exec',container,'python3','-c',
      'import fitz,sys; d=fitz.open(); p=d.new_page(); p.insert_text((42,72),sys.argv[1],fontsize=20); '+
      'p.insert_text((42,110),"By Ada Lee"); sys.stdout.buffer.write(d.tobytes())',articleName]);
    const publisher = await context.newPage();
    await publisher.route('https://publisher.example/**',async route=>{
      if (route.request().url()===articlePage) return route.fulfill({contentType:'text/html',
        body:`<title>${articleName}</title><meta name="citation_title" content="${articleName}">
          <meta name="citation_journal_title" content="Forest studies"><meta name="citation_pdf_url" content="/paper.pdf">`});
      assert.ok(!route.request().headers().authorization);
      if (route.request().url()===new URL('/paper.pdf',articlePage).href)
        return route.fulfill({contentType:'application/pdf',body:articleBytes});
      return route.fulfill({status:404});
    });
    const candidate = await (await request(api+'/items','POST',[{itemType:'journalArticle',url:articlePage,
      title:articleName,creators:[{creatorType:'author',firstName:'Ada',lastName:'Lee'}]}])).json();
    assert.deepEqual(candidate.failed,{});
    await publisher.goto(articlePage);
    await poll(()=>worker.evaluate(async url=>{
      const tab=(await chrome.tabs.query({})).find(t=>t.url===url);
      if (!tab) return false;
      const [state]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>!!globalThis.Zotero?.PagePDF});
      return state?.result;
    },articlePage),'Page PDF detector did not load');
    await worker.evaluate(()=>chrome.alarms.create('nas-linked-pdfs',{when:Date.now()+100}));
    const discovered = await poll(async()=> (await rows('/items/'+candidate.success[0]+'/children'))
      .find(row=>row.data.contentType==='application/pdf'),'Article PDF was not discovered in the matching publisher tab');
    assert.equal(discovered.data.parentItem,candidate.success[0]);
    assert.deepEqual(Buffer.from(await (await request('/files/'+discovered.key)).arrayBuffer()),articleBytes);
    await publisher.close();
    // The selected attachment can appear while the naming worker is still
    // placing the upload. Open review directly, without waiting for the file.
    const manuscript = execFileSync('docker', ['exec', container, 'python3', '-c', `import fitz, sys
doc = fitz.open()
page = doc.new_page()
for x, y, size, line in [(90, 95, 14, 'Seasonal patterns in coastal'),
                         (190, 112, 14, 'ecosystems'),
                         (110, 145, 12, 'Mei Chen'), (240, 145, 12, 'Amy Diaz'),
                         (130, 172, 11, 'Department of Earth Sciences'),
                         (210, 230, 14, 'Abstract')]:
    page.insert_text((x,y), line, fontsize=size)
sys.stdout.buffer.write(doc.tobytes())`]);
    const trashTitles = ['Batch removal A', 'Batch removal B'];
    const trash = await (await request(api + '/items','POST',
      trashTitles.map(title => ({itemType:'book',title,deleted:1})))).json();
    assert.deepEqual(trash.failed, {});
    const review = await context.newPage();
    await review.goto(origin + '/library');
    await review.getByTitle('New Item', {exact:true}).first().click();
    await review.locator('.dropdown-menu .btn-file').filter({hasText:'Upload File'}).locator('input').setInputFiles({
      name:'manuscript.pdf', mimeType:'application/pdf', buffer:manuscript,
    });
    await review.keyboard.press('Escape');
    await review.getByText('manuscript.pdf',{exact:true}).first().click();
    await review.getByRole('button',{name:'Create Parent from Metadata'}).first().click();
    const dialog = review.getByRole('dialog').filter({hasText:'Create parent from metadata'});
    await dialog.getByText(/Mei Chen, Amy Diaz/).waitFor();
    const source = (await rows('/items/top')).find(row => row.data.filename === 'manuscript.pdf');
    await dialog.getByRole('button',{name:'Create parent',exact:true}).click();
    await dialog.waitFor({state:'hidden'});
    const filed = (await rows('/items/' + source.key)).data;
    const record = (await rows('/items/' + filed.parentItem)).data;
    assert.equal(record.title, 'Seasonal patterns in coastal ecosystems');
    assert.deepEqual(record.creators.map(c => c.lastName), ['Chen','Diaz']);
    assert.deepEqual(Buffer.from(await (await request('/files/'+source.key)).arrayBuffer()),manuscript);

    await review.getByText('Trash',{exact:true}).first().click();
    await review.getByText(trashTitles[0],{exact:true}).first().click();
    await review.getByText(trashTitles[1],{exact:true}).first().click({modifiers:['Shift']});
    const removal = review.waitForResponse(r => r.request().method() === 'DELETE' && r.url().includes('itemKey='));
    await review.getByTitle('Delete Permanently',{exact:true}).first().click();
    const removed = await removal;
    assert.equal(removed.status(),204);
    assert.ok(Number(removed.request().headers()['if-unmodified-since-version']) > 0);
    assert.deepEqual(new URL(removed.url()).searchParams.get('itemKey').split(',').sort(), Object.values(trash.success).sort());
    assert.equal((await rows('/items/'+link.success[0])).data.deleted,1);
    await review.close();
    console.log('Web Library verified immediate parent review, stored PDF readback and versioned batch deletion.');
    if (headed) {
      // Keep a library and publisher selected in separate Chrome windows.
      const nextPage = context.waitForEvent('page');
      await worker.evaluate(() => chrome.windows.create({url: 'about:blank'}));
      const otherLibrary = await nextPage;
      await otherLibrary.goto(origin + '/library');
      await checkLibraryCapture(otherLibrary);
      const publisherWindow = await worker.evaluate(async id => (await chrome.tabs.get(id)).windowId, tabId);
      await article.bringToFront();
      await worker.evaluate(id => chrome.windows.update(id, {focused: true}), publisherWindow);
      const hasSaveMenu = () => worker.evaluate(async () => {
        try {
          await browser.contextMenus.update('zotero-context-menu-webpage-withSnapshot-save', {});
          return true;
        } catch {
          return false;
        }
      });
      await poll(hasSaveMenu, 'Publisher save menu was missing after switching windows');
      await otherLibrary.reload();
      await checkLibraryCapture(otherLibrary);
      assert.ok(await hasSaveMenu(), 'Background library navigation removed the publisher save menu');
      await otherLibrary.close();
    }

    // A second address for the same test server lets us verify the old tab can save to the new pairing.
    await prefs.bringToFront();
    await prefs.locator('[data-edit]').click();
    await prefs.getByLabel('Server address').fill(origin.replace('127.0.0.1', 'localhost'));
    await prefs.getByLabel('Library token').fill(token);
    await prefs.getByRole('button', {name: 'Connect', exact: true}).click();
    await prefs.getByText('Connected', {exact: true}).waitFor();
    await library.bringToFront();
    const previousURL = library.url();
    const oldTabId = await poll(() => worker.evaluate(async url => {
      const tab = (await chrome.tabs.query({active: true, lastFocusedWindow: true}))[0];
      return tab?.url === url && await chrome.action.isEnabled(tab.id) && tab.id;
    }, previousURL), 'Previous library tab stayed disabled after re-pairing');
    await worker.evaluate(async id => Zotero.Connector_Browser.onZoteroButtonElementClick(await chrome.tabs.get(id)), oldTabId);
    await poll(async () => (await rows('/items/top')).some(row => row.data.url === previousURL),
      'Previously excluded tab did not save to the new pairing');
    console.log('Linked PDF setting passed: saved a cookie-protected PDF, verified parent, bytes and original link in Trash.');
    console.log('Chrome capture passed: article, collection move, stable edited note, PDF readback, native HTML upload, and sandboxed snapshot rendering.');
  } finally {
    try {
      await context?.close();
    } finally {
      site.close();
      try {
        if (container) docker('rm', '-fv', container);
      } finally {
        rmSync(run, { recursive: true, force: true });
      }
    }
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
