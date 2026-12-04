import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { webUpload, webUploadContent } from './web-upload.ts';
import { automaticMerges } from './automatic-merge.ts';
import { mergeItems } from './item-merge.ts';
import { createPdfNaming } from './pdf-naming.ts';
import { webEntity } from './web-read.ts';
import { fixture, python } from './test-support/zotero.ts';

const paper = 'AAAA2222', pdf = 'BBBB2222', annotation = 'CCCC2222';
const original = 'source.pdf', bytes = Buffer.from('first PDF');
const md5 = (value: Buffer) => createHash('md5').update(value).digest('hex');
const isMetadata = (url: URL, init: RequestInit) => url.pathname.endsWith('/items') && init.method === 'POST';
const isRegistration = (url: URL, init: RequestInit) =>
  url.pathname.endsWith('/file') && init.body instanceof URLSearchParams && init.body.has('upload');
const isAuthorization = (url: URL, init: RequestInit) =>
  url.pathname.endsWith('/file') && init.body instanceof URLSearchParams && init.body.has('md5');
type Fixture = ReturnType<typeof fixture>;

async function namedLibrary(t: TestContext, files: boolean) {
  const f = fixture(t, files), naming = await createPdfNaming(f.db, f.dir);
  await naming.set(false);
  f.afterWrite(() => naming.flush());
  return { f, naming };
}
async function addPaper(f: Fixture, content = bytes) {
  await f.write({
    key: paper,
    itemType: 'journalArticle',
    title: 'Coastal trees',
    date: '2024',
    creators: [{ creatorType: 'author', firstName: 'Leah', lastName: 'Chen' }],
    DOI: '10.1234/coast',
  });
  await f.write({
    key: pdf,
    itemType: 'attachment',
    linkMode: 'imported_file',
    parentItem: paper,
    title: 'Full text',
    filename: original,
    contentType: 'application/pdf',
  });
  writeFileSync(join(f.dir, 'files', pdf), content);
  f.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(
    pdf,
    paper,
    original,
    'application/pdf',
    'files/' + pdf,
  );
  await f.write({
    key: annotation,
    parentItem: pdf,
    itemType: 'annotation',
    annotationType: 'highlight',
    annotationText: 'Coastal evidence',
    annotationPosition: '{"pageIndex":0,"rects":[[1,1,2,2]]}',
    annotationSortIndex: '00000|000000|00000',
  });
}
function stored(f: Fixture) {
  const row = f.db.prepare('SELECT path,name FROM attachments WHERE id=?').get(pdf)!;
  return { path: join(f.dir, String(row.path)), name: String(row.name) };
}
function sameAttachment(f: Fixture, expected: Buffer) {
  assert.deepEqual(readFileSync(stored(f).path), expected);
  assert.equal(webEntity(f.db, 'items', annotation)!.data.parentItem, pdf);
  assert.equal(f.cloud.items.get(annotation)!.data.parentItem, pdf);
  assert.equal(f.cloud.items.get(pdf)!.data.filename, stored(f).name);
  assert.equal(
    [...f.cloud.items.values()].filter((x) => x.data.itemType === 'attachment' && !x.data.deleted).length,
    1,
  );
}
async function success(f: Fixture) {
  const s = await f.run();
  assert.equal(s.phase, 'Up to date', s.detail);
  return s;
}

// These interleavings use the production naming process and import engines.
// The controlled boundary is an HTTP response from the test Zotero account.
test('renaming after Zotero has accepted a metadata batch does not create a filename conflict', async (t) => {
  const { f, naming } = await namedLibrary(t, false);
  await f.first();
  await addPaper(f);
  await naming.flush();
  f.onResponse(isMetadata, () => naming.set(true).then(() => {}));
  await f.run();
  assert.match(stored(f).name, /Coastal trees/);
  await f.restart();
  await success(f);
  sameAttachment(f, bytes);
  assert.equal(f.cloud.storageCalls, 0);
});

