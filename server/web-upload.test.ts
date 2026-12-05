import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { fixture } from './test-support/zotero.ts';
import { createPdfNaming } from './pdf-naming.ts';
import { pdfBundle, bundlePayload } from './pdf-bundle.ts';
import { webEntity } from './web-read.ts';
import { webUpload, webUploadContent } from './web-upload.ts';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
        {
          itemType: 'journalArticle',
          title: 'Article',
          date: '2024',
          creators: [{ creatorType: 'author', lastName: 'Chen' }],
          key: 'ARTICLE1',
        },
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
    assert.equal(Number(done.headers.get('Last-Modified-Version')), item.version);
    assert.equal(item.data.parentItem, 'ARTICLE1');
    assert.equal(item.links.enclosure.length, bytes.length);
    assert.equal(readdirSync(join(dir, 'files')).length, 1);
    const namedPath = join(dir, 'files', '2024', 'Chen - 2024 - Article.pdf');
    assert.deepEqual(readFileSync(namedPath), bytes);
    assert.equal(item.data.filename, 'Chen - 2024 - Article.pdf');
    const matching = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Bearer ' + token,
      'If-Match': md5,
    };
    assert.deepEqual(await (await post(file, matching, form)).json(), { exists: 1 });
    assert.equal(
      (await (await fetch(base + '/zapi/users/1/items/PDFKEY01', { headers })).json()).data.filename,
      item.data.filename,
    );
    const newer = Buffer.concat([bytes, Buffer.from('changed')]);
    const updated = new URLSearchParams(form);
    updated.set('md5', createHash('md5').update(newer).digest('hex'));
    updated.set('filesize', String(newer.length));
    const imported = new DatabaseSync(join(dir, 'library.sqlite'));
    try {
      imported.prepare('INSERT OR REPLACE INTO web_file_data VALUES(?,?)').run('PDFKEY01',
        JSON.stringify({ deleted: 1, note: 'Imported note', mtime: 1 }));
      assert.equal((await post(file, matching, updated)).status, 400);
      imported.exec("UPDATE web_file_data SET data=json_remove(data,'$.deleted') WHERE key='PDFKEY01'");
    } finally {
      imported.close();
    }
    const next = await (await post(file, matching, updated)).json();
    assert.equal((await post(next.url, {}, newer)).status, 201);
    // An edit to the staged replacement must never retire the still-valid published PDF.
    const staged = readdirSync(join(dir, 'files')).find(name => name.endsWith('.pdf'))!;
    const damaged = Buffer.from(newer);
    damaged[damaged.length - 1] ^= 1;
    writeFileSync(join(dir, 'files', staged), damaged);
    const finishNext = new URLSearchParams({ upload: next.uploadKey });
    assert.equal((await post(file, matching, finishNext)).status, 409);
    assert.deepEqual(readFileSync(namedPath), bytes);
    assert.equal((await post(next.url, {}, newer)).status, 201);
    const localEdit = Buffer.from(bytes);
    localEdit[localEdit.length - 1] ^= 1;
    writeFileSync(namedPath, localEdit);
    const commitNext = new URLSearchParams({ upload: next.uploadKey });
    assert.equal((await post(file, matching, commitNext)).status, 412);
    assert.equal((await post(file, matching, form)).status, 412);
    assert.deepEqual(readFileSync(namedPath), localEdit);
    const refreshed = await (await fetch(base + '/zapi/users/1/items/PDFKEY01', { headers })).json();
    const current = { ...matching, 'If-Match': refreshed.data.md5 };
    assert.equal(current['If-Match'], createHash('md5').update(localEdit).digest('hex'));
    assert.equal((await post(file, current, commitNext)).status, 412);
    const replacement = await (await post(file, current, updated)).json();
    assert.notEqual(replacement.uploadKey, next.uploadKey);
    assert.equal((await post(replacement.url, {}, newer)).status, 201);
    assert.equal((await post(file, current, new URLSearchParams({ upload: replacement.uploadKey }))).status, 204);
    assert.deepEqual(readFileSync(namedPath), newer);
    assert.deepEqual(readdirSync(join(dir, 'files', '2024')), ['Chen - 2024 - Article.pdf']);
    const latest = await (await fetch(base + '/zapi/users/1/items/PDFKEY01', { headers })).json();
    assert.equal(latest.data.note, 'Imported note');
    assert.equal(latest.data.mtime, Number(updated.get('mtime')));
    const second = file.replace('PDFKEY01', 'PDFKEY02');
    const waiting = await (await post(second, formHeaders, form)).json();
    assert.equal((await post(waiting.url, {}, bytes)).status, 201);
    const jobs = new DatabaseSync(join(dir, 'library.sqlite'));
    try {
      const row = jobs.prepare('SELECT path FROM web_uploads WHERE token=?').get(waiting.uploadKey)!;
      const abandoned = join(dir, String(row.path));
      writeFileSync(abandoned, 'NAS edit retained on expiration');
      jobs.prepare('UPDATE web_uploads SET expires=unixepoch()-1 WHERE token=?').run(waiting.uploadKey);
      const again = await (await post(second, formHeaders, form)).json();
      assert.notEqual(again.uploadKey, waiting.uploadKey);
      assert.equal(readFileSync(abandoned, 'utf8'), 'NAS edit retained on expiration');
    } finally { jobs.close(); }
    const removed = await fetch(base + '/zapi/users/1/items/PDFKEY01', {
      method: 'DELETE',
      headers: { ...headers, 'If-Unmodified-Since-Version': String(latest.version) },
    });
    assert.equal(removed.status, 204);
    assert.equal(existsSync(namedPath), false);
  } finally {
    const exit = once(child, 'exit');
    child.kill();
    await exit;
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const format of ['plain', 'legacy', 'working']) {
  const bundled = format !== 'plain';
  test('browser replacement preserves attachment metadata and companions, format ' + format, async t => {
    const f = fixture(t, false), naming = await createPdfNaming(f.db, f.dir);
    const parent = 'PAPER222', id = 'ATTACH22';
    const prior = Buffer.from('%PDF-source'), edited = Buffer.from('%PDF-edited');
    const digest = (value: Buffer, algorithm = 'md5') => createHash(algorithm).update(value).digest('hex');
    await f.write({ key: parent, itemType: 'book', title: 'Book' });
    if (bundled) await f.write({ key: id, parentItem: parent, itemType: 'attachment', title: 'Publisher copy',
      linkMode: 'imported_file', contentType: 'application/pdf', filename: 'original.pdf' });
    const priorPath = 'files/original.pdf';
    writeFileSync(join(f.dir, priorPath), prior);
    f.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(id, parent, 'original.pdf',
      bundled ? 'application/pdf' : 'application/octet-stream', priorPath);
    const archive = 'files/original.zip', member = 'document/original.pdf';
    if (bundled) {
      if (format === 'working') {
        mkdirSync(join(f.dir, 'files/companions/ATTACH22/data'), { recursive: true });
        writeFileSync(join(f.dir, 'files/companions/ATTACH22/data/supplement.csv'), '1,2,3');
        f.db.prepare('INSERT INTO zotero_pdf_working VALUES(?,?,?,?,?)').run(id, member, '', '', '');
        f.db.prepare('INSERT INTO zotero_pdf_members VALUES(?,?,?,?)').run(id, 'data/supplement.csv', 'files/companions/ATTACH22/data/supplement.csv', digest(Buffer.from('1,2,3'),'sha256'));
      } else {
        execFileSync('python3', ['-c', `import sys,zipfile
with zipfile.ZipFile(sys.argv[1],'w') as z:
    z.write(sys.argv[2],sys.argv[3])
    z.writestr('data/supplement.csv',b'1,2,3')`, join(f.dir, archive), join(f.dir, priorPath), member]);
        f.db.prepare('INSERT INTO zotero_pdf_bundles VALUES(?,?,?,?,?)')
          .run(id, member, archive, digest(readFileSync(join(f.dir, archive)), 'sha256'), digest(prior));
      }
      f.db.exec('CREATE TABLE zotero_directory_files(id TEXT PRIMARY KEY,path TEXT NOT NULL,sha256 TEXT NOT NULL)');
      f.db.prepare('INSERT INTO zotero_directory_files VALUES(?,?,?)').run(id, priorPath, digest(prior, 'sha256'));
    } else {
      await f.write({ key: id, title: 'Publisher copy', contentType: 'application/pdf' });
    }
    await naming.flush();
    const post = (fields: Record<string, string>) => webUpload(new Request('http://nas/users/1/items/' + id + '/file',
      { method: 'POST', headers: { 'If-Match': digest(prior) }, body: new URLSearchParams(fields) }), f.db, f.dir, naming.flush);
    const auth = await (await post({ filename: 'updated.pdf', md5: digest(edited), filesize: String(edited.length), mtime: '5000' }))!.json();
    const body = Object.assign(Readable.from([edited]), { headers: {} }) as unknown as IncomingMessage;
    await webUploadContent(body, f.db, f.dir, id, auth.uploadKey);
    assert.equal((await post({ upload: auth.uploadKey }))!.status, 204);
    const { path } = f.db.prepare('SELECT path FROM attachments WHERE id=?').get(id)!;
    const saved = webEntity(f.db, 'items', id)!.data;
    assert.equal(saved.parentItem, parent);
    assert.equal(saved.title, 'Publisher copy');
    assert.equal(saved.md5, digest(edited));
    assert.equal(saved.mtime, 5000);
    assert.deepEqual(readFileSync(join(f.dir, String(path))), edited);
    if (bundled) {
      const bundle = pdfBundle(f.db, id)!;
      assert.equal(bundle.kind, format);
      if (bundle.kind === 'legacy') assert.equal(bundle.path, archive);
      const result = await bundlePayload(f.dir, join(f.dir, String(path)), bundle);
      try {
        const entries = execFileSync('python3', ['-c', `import json,sys,zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    print(json.dumps({n:z.read(n).decode() for n in z.namelist()}))`, result.path], {encoding:'utf8'});
        assert.deepEqual(JSON.parse(entries), { [member]: edited.toString(), 'data/supplement.csv': '1,2,3' });
      } finally { await result.close(); }
      assert.equal(f.db.prepare('SELECT sha256 FROM zotero_directory_files WHERE id=?').get(id), undefined);
    } else {
      assert.equal(f.db.prepare('SELECT 1 FROM items WHERE id=?').get(id), undefined);
    }
  });
}
