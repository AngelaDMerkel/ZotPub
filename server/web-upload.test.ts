import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('local PDF upload validates capability, integrity, ownership, versions and retries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nas-web-upload-'));
  const token = randomBytes(32).toString('hex');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./http.ts', import.meta.url))], {
    env: { ...process.env, APP_DATA: dir, LIBRARY_TOKEN: token, APP_ORIGIN: '', PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    const output = String((await once(child.stdout, 'data'))[0]);
    const base = 'http://127.0.0.1:' + Number(/port (\d+)/.exec(output)?.[1]);
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const items = await (await fetch(base + '/zapi/users/1/items', {
      method: 'POST',
      headers,
      body: JSON.stringify([
        { itemType: 'journalArticle', title: 'Article', key: 'ARTICLE1' },
        {
          itemType: 'attachment',
          title: 'File',
          filename: 'one.pdf',
          contentType: 'application/pdf',
          parentItem: 'ARTICLE1',
          linkMode: 'imported_file',
          key: 'PDFKEY01',
        },
        {
          itemType: 'attachment',
          title: 'Other',
          filename: 'other.pdf',
          contentType: 'application/pdf',
          linkMode: 'imported_file',
          key: 'PDFKEY02',
        },
      ]),
    })).json();
    assert.deepEqual(items.failed, {});
    const bytes = Buffer.from('%PDF-1.4\nNative upload test\n%%EOF');
    const md5 = createHash('md5').update(bytes).digest('hex');
    const form = new URLSearchParams({
      filename: 'one.pdf',
      filesize: String(bytes.length),
      mtime: '1750000012345',
      md5,
    });
    const file = base + '/zapi/users/1/items/PDFKEY01/file';
    const formHeaders = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Bearer ' + token,
      'If-None-Match': '*',
    };
    const post = (url: string, h: Record<string, string>, body: BodyInit) =>
      fetch(url, { method: 'POST', headers: h, body });
    assert.equal((await post(file, { 'Content-Type': formHeaders['Content-Type'] }, form)).status, 401);
    assert.equal((await post(file, { ...formHeaders, 'If-None-Match': '' }, form)).status, 428);
    const large = new URLSearchParams(form);
    large.set('filesize', String(128 * 1024 * 1024 + 1));
    assert.equal((await post(file, formHeaders, large)).status, 413);
    const auth = await (await post(file, formHeaders, form)).json();
    assert.equal((await (await post(file, formHeaders, form)).json()).uploadKey, auth.uploadKey);
    const commit = new URLSearchParams({ upload: auth.uploadKey });
    assert.equal((await post(file, formHeaders, commit)).status, 409);
    assert.equal((await post(auth.url.replace('PDFKEY01', 'PDFKEY02'), {}, bytes)).status, 404);
    assert.equal((await post(auth.url, { Origin: 'https://other.invalid' }, bytes)).status, 403);
    assert.equal((await post(auth.url, {}, Buffer.alloc(bytes.length))).status, 400);
    assert.equal((await post(auth.url, {}, bytes)).status, 201);
    assert.equal((await post(auth.url, {}, bytes)).status, 201);
    assert.equal((await post(file.replace('PDFKEY01', 'PDFKEY02'), formHeaders, commit)).status, 404);
    const done = await post(file, formHeaders, commit);
    assert.equal(done.status, 204);
    const retry = await post(file, formHeaders, commit);
    assert.equal(retry.status, 204);
    assert.equal(retry.headers.get('Last-Modified-Version'), done.headers.get('Last-Modified-Version'));
    assert.equal((await post(auth.url, {}, bytes)).status, 409);
    const get = await fetch(base + '/files/PDFKEY01', { headers });
    assert.deepEqual(Buffer.from(await get.arrayBuffer()), bytes);
    const item = await (await fetch(base + '/zapi/users/1/items/PDFKEY01', { headers })).json();
    assert.equal(item.data.md5, md5);
    assert.equal(item.data.parentItem, 'ARTICLE1');
    assert.equal(item.links.enclosure.length, bytes.length);
    assert.equal(readdirSync(join(dir, 'files')).length, 1);
  } finally {
    const exit = once(child, 'exit');
    child.kill();
    await exit;
    rmSync(dir, { recursive: true, force: true });
  }
});
