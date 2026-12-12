import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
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
base["missing"]=[{"key":"MISSING1","name":"linked.pdf","parent":"PARENT01","item":"Parent","kind":"linked","relativePath":"archive/linked.pdf"}] if not m["resolutions"] else []
if (a.data/"extra-missing").exists():
    base["missing"].append(dict(key="EXTRA002",name="extra.pdf",parent="PARENT01",item="Parent",kind="webdav"))
if (a.data/"extra-group").exists():
    account=int((a.data/"extra-group").read_text())
    base["groupReview"]=[dict(id=19,account=account,counts=counts)]
    base["missing"].append(dict(base["missing"][0],groupID=19,libraryName="Team"))
if (a.data/"duplicates").exists():
    counts["references"]=23
    base["duplicates"]=[dict(key=str(i).zfill(8),target="TARGET01",reason="doi",title="Existing",incomingTitle="Incoming",fields={"date":"2025"}) for i in range(23)]
    if a.mode=="import":
        assert m["duplicateMode"]=="fill-missing" and len(m["duplicateReview"])==23
        base["duplicateResults"]={"filled":1,"skipped":22}
if (a.data/"block-worker").exists():time.sleep(5)
if a.mode=="import":
    base["namingMode"]=m.get("renameSourceFiles")
    base["dedupSetting"]=m.get("deduplicateImports")
    base["policy"]=m.get("duplicateMode")
    assert (a.source/"storage/ABCD1234/paper.pdf").read_bytes()==b"%PDF-test"
    partial=bool(base["missing"])
    if partial: assert m.get("allowMissing") is True
    else: assert (a.source/"resolutions/MISSING1.file").read_bytes()==b"linked file"
    record=dict(kind="files",key="MISSING1",name="linked.pdf",parent="PARENT01",status="missing" if partial else "verified")
    base.update(verified={"notes":4,"files":3-len(base["missing"]),"annotations":5},preserved={},records=[record])
    if (a.data/"bad-count").exists():base["verified"]["files"]=3
    if (a.data/"bad-label").exists():base["missing"][0]["name"]="different.pdf"
    if (a.data/"bad-key").exists():base["missing"][0]["key"]="NEW00001"
