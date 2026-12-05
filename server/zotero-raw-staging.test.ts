import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recoverSyncParts } from './zotero-files.ts';
import { fixture } from './test-support/zotero.ts';

test('raw ZIP recovery uses a hardlink across mount identities and preserves same-size replacements', async t => {
  const f = fixture(t, true);
  await f.first();
  const reserve = f.db.prepare('INSERT INTO zotero_sync_parts(path) VALUES(?)');
  const own = f.db.prepare('INSERT INTO zotero_sync_part_owners(path,identity,proof) VALUES(?,?,?)');
  const journal = f.db.prepare('SELECT path FROM zotero_sync_parts WHERE path=?');
  function staged() {
    const uuid = randomUUID(), file = 'files/' + uuid + '.zip', proof = 'files/.sync-proof-' + uuid;
    writeFileSync(join(f.dir, file), 'original');
    linkSync(join(f.dir, file), join(f.dir, proof));
    reserve.run(file);
    own.run(file, '8:99:100:8:200:300', proof); // Another mount's stat values.
    return { file, proof };
  }
  const old = staged(), replaced = staged();
  const legacy = 'files/old-unverified.sync';
  reserve.run(legacy);
  writeFileSync(join(f.dir, legacy), 'old unproven occupant');
  writeFileSync(join(f.dir, 'new'), 'new data');
  renameSync(join(f.dir, 'new'), join(f.dir, replaced.file));
  const warnings = t.mock.method(console, 'warn', () => {});
  assert.equal(await recoverSyncParts(f.db, f.dir), true);
  assert(!existsSync(join(f.dir, old.file)) && !existsSync(join(f.dir, old.proof)));
  assert.equal(journal.get(old.file), undefined);
  for (const file of [replaced.file, legacy]) {
    assert.ok(journal.get(file));
    assert.ok(warnings.mock.calls.some(call => String(call.arguments[0]).includes(file)));
  }
  assert.equal(readFileSync(join(f.dir, replaced.file), 'utf8'), 'new data');
  assert.equal(readFileSync(join(f.dir, replaced.proof), 'utf8'), 'original');

  const id = 'AAAA2222', bytes = Buffer.from('independent attachment');
  f.cloud.save(id, { itemType: 'attachment', filename: 'plain.pdf', linkMode: 'imported_file',
    contentType: 'application/pdf', md5: createHash('md5').update(bytes).digest('hex') });
  f.cloud.files.set(id, bytes);
  assert.match((await f.run()).detail, /Unverified cloud staging file/);
  const saved = String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(id)?.path);
  assert.deepEqual(readFileSync(join(f.dir, saved)), bytes);

  unlinkSync(join(f.dir, legacy));
  unlinkSync(join(f.dir, replaced.file));
  renameSync(join(f.dir, replaced.proof), join(f.dir, 'operator-recovered.zip'));
  assert.equal(await recoverSyncParts(f.db, f.dir), true);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM zotero_sync_parts').get()?.n, 0);
});

test('a live raw download pins its exclusive file and releases the proof after publishing', async t => {
  const f = fixture(t, true), id = 'BBBB2222', bytes = Buffer.from('primary bytes');
  let proof = '', part = '';
  f.onResponse(url => url.hostname === 'storage.example', () => {
    const row = f.db.prepare('SELECT path,identity,proof FROM zotero_sync_part_owners').get()!;
    part = String(row.path);
    proof = String(row.proof);
    assert.ok(row.identity);
    const raw = lstatSync(join(f.dir, part), {bigint:true}), pin = lstatSync(join(f.dir, proof), {bigint:true});
    assert.equal(raw.dev, pin.dev);
    assert.equal(raw.ino, pin.ino);
  });
  f.cloud.save(id, { itemType: 'attachment', filename: 'plain.pdf', linkMode: 'imported_file',
    contentType: 'application/pdf', md5: createHash('md5').update(bytes).digest('hex') });
  f.cloud.files.set(id, bytes);
  assert.equal((await f.first()).phase, 'Up to date', f.svc.status.detail);
  assert.ok(proof && part);
  assert.deepEqual(readFileSync(join(f.dir, part)), bytes);
  assert.equal(existsSync(join(f.dir, proof)), false);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM zotero_sync_parts').get()?.n, 0);
});
