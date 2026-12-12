import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { libraryTransaction, openLibrary } from './library.ts';
import { writeItemRecord } from './library-writer.ts';
import { createPdfNaming } from './pdf-naming.ts';
import { webUpload, webUploadContent } from './web-upload.ts';

test('migration blocks an unfinished web transfer and preserves registration retries after commit', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'zotpub-migration-'));
  t.after(() => rmSync(folder, {recursive:true, force:true}));
  const original = join(folder,'original'), copy = join(folder,'copy');
  const key = 'FILE2222', filename = 'notes.txt', contentType = 'text/plain';
  const bytes = Buffer.from('Notes from the field');
  const tool = fileURLToPath(new URL('../scripts/migrate_library_data.py', import.meta.url));
  const run = (...args: string[]) => spawnSync('python3', ['-B', tool, ...args], { encoding:'utf8' });
  let root = original, db = openLibrary(root);
  t.after(() => { if (db.isOpen) db.close(); });
  let naming = await createPdfNaming(db, root);
  libraryTransaction(db, () => writeItemRecord(db, key, {
    itemType:'attachment', linkMode:'imported_file', title:'Notes', filename, contentType,
  }, new Date().toISOString(), true));
  const post = (params: Record<string,string>) => webUpload(new Request('http://nas/users/1/items/' + key + '/file', {
    method:'POST', headers:{'If-None-Match':'*'}, body:new URLSearchParams(params),
  }), db, root, naming.flush);
  const { uploadKey } = await (await post({filename, contentType, filesize:String(bytes.length),
    mtime:'1770000000000', md5:createHash('md5').update(bytes).digest('hex')}))!.json();
  const req = Object.assign(Readable.from([bytes]), {headers:{'content-length':String(bytes.length)}});
  assert.equal((await webUploadContent(req as IncomingMessage, db, root, key, uploadKey)).status, 201);
  const staged = db.prepare("SELECT path FROM web_uploads WHERE phase='ready'").get()!;
  db.close();
  for (const args of [['--check-backup', original], [original, copy]]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /web_uploads: files\//);
    assert.equal(existsSync(copy), false);
    assert.deepEqual(readFileSync(join(original, String(staged.path))), bytes);
  }
  db = openLibrary(original);
  naming = await createPdfNaming(db, original);
  const done = await post({upload:uploadKey});
  assert.equal(done!.status, 204);
  db.close();
  const result = run(original, copy);
  assert.equal(result.status, 0, result.stderr);
  root = copy;
  db = openLibrary(copy);
  naming = await createPdfNaming(db, copy);
  const retry = await post({upload:uploadKey});
  assert.equal(retry!.status, 204);
  assert.equal(retry!.headers.get('Last-Modified-Version'), done!.headers.get('Last-Modified-Version'));
  const file = db.prepare('SELECT path FROM attachments WHERE id=? AND item_id=?').get(key, key)!;
  assert.deepEqual(readFileSync(join(copy, String(file.path))), bytes);
});
