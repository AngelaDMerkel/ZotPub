import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import test, { type TestContext } from 'node:test';
import { browserImport, fixture, python } from './test-support/zotero.ts';
import { mergeItems } from './item-merge.ts';
import { previewDuplicates } from './strict-duplicates.ts';
import { createPdfNaming } from './pdf-naming.ts';
import { webWrite } from './web-write.ts';
import { webEntity } from './web-read.ts';
import { webUpload, webUploadContent } from './web-upload.ts';

const old = 'BBBB2222', keep = 'AAAA2222', pdf = 'CCCC2222', donor = 'EEEE2222', note = 'DDDD2222', other = 'FFFF2222';
const uri = (key: string, user = 42) => 'http://zotero.org/users/' + user + '/items/' + key;
const capture = { itemType: 'journalArticle', title: 'One paper', date: '2024', url: 'https://example.org/paper',
  creators: [{ creatorType: 'author', firstName: 'Kim', lastName: 'Lee' }] };
const bytes = Buffer.from('%PDF-1.7 Original\n%%EOF'), md5 = (v: Buffer) => createHash('md5').update(v).digest('hex');
const stored = { itemType: 'attachment', linkMode: 'imported_file', title: 'PDF', filename: 'paper.pdf',
  contentType: 'application/pdf', md5: md5(bytes) };
const highlight = { itemType: 'annotation', annotationType: 'highlight', annotationText: 'NAS highlight', parentItem: donor };
type Peer = ReturnType<typeof fixture>;
const item = (f: Peer, key: string) => webEntity(f.db, 'items', key)!.data;
const path = (f: Peer, key: string) => join(f.dir, String(f.db.prepare('SELECT path FROM attachments WHERE id=?').get(key)!.path));
async function synced(f: Peer) {
  const result = await f.run();
  assert.equal(result.phase, 'Up to date', result.detail);
}
async function libraries(t: TestContext, files = true) {
  const first = fixture(t, true), second = fixture(t, files, 86400000, first.cloud);
  for (const [key, file, year] of [[keep,pdf,'2020'], [old,donor,'2021']]) {
    first.cloud.save(key, { ...capture, dateAdded: year + '-01-01T00:00:00Z' });
    first.cloud.save(file, { ...stored, parentItem: key });
    first.cloud.files.set(file, bytes);
  }
  assert.equal((await first.first()).phase, 'Up to date');
  second.svc.enable(true);
  await second.svc.settle();
  await synced(second);
  return { first, second };
}
async function mergeCaptures(f: Peer) {
  const [pair] = (await previewDuplicates(f.db, f.dir)).eligible;
  assert.equal(pair.items[0].key, keep);
  await mergeItems(f.db, { items: pair.items }, f.dir, 'strict');
}
for (const files of [false, true]) {
  test('a consolidated PDF receives an offline highlight with file sync ' + (files ? 'on' : 'off'), async t => {
    const { first, second } = await libraries(t, files);
    await second.write({ key: note, ...highlight });
    await mergeCaptures(first);
    await synced(first);
    await synced(second);
    await second.restart();
    await synced(second);
    assert.equal(item(second, note).parentItem, pdf);
    assert.equal(first.cloud.items.get(note)!.data.parentItem, pdf);
    assert.deepEqual([...first.cloud.items.values()].filter(r => r.data.itemType === 'attachment' && !r.data.deleted).map(r => r.key), [pdf]);
    assert.deepEqual(first.cloud.files.get(pdf), bytes);
    if (files) assert.deepEqual(readFileSync(path(second, pdf)), bytes);
  });
}

test('another NAS follows a confirmed cross-type source merge with an offline child', async t => {
  const first = fixture(t), second = fixture(t, true, 86400000, first.cloud);
  first.cloud.save(keep, { ...capture });
  first.cloud.save(old, { itemType: 'webpage', title: 'Reader' });
  await first.first(); await second.first();
  await second.write({ key: note, itemType: 'note', parentItem: old, note: 'Offline note' });
  const items = [keep,old].map(key => ({ key, version: item(first,key).version }));
  await mergeItems(first.db, { items }, first.dir);
  await synced(first); await synced(second);
  assert.equal(item(second, note).parentItem, keep);
  assert.equal(first.cloud.items.get(note)!.data.parentItem, keep);
  assert.equal(item(second, old).deleted, 1);
  assert.equal(item(second, keep).itemType, 'journalArticle');
});

