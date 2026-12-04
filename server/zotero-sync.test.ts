import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { openLibrary } from './library.ts';
import { webWrite } from './web-write.ts';
import { webEntity } from './web-read.ts';
import { mergeItems } from './item-merge.ts';
import { createZoteroSync } from './zotero-sync.ts';
import { attachmentSync } from './zotero-files.ts';
import { type Fields, syncConfig } from './zotero-client.ts';

function mockZotero() {
  const items = new Map<string, Fields>(),
    collections = new Map<string, Fields>(),
    files = new Map<string, Buffer>();
  let version = 1,
    account = 42,
    storageCalls = 0,
    bodyUploads = 0,
    bodyDownloads = 0,
    transfer: Buffer,
    params: URLSearchParams;
  function save(key: string, data: Fields, kind = items) {
    version++;
    kind.set(key, { key, version, data: { ...data, key, version } });
  }
  const compressed = new Set<string>();
  const writes: string[] = [];
  const fetcher = async (input: any, opts: RequestInit = {}) => {
    const url = new URL(input), h = new Headers(opts.headers);
    if (url.hostname === 'storage.example') {
      assert.equal(h.has('Zotero-API-Key'), false);
      if (opts.method === 'POST') {
        bodyUploads++;
        transfer = Buffer.from(await (opts.body as Blob).arrayBuffer());
        return new Response(null, { status: 201 });
      }
      bodyDownloads++;
      return new Response(files.get(url.pathname.slice(1)));
    }
    assert.equal(url.origin, 'https://api.zotero.org');
    assert.equal(h.get('Zotero-API-Key'), 'fixture');
    if (url.pathname === '/keys/current') {
      return Response.json({
        userID: account,
        username: 'researcher',
        access: { user: { library: true, notes: true, write: true, files: true } },
      });
    }
    const [, , user, kind, key, resource] = url.pathname.split('/');
    assert.equal(+user, account);
    const records = kind === 'items' ? items : collections;
    const json = (value: any) =>
      Response.json(value, { headers: { 'Last-Modified-Version': String(version) } });
    if (resource === 'file') {
      storageCalls++;
      const row = records.get(key)!;
      if (opts.method !== 'POST') {
        return new Response(null, {
          status: 302,
          headers: {
            Location: 'https://storage.example/' + key,
            'Zotero-File-Compressed': compressed.has(key) ? 'Yes' : 'No',
          },
        });
      }
      const p = opts.body as URLSearchParams;
      if (p.has('upload')) {
        assert.equal(
          createHash('md5').update(transfer).digest('hex'),
          params.get('zipMD5') || params.get('md5'),
        );
        if (params.has('zipMD5')) compressed.add(key);
        files.set(key, transfer);
        save(key, { ...row.data, md5: params.get('md5'), mtime: +params.get('mtime')! });
        return new Response(null, { status: 204 });
      }
      params = p;
      const copy = [...files.values()].find((file) =>
        createHash('md5').update(file).digest('hex') === p.get('md5')
      );
      if (copy) {
        files.set(key, copy);
        save(key, { ...row.data, md5: p.get('md5'), mtime: Number(p.get('mtime')) });
        return Response.json({ exists: 1 });
      }
      if (files.has(key)) assert.equal(h.get('If-Match'), row.data.md5);
      else assert.equal(h.get('If-None-Match'), '*');
      return Response.json({
        url: 'https://storage.example/upload',
        prefix: '',
        suffix: '',
        contentType: 'application/octet-stream',
        uploadKey: 'abc',
      });
    }
    if (opts.method === 'POST' || opts.method === 'DELETE') {
      if (h.get('If-Unmodified-Since-Version') !== String(version)) {
        return new Response(null, { status: 412 });
      }
      if (opts.method === 'DELETE') {
        records.delete(url.searchParams.get('collectionKey')!);
        version++;
        return new Response(null, { status: 204, headers: { 'Last-Modified-Version': String(version) } });
      }
      const successful: Record<number, Fields> = {};
      for (const [index, patch] of JSON.parse(String(opts.body)).entries()) {
        const old = records.get(patch.key);
        assert.equal(patch.version, old?.version || 0);
        assert(!('md5' in patch));
        assert(!('mtime' in patch));
        writes.push(patch.key);
        save(patch.key, { ...old?.data, ...patch }, records);
        successful[index] = records.get(patch.key)!;
      }
      return json({ successful, failed: {}, unchanged: {} });
    }
    if (url.searchParams.has('format')) {
      if (h.get('If-Modified-Since-Version') === String(version)) return new Response(null, { status: 304 });
      return json(Object.fromEntries([...records].map(([k, v]) => [k, v.version])));
    }
    if (key) return json(records.get(key));
    const keys = url.searchParams.get(kind === 'items' ? 'itemKey' : 'collectionKey')!.split(',');
    return json(keys.map((k) => records.get(k)));
  };
  return {
    items,
    files,
    compressed,
    writes,
    save,
    fetcher: fetcher as typeof fetch,
    remove(key: string) {
      items.delete(key);
      version++;
    },
    setAccount: (id: number) => {
      account = id;
    },
    get bodyDownloads() {
      return bodyDownloads;
    },
    get bodyUploads() {
      return bodyUploads;
    },
    get storageCalls() {
      return storageCalls;
    },
  };
}
function fixture(t: any, files = false) {
  const dir = mkdtempSync(join(tmpdir(), 'zotpub-sync-')), db = openLibrary(dir), cloud = mockZotero();
  const config = { apiKey: 'fixture', files };
  const start = () =>
    createZoteroSync(db, dir, config, {
      fetcher: cloud.fetcher,
      files: attachmentSync(db, dir),
      interval: 86400000,
    })!;
  let service = start();
  t.after(async () => {
    await service.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function write(data: Fields, kind = 'items') {
    const version = webEntity(db, kind as any, data.key)?.version || 0;
    const res = await webWrite(
      new Request('http://test/users/1/' + kind, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([{ version, ...data }]),
      }),
      db,
      dir,
    );
    const result = await res!.json();
    assert.deepEqual(result.failed, {});
  }
  async function run() {
    service.run();
    await service.settle();
    return service.status;
  }
  async function first() {
    service.enable(true);
    await service.settle();
    assert(service.status.review, JSON.stringify(service.status));
    assert.deepEqual(cloud.writes, []);
    return run();
  }
  return {
    db,
    dir,
    cloud,
    write,
    run,
    first,
    get svc() {
      return service;
    },
    async restart() {
      await service.close();
      service = start();
    },
  };
}

test('configuration requires a key and file transfer is explicitly opt-in', () => {
  assert.equal(syncConfig({ ZOTERO_API_KEY: ' ' }), undefined);
  assert.deepEqual(syncConfig({ ZOTERO_API_KEY: ' a ' }), { apiKey: 'a', files: false });
  assert.equal(syncConfig({ ZOTERO_API_KEY: 'a', ZOTERO_SYNC_ATTACHMENT_FILES: 'true' })?.files, true);
  assert.equal(syncConfig({ ZOTERO_API_KEY: 'a', ZOTERO_SYNC_ATTACHMENT_FILES: '0' })?.files, false);
});

test('first-sync review, non-overlapping changes, conflict and account pin survive restart', async (t) => {
  const f = fixture(t), key = 'AAAAAAAA';
  await f.write({ key, itemType: 'book', title: 'Shared', publisher: 'NAS' });
  f.cloud.save(key, { itemType: 'book', title: 'Shared', place: 'Online' });
  assert.equal((await f.first()).phase, 'Up to date');
  assert.equal(f.cloud.items.get(key)!.data.publisher, 'NAS');
  assert.equal(webEntity(f.db, 'items', key)!.data.place, 'Online');
  const writes = f.cloud.writes.length;
  await f.restart();
  await f.run();
  assert.equal(f.cloud.writes.length, writes);
  await f.write({ key, title: 'Local title' });
  f.cloud.save(key, { ...f.cloud.items.get(key)!.data, place: 'New city' });
  assert.equal((await f.run()).phase, 'Up to date');
  assert.equal(f.cloud.items.get(key)!.data.title, 'Local title');
  await f.write({ key, title: 'A' });
  f.cloud.save(key, { ...f.cloud.items.get(key)!.data, title: 'B' });
  assert.equal((await f.run()).phase, 'Review needed');
  assert.equal(webEntity(f.db, 'items', key)!.data.title, 'A');
  assert.equal(f.cloud.items.get(key)!.data.title, 'B');
  f.cloud.setAccount(43);
  assert.match((await f.run()).detail, /different Zotero account/);
});

test('overlapping sources with different keys withhold duplicate uploads, then sync a native merge and its children', async (t) => {
  const f = fixture(t), old = 'AAAAAAAA', keep = 'BBBBBBBB', note = 'CCCCCCCC';
  const data = { itemType: 'journalArticle', title: 'Example', DOI: '10.1234/sample' };
  await f.write({ key: old, ...data });
  await f.write({ key: note, itemType: 'note', parentItem: old, note: 'Local notes' });
  f.cloud.save(keep, data);
  const status = await f.first();
  assert.equal(status.phase, 'Review needed', JSON.stringify(status));
  assert(!f.cloud.items.has(old));
  assert(!f.cloud.items.has(note));
  assert(webEntity(f.db, 'items', keep));
  const items = [keep, old].map((key) => ({ key, version: webEntity(f.db, 'items', key)!.version }));
  await mergeItems(f.db, { items }, f.dir);
  assert.equal((await f.run()).phase, 'Up to date');
  assert(!f.cloud.items.has(old));
  assert.equal(f.cloud.items.get(note)!.data.parentItem, keep);
  assert.deepEqual(f.cloud.items.get(keep)!.data.relations['dc:replaces'], [
    'http://zotero.org/users/42/items/' + old,
  ]);
  await f.restart();
  await f.run();
  assert(!f.cloud.items.has(old));
});

test('metadata-only sync includes attachment records and annotations without touching the file API', async (t) => {
  const f = fixture(t), attach = 'DDDDDDDD', note = 'EEEEEEEE';
  f.cloud.save(attach, {
    itemType: 'attachment',
    linkMode: 'imported_file',
    filename: 'paper.pdf',
    contentType: 'application/pdf',
    md5: 'a'.repeat(32),
  });
  f.cloud.save(note, {
    itemType: 'annotation',
    parentItem: attach,
    annotationType: 'highlight',
    annotationText: 'important',
  });
  assert.equal((await f.first()).phase, 'Up to date');
  assert.equal(webEntity(f.db, 'items', note)!.data.parentItem, attach);
  assert.equal(f.cloud.storageCalls, 0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM attachments').get()!.n, 0);
});

test('file opt-in transfers in both directions, skips acknowledged bytes and holds conflicting replacements', async (t) => {
  const f = fixture(t, true),
    a = 'DDDDDDDD',
    b = 'BBBBBBBB',
    local = Buffer.from('PDF-local'),
    online = Buffer.from('PDF-online');
  await f.write({
    key: a,
    itemType: 'attachment',
    linkMode: 'imported_file',
    filename: 'a.pdf',
    contentType: 'application/pdf',
  });
  writeFileSync(join(f.dir, 'files/a.pdf'), local);
  f.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(
    a,
    a,
    'a.pdf',
    'application/pdf',
    'files/a.pdf',
  );
  const md5 = (buf: Buffer) => createHash('md5').update(buf).digest('hex');
  f.cloud.save(b, {
    itemType: 'attachment',
    linkMode: 'imported_file',
    filename: 'b.pdf',
    contentType: 'application/pdf',
    md5: md5(online),
  });
  f.cloud.files.set(b, online);
  assert.equal((await f.first()).phase, 'Up to date', f.svc.status.detail);
  assert.deepEqual(f.cloud.files.get(a), local);
  const path = join(f.dir, String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(b)!.path));
  assert.deepEqual(readFileSync(path), online);
  const calls = f.cloud.storageCalls;
  await f.run();
  assert.equal(f.cloud.storageCalls, calls);
  writeFileSync(path, 'NAS replacement');
  f.cloud.save(b, { ...f.cloud.items.get(b)!.data, md5: md5(Buffer.from('remote replacement')) });
  assert.match((await f.run()).detail, /Different attachment contents/);
  assert.equal(readFileSync(path, 'utf8'), 'NAS replacement');
});

const script = (name: string) => fileURLToPath(new URL('../scripts/' + name, import.meta.url));
function python(name: string, args: string[]) {
  return execFileSync('python3', [script(name), ...args], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
}

test('a Desktop library imported after syncing remembers a unique DOI match across later imports and syncs', async (t) => {
  const f = fixture(t), desktop = fixture(t), online = 'AAAA2222', incoming = 'BBBB2222', note = 'CCCC2222';
  const ref = { itemType: 'journalArticle', title: 'Import order', DOI: '10.1234/order' };
  f.cloud.save(online, { ...ref, publicationTitle: 'Online journal' });
  assert.equal((await f.first()).phase, 'Up to date');
  await desktop.write({ key: incoming, ...ref, volume: '6' });
  await desktop.write({ key: note, itemType: 'note', parentItem: incoming, note: 'Imported note' });
  const copy = join(desktop.dir, 'Desktop');
  python('export_zotero.py', ['--data', desktop.dir, '--output', copy]);
  for (let i = 0; i < 2; i++) {
    python('import_zotero.py', ['--data', f.dir, '--source', copy]);
    const state = await f.run();
    assert.equal(state.phase, 'Up to date', state.detail);
  }
  assert.equal(f.cloud.items.size, 2);
  assert(!f.cloud.items.has(incoming));
  assert.equal(f.cloud.items.get(online)!.data.volume, '6');
  assert.equal(f.cloud.items.get(note)!.data.parentItem, online);
});

test('a recorded Desktop import match pairs with the existing online key before initial upload', async (t) => {
  const f = fixture(t), local = 'AAAA2222', online = 'BBBB2222', note = 'CCCC2222';
  await f.write({ key: local, itemType: 'book', title: 'Original', publisher: 'NAS' });
  await f.write({ key: note, itemType: 'note', parentItem: local, note: 'Annotation summary' });
  f.db.exec('CREATE TABLE zotero_import_matches(source TEXT PRIMARY KEY,target TEXT NOT NULL)');
  f.db.prepare('INSERT INTO zotero_import_matches VALUES(?,?)').run(online, local);
  f.cloud.save(online, { itemType: 'book', title: 'Original', place: 'Remote' });
  const result = await f.first();
  assert.equal(result.phase, 'Up to date', result.detail);
  assert(!f.cloud.items.has(local));
  assert.equal(f.cloud.items.get(note)!.data.parentItem, online);
  assert.equal(webEntity(f.db, 'items', local)!.data.place, 'Remote');
  await f.restart();
  const before = f.cloud.writes.length;
  await f.run();
  assert.equal(f.cloud.writes.length, before);
});

test('merging synchronized references deduplicates identical files and preserves annotations across sync and restart', async (t) => {
  const f = fixture(t), a = 'AAAA2222', b = 'BBBB2222', fileA = 'CCCC2222', fileB = 'DDDD2222';
  for (const [key, title] of [[a, 'First source'], [b, 'Second source']]) {
    await f.write({ key, itemType: 'journalArticle', title });
  }
  for (const [key, parent, noteKey] of [[fileA, a, 'EEEE2222'], [fileB, b, 'FFFF2222']]) {
    await f.write({
      key,
      parentItem: parent,
      itemType: 'attachment',
      linkMode: 'imported_file',
      filename: 'paper.pdf',
      contentType: 'application/pdf',
    });
    writeFileSync(join(f.dir, 'files', key), 'identical file contents');
    f.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(
      key,
      parent,
      'paper.pdf',
      'application/pdf',
      'files/' + key,
    );
    await f.write({
      key: noteKey,
      parentItem: key,
      itemType: 'annotation',
      annotationType: 'highlight',
      annotationText: noteKey,
    });
  }
  assert.equal((await f.first()).phase, 'Up to date', f.svc.status.detail);
  await mergeItems(f.db, {
    items: [a, b].map((key) => ({ key, version: webEntity(f.db, 'items', key)!.version })),
  }, f.dir);
  const result = await f.run();
  assert.equal(result.phase, 'Up to date', result.detail);
  const files = [...f.cloud.items.values()].filter((r) =>
    r.data.itemType === 'attachment' && !r.data.deleted
  );
  assert.equal(files.length, 1);
  assert.equal(files[0].data.parentItem, a);
  for (const key of ['EEEE2222', 'FFFF2222']) {
    assert.equal(f.cloud.items.get(key)!.data.parentItem, files[0].key);
  }
  const before = f.cloud.writes.length;
  await f.restart();
  await f.run();
  assert.equal(f.cloud.writes.length, before);
  assert.equal(f.cloud.storageCalls, 0);
});

test('emptying online trash retains the managed NAS file', async (t) => {
  const f = fixture(t), a = 'AAAA2222';
  await f.write({
    key: a,
    itemType: 'attachment',
    filename: 'notes.pdf',
    contentType: 'application/pdf',
    linkMode: 'imported_file',
  });
  writeFileSync(join(f.dir, 'files/a.pdf'), 'NAS bytes');
  f.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(
    a,
    a,
    'notes.pdf',
    'application/pdf',
    'files/a.pdf',
  );
  await f.first();
  f.cloud.remove(a);
  const state = await f.run();
  assert.equal(state.phase, 'Up to date', state.detail);
  assert.equal(webEntity(f.db, 'items', a)!.data.deleted, 1);
  assert.equal(readFileSync(join(f.dir, 'files/a.pdf'), 'utf8'), 'NAS bytes');
  await f.run();
  assert(!f.cloud.items.has(a));
  assert.equal(f.cloud.storageCalls, 0);
});

test('resolving a same-field conflict retains the independent edits from both sides', async (t) => {
  const f = fixture(t), key = 'AAAA2222';
  await f.write({ key, itemType: 'book', title: 'Book' });
  await f.first();
  await f.write({ key, title: 'NAS title', publisher: 'NAS press' });
  f.cloud.save(key, { ...f.cloud.items.get(key)!.data, title: 'Web title', place: 'Remote city' });
  assert.equal((await f.run()).phase, 'Review needed');
  const [report] = JSON.parse(python('zotero_sync_review.py', ['--data', f.dir, 'show', 'items', key]));
  python('zotero_sync_review.py', [
    '--data',
    f.dir,
    'resolve',
    'items',
    key,
    '--keep',
    'local',
    '--revision',
    report.revision,
  ]);
  const result = await f.run();
  assert.equal(result.phase, 'Up to date', result.detail);
  assert.equal(f.cloud.items.get(key)!.data.title, 'NAS title');
  assert.equal(f.cloud.items.get(key)!.data.publisher, 'NAS press');
  assert.equal(webEntity(f.db, 'items', key)!.data.place, 'Remote city');
});

test('an online merge before first sync cannot resurrect a retired key with unrelated metadata', async (t) => {
  const f = fixture(t), old = 'AAAA2222', keep = 'BBBB2222';
  await f.write({ key: old, itemType: 'book', title: 'Former title' });
  f.cloud.save(keep, {
    itemType: 'book',
    title: 'New title',
    relations: { 'dc:replaces': 'http://zotero.org/users/42/items/' + old },
  });
  const result = await f.first();
  assert.equal(result.phase, 'Review needed');
  assert(!f.cloud.items.has(old));
  assert.equal(webEntity(f.db, 'items', keep)!.data.title, 'New title');
});

test('changed first-sync plans require fresh confirmation before any online writes', async (t) => {
  const f = fixture(t), key = 'AAAA2222';
  await f.write({ key, itemType: 'book', title: 'Local' });
  f.svc.enable(true);
  await f.svc.settle();
  assert(f.svc.status.review);
  f.cloud.save('BBBB2222', { itemType: 'book', title: 'Later remote addition' });
  const pending = await f.run();
  assert(pending.review);
  assert.deepEqual(f.cloud.writes, []);
  assert.equal((await f.run()).phase, 'Up to date');
  assert.equal(f.cloud.items.get(key)!.data.title, 'Local');
});

test('storage authorization can reuse identical bytes for independent attachment records', async (t) => {
  const f = fixture(t, true);
  for (const [key, name] of [['AAAA2222', 'original.pdf'], ['BBBB2222', 'renamed.pdf']]) {
    await f.write({
      key,
      itemType: 'attachment',
      filename: name,
      contentType: 'application/pdf',
      linkMode: 'imported_file',
    });
    writeFileSync(join(f.dir, 'files', name), 'same PDF');
    f.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(
      key,
      key,
      name,
      'application/pdf',
      'files/' + name,
    );
  }
  const result = await f.first();
  assert.equal(result.phase, 'Up to date', result.detail);
  assert.equal(f.cloud.files.size, 2);
  assert.equal(f.cloud.bodyUploads, 1);
  await f.run();
  assert.equal(f.cloud.bodyUploads, 1);
});

test('snapshot downloads verify the primary document and retain changes to the other archive members', async (t) => {
  const f = fixture(t, true), key = 'AAAA2222', source = join(f.dir, 'fixture.zip');
  function zip(path: string, asset: string) {
    execFileSync('python3', [
      '-c',
      "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('index.html','Primary'); z.writestr('image.png',sys.argv[2]); z.close()",
      path,
      asset,
    ]);
  }
  zip(source, 'original');
  const md5 = createHash('md5').update('Primary').digest('hex');
  f.cloud.save(key, {
    itemType: 'attachment',
    linkMode: 'imported_url',
    contentType: 'text/html',
    filename: 'index.html',
    md5,
    mtime: 1600000000000,
  });
  f.cloud.files.set(key, readFileSync(source));
  f.cloud.compressed.add(key);
  const result = await f.first();
  assert.equal(result.phase, 'Up to date', result.detail);
  const path = join(f.dir, String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(key)!.path));
  assert.deepEqual(readFileSync(path), readFileSync(source));
  assert.equal(
    f.db.prepare('SELECT primaryPath FROM zotero_zip_formats WHERE id=?').get(key)!.primaryPath,
    'index.html',
  );
  zip(path, 'changed second member');
  const second = await f.run();
  assert.equal(second.phase, 'Up to date', second.detail);
  assert.deepEqual(f.cloud.files.get(key), readFileSync(path));
  assert.equal(f.cloud.items.get(key)!.data.md5, md5);
});

test('matching stored file downloads reuse verified NAS bytes while keeping annotations and file edits independent', async (t) => {
  const f = fixture(t, true),
    pdf = Buffer.from('shared PDF'),
    md5 = createHash('md5').update(pdf).digest('hex');
  for (const key of ['AAAA2222', 'BBBB2222']) {
    f.cloud.save(key, {
      itemType: 'attachment',
      linkMode: 'imported_file',
      filename: key + '.pdf',
      md5,
      contentType: 'application/pdf',
    });
    f.cloud.files.set(key, pdf);
  }
  const state = await f.first();
  assert.equal(state.phase, 'Up to date', state.detail);
  assert.equal(f.cloud.bodyDownloads, 1);
  const files = f.db.prepare('SELECT path FROM attachments ORDER BY id').all().map((r) =>
    join(f.dir, String(r.path))
  );
  assert.equal(files.length, 2);
  writeFileSync(files[0], 'revised PDF');
  assert.deepEqual(readFileSync(files[1]), pdf);
});
