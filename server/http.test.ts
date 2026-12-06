import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';

async function start(root: string, token: string, username = '', password = '', extraEnv: NodeJS.ProcessEnv = {}) {
  const entry = fileURLToPath(new URL('./http.ts', import.meta.url));
  const child = spawn(process.execPath, [entry], {
    env: {
      ...process.env, APP_DATA: root, LIBRARY_TOKEN: token, APP_ORIGIN: '', PORT: '0',
      LIBRARY_USERNAME: username, LIBRARY_PASSWORD: password, ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const line = String((await once(child.stdout, 'data'))[0]);
  const port = /port (\d+)/.exec(line);
  if (!port) {
    child.kill();
    throw new Error('Unexpected server output');
  }
  const origin = 'http://127.0.0.1:' + port[1];
  const exited = once(child, 'exit');
  return {
    origin,
    stop: async () => {
      if (!child.killed) child.kill('SIGTERM');
      await exited;
    },
  };
}

test('Web Library writes republish sibling filenames and leave their later versions discoverable', async () => {
  const root = mkdtempSync(join(tmpdir(),'nas-editions-'));
  const token = randomBytes(32).toString('hex');
  const live = await start(root, token);
  const headers = { authorization:'Bearer '+token };
  const base = live.origin+'/zapi/users/1/items';
  const parent = 'PAPER234', accepted = 'ACPTA234', published = 'PUBLA234';
  const record = async (key: string) => (await fetch(base+'/'+key,{headers})).json();
  const jsonWrite = (url: string, method: string, data: unknown, extra: Record<string,string> = {}) =>
    fetch(url,{method,headers:{...headers,...extra,'Content-Type':'application/json'},body:JSON.stringify(data)});
  async function upload(key: string, filename: string) {
    const bytes = Buffer.from('%PDF-1.4 '+key);
    const md5 = createHash('md5').update(bytes).digest('hex');
    const opts = {method:'POST',headers:{...headers,'If-None-Match':'*'}};
    const registered = await fetch(base+'/'+key+'/file',{...opts,body:new URLSearchParams({
      filename,md5,mtime:'1700000000000',filesize:String(bytes.length)})});
    assert.equal(registered.status,200);
    const descriptor = await registered.json();
    const sent = await fetch(new URL(descriptor.url,live.origin),{method:'POST',headers,body:bytes});
    assert.equal(sent.status,201);
    const finished = await fetch(base+'/'+key+'/file',{...opts,body:new URLSearchParams({upload:descriptor.uploadKey})});
    assert.equal(finished.status,204);
  }
  const meta = (key: string, filename: string) => ({key,itemType:'attachment',parentItem:parent,linkMode:'imported_file',
    title:filename,filename,contentType:'application/pdf'});
  const named = (title: string, edition = '') => 'Chen - 2024 - '+title+(edition ? ' ['+edition+']' : '')+'.pdf';
  function verify(title: string) {
    assert.equal(readFileSync(join(root,'files/2024',named(title,'accepted')),'utf8'),'%PDF-1.4 '+accepted);
    assert.equal(readFileSync(join(root,'files/2024',named(title,'published')),'utf8'),'%PDF-1.4 '+published);
  }
  try {
    const created = await jsonWrite(base,'POST',[{key:parent,itemType:'book',title:'Forest',date:'2024',
      creators:[{creatorType:'author',firstName:'Dana',lastName:'Chen'}]},meta(accepted,'accepted.pdf')]);
    assert.deepEqual((await created.json()).failed,{});
    await upload(accepted,'accepted.pdf');
    assert.ok(existsSync(join(root,'files/2024',named('Forest'))));
    const second = await jsonWrite(base,'POST',[meta(published,'published.pdf')]);
    assert.deepEqual((await second.json()).failed,{});
    assert.ok(existsSync(join(root,'files/2024',named('Forest','accepted'))));
    await upload(published,'published.pdf');
    verify('Forest');
    const edited = await jsonWrite(base+'/'+parent,'PATCH',{title:'Wetlands'},
      {'If-Unmodified-Since-Version':String((await record(parent)).version)});
    assert.equal(edited.status,204);
    verify('Wetlands');
    const since = edited.headers.get('Last-Modified-Version');
    const changed = await (await fetch(base+'?format=versions&since='+since,{headers})).json();
    assert.ok(changed[accepted] && changed[published]);
    const custom = live.origin+'/api/items/'+parent;
    const current = await (await fetch(custom,{headers})).json();
    assert.equal((await jsonWrite(custom,'PATCH',{data:{title:'Marsh'},version:current.version})).status,200);
    verify('Marsh');
  } finally {
    await live.stop();
    rmSync(root,{recursive:true,force:true});
  }
});

test('HTTP authenticates Connector saves and protects browser writes across container-style restarts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nas-http-'));
  const token = randomBytes(32).toString('hex');
  const basic = 'Basic ' + Buffer.from('library:' + token).toString('base64');
  const bearer = 'Bearer ' + token;
  let live = await start(root, token);
  try {
    const health = await fetch(live.origin + '/health');
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('Server'), 'zotpub');
    assert.equal((await fetch(live.origin + '/api/items')).status, 401);
    const denial = await fetch(live.origin + '/connector/ping', { headers: { authorization: basic } });
    assert.equal(denial.status, 401);
    assert.equal(denial.headers.get('X-Zotero-Version'), 'zotpub');
    assert.equal(denial.headers.get('X-Zotero-Connector-API-Version'), '3');
    const ping = await fetch(live.origin + '/connector/ping', { headers: { authorization: bearer } });
    assert.equal(ping.status, 200);
    assert.equal(ping.headers.get('X-Zotero-Version'), 'zotpub');
    assert.equal(ping.headers.get('X-Zotero-Connector-API-Version'), '3');
    assert.equal(await ping.text(), 'zotpub connector server is available');
    const httpPost = (path: string, auth: string, input: unknown, origin?: string) =>
      fetch(live.origin + path, {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/json', ...(origin ? { origin } : {}) },
        body: JSON.stringify(input),
      });
    assert.equal(
      (await httpPost('/api/collections', basic, { name: 'foreign' }, 'https://other.example')).status,
      403,
    );
    assert.equal((await httpPost('/api/collections', basic, { name: 'Research' }, live.origin)).status, 201);
    const setting = '/api/settings/rename-source-files';
    const setNaming = (enabled: unknown, origin = live.origin) =>
      fetch(live.origin + setting, {
        method: 'PUT',
        headers: { authorization: basic, origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
    assert.equal((await fetch(live.origin + setting)).status, 401);
    assert.equal((await setNaming(false, 'https://other.example')).status, 403);
    assert.equal((await setNaming('false')).status, 400);
    assert.deepEqual(await (await setNaming(false)).json(), { enabled: false });
    const oversized = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(live.origin + setting, {
        method: 'PUT',
        headers: { authorization: bearer, 'content-type': 'application/json' },
      }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      req.on('error', reject);
      req.write(' '.repeat(2048));
      req.end(' '.repeat(2049));
    });
    assert.equal(oversized, 413);
    const save = await httpPost('/connector/saveItems', bearer, {
      sessionID: 'browser',
      uri: 'https://example.org/paper',
      items: [{
        id: '1',
        title: 'Canopy study',
        date: '2024',
        creators: [{ creatorType: 'author', lastName: 'Chen' }],
        itemType: 'journalArticle',
      }],
    });
    assert.equal(save.status, 201);
    await live.stop();
    live = await start(root, token);
    const response = await fetch(live.origin + '/zapi/users/1/items/top', {
      headers: { authorization: basic },
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json())[0].data.title, 'Canopy study');
    assert.deepEqual(
      await (await fetch(live.origin + setting, { headers: { authorization: basic } })).json(),
      { enabled: false },
    );
    const payload = Buffer.from('%PDF-1.4\nCaptured citation\n%%EOF');
    const attachment = await fetch(live.origin + '/connector/saveAttachment?sessionID=browser', {
      method: 'POST',
      headers: {
        authorization: bearer,
        'Content-Type': 'application/pdf',
        'X-Metadata': JSON.stringify({
          id: 'pdf',
          parentItemID: '1',
          url: 'https://journal.example/articles/original%20paper.pdf',
          title: 'Full Text PDF',
        }),
      },
      body: payload,
    });
    assert.equal(attachment.status, 201);
    const oldPath = join(root, 'files', '2024', 'original paper.pdf');
    assert.deepEqual(readFileSync(oldPath), payload);
    assert.deepEqual(await (await setNaming(true)).json(), { enabled: true });
    const named = join(root, 'files', '2024', 'Chen - 2024 - Canopy study.pdf');
    assert.deepEqual(readFileSync(named), payload);
    assert.equal(existsSync(oldPath), false);
    assert.deepEqual(await (await setNaming(false)).json(), { enabled: false });
    assert.ok(existsSync(named));

    const desktop = '/api/desktop-exports';
    assert.equal((await fetch(live.origin + desktop, { method: 'POST' })).status, 401);
    assert.equal((await httpPost(desktop, basic, {}, 'https://other.example')).status, 403);
    const prepared = await httpPost(desktop, basic, {}, live.origin);
    assert.equal(prepared.status, 201);
    const download = await prepared.json();
    assert.equal(download.missing, 0);
    assert.match(download.url, /^\/api\/desktop-exports\/[a-f0-9-]+$/);
    assert.equal((await fetch(live.origin + download.url)).status, 401);
    const next = await httpPost(desktop, basic, {}, live.origin);
    assert.equal(next.status, 201);
    assert.equal((await httpPost(desktop, basic, {}, live.origin)).status, 429);
    const headers = { authorization: basic };
    const head = await fetch(live.origin + download.url, { method: 'HEAD', headers });
    assert.equal(head.status, 200);
    const zip = await fetch(live.origin + download.url, { headers });
    assert.equal(zip.headers.get('content-type'), 'application/zip');
    const bytes = Buffer.from(await zip.arrayBuffer());
    assert.equal(Number(head.headers.get('content-length')), bytes.length);
    assert.ok(bytes.includes(Buffer.from('Zotero/zotero.sqlite')));
    assert.ok(bytes.includes(payload));
    // Leave one ZIP unclaimed; a completed Content-Length download must free
    // the other slot even for a browser that closes its socket immediately.
    for (let round = 0; round < 3; round++) {
      const fresh = await httpPost(desktop, basic, {}, live.origin);
      assert.equal(fresh.status, 201);
      const body = await fetch(live.origin + (await fresh.json()).url, {
        headers: { ...headers, connection: 'close' },
      });
      assert.equal((await body.arrayBuffer()).byteLength, Number(body.headers.get('content-length')));
    }
    // Leave the second completed ZIP unclaimed when stopping during the next preparation.
    assert.equal((await fetch(live.origin + (await next.json()).url, { method: 'HEAD', headers })).status, 200);

    const lock = new DatabaseSync(join(root, 'library.sqlite'));
    try {
      lock.exec('BEGIN IMMEDIATE'); // Hold the worker at its first database read.
      const previous = new Set(readdirSync(root));
      const pending = fetch(live.origin + desktop, {
        method: 'POST', headers: { authorization: bearer }, signal: AbortSignal.timeout(8000),
      });
      const isPreparing = () => readdirSync(root).some(n => n.startsWith('.zotpub-desktop-export-') && !previous.has(n));
      for (let i = 0; i < 200 && !isPreparing(); i++) await delay(10);
      assert.ok(isPreparing());
      const [cancelled] = await Promise.all([pending, live.stop()]);
      assert.equal(cancelled.status, 503);
      assert.deepEqual(readdirSync(root).filter(n => n.startsWith('.zotpub-desktop-export-')), []);
    } finally {
      lock.close();
    }
  } finally {
    await live.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Web Library file conversion uses the private translator and leaves writes to the client', { timeout: 10000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'nas-citation-import-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const token = randomBytes(32).toString('hex');
  const translated = [
    { key: 'TEMPKEY1', itemType: 'journalArticle', title: 'Forêt' },
    { itemType: 'note', parentItem: 'TEMPKEY1', note: '<p>Field notes</p>' },
  ];
  const citation = 'TY  - JOUR\nTI  - Forêt\nER  -\n';
  const seen: { path?: string; authorization?: string; origin?: string; type?: string; text: string }[] = [];
  const began = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const translator = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    seen.push({
      path: req.url, authorization: req.headers.authorization, origin: req.headers.origin,
      type: req.headers['content-type'], text,
    });
    if (text === 'abort') {
      res.once('close', disconnected.resolve);
      began.resolve();
      return;
    }
    if (text === 'unsupported') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('No suitable translators found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(text === 'no results' ? [] : translated));
  });
  translator.listen(0, '127.0.0.1');
  await once(translator, 'listening');
  t.after(() => {
    translator.close();
    translator.closeAllConnections();
  });
  const address = translator.address();
  assert.ok(address && typeof address === 'object');
  const live = await start(root, token, '', '', {
    TRANSLATION_SERVER_URL: 'http://127.0.0.1:' + address.port,
  });
  const authorization = 'Basic ' + Buffer.from('library:' + token).toString('base64');
  const post = (body: string, options: RequestInit = {}) =>
    fetch(live.origin + '/import?url=https%3A%2F%2Felsewhere.example', {
      method: 'POST', body,
      headers: { 'Content-Type': 'text/plain', origin: live.origin, authorization },
      ...options,
    });

  try {
    assert.equal((await post(citation, { headers: { 'Content-Type': 'text/plain' } })).status, 401);
    assert.equal((await post(citation, {
      headers: { 'Content-Type': 'text/plain', origin: 'https://elsewhere.example', authorization },
    })).status, 403);
    assert.equal((await post(' ')).status, 400);
    const oversized = await fetch(live.origin + '/import', {
      method: 'POST',
      headers: { authorization, origin: live.origin, 'Content-Type': 'text/plain' },
      body: 'X'.repeat(5 * 1024 * 1024 + 1),
    });
    assert.equal(oversized.status, 413);
    assert.deepEqual(seen, []);

    const result = await post(citation);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), translated);
    assert.deepEqual(seen, [{
      path: '/import', authorization: undefined, origin: undefined, type: 'text/plain', text: citation,
    }]);
    const items = await fetch(live.origin + '/zapi/users/1/items', { headers: { authorization } });
    assert.equal(items.status, 200);
    assert.deepEqual(await items.json(), []);

    const unsupported = await post('unsupported');
    assert.equal(unsupported.status, 500);
    assert.match(unsupported.headers.get('content-type') || '', /^text\/plain/);
    assert.equal(await unsupported.text(), 'No suitable translators found');
    const empty = await post('no results');
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), []);

    const controller = new AbortController();
    const aborted = assert.rejects(post('abort', { signal: controller.signal }), { name: 'AbortError' });
    await began.promise;
    controller.abort();
    await Promise.all([aborted, disconnected.promise]);
  } finally {
    await live.stop();
  }
});