test('a local source merge reuses an interrupted cloud attachment reservation', async t => {
  const { second: f } = await libraries(t);
  await f.write({ key: donor, title: 'NAS edition', note:'zotero://select/library/items/' + old });
  const nas = Buffer.from('NAS edition'), online = Buffer.from('online edition');
  writeFileSync(path(f, donor), nas);
  f.cloud.files.set(donor, online);
  f.cloud.save(donor, { ...f.cloud.items.get(donor)!.data, title: 'Online edition', md5: md5(online) });
  await f.write({ key: note, name: 'Shelf' }, 'collections');
  f.cloud.rejectOnce.add(note);
  assert.match((await f.run()).detail, /temporarily locked/i);
  const copy = String(f.db.prepare('SELECT sibling FROM zotero_sync_attachment_forks WHERE source=?').get(donor)!.sibling);
  await mergeCaptures(f);
  await f.restart();
  await synced(f);
  assert.equal(f.cloud.items.get(copy)!.data.parentItem, keep);
  assert.deepEqual(f.cloud.files.get(copy), nas);
  assert.deepEqual(f.cloud.files.get(donor), online);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM zotero_sync_conflict_copies WHERE original=?').get(donor)!.n, 1);
});

for (const conflict of [false, true]) {
  test('opposing survivor choices ' + (conflict ? 'hold incompatible sources' : 'retain the online key'), async t => {
    const f = fixture(t);
    f.cloud.save(keep, { ...capture, dateAdded:'2020-01-01T00:00:00Z' });
    f.cloud.save(old, { ...capture, dateAdded:'2021-01-01T00:00:00Z' });
    f.cloud.save(note, { itemType:'note', parentItem: old, note:'Child' });
    await f.first();
    await mergeCaptures(f); // NAS kept A. The online library kept B.
    if (conflict) await f.write({ key:keep, publisher:'NAS edition' });
    f.cloud.save(old, { ...f.cloud.items.get(old)!.data, relations:{ 'dc:replaces':uri(keep) } });
    f.cloud.save(keep, { ...f.cloud.items.get(keep)!.data, deleted:1 });
    for (const restart of [false,true]) {
      if (restart) await f.restart();
      const result = await f.run();
      assert.equal(result.phase, conflict ? 'Review needed' : 'Up to date', result.detail);
      assert.equal(f.cloud.items.size, 3);
      assert.ok(!f.cloud.items.get(old)!.data.deleted);
      assert.equal(f.cloud.items.get(note)!.data.parentItem, old);
      assert.ok(!item(f, conflict ? keep : old).deleted);
      assert.equal(item(f, note).parentItem, conflict ? keep : old);
    }
    if (conflict) {
      // Once the editions agree, the same review hold clears on a normal sync.
      await f.write({key:keep, publisher:''});
      await synced(f);
      assert.equal(item(f, note).parentItem, old);
      assert.equal(f.cloud.items.size, 3);
    }
  });
}

test('a staged browser replacement can finish before a remote attachment retirement', async t => {
  const { first, second } = await libraries(t);
  const naming = await createPdfNaming(second.db, second.dir);
  const replacement = Buffer.from('%PDF-1.7 Browser edition\n%%EOF');
  const post = (fields: Record<string,string>) => webUpload(new Request('http://nas/users/1/items/' + donor + '/file',
    { method: 'POST', headers: { 'If-Match':md5(bytes) }, body:new URLSearchParams(fields) }), second.db, second.dir, naming.flush);
  const auth = await (await post({ filename:'paper.pdf', mtime:'5000', filesize:String(replacement.length), md5:md5(replacement) }))!.json();
  const body = Object.assign(Readable.from([replacement]), {headers:{}}) as unknown as IncomingMessage;
  assert.equal((await webUploadContent(body, second.db, second.dir, donor, auth.uploadKey)).status, 201);
  await mergeCaptures(first);
  await synced(first);
  assert.equal((await second.run()).phase, 'Review needed');
  assert.ok(!item(second, donor).deleted);
  assert.equal((await post({upload:auth.uploadKey}))!.status, 204);
  await synced(second);
  const copy = [...first.cloud.items.values()].find(r => r.data.itemType === 'attachment' && !r.data.deleted && r.key !== pdf)!;
  assert.equal(copy.data.parentItem, keep);
  assert.deepEqual(first.cloud.files.get(copy.key), replacement);
  assert.deepEqual(first.cloud.files.get(pdf), bytes);
});