for (const files of [false, true]) {
  test(
    'renaming after a completed sync preserves the key and a colliding file, file transfers ' + files,
    async (t) => {
      const { f, naming } = await namedLibrary(t, files);
      await addPaper(f);
      await naming.flush();
      await f.first();
      const uploads = f.cloud.bodyUploads;
      const occupied = join(f.dir, 'files', '2024', 'Chen - 2024 - Coastal trees.pdf');
      writeFileSync(occupied, 'unmanaged document');
      await naming.set(true);
      await success(f);
      const renamed = stored(f);
      assert.match(renamed.name, /Coastal trees/);
      assert.notEqual(renamed.path, occupied);
      assert.equal(readFileSync(occupied, 'utf8'), 'unmanaged document');
      sameAttachment(f, bytes);
      await naming.set(false);
      await success(f);
      assert.equal(stored(f).path, renamed.path);
      assert.equal(f.cloud.bodyUploads, uploads);
      if (!files) assert.equal(f.cloud.storageCalls, 0);
    },
  );
}

test('renaming during file authorization abandons the old path before any binary upload', async (t) => {
  const { f, naming } = await namedLibrary(t, true);
  await addPaper(f);
  await naming.flush();
  f.onResponse(isAuthorization, async () => {
    const old = stored(f).path;
    await naming.set(true);
    // Another file can occupy the vacated original filename on the share.
    writeFileSync(old, 'Independent document');
  });
  const first = await f.first();
  assert.equal(first.phase, 'Up to date', first.detail);
  assert.equal(f.cloud.bodyUploads, 1);
  assert.deepEqual(f.cloud.files.get(pdf), bytes);
  await f.restart();
  await success(f);
  sameAttachment(f, bytes);
  assert.deepEqual(f.cloud.files.get(pdf), bytes);
});

test('a rename and a newer local replacement during the registration response retain the accepted file receipt', async (t) => {
  const { f, naming } = await namedLibrary(t, true);
  await addPaper(f);
  await naming.flush();
  await f.first();
  const revision = Buffer.from('second PDF'), latest = Buffer.from('third PDF');
  writeFileSync(stored(f).path, revision);
  f.onResponse(isRegistration, async () => {
    assert.deepEqual(f.cloud.files.get(pdf), revision);
    await naming.set(true);
    writeFileSync(stored(f).path, latest);
  });
  await success(f);
  await f.restart();
  await success(f);
  sameAttachment(f, latest);
  assert.deepEqual(f.cloud.files.get(pdf), latest);
});

