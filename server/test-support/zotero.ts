import type { TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { openLibrary } from '../library.ts';
import { webWrite } from '../web-write.ts';
import { webEntity } from '../web-read.ts';
import { createZoteroSync } from '../zotero-sync.ts';
import { attachmentSync } from '../zotero-files.ts';
import { type Fields } from '../zotero-client.ts';

export function mockZotero() {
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
  const rejectOnce = new Set<string>(), rejectAlways = new Set<string>();
  const prefix = '--zotero-test\r\n', suffix = '\r\n--zotero-test--\r\n';
  let fileAccess = true;
  const fetcher = async (input: any, opts: RequestInit = {}) => {
    const url = new URL(input), h = new Headers(opts.headers);
    if (url.hostname === 'storage.example') {
      assert.equal(h.has('Zotero-API-Key'), false);
      if (opts.method === 'POST') {
        bodyUploads++;
        const sent = Buffer.from(await new Response(opts.body).arrayBuffer());
        assert.equal(Number(h.get('Content-Length')), sent.length);
        assert.equal(sent.subarray(0, Buffer.byteLength(prefix)).toString(), prefix);
        assert.equal(sent.subarray(-Buffer.byteLength(suffix)).toString(), suffix);
        transfer = sent.subarray(Buffer.byteLength(prefix), sent.length - Buffer.byteLength(suffix));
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
        access: { user: { library: true, notes: true, write: true, files: fileAccess } },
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
        if (!files.has(key)) return new Response(null, { status: 404 });
        return new Response(null, {
          status: 302,
          headers: {
            Location: 'https://storage.example/' + key,
            'Zotero-File-Compressed': compressed.has(key) ? 'Yes' : 'No',
            ...(files.has(key) &&
              {
                'Zotero-File-MD5': compressed.has(key)
                  ? createHash('md5').update(files.get(key)!).digest('hex')
                  : row.data.md5,
              }),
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
        else compressed.delete(key);
        files.set(key, transfer);
        save(key, {
          ...row.data,
          md5: params.get('md5'),
          mtime: +params.get('mtime')!,
          filename: params.get('filename'),
        });
        return new Response(null, { status: 204, headers: { 'Last-Modified-Version': String(version) } });
      }
      params = p;
      const copy = [...files.entries()].find(([id, file]) =>
        compressed.has(id) === p.has('zipMD5') &&
        createHash('md5').update(file).digest('hex') === (p.get('zipMD5') || p.get('md5'))
      );
      if (copy) {
        files.set(key, copy[1]);
        if (p.has('zipMD5')) compressed.add(key);
        else compressed.delete(key);
        save(key, {
          ...row.data,
          md5: p.get('md5'),
          mtime: Number(p.get('mtime')),
          filename: p.get('filename'),
        });
        return json({ exists: 1 });
      }
      if (row.data.md5) assert.equal(h.get('If-Match'), row.data.md5);
      else assert.equal(h.get('If-None-Match'), '*');
      return Response.json({
        url: 'https://storage.example/upload',
        prefix,
        suffix,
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
      const successful: Record<number, Fields> = {}, failed: Record<number, Fields> = {};
      for (const [index, patch] of JSON.parse(String(opts.body)).entries()) {
        if (rejectAlways.has(patch.key)) {
          failed[index] = { code: 400, message: 'Invalid field' };
          continue;
        }
        if (rejectOnce.delete(patch.key)) {
          failed[index] = { code: 409, message: 'Item temporarily locked' };
          continue;
        }
        const old = records.get(patch.key);
        assert.equal(patch.version, old?.version || 0);
        assert(!('md5' in patch));
        assert(!('mtime' in patch));
        writes.push(patch.key);
        save(patch.key, { ...old?.data, ...patch }, records);
        successful[index] = records.get(patch.key)!;
      }
      return json({ successful, failed, unchanged: {} });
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
    collections,
    removeCollection(key: string) {
      collections.delete(key);
      version++;
    },
    files,
    compressed,
    rejectOnce,
    rejectAlways,
    writes,
    save,
    fetcher: fetcher as typeof fetch,
    remove(key: string) {
      items.delete(key);
      version++;
    },
    setFileAccess: (allowed: boolean) => { fileAccess = allowed; },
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
export function fixture(t: TestContext, files = false, interval = 86400000, cloud = mockZotero()) {
  const dir = mkdtempSync(join(tmpdir(), 'zotpub-sync-')), db = openLibrary(dir);
  const config = { apiKey: 'fixture', files };
  let afterWrite: (() => Promise<void>) | undefined;
  type Hook = {
    matches: (url: URL, init: RequestInit) => boolean;
    run: (response: Response) => void | Promise<void>;
  };
  let pending: Hook | undefined;
  const start = () =>
    createZoteroSync(db, dir, config, {
      afterWrite: async () => {
        await afterWrite?.();
      },
      fetcher: async (input, init = {}) => {
        const response = await cloud.fetcher(input, init);
        if (pending?.matches(new URL(String(input)), init)) {
          const { run } = pending;
          pending = undefined;
          await run(response);
        }
        return response;
      },
      files: attachmentSync(db, dir),
      interval,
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
    service.run(service.status.comparison?.token);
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
    onResponse(matches: Hook['matches'], run: Hook['run']) {
      assert(!pending);
      pending = { matches, run };
    },
    afterWrite(callback: () => Promise<void>) {
      afterWrite = callback;
    },
    get svc() {
      return service;
    },
    async restart(transferFiles = config.files) {
      await service.close();
      config.files = transferFiles;
      service = start();
    },
  };
}

export function savedFile(f: ReturnType<typeof fixture>, source: string) {
  const copies = f.db.prepare('SELECT sibling FROM zotero_sync_file_copies WHERE source=?').all(source);
  assert.equal(copies.length,1, 'one saved NAS version');
  const key = String(copies[0].sibling), row = f.db.prepare('SELECT path FROM attachments WHERE id=?').get(key);
  assert.ok(row);
  return { key, path:join(f.dir,String(row.path)), bytes:readFileSync(join(f.dir,String(row.path))) };
}

const script = (name: string) => fileURLToPath(new URL('../../scripts/' + name, import.meta.url));
export function python(name: string, args: string[]) {
  return execFileSync('python3', [script(name), ...args], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
}

export async function browserImport(
  f: ReturnType<typeof fixture>,
  source: string,
  renameSourceFiles: boolean,
  deduplicateImports: boolean,
  afterScan?: () => Promise<void>,
) {
  const manifest = join(f.dir, 'manifest.json'), report = join(f.dir, 'report.json');
  const files = readdirSync(source, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map(
    (e) => {
      const path = join(e.parentPath, e.name);
      return { path: relative(source, path), size: statSync(path).size };
    },
  );
  const options = { files, resolutions: {}, allowMissing: true, renameSourceFiles, deduplicateImports };
  writeFileSync(manifest, JSON.stringify(options));
  const args = ['--data', f.dir, '--source', source, '--manifest', manifest, '--report', report];
  python('directory_import.py', ['scan', ...args]);
  const reviewed = JSON.parse(readFileSync(report, 'utf8')).duplicates;
  if (afterScan) await afterScan();
  writeFileSync(
    manifest,
    JSON.stringify({
      ...options,
      duplicateReview: Object.fromEntries(
        reviewed.map((r: any) => [r.key, { target: r.target, fields: Object.keys(r.fields) }]),
      ),
    }),
  );
  python('directory_import.py', ['import', ...args]);
}