test('incoming source merges rewrite owned note and related-item links and reject malformed replacement URIs', async t => {
  const f = fixture(t);
  f.cloud.save(old, capture);
  await f.first();
  await f.write({ key:other, itemType:'book', title:'Unrelated', relations:{'dc:replaces':uri('X',1)+'/'+keep} });
  const foreign = uri(old,17);
  await f.write({ key:note, itemType:'note', parentItem:old, note:'zotero://select/library/items/'+old+' '+foreign,
    relations:{'dc:relation':[uri(old,1),foreign]} });
  f.cloud.save(keep, { ...capture, relations:{'dc:replaces':uri(old)} });
  f.cloud.remove(old);
  await synced(f);
  await f.restart();
  await synced(f);
  assert.ok(!f.cloud.items.get(keep)!.data.deleted);
  assert.equal(item(f, note).parentItem, keep);
  assert.equal(item(f, note).note, 'zotero://select/library/items/'+keep+' '+foreign);
  assert.deepEqual(new Set(f.cloud.items.get(note)!.data.relations['dc:relation']), new Set([uri(keep),foreign]));
  assert.equal(f.cloud.items.size, 3);
});

async function opposingMerges(t: TestContext, purge = false) {
  const { first, second } = await libraries(t);
  await second.write({ key:note, ...highlight, parentItem:pdf });
  // The online peer chose B and its PDF; the other peer chose A and its PDF.
  await mergeItems(first.db, {items:[old,keep].map(key => ({
    key, version:webEntity(first.db,'items',key)!.version,
  }))}, first.dir);
  await mergeCaptures(second);
  for (const [peer,key] of [[first,pdf],[second,donor]] as const) {
    assert.equal(item(peer, key).deleted, 1);
    assert.deepEqual(readFileSync(path(peer,key)), bytes);
    if (purge) {
      // Reproduce the missing physical rows left by older ZotPub releases.
      const result = await webWrite(new Request('http://nas/users/1/items/' + key, {method:'DELETE',
        headers:{'If-Unmodified-Since-Version':String(item(peer,key).version)}}), peer.db, peer.dir);
      assert.equal(result?.status, 204);
      assert.equal(webEntity(peer.db,'items',key), null);
      assert.equal(peer.db.prepare('SELECT 1 FROM attachments WHERE id=?').get(key), undefined);
    }
  }
  return {first,second};
}

for (const purge of [false, true]) {
  test('opposing PDF merges keep the online keys after ' + (purge ? 'explicit removal' : 'moving copies to Trash'), async t => {
    const {first,second} = await opposingMerges(t,purge);
    await synced(first);
    await synced(second);
    await second.restart();
    await synced(second);
    const active = [...first.cloud.items.values()].filter(r => !r.data.deleted);
    assert.deepEqual(active.map(r => r.key).sort(), [old,note,donor].sort());
    assert.equal(item(second, note).parentItem, donor);
    assert.equal(item(second, note).annotationText, highlight.annotationText);
    assert.equal(item(second, donor).parentItem, old);
    assert.deepEqual(readFileSync(path(second,donor)), bytes);
    if (!purge) {
      assert.equal(item(second,pdf).deleted, 1);
      assert.deepEqual(readFileSync(path(second,pdf)), bytes);
      assert.equal(first.cloud.items.get(pdf)!.data.deleted, 1);
    }
  });
}