function desktopCopy(source: Fixture) {
  const copy = join(source.dir, 'Desktop');
  python('export_zotero.py', ['--data', source.dir, '--output', copy]);
  return copy;
}
async function browserImport(
  f: Fixture,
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

for (const method of ['mounted', 'browser']) {
  test(
    method + ' import commits during a metadata upload and preserves both the NAS import and the online edit',
    async (t) => {
      const f = fixture(t), desktop = fixture(t);
      await f.write({ key: paper, itemType: 'book', title: 'Coast', DOI: '10.1234/coast' });
      await f.first();
      await f.write({ key: paper, volume: '2' });
      f.cloud.save(paper, { ...f.cloud.items.get(paper)!.data, place: 'Remote city' });
      await desktop.write({
        key: 'DDDD2222',
        itemType: 'book',
        title: 'Coast',
        DOI: '10.1234/coast',
        publisher: 'Imported press',
      });
      await desktop.write({
        key: 'EEEE2222',
        parentItem: 'DDDD2222',
        itemType: 'note',
        note: 'Imported note',
      });
      const copy = desktopCopy(desktop);
      f.onResponse(isMetadata, () => {
        if (method === 'mounted') python('import_zotero.py', ['--source', copy, '--data', f.dir]);
        else return browserImport(f, copy, false, true);
      });
      await f.run();
      await f.restart();
      await success(f);
      const item = webEntity(f.db, 'items', paper)!.data;
      assert.equal(item.publisher, 'Imported press');
      assert.equal(item.place, 'Remote city');
      assert.equal(item.volume, '2');
      assert.equal(f.cloud.items.get('EEEE2222')!.data.parentItem, paper);
      assert(!f.cloud.items.has('DDDD2222'));
      assert.equal(f.cloud.items.get(paper)!.data.publisher, 'Imported press');
    },
  );
}

test('an import publishing different bytes during a download keeps both versions for review', async (t) => {
  const { f, naming } = await namedLibrary(t, true), desktop = fixture(t);
  await addPaper(desktop);
  const copy = desktopCopy(desktop), other = Buffer.from('online version');
  f.cloud.save(paper, {
    itemType: 'journalArticle',
    title: 'Coastal trees',
    date: '2024',
    DOI: '10.1234/coast',
  });
  f.cloud.save(pdf, {
    itemType: 'attachment',
    parentItem: paper,
    linkMode: 'imported_file',
    filename: original,
    md5: md5(other),
    contentType: 'application/pdf',
  });
  f.cloud.files.set(pdf, other);
  f.onResponse((url) => url.hostname === 'storage.example', () => browserImport(f, copy, false, true));
  await f.first();
  await f.restart();
  await naming.flush();
  const result = await f.run();
  assert.match(result.detail, /Different attachment contents/);
  assert.deepEqual(readFileSync(stored(f).path), bytes);
  assert.deepEqual(f.cloud.files.get(pdf), other);
  assert.equal(f.cloud.bodyUploads, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM zotero_sync_parts').get()!.n, 0);
});

async function until(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail('Worker did not reach expected state');
    await delay(10);
  }
}

test('mounted import holds sync between metadata commit and file publication, then background sync resumes', async (t) => {
  const f = fixture(t, true, 25), desktop = fixture(t);
  await f.first();
  await addPaper(desktop);
  const copy = desktopCopy(desktop);
  const scripts = fileURLToPath(new URL('../scripts', import.meta.url));
  // Pause inside the real mounted import, with its coordination lock still held.
  const importer = spawn('python3', [
    '-u',
    '-c',
    [
      'import sys',
      'sys.path.insert(0,sys.argv.pop(1))',
      'import import_zotero as imp',
      'copy_files=imp.copy_files',
      'def paused(*args,**kwargs):',
      '    print("metadata committed",flush=True)',
      '    sys.stdin.readline()',
      '    return copy_files(*args,**kwargs)',
      'imp.copy_files=paused',
      'imp.main()',
    ].join('\n'),
    scripts,
    '--source',
    copy,
    '--data',
    f.dir,
  ], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(importer, 'exit');
  try {
    const [message] = await Promise.race([
      once(importer.stdout, 'data'),
      exited.then(([code]) => {
        throw new Error('Import exited before file publication: ' + code);
      }),
    ]);
    assert.match(String(message), /metadata committed/);
    await f.run();
    assert.equal(f.svc.status.phase, 'Waiting to sync');
    assert.equal(f.cloud.writes.length, 0);
    assert.equal(f.cloud.storageCalls, 0);
  } finally {
    importer.stdin.end('\n');
    assert.equal((await exited)[0], 0);
  }
  await until(() => f.svc.status.phase === 'Up to date' && f.cloud.files.has(pdf));
  sameAttachment(f, bytes);
  assert.equal(f.cloud.bodyUploads, 1);
});

for (const identical of [true, false]) {
  test(
    'automatic merge during upload preserves annotations and ' +
      (identical ? 'coalesces identical files' : 'keeps distinct same-name files'),
    async (t) => {
      const f = fixture(t, true), rootB = 'DDDD2222', fileB = 'EEEE2222', noteB = 'FFFF2222';
      for (const [key, file, note] of [[paper, pdf, annotation], [rootB, fileB, noteB]]) {
        f.cloud.save(key, {
          itemType: 'journalArticle',
          title: 'Coastal trees',
          date: '2024',
          creators: [{ creatorType: 'author', lastName: 'Chen', firstName: 'Leah' }],
          DOI: '10.1234/coast',
        });
        f.cloud.save(file, {
          itemType: 'attachment',
          title: 'Full text',
          parentItem: key,
          linkMode: 'imported_file',
          filename: original,
          contentType: 'application/pdf',
          md5: md5(bytes),
        });
        f.cloud.files.set(file, bytes);
        f.cloud.save(note, {
          itemType: 'annotation',
          parentItem: file,
          annotationType: 'highlight',
          annotationText: note,
        });
      }
      assert.equal((await f.first()).phase, 'Up to date');
      const newer = Buffer.from('annotated edition');
      for (const key of [pdf, fileB]) {
        const path = String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(key)!.path);
        writeFileSync(join(f.dir, path), identical || key === pdf ? newer : Buffer.from('separate edition'));
      }
      f.onResponse(isAuthorization, async () => {
        f.db.prepare(
          "INSERT INTO web_settings(key,data,version) VALUES('nasAutomaticallyMergeDuplicates','true',1)",
        ).run();
        const worker = automaticMerges(f.db, f.dir, async () => {}, 10);
        try {
          await until(() => !!webEntity(f.db, 'items', rootB)?.data.deleted);
        } finally {
          await worker.close();
        }
      });
      await success(f);
      await f.restart();
      await success(f);
      const active = [...f.cloud.items.values()].filter((r) =>
        r.data.itemType === 'attachment' && !r.data.deleted
      );
      assert.equal(active.length, identical ? 1 : 2);
      for (const file of active) assert.equal(file.data.parentItem, paper);
      assert.deepEqual(f.cloud.files.get(pdf), newer);
      assert.equal(f.cloud.items.get(annotation)!.data.parentItem, pdf);
      assert.equal(f.cloud.items.get(noteB)!.data.parentItem, identical ? pdf : fileB);
      if (!identical) assert.deepEqual(f.cloud.files.get(fileB), Buffer.from('separate edition'));
      assert.equal(f.db.prepare('SELECT count(*) n FROM attachments').get()!.n, active.length);
      assert.equal(f.cloud.bodyUploads, active.length);
    },
  );
}

test('a merged bibliography downloaded by sync keeps its .bib filename extension', async (t) => {
  const { f, naming } = await namedLibrary(t, true);
  const side = 'DDDD2222', bib = 'FFFF2222';
  f.cloud.save(paper, { itemType: 'book', title: 'Coast', date: '2024' });
  f.cloud.save(side, { itemType: 'book', title: 'Other record' });
  f.cloud.save(bib, {
    itemType: 'attachment',
    parentItem: side,
    linkMode: 'imported_file',
    filename: 'references.bib',
    contentType: 'text/plain',
    md5: md5(bytes),
  });
  f.cloud.files.set(bib, bytes);
  await f.first();
  await naming.set(true);
  await mergeItems(f.db, {
    items: [paper, side].map((key) => ({ key, version: webEntity(f.db, 'items', key)!.version })),
  }, f.dir);
  await naming.flush();
  await success(f);
  const r = f.db.prepare('SELECT path,name FROM attachments WHERE id=?').get(bib)!;
  assert.match(String(r.name), /\.bib$/);
  assert.equal(f.cloud.items.get(bib)!.data.filename, r.name);
  assert.deepEqual(readFileSync(join(f.dir, String(r.path))), bytes);
  assert.equal(f.cloud.bodyUploads, 0);
});

test('disabling file transfers, renaming, then re-enabling after both copies changed holds the contents for review', async (t) => {
  const { f, naming } = await namedLibrary(t, true);
  await addPaper(f);
  await naming.flush();
  await f.first();
  const calls = f.cloud.storageCalls;
  await f.restart(false);
  await naming.set(true);
  const nas = Buffer.from('changed on NAS'), remote = Buffer.from('changed in Zotero');
  writeFileSync(stored(f).path, nas);
  f.cloud.files.set(pdf, remote);
  f.cloud.save(pdf, { ...f.cloud.items.get(pdf)!.data, md5: md5(remote), mtime: 1700000000000 });
  await success(f);
  sameAttachment(f, nas);
  assert.equal(f.cloud.storageCalls, calls);
  await f.restart(true);
  assert.match((await f.run()).detail, /Different attachment contents/);
  assert.deepEqual(readFileSync(stored(f).path), nas);
  assert.deepEqual(f.cloud.files.get(pdf), remote);
  const [record] = JSON.parse(python('zotero_sync_review.py', ['--data', f.dir, 'show', 'files', pdf]));
  python('zotero_sync_review.py', [
    '--data',
    f.dir,
    'resolve',
    'files',
    pdf,
    '--keep',
    'local',
    '--revision',
    record.revision,
  ]);
  await f.restart();
  await success(f);
  sameAttachment(f, nas);
  assert.deepEqual(f.cloud.files.get(pdf), nas);
});

test('disabling library sync during download discards the staged file and re-enabling publishes it once', async (t) => {
  const f = fixture(t, true);
  f.cloud.save(pdf, {
    itemType: 'attachment',
    linkMode: 'imported_file',
    contentType: 'application/pdf',
    filename: original,
    md5: md5(bytes),
  });
  f.cloud.files.set(pdf, bytes);
  f.onResponse((url) => url.hostname === 'storage.example', () => f.svc.enable(false));
  await f.first();
  assert.equal(f.svc.status.enabled, false);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM attachments').get()!.n, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM zotero_sync_parts').get()!.n, 0);
  assert.deepEqual(readdirSync(join(f.dir, 'files')), []);
  f.svc.enable(true);
  await f.svc.settle();
  assert.equal(f.svc.status.phase, 'Up to date', f.svc.status.detail);
  assert.deepEqual(readFileSync(stored(f).path), bytes);
  assert.equal(f.cloud.bodyUploads, 0);
});

