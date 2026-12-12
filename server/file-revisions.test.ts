import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileRevisions } from './file-revisions.ts';
import { openLibrary } from './library.ts';
import { webEntity } from './web-read.ts';

test('list bursts share a sweep until expiry, a catalog write or a fresh version check', async t => {
  const root = mkdtempSync(join(tmpdir(), 'zotpub-revisions-'));
  const db = openLibrary(root), revisions = fileRevisions(db, root);
  t.after(async () => {
    await revisions.close();
    db.close();
    rmSync(root, {recursive:true, force:true});
  });
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  db.exec(`INSERT INTO items VALUES('SOURCE01','{"itemType":"book"}','2026-01-01',1);
    INSERT INTO attachments VALUES('FILE0001','SOURCE01','paper.pdf','application/pdf','files/paper.pdf')`);
  const edit = (value: string) => writeFileSync(join(root, 'files/paper.pdf'), value);
  const check = (value: string) => assert.equal(webEntity(db, 'items', 'FILE0001')!.data.md5,
    createHash('md5').update(value).digest('hex'));
  edit('original');
  await revisions.refresh('FILE0001');
  await revisions.refresh();
  edit('local edit');
  now += 999;
  await revisions.refresh();
  check('original');
  now++;
  await revisions.refresh();
  check('local edit');

  await revisions.refresh();
  edit('individual read');
  await revisions.refresh('FILE0001');
  check('individual read');
  await revisions.refresh();
  edit('version request');
  await revisions.refresh(undefined, true);
  check('version request');

  await revisions.refresh();
  edit('new revision');
  db.exec("UPDATE items SET updated='2026-01-02' WHERE id='SOURCE01'");
  await revisions.refresh();
  check('new revision');
  await revisions.refresh();
  renameSync(join(root, 'files'), join(root, 'offline'));
  await assert.rejects(revisions.refresh(), {status:503});
});