base["libraries"]=[dict(name="My Library", counts=counts, missing=len(base["missing"]), duplicates=len(base.get("duplicates",[])))]
a.report.write_text(json.dumps(base))
`;
async function fixture(getDeduplicateImports = () => true, getRenameSourceFiles = () => true) {
  const root = mkdtempSync(join(tmpdir(), 'directory-service-'));
  const script = join(root, 'worker.py');
  writeFileSync(script, worker);
  const sqlite = new DatabaseSync(join(root, 'input.sqlite'));
  sqlite.exec('create table records(id integer)');
  sqlite.close();
  const dbBytes = readFileSync(join(root, 'input.sqlite'));
  let service = createDirectoryImports(root, { script, getDeduplicateImports, getRenameSourceFiles });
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
    base,
    files,
    req,
    post,
    create,
    put,
    wait,
    dbBytes,
    restart(legacyCatalog = false) {
      service.close();
      if (legacyCatalog) {
        const old = new DatabaseSync(join(root, 'directory-imports', 'jobs.sqlite'));
        old.exec('ALTER TABLE jobs DROP COLUMN rename_source_files');
        old.close();
      }
      service = createDirectoryImports(root, { script, getDeduplicateImports, getRenameSourceFiles });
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
    assert.deepEqual((await (await f.req('GET', path + '?poll=1')).json()).remaining, scan.remaining);
    assert.deepEqual(scan.inventory, {
      collections: 1,
      references: 3,
      notes: 4,
      documents: 2,
      images: 1,
      annotations: 5,
    });
    assert.equal(scan.missing[0].parentTitle, 'Parent');
    // A proxy can forward a browser upload without Content-Length. The client should
    // still receive the permanent 413 instead of a socket reset implying it can retry.
    const excess = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        f.base + path + '/file?path=storage/ABCD1234/paper.pdf',
        { method: 'PUT' },
        (res) => {
          res.resume();
          req.end();
          resolve(res.statusCode!);
        },
      );
      req.on('error', reject);
      req.write(Buffer.alloc(10));
    });
    assert.equal(excess, 413);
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
test('reopen a staged import blocked by an older collection-key check', async t => {
  const f = await fixture();
  t.after(() => f.finish());
  const { id } = await (await f.create()).json();
  const path = '/' + id;
  await f.put(id, 'zotero.sqlite', f.dbBytes);
  await f.post(path + '/scan');
  const review = await f.wait(id, 'review');
  await f.put(id, 'storage/ABCD1234/paper.pdf', Buffer.from('%PDF-test'));
  const catalog = new DatabaseSync(join(f.root, 'directory-imports', 'jobs.sqlite'));
  try {
    const fail = catalog.prepare("UPDATE jobs SET phase='error',fault=? WHERE id=?");
    for (const kind of ['item', 'collection']) {
      fail.run(JSON.stringify({code: 'verification', message: `A NAS ${kind} already uses source key COLLECT1.`}), id);
      f.restart();
      const job = await (await f.req('GET', path)).json();
      assert.equal(job.phase, kind === 'collection' ? 'review' : 'error');
      assert.deepEqual(job.missing, review.missing);
      assert.deepEqual(job.remaining, []);
    }
  } finally {
    catalog.close();
  }
  assert.equal((await f.post(path + '/start', {allowMissing: true})).status, 202);
  assert.equal((await f.wait(id, 'done')).report.checks.missing, 1);
});

test('a recovered job missing library counts or group policies must rescan before publication', async t => {
  const f = await fixture();
  t.after(() => f.finish());
  const { id } = await (await f.create()).json();
  const path = '/' + id;
  await f.put(id, 'zotero.sqlite', f.dbBytes);
  await f.post(path + '/scan');
  await f.wait(id, 'review');
  await f.req('PUT', path + '/resolutions/MISSING1?kind=linked&name=linked.pdf', 'linked file');
  await f.post(path + '/scan');
  await f.wait(id, 'review');
  await f.put(id, 'storage/ABCD1234/paper.pdf', Buffer.from('%PDF-test'));
  const catalog = new DatabaseSync(join(f.root, 'directory-imports', 'jobs.sqlite'));
  try {
    const failed = catalog.prepare("UPDATE jobs SET phase='error',inventory=?,fault=?,review_libraries=?,reviewed_groups=? WHERE id=?");
    const job = await (await f.req('GET', path)).json();
    const withGroup = [...job.libraries, {groupID:8001, name:'Group', counts:job.inventory}];
    for (const breakdown of [null, JSON.stringify(job.libraries), JSON.stringify(withGroup)]) {
      failed.run(JSON.stringify(job.inventory), JSON.stringify({code:'verification',message:'A NAS collection already uses source key COLLECT1.'}),
        breakdown, JSON.stringify([{id:8001, account:7, counts:job.inventory}]), id);
      f.restart();
      const interrupted = await (await f.req('GET', path)).json();
      assert.equal(interrupted.error.code, 'interrupted');
      assert.equal((await f.post(path + '/start')).status, 409);
    }
  } finally {
    catalog.close();
  }
  await f.post(path + '/scan');
  const fresh = await f.wait(id, 'review');
  assert.deepEqual(fresh.remaining, []);
  assert.deepEqual(fresh.missing, []);
  assert.equal(fresh.libraries[0].name, 'My Library');
  assert.equal((await f.post(path + '/start')).status, 202);
  await f.wait(id, 'done');
});

test('restart reports interrupted workers and allows a retry without losing the source', async () => {
  const f = await fixture();
  try {
    const { id } = await (await f.create()).json();
    await f.put(id, 'zotero.sqlite', f.dbBytes);
    writeFileSync(join(f.root, 'block-worker'), '');
    assert.equal((await f.post('/' + id + '/scan')).status, 202);

    const poll = await (await f.req('GET', '/' + id + '?poll=1')).json();
    assert.equal(poll.phase, 'scanning');
    assert.equal(poll.required, undefined);
    assert.ok(Array.isArray((await (await f.req('GET', '/' + id)).json()).required));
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

test('partial imports require an explicit boolean and only skip files absent from the reviewed source', async () => {
  const f = await fixture();
  try {
    const { id } = await (await f.create()).json(), path = '/' + id;
    const start = (options?: unknown) => f.post(path + '/start', options);
    await f.put(id, 'zotero.sqlite', f.dbBytes);
    assert.equal((await start({ allowMissing: true })).status, 409);
    await f.post(path + '/scan');
    const scan = await f.wait(id, 'review');
    assert.equal(scan.missing.length, 1);
    // Opting in does not make a present but untransferred file optional.
    assert.equal((await start({ allowMissing: true })).status, 409);
    await f.put(id, 'storage/ABCD1234/paper.pdf', Buffer.from('%PDF-test'));
    for (const strict of [undefined, {}, { allowMissing: false }]) {
      assert.equal((await start(strict)).status, 409);
    }
    for (
      const invalid of [
        null,
        [],
        true,
        { allowMissing: 'true' },
        { allowMissing: 1 },
        { renameSourceFiles: 0 },
        { renameSourceFiles: null },
        { renameSourceFiles: 'false' },
        { renameSourceFiles: true, unknown: true },
        { allowMissing: null },
        { allowMissing: true, missing: [] },
        { checks: { missing: 0 } },
      ]
    ) assert.equal((await start(invalid)).status, 400);
    assert.equal((await f.req('POST', path + '/start', '{"allowMissing":true}')).status, 415);
    const stale = await start({ allowMissing: true, renameSourceFiles: false });
    assert.equal(stale.status, 409);
    assert.match((await stale.json()).error, /Reload the Web Library/);
    assert.equal((await (await f.req('GET', path)).json()).phase, 'review');
    const optIn = await start({ allowMissing: true, renameSourceFiles: true });
    assert.equal(optIn.status, 202);
    const done = await f.wait(id, 'done');
    const missing = [{
      key: 'MISSING1',
      name: 'linked.pdf',
      parent: 'PARENT01',
      parentTitle: 'Parent',
      kind: 'linked',
      relativePath: 'archive/linked.pdf',
    }];
    assert.deepEqual(done.missing, missing);
    assert.deepEqual(done.report.missing, missing);
    assert.deepEqual(done.report.checks, { notes: 4, files: 2, annotations: 5, missing: 1 });
    assert.equal(done.report.partial, true);
    f.restart();
    assert.deepEqual((await (await f.req('GET', path)).json()).report, done.report);
    const full = await (await f.req('GET', path + '/report')).json();
    assert.deepEqual(full.records, [{
      kind: 'files',
      key: 'MISSING1',
      name: 'linked.pdf',
      parent: 'PARENT01',
      status: 'missing',
    }]);
    assert.equal(full.verified.files, 2);
    assert.equal(full.namingMode, true);
    assert.equal((await start()).status, 202); // Idempotent result; a retry never writes again.
  } finally {
    await f.finish();
  }
});
test('the completion summary rejects unaccounted or unreviewed missing records', async () => {
  const f = await fixture();
  try {
    const { id } = await (await f.create()).json(), p = '/' + id;
    await f.put(id, 'zotero.sqlite', f.dbBytes);
    await f.post(p + '/scan');
    await f.wait(id, 'review');
    await f.put(id, 'storage/ABCD1234/paper.pdf', Buffer.from('%PDF-test'));
    for (const flag of ['bad-count', 'bad-key', 'bad-label']) {
      writeFileSync(join(f.root, flag), '');
      const res = await f.post(p + '/start', { allowMissing: true });
      assert.equal(res.status, 202);
      const failed = await f.wait(id, 'error');
      assert.equal(failed.error.code, 'import_failed');
      assert.equal(failed.report, undefined);
      assert.equal((await f.req('GET', p + '/report')).status, 409);
      assert.equal((await f.post(p + '/start')).status, 409);
      rmSync(join(f.root, flag));
    }
  } finally {
    await f.finish();
  }
});

test('retrying an interrupted partial import retains its explicit choice and naming policy', async () => {
  let setting = false;
  const f = await fixture(undefined, () => setting);
  try {
    const { id } = await (await f.create()).json(), p = '/' + id;
    await f.put(id, 'zotero.sqlite', f.dbBytes);
    await f.post(p + '/scan');
    assert.equal((await f.wait(id, 'review')).renameSourceFiles, undefined);
    await f.put(id, 'storage/ABCD1234/paper.pdf', Buffer.from('%PDF-test'));
    writeFileSync(join(f.root, 'block-worker'), '');
    assert.equal((await f.post(p + '/start', { allowMissing: true })).status, 202);
    assert.equal((await f.req('DELETE', p)).status, 409);
    f.restart();
    rmSync(join(f.root, 'block-worker'));
    const interrupted = await (await f.req('GET', p)).json();
    assert.equal(interrupted.error.code, 'interrupted');
    assert.equal(interrupted.renameSourceFiles, false);
    setting = true;
    assert.equal((await f.post(p + '/start', { allowMissing:false })).status, 409);
    assert.equal((await f.post(p + '/start', { allowMissing: true, renameSourceFiles: true })).status, 409);
    assert.equal((await f.post(p + '/start')).status, 202);
    assert.equal((await f.wait(id, 'done')).report.checks.missing, 1);
    assert.equal((await (await f.req('GET', p + '/report')).json()).namingMode, false);
  } finally {
    await f.finish();
  }
});

test('a reviewed job from a pre-naming catalog can inherit the updated library setting', async () => {
  const f = await fixture(undefined, () => false);
  try {
    const { id } = await (await f.create()).json(), p = '/' + id;
    await f.put(id, 'zotero.sqlite', f.dbBytes);
    await f.post(p + '/scan');
    await f.wait(id, 'review');
    f.restart(true);
    const reviewed = await (await f.req('GET', p)).json();
    assert.equal(reviewed.phase, 'review');
    assert.equal(reviewed.renameSourceFiles, undefined);
    await f.put(id, 'storage/ABCD1234/paper.pdf', Buffer.from('%PDF-test'));
    await f.post(p + '/start', { allowMissing: true });
    assert.equal((await f.wait(id, 'done')).renameSourceFiles, false);
    assert.equal((await (await f.req('GET', p + '/report')).json()).namingMode, false);
  } finally {
    await f.finish();
  }
});

test('duplicate details are paged and a reviewed import pins its metadata policy', async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.root, 'duplicates'), '');
    const { id } = await (await f.create()).json();
    await f.put(id, 'zotero.sqlite', f.dbBytes);
    await f.post('/' + id + '/scan');
    const review = await f.wait(id, 'review');
    assert.equal(review.duplicateCount, 23);
    const page = await (await f.req('GET', '/' + id + '/duplicates?start=20')).json();
    assert.equal(page.total, 23);
    assert.equal(page.records.length, 3);
    assert.equal(page.records[0].key, '00000020');
    assert.equal((await f.post('/' + id + '/start', { duplicateMode:'replace' })).status, 400);
    await f.put(id, 'storage/ABCD1234/paper.pdf', Buffer.from('%PDF-test'));
    assert.equal((await f.post('/' + id + '/start', { duplicateMode:'fill-missing', allowMissing:true })).status, 202);
    const done = await f.wait(id, 'done');
    assert.deepEqual(done.report.duplicateResults,{filled:1,skipped:22});
    assert.equal((await f.post('/' + id + '/start', { duplicateMode:'skip' })).status, 409);
  } finally { await f.finish(); }
});


test('a scan pins the global duplicate setting through restart and transfer', async () => {
  let enabled = false;
  const f = await fixture(() => enabled);
  try {
    const { id } = await (await f.create()).json();
    await f.put(id, 'zotero.sqlite', f.dbBytes);
    await f.post('/' + id + '/scan');
    await f.wait(id, 'review');
    enabled = true;
    f.restart();
    await f.put(id, 'storage/ABCD1234/paper.pdf', Buffer.from('%PDF-test'));
    assert.equal((await f.post('/' + id + '/start', { allowMissing: true, duplicateMode: 'fill-missing' })).status, 409);
    assert.equal((await f.post('/' + id + '/start', { allowMissing: true })).status, 202);
    await f.wait(id, 'done');
    const report = await (await f.req('GET', '/' + id + '/report')).json();
    assert.equal(report.dedupSetting, false);
    assert.equal(report.policy, 'skip');
  } finally {
    await f.finish();
  }
});


test('a reviewed omission is saved before transfer and only new missing keys need approval', async t => {
  const f = await fixture();
  t.after(() => f.finish());
  const { id } = await (await f.create()).json(), p = '/' + id;
  await f.put(id, 'zotero.sqlite', f.dbBytes);
  const scan = async () => {
    assert.equal((await f.post(p+'/scan')).status,202);
    return f.wait(id,'review');
  };
  const first = await scan();
  assert.equal(first.approved,false);
  assert.deepEqual(first.pendingMissing,['MISSING1']);
  assert.equal((await f.post(p+'/approve',{reviewToken:first.reviewToken})).status,409);
  const consent = {reviewToken:first.reviewToken,allowMissing:true};
  for (let i=0;i<2;i++) {
    const res = await f.post(p+'/approve',consent);
    assert.equal(res.status,200);
    assert.deepEqual((await res.json()).pendingMissing,[]);
  }
  f.restart();
  assert.equal((await (await f.req('GET',p)).json()).approved,true);
  assert.equal((await f.post(p+'/start',{reviewToken:first.reviewToken})).status,409);
  await f.put(id,'storage/ABCD1234/paper.pdf',Buffer.from('%PDF-test'));
  writeFileSync(join(f.root,'extra-missing'),'');
  const changed = await scan();
  assert.equal(changed.approved,false);
  assert.deepEqual(changed.pendingMissing,['EXTRA002']);
  assert.equal((await f.post(p+'/approve',consent)).status,409);
  assert.equal((await f.post(p+'/start',{reviewToken:first.reviewToken})).status,409);
  assert.equal((await f.post(p+'/start',{reviewToken:changed.reviewToken})).status,409);
  assert.equal((await f.post(p+'/approve',{reviewToken:changed.reviewToken,allowMissing:true})).status,200);
  rmSync(join(f.root,'extra-missing'));
  const subset = await scan();
  assert.equal(subset.approved,true);
  assert.deepEqual(subset.pendingMissing,[]);
  assert.equal((await f.post(p+'/start',{reviewToken:subset.reviewToken})).status,202);
  const done = await f.wait(id,'done');
  assert.equal(done.report.partial,true);
  assert.equal(done.report.checks.missing,1);
  assert.equal(done.report.missing[0].key,'MISSING1');
});

test('changed duplicate decisions require review without reasking about the same omissions', async t => {
  const f = await fixture();
  t.after(() => f.finish());
  const { id } = await (await f.create()).json(), p = '/' + id;
  await f.put(id,'zotero.sqlite',f.dbBytes);
  await f.post(p+'/scan');
  const first = await f.wait(id,'review');
  await f.post(p+'/approve',{reviewToken:first.reviewToken,allowMissing:true});
  writeFileSync(join(f.root,'duplicates'),'');
  await f.post(p+'/scan');
  const changed = await f.wait(id,'review');
  assert.notEqual(changed.reviewToken,first.reviewToken);
  assert.equal(changed.approved,false);
  assert.deepEqual(changed.pendingMissing,[]);
  assert.equal((await f.post(p+'/approve',{reviewToken:changed.reviewToken})).status,200);
});


test('the same missing attachment key is reviewed separately for each group and account', async t => {
  const f = await fixture();
  t.after(() => f.finish());
  const { id } = await (await f.create()).json(), p = '/' + id;
  await f.put(id,'zotero.sqlite',f.dbBytes);
  await f.post(p+'/scan');
  const personal = await f.wait(id,'review');
  assert.equal((await f.post(p+'/approve',{reviewToken:personal.reviewToken,allowMissing:true})).status,200);
  let token = personal.reviewToken;
  for (const account of ['42','43']) {
    writeFileSync(join(f.root,'extra-group'),account);
    await f.post(p+'/scan');
    const next = await f.wait(id,'review');
    assert.deepEqual(next.pendingMissing,['g19.MISSING1']);
    assert.notEqual(next.reviewToken,token);
    assert.equal((await f.post(p+'/approve',{reviewToken:token,allowMissing:true})).status,409);
    assert.equal((await f.post(p+'/approve',{reviewToken:next.reviewToken,allowMissing:true})).status,200);
    token = next.reviewToken;
  }
});

test('an upgrade recovers only explicit consent from the same interrupted worker manifest', async t => {
  for (const valid of [true,false]) {
    const f = await fixture();
    t.after(() => f.finish());
    const { id } = await (await f.create()).json(), p = '/' + id;
    await f.put(id,'zotero.sqlite',f.dbBytes);
    await f.post(p+'/scan');
    await f.wait(id,'review');
    await f.put(id,'storage/ABCD1234/paper.pdf',Buffer.from('%PDF-test'));
    writeFileSync(join(f.root,'block-worker'),'');
    assert.equal((await f.post(p+'/start',{allowMissing:true})).status,202);
    f.restart();
    rmSync(join(f.root,'block-worker'));
    const catalog = new DatabaseSync(join(f.root,'directory-imports','jobs.sqlite'));
    catalog.exec('ALTER TABLE jobs DROP COLUMN approval; ALTER TABLE jobs DROP COLUMN review_context');
    catalog.close();
    if (!valid) {
      const manifest = join(f.root,'directory-imports',id,'manifest.json');
      const recorded = JSON.parse(readFileSync(manifest,'utf8'));
      recorded.sourceSHA256 = '0'.repeat(64);
      writeFileSync(manifest,JSON.stringify(recorded));
    }
    f.restart();
    await f.post(p+'/scan');
    const after = await f.wait(id,'review');
    assert.equal(after.approved,valid);
    assert.deepEqual(after.pendingMissing,valid ? [] : ['MISSING1']);
  }
});