test('a reviewed directory import honors its deduplication and naming policies if both settings change during sync', async (t) => {
  const { f, naming } = await namedLibrary(t, true), desktop = fixture(t);
  const existing = 'DDDD2222';
  f.cloud.save(existing, {
    itemType: 'journalArticle',
    title: 'Coastal trees',
    date: '2024',
    DOI: '10.1234/coast',
  });
  await f.first();
  await f.write({ key: existing, volume: '1' });
  await addPaper(desktop);
  const copy = desktopCopy(desktop);
  f.onResponse(isMetadata, () =>
    browserImport(f, copy, false, true, async () => {
      await naming.set(true);
      f.db.prepare("INSERT OR REPLACE INTO web_settings VALUES('nasDeduplicateImports','false',1)").run();
    }));
  await success(f);
  assert.equal(naming.enabled(), true);
  assert(!f.cloud.items.has(paper));
  assert.equal(f.cloud.items.get(pdf)!.data.parentItem, existing);
  assert.equal(stored(f).name, original);
  sameAttachment(f, bytes);
  assert.deepEqual(f.cloud.files.get(pdf), bytes);
});

test('turning renaming on while the first PDF downloads applies its final filename before reporting up to date', async (t) => {
  const { f, naming } = await namedLibrary(t, true);
  f.cloud.save(paper, {
    itemType: 'book',
    title: 'Coastal trees',
    date: '2024',
    creators: [{ creatorType: 'author', lastName: 'Chen' }],
  });
  f.cloud.save(pdf, {
    itemType: 'attachment',
    parentItem: paper,
    linkMode: 'imported_file',
    filename: original,
    md5: md5(bytes),
    contentType: 'application/pdf',
  });
  f.cloud.files.set(pdf, bytes);
  f.cloud.save(annotation, {
    itemType: 'annotation',
    parentItem: pdf,
    annotationType: 'highlight',
    annotationText: 'Same annotation',
  });
  f.onResponse((url) => url.hostname === 'storage.example', async () => {
    await naming.set(true);
  });
  const state = await f.first();
  assert.equal(state.phase, 'Up to date', state.detail);
  assert.match(stored(f).name, /Coastal trees/);
  sameAttachment(f, bytes);
  assert.equal(f.cloud.bodyDownloads, 1);
  assert.equal(f.cloud.bodyUploads, 0);
});