for (const change of ['file', 'metadata', 'explicit trash', 'missing receipt']) {
  test('opposing merges hold an unverified trashed attachment after ' + change, async t => {
    const {first,second} = await opposingMerges(t);
    const edited = Buffer.from('independent NAS copy');
    if (change === 'file') writeFileSync(path(second,donor), edited);
    if (change === 'metadata') await second.write({key:donor, title:'Separate edition'});
    if (change === 'explicit trash') {
      await second.write({key:donor, deleted:0});
      await second.write({key:donor, deleted:1});
    }
    if (change === 'missing receipt') second.db.prepare('DELETE FROM nas_trashed_duplicates WHERE item=?').run(donor);
    await synced(first);
    for (const restart of [false,true]) {
      if (restart) await second.restart();
      const result = await second.run();
      assert.equal(result.phase, 'Review needed', result.detail);
      assert.equal(item(second,donor).deleted, 1);
      assert.equal(item(second,note).parentItem,pdf);
      assert.equal(item(second,pdf).parentItem,keep);
      assert.deepEqual(readFileSync(path(second,donor)), change === 'file' ? edited : bytes);
      assert.deepEqual(first.cloud.files.get(donor),bytes);
      if (change === 'metadata') assert.equal(item(second,donor).title,'Separate edition');
    }
  });
}

test('a metadata-only peer holds an offline highlight when the replacement PDF has different bytes', async t => {
  const { first, second } = await libraries(t, false);
  await second.write({ key:note, ...highlight });
  await mergeCaptures(first);
  await synced(first);
  const different = Buffer.from('another edition');
  first.cloud.save(pdf, { ...first.cloud.items.get(pdf)!.data, md5:md5(different) });
  first.cloud.files.set(pdf,different);
  const result = await second.run();
  assert.equal(result.phase, 'Review needed');
  assert.ok(!item(second, donor).deleted);
  assert.ok(!first.cloud.items.has(note));
  assert.equal(first.cloud.items.size, 4);
  first.cloud.save(pdf, { ...first.cloud.items.get(pdf)!.data, md5:md5(bytes) });
  first.cloud.files.set(pdf,bytes);
  await second.restart();
  await synced(second);
  assert.equal(item(second, note).parentItem, pdf);
});

test('embedded annotation keys follow the verified file and foreign keys retain their scope', async t => {
  const { first, second } = await libraries(t);
  const encode = (owner: number) => encodeURIComponent(JSON.stringify({ attachmentKey:donor, attachmentURI:uri(donor,owner) }));
  await second.write({ key:note, itemType:'note', note:`<p data-annotation="${encode(1)}"></p><p data-annotation="${encode(17)}"></p>` });
  await mergeCaptures(first);
  await synced(first);
  await synced(second);
  const result = [...first.cloud.items.get(note)!.data.note.matchAll(/data-annotation="([^"]+)"/g)]
    .map(m => JSON.parse(decodeURIComponent(m[1])));
  assert.deepEqual(result,[{attachmentKey:pdf, attachmentURI:uri(pdf)}, {attachmentKey:donor, attachmentURI:uri(donor,17)}]);
});

test('a NAS edit arriving after the merge snapshot keeps its PDF and offline highlight together', async t => {
  const { first, second } = await libraries(t);
  await second.write({ key:note, ...highlight });
  await second.write({ key:other, name:'Shelf' }, 'collections');
  await mergeCaptures(first);
  await synced(first);
  const changed = Buffer.from('%PDF-1.7 offline replacement');
  second.onResponse((url, init) => url.pathname.endsWith('/collections') && init.method === 'POST', () => {
    writeFileSync(path(second, donor), changed);
  });
  const result = await second.run();
  assert.ok(['Up to date','Waiting to sync'].includes(result.phase), result.detail);
  await second.restart();
  await synced(second);
  const edition = item(second, note).parentItem;
  assert.notEqual(edition,pdf);
  assert.equal(item(second, edition).parentItem, keep);
  assert.equal(first.cloud.items.get(note)!.data.parentItem, edition);
  assert.deepEqual(first.cloud.files.get(edition), changed);
  assert.deepEqual(first.cloud.files.get(pdf), bytes);
});

test('opposing source and attachment merges with incompatible files hold both live trees', async t => {
  const { first, second } = await libraries(t);
  await mergeItems(first.db, {items:[old,keep].map(key => ({
    key, version:webEntity(first.db,'items',key)!.version,
  }))}, first.dir);
  await mergeCaptures(second);
  const changed = Buffer.from('%PDF-1.7 independent NAS edition');
  writeFileSync(path(second, pdf), changed);
  await synced(first);
  for (const restart of [false,true]) {
    if (restart) await second.restart();
    const result = await second.run();
    assert.equal(result.phase,'Review needed');
    assert.ok(!item(second, keep).deleted);
    assert.ok(!first.cloud.items.get(old)!.data.deleted);
    assert.equal(item(second,pdf).parentItem, keep);
    assert.deepEqual(readFileSync(path(second,pdf)), changed);
    assert.deepEqual(first.cloud.files.get(donor), bytes);
  }
});

