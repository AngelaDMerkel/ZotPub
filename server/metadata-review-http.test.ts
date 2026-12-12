import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

test('metadata review prepares DOI changes before browsing and saves only after confirmation', {timeout:30000}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-prepared-review-'));
  const token = randomBytes(32).toString('hex');
  const article = {itemType:'journalArticle', creators:[{creatorType:'author', firstName:'Jo', lastName:'Lee'}]};
  const changed = {...article, key:'FIELD222', title:'Field observations on coastal processes', DOI:'10.5555/field'};
  const same = {...article, key:'RIVER222', title:'River migration through coastal wetlands', DOI:'10.5555/river'};
  const failed = {...article, key:'DELTA222', title:'Sediment transport across river deltas', DOI:'10.5555/delta'};
  const titleOnly = {...article, key:'CLIFF222', title:'Rates of cliff erosion along the coast'};
  const calls: {url:string; body:string}[] = [];
  const translator = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req.setEncoding('utf8')) body += chunk;
    calls.push({url:req.url!, body});
    if (body === failed.DOI) return res.writeHead(503).end('Provider unavailable');
    const result = body === changed.DOI ? [{...changed, date:'2024'}] : body === same.DOI ? [same] : [];
    res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(result));
  });
  translator.listen(0, '127.0.0.1');
  await once(translator, 'listening');
  const port = (translator.address() as {port:number}).port;
  const child = spawn(process.execPath, [fileURLToPath(new URL('./http.ts', import.meta.url))], {
    env: {PATH:process.env.PATH, APP_DATA:root, LIBRARY_TOKEN:token, BIND_HOST:'127.0.0.1', PORT:'0',
      TRANSLATION_SERVER_URL:'http://127.0.0.1:' + port, ZOTERO_API_KEY_FILE:'/dev/null'},
    stdio:['ignore','pipe','inherit'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill('SIGTERM');
    await exited;
    translator.close();
    rmSync(root, {recursive:true, force:true});
  });
  const line = String((await once(child.stdout, 'data', {signal:t.signal}))[0]);
  const address = /port (\d+)/.exec(line);
  assert.ok(address, line);
  const origin = 'http://127.0.0.1:' + address[1];
  const request = async (path:string, body?:unknown, method = body ? 'POST' : 'GET') => {
    const response = await fetch(origin + path, {
      method, signal:t.signal, body:JSON.stringify(body),
      headers:{Authorization:'Bearer ' + token, 'Content-Type':'application/json'},
    });
    assert.ok(response.ok, method + ' ' + path + ' returned ' + response.status);
    if (response.status !== 204) return response.json();
  };
  const items = '/zapi/users/1/items';
  const list = items + '/top?searchKey=nas-metadata-review';
  const obsolete = await fetch(origin+'/zapi/users/1/settings/nasRetrieveMetadata', {
    method:'PUT',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:JSON.stringify({value:true}),
  });
  assert.equal(obsolete.status,409);
  await request('/zapi/users/1/settings/nasRetrieveMetadata', {value:false}, 'PUT');
  const created = await request(items, [changed, same, failed, titleOnly]);
  assert.deepEqual(created.failed, {});

  // Do not visit Metadata Review until the worker has attempted all three identifiers.
  const identifiers = [changed.DOI, same.DOI, failed.DOI].sort();
  for (let i=0; i<240 && !identifiers.every(id => calls.some(call => call.body === id)); i++) await delay(50);
  assert.deepEqual(calls.map(call => call.body).sort(), identifiers);
  assert.ok(calls.every(call => call.url === '/search?text=0'));
  let rows = await request(list);
  for (let i=0; i<60 && !rows.length; i++) {
    await delay(50);
    rows = await request(list);
  }
  assert.deepEqual(rows.map(row => row.key), [changed.key]);
  const status = await request('/api/metadata-review/status');
  assert.equal(status.ready,1);
  assert.equal(status.retrying,1);
  assert.ok(status.nextRetry > Date.now());
  assert.equal(rows[0].version, created.successful[0].version);
  assert.ok(!rows[0].data.date);
  const review = await request('/api/items/' + changed.key + '/citation?prepared=1');
  assert.equal(review.parent, changed.key);
  assert.equal(review.key, changed.key);
  assert.deepEqual(review.fields, {date:'2024'});
  assert.deepEqual(calls.map(call => call.body).sort(), identifiers);

  await request('/api/items/' + review.key + '/citation', {token:review.token, fields:['date'], choices:{date:0}});
  const saved = await request(items + '/' + changed.key);
  assert.equal(saved.data.date, '2024');
  assert.equal(saved.data.title, changed.title);
  assert.ok(saved.version > rows[0].version);
  assert.deepEqual(await request(list), []);
  assert.ok(calls.every(call => call.url === '/search?text=0' && identifiers.includes(call.body)));
});
