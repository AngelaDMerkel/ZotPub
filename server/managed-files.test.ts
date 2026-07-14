import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLibrary, transaction } from './library.ts';
import { cleanDeletedFiles, queueFileRemoval, retryFileCleanup } from './managed-files.ts';
import { ensureWebVersions } from './web-versions.ts';

test('deferred cleanup preserves replacement files and unverifiable legacy receipts', () => {
  const root = mkdtempSync(join(tmpdir(), 'zotero-unlink-'));
  const relative = 'files/2024/Article.pdf', physical = join(root, relative);
  let db = openLibrary(root);
  try {
    ensureWebVersions(db);
    mkdirSync(join(root, 'files', '2024'));
    writeFileSync(physical, 'original');
    db.prepare("INSERT INTO items(id,data,updated) VALUES('PAPER001','{}','2026')").run();
    db.prepare("INSERT INTO attachments VALUES('FILE0001','PAPER001','Article.pdf','application/pdf',?)").run(
      relative,
    );
    transaction(db, () => {
      queueFileRemoval(db, root, relative);
      db.prepare("DELETE FROM attachments WHERE id='FILE0001'").run();
    });
    db.close();
    renameSync(physical, physical + '.saved');
    writeFileSync(physical, 'replacement');
    db = openLibrary(root);
    ensureWebVersions(db);
    cleanDeletedFiles(db, root);
    assert.equal(readFileSync(physical, 'utf8'), 'replacement');
    // Receipts produced by preceding application versions contain a path alone.
    db.prepare('INSERT INTO web_pending_unlinks VALUES(?)').run(relative);
    cleanDeletedFiles(db, root);
    assert.equal(readFileSync(physical, 'utf8'), 'replacement');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM web_pending_unlinks').get()?.n, 0);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a failed post-commit cleanup leaves the receipt for retry', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'zotero-cleanup-')), db = openLibrary(root);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  ensureWebVersions(db);
  db.exec(
    "INSERT INTO web_pending_unlinks VALUES('files/test'); CREATE TRIGGER fail_cleanup BEFORE DELETE ON web_pending_unlinks BEGIN SELECT raise(ABORT,'busy'); END;",
  );
  t.mock.method(console, 'warn', () => {});
  retryFileCleanup(db, root);
  assert.equal(db.prepare('SELECT count(*) n FROM web_pending_unlinks').get()?.n, 1);
  db.exec('DROP TRIGGER fail_cleanup');
  retryFileCleanup(db, root);
  assert.equal(db.prepare('SELECT count(*) n FROM web_pending_unlinks').get()?.n, 0);
});