test('retiring a PDF checks its edited metadata against the final keeper edition', async t => {
  const f = fixture(t, true);
  for (const key of [old, keep]) f.cloud.save(key, capture);
  for (const [key,parentItem,title] of [[donor,old,'Old title'],[pdf,keep,'Shared title']]) {
    f.cloud.save(key,{...stored, parentItem, title});
    f.cloud.files.set(key,bytes);
  }
  await f.first();
  await f.write({key:donor, title:'Shared title'});
  await f.write({key:pdf, title:'New keeper title'});
  f.cloud.save(old,{...f.cloud.items.get(old)!.data,deleted:1});
  f.cloud.save(keep,{...f.cloud.items.get(keep)!.data,relations:{'dc:replaces':uri(old)}});
  f.cloud.save(donor,{...f.cloud.items.get(donor)!.data,deleted:1});
  f.cloud.save(pdf,{...f.cloud.items.get(pdf)!.data,relations:{'dc:replaces':uri(donor)}});
  await synced(f);
  const editions = [...f.cloud.items.values()].filter(row => row.data.itemType === 'attachment' && !row.data.deleted);
  assert.equal(editions.length, 2);
  assert.equal(item(f, pdf).title, 'New keeper title');
  const saved = editions.find(row => row.key !== pdf)!;
  assert.match(saved.data.title, /^Shared title/);
  assert.deepEqual(f.cloud.files.get(saved.key), bytes);
});

test('a partially accepted cloud merge finishes after the producer retries the retirement', async t => {
  const { first, second } = await libraries(t);
  await mergeCaptures(first);
  first.cloud.rejectOnce.add(old);
  assert.match((await first.run()).detail, /temporarily locked/i);
  assert.ok(!first.cloud.items.get(old)!.data.deleted);
  assert.ok(first.cloud.items.get(keep)!.data.relations['dc:replaces']);
  await synced(second);
  await second.write({key:note, itemType:'note', parentItem:old, note:'Offline'});
  await first.restart();
  await synced(first);
  await second.restart();
  await synced(second);
  assert.equal(item(second,note).parentItem,keep);
  assert.equal(first.cloud.items.get(note)!.data.parentItem,keep);
});

test('an acknowledged source redirect survives emptying NAS Trash', async t => {
  const f = fixture(t);
  f.cloud.save(old, capture);
  await f.first();
  f.cloud.save(keep, {...capture, relations:{'dc:replaces':uri(old)}});
  f.cloud.remove(old);
  await synced(f);
  const result = await webWrite(new Request('http://nas/users/1/items/'+old, {method:'DELETE',
    headers:{'If-Unmodified-Since-Version':String(webEntity(f.db,'items',old)!.version)}}), f.db, f.dir);
  assert.equal(result!.status,204);
  await synced(f);
  assert.ok(!webEntity(f.db,'items',old));
  await f.restart();
  await f.write({key:note,itemType:'note',note:'zotero://select/library/items/'+old,relations:{'dc:relation':uri(old,1)}});
  await synced(f);
  assert.equal(item(f,note).note,'zotero://select/library/items/'+keep);
  assert.deepEqual(f.cloud.items.get(note)!.data.relations['dc:relation'],[uri(keep)]);
});

test('a rejected citation-only redirect retries when the verified destination changes', async t => {
  const f = fixture(t);
  f.cloud.save(old,capture);
  await f.first();
  await f.write({key:note,itemType:'note',note:'zotero://select/library/items/'+old});
  f.cloud.save(keep,{...capture,relations:{'dc:replaces':uri(old)}});
  f.cloud.remove(old);
  f.cloud.rejectAlways.add(note);
  assert.equal((await f.run()).phase,'Review needed');
  f.cloud.rejectAlways.clear();
  f.cloud.save(keep,{...f.cloud.items.get(keep)!.data,deleted:1});
  f.cloud.save(other,{...capture,relations:{'dc:replaces':[uri(old),uri(keep)]}});
  await f.restart();
  await synced(f);
  assert.equal(f.cloud.items.get(note)!.data.note,'zotero://select/library/items/'+other);
});

