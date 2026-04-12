import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDirectoryImports } from './directory-import.ts';

const worker = `
import argparse, json, os, time
from pathlib import Path
p=argparse.ArgumentParser()
p.add_argument("mode")
for key in ("source","data","manifest","report"):p.add_argument("--"+key,type=Path)
a=p.parse_args()
m=json.loads(a.manifest.read_text())
counts={"collections":1,"references":3,"notes":4,"documents":2,"embeddedImages":1,"annotations":5}
base={"counts":counts,"needed":[f for f in m["files"] if f["path"]=="storage/ABCD1234/paper.pdf"],"previouslyImported":False}
base["missing"]=[{"key":"MISSING1","name":"linked.pdf","item":"Parent","kind":"linked","relativePath":"archive/linked.pdf"}] if not m["resolutions"] else []
if (a.data/"block-worker").exists():time.sleep(5)
if a.mode=="import":
    assert (a.source/"storage/ABCD1234/paper.pdf").read_bytes()==b"%PDF-test"
    assert (a.source/"resolutions/MISSING1.file").read_bytes()==b"linked file"
    base.update(verified={"notes":4,"files":3,"annotations":5},preserved={},records=[{"key":"MISSING1","status":"verified"}])
a.report.write_text(json.dumps(base))
`;
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'directory-service-'));
  const script = join(root, 'worker.py');
  writeFileSync(script, worker);
  const sqlite = new DatabaseSync(join(root, 'input.sqlite'));
  sqlite.exec('create table records(id integer)');
  sqlite.close();
  const dbBytes = readFileSync(join(root, 'input.sqlite'));
  let service = createDirectoryImports(root, { script });
  const http = createServer(async (req, res) => {
    if (
      !await service.handle(
        req,
        res,
        new URL(req.url!, 'http://localhost').pathname,
      )
    ) {
      res.statusCode = 404;
      res.end();
    }
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const base = 'http://127.0.0.1:' + (http.address() as { port: number }).port +
    '/api/directory-imports';
  const files = [{ path: 'zotero.sqlite', size: dbBytes.length }, {
    path: 'storage/ABCD1234/paper.pdf',
    size: 9,
  }, { path: 'storage/ABCD1234/.zotero-ft-cache', size: 4 }];
  async function req(
    method: string,
    route = '',
    body?: BodyInit,
    headers?: Record<string, string>,
  ) {
    return fetch(base + route, { method, body, headers });
  }
  const post = (route: string, payload?: unknown) =>
    req(
      'POST',
      route,
      payload === undefined ? undefined : JSON.stringify(payload),
      payload === undefined ? undefined : { 'Content-Type': 'application/json' },
    );
  const create = () => post('', { folder: 'Zotero', files });
  const put = (id: string, path: string, bytes: Buffer) =>
    req(
      'PUT',
      '/' + id + '/file?path=' + encodeURIComponent(path),
      new Uint8Array(bytes),
    );
  async function wait(id: string, phase: string) {
    for (let i = 0; i < 200; i++) {
      const status = await (await req('GET', '/' + id)).json();
      if (status.phase === phase) return status;
      if (status.phase === 'error') assert.fail(JSON.stringify(status.error));
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('Timed out waiting for ' + phase);
  }
  return {
    root,
    files,
    req,
    post,
    create,
    put,
    wait,
    dbBytes,
    restart() {
      service.close();
      service = createDirectoryImports(root, { script });
    },
    async finish() {
      service.close();
      http.close();
      http.closeAllConnections();
      await once(http, 'close');
      rmSync(root, { recursive: true, force: true });
    },
  };
}
test('directory job validates source inventory and stages only requested bytes', async () => {
  const f = await fixture();
  try {
    for (
      const [path, size] of [
        ['../zotero.sqlite', 1],
        ['storage/AAAABBBB/../../data', 3],
        ['secrets/library-token', 3],
        ['zotero.sqlite-wal', 3],
        ['storage/ABCD1234/PAPER.pdf', 9],
      ]
    ) {
      const response = await f.post('', {
        folder: 'Zotero',
        files: [...f.files, { path, size }],
      });
      assert.ok(response.status >= 400 && response.status < 500, String(path));
    }
    const initial = await f.create();
    assert.equal(initial.status, 201);
    const { id } = await initial.json();
    const path = '/' + id;
    assert.equal((await f.post(path + '/scan')).status, 409);
    assert.equal(
      (await f.put(id, 'storage/ABCD1234/paper.pdf', Buffer.from('%PDF-test')))
        .status,
      403,
    );
    assert.equal(
      (await f.put(id, 'zotero.sqlite', Buffer.alloc(f.dbBytes.length))).status,
      422,
    );
    assert.equal((await f.put(id, 'zotero.sqlite', f.dbBytes)).status, 204);
    assert.equal((await f.post(path + '/scan')).status, 202);
    const scan = await f.wait(id, 'review');
    assert.deepEqual(scan.inventory, {
      collections: 1,
      references: 3,
      notes: 4,
      documents: 2,
      images: 1,
      annotations: 5,
    });
    assert.equal(scan.missing[0].parentTitle, 'Parent');
    assert.deepEqual(scan.remaining, [{
      path: 'storage/ABCD1234/paper.pdf',
      size: 9,
    }]);
    f.restart();
    assert.equal(
      (await (await f.req('GET', path)).json()).databaseUploaded,
      true,
    );
    assert.equal((await f.put(id, 'zotero.sqlite', f.dbBytes)).status, 204);
    const other = Buffer.from(f.dbBytes);
    other[other.length - 1] ^= 1;
    assert.equal((await f.put(id, 'zotero.sqlite', other)).status, 409);
    assert.equal((await f.post(path + '/start')).status, 409);
    const linked = (filename: string, bytes: string) =>
      f.req(
        'PUT',
        path + '/resolutions/MISSING1?kind=linked&name=' + filename,
        bytes,
      );
    assert.equal((await linked('wrong.pdf', 'linked file')).status, 400);
    assert.equal((await linked('linked.pdf', 'linked file')).status, 204);
    assert.equal((await linked('linked.pdf', 'linked file')).status, 204);
    assert.equal((await linked('linked.pdf', 'wrong bytes')).status, 409);
    assert.equal((await f.post(path + '/scan')).status, 202);
    await f.wait(id, 'review');
    assert.equal((await f.post(path + '/start')).status, 409);
    assert.equal(
      (await f.put(
        id,
        'storage/ABCD1234/.zotero-ft-cache',
        Buffer.from('test'),
      )).status,
      403,
    );
    assert.equal(
      (await f.put(id, 'storage/ABCD1234/paper.pdf', Buffer.from('%PDF-test')))
        .status,
      204,
    );
    assert.equal((await f.post(path + '/start')).status, 202);
    const done = await f.wait(id, 'done');
    assert.equal(done.report.checks.files, 3);
    assert.equal(
      existsSync(join(f.root, 'directory-imports', id, 'source')),
      false,
    );
    f.restart();
    const report = await f.req('GET', path + '/report');
    assert.match(
      String(report.headers.get('Content-Disposition')),
      /attachment/,
    );
    assert.equal((await report.json()).records[0].status, 'verified');
    assert.equal((await f.post(path + '/start')).status, 202);
    assert.equal((await f.req('DELETE', path)).status, 204);
    assert.equal((await f.req('GET', path)).status, 404);
  } finally {
    await f.finish();
  }
});
test('restart reports interrupted workers and allows a retry without losing the source', async () => {
  const f = await fixture();
  try {
    const { id } = await (await f.create()).json();
    await f.put(id, 'zotero.sqlite', f.dbBytes);
    writeFileSync(join(f.root, 'block-worker'), '');
    assert.equal((await f.post('/' + id + '/scan')).status, 202);

    f.restart();
    const interrupted = await (await f.req('GET', '/' + id)).json();
    assert.equal(interrupted.phase, 'error');
    assert.equal(interrupted.error.code, 'interrupted');
    rmSync(join(f.root, 'block-worker'));
    assert.equal((await f.post('/' + id + '/scan')).status, 202);
    await f.wait(id, 'review');
    writeFileSync(join(f.root, 'block-worker'), '');
    assert.equal((await f.post('/' + id + '/scan')).status, 202);
    assert.equal((await f.req('DELETE', '/' + id)).status, 204);
    assert.equal(existsSync(join(f.root, 'directory-imports', id)), false);
  } finally {
    await f.finish();
  }
});

test('operator-configured manifest and storage limits report their actual values', async () => {
  const names = ['DIRECTORY_IMPORT_MAX_GIB', 'DIRECTORY_IMPORT_MAX_ENTRIES'] as const;
  const prior = names.map((n) => process.env[n]);
  process.env.DIRECTORY_IMPORT_MAX_GIB = '1';
  process.env.DIRECTORY_IMPORT_MAX_ENTRIES = '2';
  let f;
  try {
    f = await fixture();
    const count = await f.post('', { folder: 'Zotero', files: f.files });
    assert.equal(count.status, 413);
    assert.match((await count.json()).error, /2 files/);
    const total = await f.post('', {
      folder: 'Zotero',
      files: [f.files[0], { path: 'storage/ABCD1234/paper.pdf', size: 1024 ** 3 }],
    });
    assert.equal(total.status, 413);
    assert.match((await total.json()).error, /1 GiB/);
  } finally {
    for (let i = 0; i < names.length; i++) {
      if (prior[i] === undefined) delete process.env[names[i]];
      else process.env[names[i]] = prior[i];
    }
    await f?.finish();
  }
});
