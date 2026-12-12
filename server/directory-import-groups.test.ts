import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createDirectoryImports } from './directory-import.ts';
import { openLibrary } from './library.ts';
import { ensureWebVersions } from './web-versions.ts';

test('a Desktop import job rechecks group access and reports the libraries it published', async t => {
  const scripts = fileURLToPath(new URL('../scripts/', import.meta.url));
  const work = mkdtempSync(join(tmpdir(), 'group-http-'));
  const root = join(work, 'nas'), source = join(work, 'selected');
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const db = openLibrary(root);
  t.after(() => db.close());
  ensureWebVersions(db);
  execFileSync('python3', ['-c', `import shutil, sys
sys.path.insert(0, sys.argv[1])
from test_directory_import_groups import GroupImport
fixture = GroupImport()
fixture.setUp()
try:
    shutil.copytree(fixture.source, sys.argv[2])
finally:
    fixture.doCleanups()
`, scripts, source], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });

  let granted = true;
  const rights = { id: 8001, name: 'Field team', read: true, write: true, filesRead: true, filesWrite: true };
  const checks: (number[] | 'discovery')[] = [];
  const jobs = createDirectoryImports(root, { getVerifiedGroups: async target => {
    checks.push(target ? [target.id,target.account] : 'discovery');
    return granted ? { account: 7, groups: [rights] } : undefined;
  } });
  t.after(() => jobs.close());
  const server = createServer(async (req, res) => {
    await jobs.handle(req, res, new URL(req.url!, 'http://localhost').pathname);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/directory-imports';

  async function request(path: string, method = 'GET', body?: unknown) {
    const binary = Buffer.isBuffer(body);
    const response = await fetch(origin + path, {
      method,
      body: binary ? body : JSON.stringify(body),
      headers: binary ? {} : { 'Content-Type': 'application/json' },
    });
    if (!response.ok) throw new Error(method + ' ' + path + ' ' + await response.text());
    if (response.status !== 204) return response.json();
  }
  async function waitPhase(id: string, phase: string) {
    for (let i = 0; i < 200; i++) {
      const job = await request('/' + id);
      if (job.phase === 'error') throw new Error(JSON.stringify(job.error));
      if (job.phase === phase) return job;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('Timed out waiting for ' + phase);
  }
  async function review() {
    const files = readdirSync(source, { recursive: true }).filter(name => statSync(join(source, name)).isFile())
      .map(path => ({ path, size: statSync(join(source, path)).size }));
    const { id } = await request('', 'POST', { folder: 'Selected', files });
    await request('/' + id + '/file?path=zotero.sqlite', 'PUT', readFileSync(join(source, 'zotero.sqlite')));
    await request('/' + id + '/scan', 'POST');
    const reviewed = await waitPhase(id, 'review');
    assert.deepEqual(reviewed.libraries.map((s: {name:string}) => s.name), ['My Library', 'Field team']);
    assert.equal(reviewed.libraries[1].groupID, 8001);
    assert.equal(reviewed.libraries[0].counts.references + reviewed.libraries[1].counts.references, reviewed.inventory.references);
    for (const file of reviewed.remaining) {
      await request('/' + id + '/file?path=' + encodeURIComponent(file.path), 'PUT', readFileSync(join(source, file.path)));
    }
    return id;
  }
  async function publish(id: string) {
    await request('/' + id + '/start', 'POST', { allowMissing: true });
    await waitPhase(id, 'done');
    return request('/' + id + '/report');
  }
  db.prepare("INSERT INTO collections(id,name) VALUES('COLLECT1','Independent')").run();
  const first = await review();
  granted = false;
  const partial = await publish(first);
  assert.deepEqual(checks.splice(0), ['discovery', [8001,7]]);
  assert.equal(partial.excludedLibraries[0].groupID, 8001);
  const {report: summary} = await request('/' + first);
  assert.equal(summary.skippedLibraries, 1);
  assert.equal(summary.skippedCollections, 2);
  assert.ok(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotpub_groups'").get());

  granted = true;
  const result = await publish(await review());
  assert.deepEqual(checks.splice(0), ['discovery', [8001,7], [8001,7]]);
  assert.ok(result.records.some((r: { groupID?: number; key: string }) => r.groupID === 8001 && r.key === 'DATA8888'));
  assert.deepEqual(db.prepare('SELECT id FROM zotpub_groups').all().map(r => r.id), [8001]);

  // My Library has both switches on. The group's scan must use its own
  // policy even when those switches change while the upload is in progress.
  const group = new DatabaseSync(join(root, 'groups/8001/library.sqlite'));
  t.after(() => group.close());
  group.exec(`INSERT INTO web_settings VALUES('nasDeduplicateImports','false',1);
    UPDATE pdf_naming_settings SET enabled=0 WHERE id=1;
    UPDATE items SET data=json_set(data,'$.DOI','10.5555/field') WHERE id='PAPER001'`);
  const input = new DatabaseSync(join(source, 'zotero.sqlite'));
  try {
    input.exec(`INSERT INTO fields(fieldID,fieldName) VALUES(4,'DOI');
      INSERT INTO itemDataValues(valueID,value) VALUES(192,'10.5555/field');
      INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified)
        VALUES(32,1,2,'PAPER002','2025-01-01','2025-01-02'),
              (33,2,2,'DATA9999','2025-01-01','2025-01-02');
      INSERT INTO itemData(itemID,fieldID,valueID) VALUES(8,4,192),(32,4,192),(32,1,191);
      INSERT INTO itemAttachments(itemID,parentItemID,path,linkMode,contentType)
        VALUES(33,32,'storage:source.pdf',0,'application/pdf')`);
  } finally { input.close(); }
  mkdirSync(join(source,'storage/DATA9999'));
  writeFileSync(join(source,'storage/DATA9999/source.pdf'), 'independent group document');
  const id = await review();
  group.exec(`UPDATE web_settings SET data='true' WHERE key='nasDeduplicateImports';
    UPDATE pdf_naming_settings SET enabled=1 WHERE id=1`);
  await publish(id);
  assert.deepEqual(checks, ['discovery', [8001,7], [8001,7]]);
  const stored = group.prepare("SELECT item_id,name,path FROM attachments WHERE id='DATA9999'").get()!;
  assert.deepEqual([stored.item_id, stored.name], ['PAPER002','source.pdf']);
  assert.equal(readFileSync(join(root,'groups/8001',String(stored.path)),'utf8'), 'independent group document');
  assert.equal(db.prepare("SELECT id FROM items WHERE id='PAPER002'").get(), undefined);
});