test('metadata-only sync retries a held file after its NAS bytes return', async t => {
  const { first, second } = await libraries(t);
  await second.restart(false);
  const filename = path(second, donor);
  renameSync(filename, filename + '.away');
  await second.write({key:note,...highlight});
  await mergeCaptures(first);
  await synced(first);
  for (let i=0; i<3; i++) assert.equal((await second.run()).phase, 'Review needed');
  renameSync(filename + '.away', filename);
  await synced(second);
  const restored = item(second,note).parentItem;
  assert.equal(item(second,restored).parentItem,keep);
  assert.deepEqual(readFileSync(path(second,restored)),bytes);
});

test('standalone citations wait for the keeper to acknowledge the retired source edits', async t => {
  const f = fixture(t);
  for (const key of [old,keep]) f.cloud.save(key,capture);
  await f.first();
  for (const key of [old,keep]) await f.write({key,publisher:'New press'});
  await f.write({key:note,itemType:'note',note:'zotero://select/library/items/'+old});
  f.cloud.save(keep,{...capture,relations:{'dc:replaces':uri(old)}});
  f.cloud.save(old,{...capture,deleted:1});
  f.cloud.rejectAlways.add(keep);
  assert.equal((await f.run()).phase,'Review needed');
  assert.ok(!f.cloud.items.has(note));
  assert.ok(!item(f,old).deleted);
});

test('merging two pairs with reciprocal citations cannot deadlock their keeper writes', async t => {
  const f = fixture(t);
  for (const key of [old,donor]) f.cloud.save(key,capture);
  for (const [key,link] of [[keep,donor],[pdf,old]]) {
    f.cloud.save(key,{...capture,relations:{'dc:relation':uri(link)}});
  }
  await f.first();
  for (const key of [old,keep,donor,pdf]) await f.write({key,publisher:'Shared edits'});
  for (const [a,b] of [[old,keep],[donor,pdf]]) {
    f.cloud.save(a,{...f.cloud.items.get(a)!.data,deleted:1});
    f.cloud.save(b,{...f.cloud.items.get(b)!.data,relations:{...f.cloud.items.get(b)!.data.relations,'dc:replaces':uri(a)}});
  }
  await synced(f);
  for (const [key,link] of [[keep,pdf],[pdf,keep]]) {
    assert.ok(!item(f,key).deleted);
    assert.equal(f.cloud.items.get(key)!.data.publisher,'Shared edits');
    assert.deepEqual(f.cloud.items.get(key)!.data.relations['dc:relation'], [uri(link)]);
  }
});

test('an HTML highlight waits for full keeper storage verification before a copy is reserved', async t => {
  const f = fixture(t,true);
  for (const key of [old,keep]) f.cloud.save(key,capture);
  const html = Buffer.from('<html><body>Selected text</body></html>');
  for (const [key,parentItem] of [[donor,old],[pdf,keep]]) {
    f.cloud.save(key,{...stored,filename:'page.html',contentType:'text/html',parentItem,md5:md5(html)});
    f.cloud.files.set(key,html);
  }
  await f.first();
  await f.write({key:note,...highlight});
  f.cloud.save(old,{...f.cloud.items.get(old)!.data,deleted:1});
  f.cloud.save(keep,{...f.cloud.items.get(keep)!.data,relations:{'dc:replaces':uri(old)}});
  f.cloud.save(donor,{...f.cloud.items.get(donor)!.data,deleted:1});
  f.cloud.save(pdf,{...f.cloud.items.get(pdf)!.data,relations:{'dc:replaces':uri(donor)}});
  await synced(f);
  await f.restart();
  await synced(f);
  assert.equal(f.cloud.items.get(note)!.data.parentItem,pdf);
  assert.equal(item(f,note).parentItem,pdf);
  assert.equal(f.cloud.items.size,5);
  assert.deepEqual(readFileSync(path(f,pdf)),html);
});