test('identifier lookup uses the private search endpoint and leaves item creation to the client', async t => {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-lookup-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const calls: {path: string; body: string; authorization?: string; key?: string | string[]; origin?: string}[] = [];
  const result = [{key:'SAMPLE22', itemType:'book', title:'Sample book'}];
  const translator = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    calls.push({path:req.url!, body, authorization:req.headers.authorization, key:req.headers['zotero-api-key'], origin:req.headers.origin});
    if (body === 'missing') res.writeHead(501).end('No identifiers found');
    else if (body === '10.2307/4486062') res.writeHead(501).end('No items returned from any translator');
    else if (body === 'offline') res.writeHead(500).end('Provider unavailable');
    else res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(body === 'malformed' ? [{}] : result));
  });
  translator.listen(0,'127.0.0.1');
  await once(translator,'listening');
  t.after(() => translator.close());
  const port = (translator.address() as {port:number}).port;
  const token = randomBytes(32).toString('hex');
  const live = await start(root, token, '', '', {TRANSLATION_SERVER_URL:'http://127.0.0.1:'+port});
  t.after(live.stop);
  const authorization = 'Basic '+Buffer.from('library:'+token).toString('base64');
  const headers = {authorization, origin:live.origin, 'Content-Type':'text/plain'};
  const post = (body: string, h: Record<string,string> = headers) =>
    fetch(live.origin+'/search', {method:'POST',headers:h,body});
  assert.equal((await post('9780141439518', {'Content-Type':'text/plain'})).status,401);
  assert.equal((await post('9780141439518', {...headers,origin:'https://elsewhere.example'})).status,403);
  assert.equal((await post('9780141439518', {...headers,'Content-Type':'application/json'})).status,415);
  assert.equal((await post('x'.repeat(4097))).status,413);
  assert.equal((await post('  ')).status,400);
  assert.equal(calls.length,0);
  const found = await post('9780141439518');
  assert.equal(found.status,200);
  assert.deepEqual(await found.json(),result);
  assert.deepEqual(calls,[{path:'/search?text=0',body:'9780141439518',authorization:undefined,key:undefined,origin:undefined}]);
  assert.deepEqual(await (await post('arXiv:math.GT/0309136v2')).json(), result);
  assert.equal(calls.at(-1)!.body, 'math/0309136');
  const empty = await post('missing');
  assert.equal(empty.status,200);
  assert.deepEqual(await empty.json(),[]);
  assert.equal((await post('10.2307/4486062')).status,503);
  assert.equal((await post('offline')).status,502);
  assert.equal((await post('malformed')).status,502);
  assert.deepEqual(await (await fetch(live.origin+'/zapi/users/1/items',{headers:{authorization}})).json(),[]);
});