test('a genuine concurrent online filename edit survives a rename during metadata upload', async (t) => {
  const { f, naming } = await namedLibrary(t, false);
  await f.first();
  await addPaper(f);
  await naming.flush();
  f.onResponse(
    (url, init) =>
      isMetadata(url, init) && JSON.parse(String(init.body)).some((v: { key: string }) => v.key === pdf),
    async () => {
      await naming.set(true);
      f.cloud.save(pdf, { ...f.cloud.items.get(pdf)!.data, filename: 'web-edition.pdf' });
    },
  );
  const state = await f.run();
  assert.equal(state.phase, 'Review needed', state.detail);
  assert.match(state.detail, /filename/);
  assert.match(stored(f).name, /Coastal trees/);
  assert.equal(f.cloud.items.get(pdf)!.data.filename, 'web-edition.pdf');
  assert.deepEqual(readFileSync(stored(f).path), bytes);
  assert.equal(f.cloud.storageCalls, 0);
});

test('a rename during a partially accepted upload preserves the successful sibling receipts', async (t) => {
  const { f, naming } = await namedLibrary(t, false);
  await f.first();
  await addPaper(f);
  await naming.flush();
  f.cloud.rejectOnce.add(annotation);
  f.onResponse(isMetadata, async () => {
    await naming.set(true);
  });
  const interrupted = await f.run();
  assert.equal(interrupted.phase, 'Sync paused');
  assert(!f.cloud.items.has(annotation));
  assert(f.cloud.items.has(pdf));
  await f.restart();
  await success(f);
  sameAttachment(f, bytes);
  assert.equal(f.cloud.storageCalls, 0);
});