test('overlapping merges keep their live sources until their histories agree', async t => {
  const f = fixture(t);
  for (const key of [old,keep,other]) f.cloud.save(key,capture);
  f.cloud.save(note,{itemType:'note',parentItem:old,note:'Attached note'});
  await f.first();
  await mergeItems(f.db, {items:[other,keep].map(key => ({key,version:webEntity(f.db,'items',key)!.version}))}, f.dir);
  f.cloud.save(keep,{...capture,relations:{'dc:replaces':uri(old)}});
  f.cloud.save(old,{...capture,deleted:1});
  f.cloud.save(note,{...f.cloud.items.get(note)!.data,parentItem:keep});
  assert.equal((await f.run()).phase,'Review needed');
  assert.ok(!f.cloud.items.get(keep)!.data.deleted);
  assert.ok(!item(f,other).deleted);
  assert.equal(f.cloud.items.size,4);
  f.cloud.save(keep,{...f.cloud.items.get(keep)!.data,deleted:1});
  f.cloud.save(other,{...capture,relations:{'dc:replaces':[uri(keep),uri(old)]}});
  f.cloud.save(note,{...f.cloud.items.get(note)!.data,parentItem:other});
  await f.restart();
  await synced(f);
  assert.equal(f.cloud.items.size,4);
  assert.equal(item(f,note).parentItem,other);
  assert.deepEqual(new Set(f.cloud.items.get(other)!.data.relations['dc:replaces']),new Set([uri(keep),uri(old)]));
});

for (const where of ['Web Library', 'online']) {
  test('a deferred Desktop collection membership follows the ' + where + ' merge survivor', async t => {
    const desktop = fixture(t), nas = fixture(t, true);
    const shelf = 'SSSS2222';
    await desktop.write({key:shelf, name:'Field notes'}, 'collections');
    await desktop.write({key:old, ...capture, collections:[shelf]});
    await desktop.write({key:pdf, ...stored, parentItem:old});
    writeFileSync(join(desktop.dir, 'files/paper.pdf'), bytes);
    desktop.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(pdf, old, 'paper.pdf', 'application/pdf', 'files/paper.pdf');
    await desktop.write({key:note, ...highlight, parentItem:pdf, annotationSortIndex:'00000|000001|00000',
      annotationPosition:'{"pageIndex":0,"rects":[[1,1,2,2]]}', annotationColor:'#ffd400', annotationPageLabel:'1'});
    const copy = join(desktop.dir, 'Desktop');
    python('export_zotero.py', ['--data', desktop.dir, '--output', copy]);

    await nas.write({key:shelf, name:'Another shelf'}, 'collections');
    await browserImport(nas, copy, false, false);
    assert.deepEqual(item(nas, old).collections, []);
    assert.equal((await nas.first()).phase, 'Up to date');
    if (where === 'Web Library') {
      await nas.write({key:keep, ...capture});
      await mergeItems(nas.db, {items:[keep,old].map(key => ({
        key, version:webEntity(nas.db,'items',key)!.version,
      }))}, nas.dir);
    } else {
      nas.cloud.save(keep, {...capture, relations:{'dc:replaces':uri(old)}});
      nas.cloud.save(pdf, {...nas.cloud.items.get(pdf)!.data, parentItem:keep});
      nas.cloud.remove(old);
    }
    await synced(nas);
    assert.equal(item(nas, pdf).parentItem, keep);
    const purge = await webWrite(new Request('http://test/users/1/items/' + old, {
      method:'DELETE', headers:{'If-Unmodified-Since-Version':String(webEntity(nas.db,'items',old)!.version)},
    }), nas.db, nas.dir);
    assert.equal(purge?.status, 204);
    await nas.write({key:shelf, name:'Field notes'}, 'collections');
    await browserImport(nas, copy, false, false);
    assert.deepEqual(item(nas, keep).collections, [shelf]);
    await synced(nas);
    assert.deepEqual(nas.cloud.items.get(keep)!.data.collections, [shelf]);
    assert.equal(item(nas, note).parentItem, pdf);
    assert.deepEqual(readFileSync(path(nas,pdf)), bytes);
    assert.deepEqual(nas.cloud.files.get(pdf), bytes);
    await nas.write({key:keep, collections:[]});
    await browserImport(nas, copy, false, false);
    assert.deepEqual(item(nas, keep).collections, []);
  });
}

