import test from 'node:test';
import assert from 'node:assert/strict';
import { linkedFile, readFolder } from '../features/library-import/transport.js';
import { importResultSummary, reportCSV } from '../features/library-import/report.js';

const file = (path, size = 12) => ({ webkitRelativePath: path, name: path.split('/').at(-1), size });

test('a folder selection lists Zotero data only, preserves snapshot assets, and normalizes macOS names', () => {
  const result = readFolder([
    file('Zotero/zotero.sqlite'),
    file('Zotero/zotero.sqlite-wal', 0),
    file('Zotero/zotero.sqlite.bak'),
    file('Zotero/.DS_Store'),
    file('Zotero/storage/.DS_Store'),
    file('Zotero/storage/junk/other.pdf'),
    file('Zotero/storage/AAAAAAA1/.DS_Store'),
    file('Zotero/storage/AAAAAAA1/.zotero-ft-cache'),
    file('Zotero/storage/AAAAAAA1/._paper.pdf'),
    file('Zotero/storage/AAAAAAA1/cafe\u0301.pdf'),
    file('Zotero/storage/BBBBBBB2/site/assets/images/figure.png'),
  ]);
  assert.equal(result.folder, 'Zotero');
  assert.deepEqual([...result.files.keys()], [
    'zotero.sqlite',
    'zotero.sqlite-wal',
    'storage/AAAAAAA1/café.pdf',
    'storage/BBBBBBB2/site/assets/images/figure.png',
  ]);
  assert.throws(
    () => readFolder([file('Zotero/zotero.sqlite'), file('Zotero/zotero.sqlite-wal')]),
    /Quit Zotero/,
  );
  assert.throws(() => readFolder([file('Zotero/not-a-library')]), /zotero.sqlite/);
});

test('linked folder recovery needs a path match or an explicit file selection', () => {
  const a = file('Papers/A/Article.pdf'), b = file('Papers/B/Article.pdf');
  assert.equal(
    linkedFile([a, b], { name: 'Article.pdf', relativePath: 'C:\\Library\\Papers\\A\\Article.pdf' }),
    a,
  );
  assert.equal(linkedFile([a, b], { name: 'Article.pdf', relativePath: 'old/location/Article.pdf' }), null);
  assert.equal(linkedFile([a], { name: 'Article.pdf', relativePath: '' }), null);
  assert.equal(linkedFile([a], { name: 'Article.pdf', relativePath: 'Article.pdf' }), null);
});

test('the result summary has one row per missing-file reason regardless of library size', () => {
  const missing = Array.from({length: 2000}, (_, i) => ({kind: i % 2 ? 'linked' : 'webdav'}));
  const result = importResultSummary({checks: {missing: missing.length}, missing});
  assert.equal(result.title, 'Imported with ' + (2000).toLocaleString() + ' missing files');
  assert.deepEqual(result.rows, [
    ['Stored files missing from folder', (1000).toLocaleString()],
    ['Linked files unavailable', (1000).toLocaleString()],
  ]);
  assert.deepEqual(importResultSummary({checks: {missing: 0}}).rows, []);
});

test('the result summary distinguishes skipped records, preserved data, and shared storage', () => {
  const result = importResultSummary({
    checks: {missing: 1}, missing: [{kind: 'webdav', sharedStorage: true}],
    skippedCollections: 3, skippedLibraries: 1, skipped: {notes:1}, preserved: {files: 2}, duplicateResults: {skipped: 4},
  });
  assert.equal(result.title, 'Imported with 1 missing file');
  assert.deepEqual(importResultSummary({checks:{missing:0}, preserved:{files:2}}).rows, [['Files skipped or preserved', '2']]);
  assert.deepEqual(result.rows, [
    ['Stored files shared by multiple libraries', '1'], ['Collections skipped', '3'],
    ['Libraries skipped', '1'], ['Notes skipped', '1'], ['Files preserved on NAS', '2'], ['Duplicate references skipped', '4'],
  ]);
});

test('report CSV includes preserved records, original and copied hashes, and escaped spreadsheet text', () => {
  const csv = reportCSV({
    counts: { notes: 2, documents: 1, embeddedImages: 0 },
    verified: { notes: 1, files: 1 },
    preserved: { notes: 1 },
    records: [{
      kind: 'notes',
      key: 'N0000001',
      status: 'preserved',
      name: '=test,"x"',
      reason: 'Kept local edit',
    }, {
      kind: 'files',
      key: 'F0000001',
      status: 'verified',
      sourceSHA256: 'sourcehash',
      destinationSHA256: 'copiedhash',
    }, {
      kind: 'files', key: 'F0000002', status: 'missing', name: 'absent.pdf',
    }],
    missing: [{ key: 'F0000002', name: 'absent.pdf', parent: 'REF00002', item: 'Forest survey', kind: 'linked' }],
  });
  assert.match(csv, /"notes","","","","summary","2","1","1"/);
  assert.match(csv, /"'=test,""x"""/);
  assert.match(csv, /"sourcehash","copiedhash"/);
  assert.equal(csv.split('F0000002').length - 1, 1);
  assert.match(csv, /"REF00002","absent.pdf","missing"/);
  assert.match(csv, /Forest survey/);
});

test('the CSV identifies which stored files share a storage key across libraries', () => {
  const missing = [
    {key:'AAAA2222', name:'shared.pdf', kind:'webdav', sharedStorage:true, groupID:7, libraryName:'Field team'},
    {key:'BBBB3333', name:'absent.pdf', kind:'webdav'},
  ];
  const rows = reportCSV({missing}).split('\r\n');
  assert.match(rows.find(row => row.includes('"shared.pdf"')), /Field team — webdav — Storage key shared by multiple libraries/);
  assert.doesNotMatch(rows.find(row => row.includes('"absent.pdf"')), /shared by multiple libraries/);
});