test('a same-size NAS replacement with a preserved modification time is uploaded after a rename', async (t) => {
  const { f, naming } = await namedLibrary(t, true);
  await addPaper(f);
  await naming.flush();
  await f.first();
  await naming.set(true);
  await success(f);
  const path = stored(f).path, changed = Buffer.from('other PDF');
  assert.equal(changed.length, bytes.length);
  execFileSync('python3', [
    '-c',
    'import os,sys; from pathlib import Path; p=Path(sys.argv[1]); s=p.stat(); p.write_bytes(sys.argv[2].encode()); os.utime(p,ns=(s.st_atime_ns,s.st_mtime_ns))',
    path,
    changed.toString(),
  ]);
  await success(f);
  sameAttachment(f, changed);
  assert.deepEqual(f.cloud.files.get(pdf), changed);
});

test('a browser PDF replacement registered during a cloud download can finish after a rename', async (t) => {
  const { f, naming } = await namedLibrary(t, true);
  const prior = Buffer.from('%PDF-old'),
    online = Buffer.from('%PDF-cloud edition'),
    browser = Buffer.from('%PDF-browser edition');
  f.cloud.save(paper, { itemType: 'book', title: 'Coastal trees', date: '2024' });
  f.cloud.save(pdf, {
    itemType: 'attachment',
    parentItem: paper,
    linkMode: 'imported_file',
    filename: original,
    md5: md5(prior),
    contentType: 'application/pdf',
  });
  f.cloud.files.set(pdf, prior);
  assert.equal((await f.first()).phase, 'Up to date');
  assert.equal(webEntity(f.db, 'items', pdf)!.data.md5, md5(prior));
  const post = (fields: Record<string, string>) =>
    webUpload(
      new Request('http://nas/users/1/items/' + pdf + '/file', {
        method: 'POST',
        headers: { 'If-Match': md5(prior) },
        body: new URLSearchParams(fields),
      }),
      f.db,
      f.dir,
      () => naming.flush(),
    );
  let token = '';
  f.cloud.files.set(pdf, online);
  f.cloud.save(pdf, { ...f.cloud.items.get(pdf)!.data, md5: md5(online) });
  f.onResponse((url) => url.hostname === 'storage.example', async () => {
    const registered = await post({
      filename: original,
      filesize: String(browser.length),
      mtime: '123000',
      md5: md5(browser),
    });
    assert.equal(registered!.status, 200);
    token = (await registered!.json()).uploadKey;
  });
  const waiting = await f.run();
  assert.equal(waiting.phase, 'Waiting to sync', waiting.detail);
  assert.deepEqual(readFileSync(stored(f).path), prior);
  await naming.set(true);
  const body = Object.assign(Readable.from([browser]), {
    headers: { 'content-length': String(browser.length) },
  }) as unknown as IncomingMessage;
  assert.equal((await webUploadContent(body, f.db, f.dir, pdf, token)).status, 201);
  assert.equal((await post({ upload: token }))!.status, 204);
  await f.restart();
  const conflict = await f.run();
  assert.match(conflict.detail, /Different attachment contents/);
  assert.deepEqual(readFileSync(stored(f).path), browser);
  assert.deepEqual(f.cloud.files.get(pdf), online);
});