test('a Desktop replay waits for an authorized Web Library upload and keeps the registered edition', async t => {
  const desktop = fixture(t), nas = fixture(t,true);
  await desktop.write({key:keep, ...capture});
  await desktop.write({key:pdf, ...stored, parentItem:keep});
  writeFileSync(join(desktop.dir,'files/paper.pdf'), bytes);
  desktop.db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?)').run(pdf, keep, 'paper.pdf','application/pdf','files/paper.pdf');
  const copy = join(desktop.dir,'Desktop');
  python('export_zotero.py',['--data',desktop.dir,'--output',copy]);
  await browserImport(nas,copy,false,false);
  const naming = await createPdfNaming(nas.db,nas.dir);
  const replacement = Buffer.from('%PDF-1.7 Browser changes\n%%EOF');
  const post = (fields: Record<string,string>) => webUpload(new Request('http://nas/users/1/items/'+pdf+'/file', {
    method:'POST', headers:{'If-Match':md5(bytes)}, body:new URLSearchParams(fields),
  }),nas.db,nas.dir,naming.flush);
  const grant = await (await post({filename:'paper.pdf',mtime:'5000',filesize:String(replacement.length),md5:md5(replacement)}))!.json();
  const body = Object.assign(Readable.from([replacement]),{headers:{}}) as unknown as IncomingMessage;
  assert.equal((await webUploadContent(body,nas.db,nas.dir,pdf,grant.uploadKey)).status,201);
  await assert.rejects(browserImport(nas,copy,false,false));
  assert.equal(JSON.parse(readFileSync(join(nas.dir,'report.json'),'utf8')).code,'interrupted');
  assert.deepEqual(readFileSync(path(nas,pdf)),bytes);
  assert.equal((await post({upload:grant.uploadKey}))!.status,204);
  await browserImport(nas,copy,false,false);
  assert.equal(JSON.parse(readFileSync(join(nas.dir,'report.json'),'utf8')).preserved.files,1);
  assert.deepEqual(readFileSync(path(nas,pdf)),replacement);
  assert.equal((await nas.first()).phase,'Up to date');
  assert.deepEqual(nas.cloud.files.get(pdf),replacement);
});

async function linkedPeers(t: TestContext) {
  const first = fixture(t), second = fixture(t, false, 86400000, first.cloud);
  const link = { itemType:'attachment', linkMode:'linked_url', title:'PubMed entry', url:'https://example.org/entry' };
  for (const [parentItem, key, year] of [[keep,pdf,'2020'],[old,donor,'2021']]) {
    first.cloud.save(parentItem,{...capture, dateAdded:year+'-01-01T00:00:00Z'});
    first.cloud.save(key,{...link,parentItem});
  }
  await first.first();
  second.svc.enable(true);
  await second.svc.settle();
  await synced(second);
  return { first, second, link };
}

test('a peer redirects an offline note to the surviving linked URL', async t => {
  const { first, second, link } = await linkedPeers(t);
  const select = 'zotero://select/library/items/';
  await second.write({key:note, itemType:'note', parentItem:keep, note:select+donor});
  await mergeCaptures(first);
  assert.equal(item(first,donor).deleted, 1);
  assert.equal(item(first,donor).url, link.url);
  await synced(first);
  await synced(second);
  await second.restart();
  await synced(second);
  assert.equal(item(second,note).note,select+pdf);
  assert.equal(first.cloud.items.get(note)!.data.note,select+pdf);
  assert.equal(item(second,donor).deleted,1);
});

test('reciprocal URL merges retain the online link and redirect the offline note after restart', async t => {
  const {first, second, link} = await linkedPeers(t);
  const select = 'zotero://select/library/items/';
  await second.write({key:note, itemType:'note', parentItem:old, note:select+donor});
  await mergeCaptures(first);
  await mergeItems(second.db, {items:[old,keep].map(key => ({
    key, version:webEntity(second.db,'items',key)!.version,
  }))}, second.dir);
  assert.equal(item(second,pdf).deleted,1);
  await synced(first);
  await synced(second);
  await second.restart();
  await synced(second);
  assert.ok(!item(second,pdf).deleted);
  assert.equal(item(second,pdf).url, link.url);
  assert.equal(item(second,donor).deleted,1);
  assert.equal(item(second,donor).url, link.url);
  assert.equal(item(second,note).parentItem,keep);
  assert.equal(item(second,note).note,select+pdf);
  assert.equal(first.cloud.items.get(note)!.data.note,select+pdf);
  assert.equal(first.cloud.storageCalls,0);
});