test('browser credentials can be changed independently of the Connector token', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nas-browser-login-'));
  const token = randomBytes(32).toString('hex');
  const password = 'sample:' + randomBytes(16).toString('hex');
  const basic = (username: string, password: string) =>
    'Basic ' + Buffer.from(username + ':' + password).toString('base64');
  const server = await start(root, token, 'reader', password);
  try {
    const status = async (path: string, authorization: string) =>
      (await fetch(server.origin + path, { headers: { authorization } })).status;
    assert.equal(await status('/library', basic('reader', password)), 200);
    assert.equal(await status('/library', basic('reader', token)), 401);
    assert.equal(await status('/library', basic('library', password)), 401);
    assert.equal(await status('/connector/ping', basic('reader', password)), 401);
    assert.equal(await status('/connector/ping', 'Bearer ' + password), 401);
    assert.equal(await status('/connector/ping', 'Bearer ' + token), 200);
  } finally {
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the strict apply route rechecks a preview even when the two reviewed versions are current', async t => {
  const root = mkdtempSync(join(tmpdir(), 'nas-http-duplicates-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const token = randomBytes(32).toString('hex');
  const live = await start(root, token);
  const headers = { authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const db = new DatabaseSync(join(root, 'library.sqlite'));
  try {
    const add = db.prepare("INSERT INTO items(id,data,updated) VALUES(?,?,'2025-01-01')");
    const article = { DOI: '10.1234/current', itemType: 'journalArticle', title: 'Rainfall', date: '2024',
      creators: [{ creatorType: 'author', lastName: 'Lee' }] };
    add.run('A', JSON.stringify(article));
    add.run('B', JSON.stringify(article));
    const path = live.origin + '/api/duplicates/preview';
    assert.equal((await fetch(path)).status, 401);
    const preview = async () => (await fetch(path, { headers })).json();
    const pair = (await preview()).eligible[0];
    const apply = () => fetch(live.origin + '/api/duplicates/apply', {
      method: 'POST', headers, body: JSON.stringify({ items: pair.items }),
    });
    add.run('C', JSON.stringify({ ...article, itemType: 'preprint' }));
    assert.equal((await apply()).status, 409);
    assert.equal((await preview()).eligible.length, 0);
    db.exec("UPDATE items SET data=json_set(data,'$.deleted',1) WHERE id='C'");
    const response = await apply();
    assert.equal(response.status, 200);
    assert.equal((await response.json()).key, 'A');
    assert.equal((await apply()).status, 409);
  } finally {
    db.close();
    await live.stop();
  }
});

test('a bundled PDF opens inline with byte ranges and the raw download retains its supplemental files', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-pdf-view-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const token = randomBytes(32).toString('hex');
  const live = await start(root, token);
  const headers = { authorization: 'Bearer ' + token };
  const db = new DatabaseSync(join(root, 'library.sqlite'));
  try {
    const path = join(root, 'files', 'paper.zip');
    const archive = (value: string) =>
      execFileSync('python3', [
        '-c',
        "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED); z.writestr('folder/paper.pdf',sys.argv[2]); z.writestr('extra.txt','supplement'); z.close()",
        path,
        value,
      ]);
    const pdf = '%PDF-1.7 archived bytes';
    archive(pdf);
    const insert = db.prepare("INSERT INTO items(id,data,updated) VALUES(?,?,'2026-01-01')");
    insert.run('BOOK', JSON.stringify({ itemType: 'book', title: 'Book' }));
    insert.run(
      'PDF',
      JSON.stringify({
        itemType: 'attachment',
        parentItem: 'BOOK',
        linkMode: 'imported_file',
        contentType: 'application/pdf',
        filename: 'paper.pdf',
      }),
    );
    db.exec(
      "INSERT INTO attachments VALUES('PDF','BOOK','paper.pdf.zip','application/zip','files/paper.zip'); CREATE TABLE zotero_zip_formats(id TEXT PRIMARY KEY,primaryPath TEXT,contentType TEXT); INSERT INTO zotero_zip_formats VALUES('PDF','folder/paper.pdf','application/pdf')",
    );
    const api = live.origin + '/zapi/users/1/items/';
    const meta = await (await fetch(api + 'BOOK', { headers })).json();
    assert.equal(meta.links.attachment.attachmentType, 'application/pdf');
    const view = live.origin + await (await fetch(api + 'PDF/file/view/url', { headers })).text();
    const head = await fetch(view, { method: 'HEAD', headers });
    assert.equal(head.headers.get('content-length'), String(pdf.length));
    assert.equal(head.headers.get('content-type'), 'application/pdf');
    assert.match(head.headers.get('content-disposition')!, /^inline/);
    const parts = await Promise.all(
      ['bytes=0-4', 'bytes=-5'].map((range) => fetch(view, { headers: { ...headers, range } })),
    );
    assert(parts.every((r) => r.status === 206));
    assert.deepEqual(await Promise.all(parts.map((r) => r.text())), ['%PDF-', 'bytes']);
    const original = await fetch(api + 'PDF/file', { headers });
    assert.deepEqual(Buffer.from(await original.arrayBuffer()), readFileSync(path));
    const revised = '%PDF-1.7 replacement';
    archive(revised);
    assert.equal(await (await fetch(view, { headers })).text(), revised);
  } finally {
    db.close();
    await live.stop();
  }
});

test('native file redirects describe the transport and authorize that revision for a second GET', async t => {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-storage-download-')), token = randomBytes(32).toString('hex');
  const live = await start(root, token), headers = {'Zotero-API-Key': token};
  const db = new DatabaseSync(join(root, 'library.sqlite'));
  t.after(async () => {db.close(); await live.stop(); rmSync(root, {recursive: true, force: true});});
  const addItem = db.prepare("INSERT INTO items(id,data,updated) VALUES(?,?,'2026-01-01')");
  const addFile = db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)');
  const files: [string,string,string,Buffer][] = [
    ['EMPTY001','EMPTY','application/octet-stream',Buffer.alloc(0)],
    ['WORD0001','Lab notes.docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document',Buffer.from('PK\x03\x04Office')],
    ['BINARY01','README','application/octet-stream',Buffer.from([0,255,1,2])],
    ['EPUB0001','livre.epub','application/epub+zip',Buffer.from('PK\x03\x04EPUB')],
    ['VECTOR01','diagram.svg','image/svg+xml',Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
  ];
  for (const [key, filename, mime, bytes] of files) {
    const md5 = createHash('md5').update(bytes).digest('hex'), mtime = 1612345678123;
    addItem.run(key, JSON.stringify({itemType:'attachment', linkMode:'imported_file', filename, contentType:mime, md5, mtime}));
    addFile.run(key, key, filename, mime, 'files/' + key);
    writeFileSync(join(root, 'files', key), bytes);
    const api = live.origin + '/zapi/users/1/items/' + key;
    const meta = await (await fetch(api, {headers})).json();
    assert.equal(meta.data.contentType, mime);
    const view = await (await fetch(api + '/file/view/url', {headers})).text();
    const browserHeaders = {Authorization:'Bearer ' + token};
    const browser = await fetch(live.origin + view, {headers:browserHeaders});
    if (!bytes.length) {
      assert.equal((await fetch(live.origin + view, {method:'HEAD', headers:browserHeaders})).headers.get('content-length'), '0');
      const range = await fetch(live.origin + view, {headers:{...browserHeaders, range:'bytes=0-'}});
      assert.equal(range.status, 416);
      assert.equal(range.headers.get('content-range'), 'bytes */0');
    }
    assert.match(browser.headers.get('content-disposition')!, /^attachment;/);
    assert.match(browser.headers.get('content-security-policy')!, /sandbox/);
    assert.deepEqual(Buffer.from(await browser.arrayBuffer()), bytes);
    const transfer = await fetch(api + '/file', {headers, redirect:'manual'});
    assert.equal(transfer.status, 302);
    assert.equal(transfer.headers.get('zotero-file-compressed'), 'No');
    assert.equal(transfer.headers.get('zotero-file-md5'), md5);
    assert.equal(transfer.headers.get('zotero-file-size'), String(bytes.length));
    assert.equal(transfer.headers.get('zotero-file-modification-time'), String(mtime));
    assert.equal(transfer.headers.get('last-modified-version'), String(meta.version));
    const location = new URL(transfer.headers.get('location')!);
    const content = await fetch(location);
    assert.equal(content.status, 200);
    assert.equal(content.headers.get('etag'), '"' + md5 + '"');
    assert.equal(content.headers.get('content-disposition'), "attachment; filename*=UTF-8''" + encodeURIComponent(filename));
    assert.deepEqual(Buffer.from(await content.arrayBuffer()), bytes);
    assert.equal((await fetch(location.origin + location.pathname)).status, 401);
    writeFileSync(join(root, 'files', key), Buffer.from('revised'));
    assert.equal((await fetch(location)).status, 412);
    const changed = await (await fetch(live.origin + '/zapi/users/1/items?format=versions&since=' + meta.version, {headers})).json();
    assert(changed[key] > meta.version);
    const updated = await (await fetch(api, {headers})).json();
    assert.equal(updated.version, changed[key]);
    const bytesNow = await fetch(api + '/file', {headers, redirect:'manual'});
    assert.equal(updated.data.md5, createHash('md5').update('revised').digest('hex'));
    assert.equal(bytesNow.headers.get('zotero-file-md5'), updated.data.md5);
  }
});

test('the snapshot reader gets the HTML entry page and sibling resources while storage receives the full ZIP', async t => {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-snapshot-reader-')), token = randomBytes(32).toString('hex');
  const live = await start(root, token), headers = {Authorization:'Bearer ' + token};
  const db = new DatabaseSync(join(root, 'library.sqlite'));
  t.after(async () => {db.close(); await live.stop(); rmSync(root, {recursive:true, force:true});});
  const html = '<html><link rel="stylesheet" href="../style.css"><p>Field notes</p></html>';
  const css = 'p{color:green}', path = join(root, 'files', 'snapshot.zip');
  execFileSync('python3', ['-c', "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('doc/index.html',sys.argv[2]); z.writestr('style.css',sys.argv[3]); z.close()",path,html,css]);
  db.exec(`INSERT INTO items(id,data,updated) VALUES('PARENT01','{"itemType":"webpage","title":"Field notes"}','2026-01-01');
    INSERT INTO attachments VALUES('SNAP0001','PARENT01','index.html.zip','application/zip','files/snapshot.zip');
    CREATE TABLE zotero_zip_formats(id TEXT PRIMARY KEY,primaryPath TEXT,contentType TEXT);
    INSERT INTO zotero_zip_formats VALUES('SNAP0001','doc/index.html','text/html');`);
  const api = live.origin + '/zapi/users/1/items/';
  const parent = await (await fetch(api + 'PARENT01', {headers})).json();
  assert.equal(parent.links.attachment.attachmentType, 'text/html');
  const snapshot = await (await fetch(api + 'SNAP0001', {headers})).json();
  assert.equal(snapshot.data.contentType, 'text/html');
  assert.equal(snapshot.data.filename, 'index.html');
  const view = new URL(await (await fetch(api + 'SNAP0001/file/view/url', {headers})).text(), live.origin);
  const primary = await fetch(view, {headers});
  assert.equal(await primary.text(), html);
  assert.equal(primary.headers.get('content-type'), 'application/octet-stream');
  assert.match(primary.headers.get('content-security-policy')!, /sandbox/);
  const stylesheet = await fetch(new URL('../style.css',view), {headers});
  assert.equal(await stylesheet.text(), css);
  assert.equal(stylesheet.headers.get('content-type'), 'text/css');
  const redirect = await fetch(api + 'SNAP0001/file', {headers,redirect:'manual'});
  const zip = readFileSync(path);
  assert.equal(redirect.headers.get('zotero-file-compressed'), 'Yes');
  assert.equal(redirect.headers.get('zotero-file-md5'), createHash('md5').update(zip).digest('hex'));
  assert.deepEqual(Buffer.from(await (await fetch(redirect.headers.get('location')!)).arrayBuffer()), zip);
});
