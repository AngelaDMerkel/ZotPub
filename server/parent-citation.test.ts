import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openLibrary } from './library.ts';
import type { LibraryRuntime } from './library-runtime.ts';
import { createParentCitation, previewParentCitation } from './parent-citation.ts';
import { currentIndex } from './web-read.ts';
import { webWrite } from './web-write.ts';

test('combine selected attachments once, preserving filing and children and rejecting stale reviews', async t => {
  const dataDir = mkdtempSync(join(tmpdir(),'zotpub-parent-'));
  const db = openLibrary(dataDir);
  t.after(()=>{ db.close(); rmSync(dataDir,{recursive:true,force:true}); });
  const library = {db,dataDir} as LibraryRuntime;
  async function write(kind: string, records: unknown[]) {
    const response = await webWrite(new Request('http://library/users/1/' + kind, {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(records),
    }),db,dataDir);
    assert.deepEqual((await response!.json()).failed,{});
  }
  await write('collections',[{key:'SHELF001',name:'Reports'},{key:'SHELF002',name:'Europe'}]);
  const first = 'ATTACH01', second = 'ATTACH02';
  const reports = [
    {itemType:'report',title:'Network access guidelines',date:'2017',creators:[{creatorType:'author',name:'Standards Council'}]},
    {itemType:'report',title:'Network access guidelines revised',reportNumber:'R-107'},
  ];
  t.mock.method(globalThis,'fetch',async (url: URL, init: RequestInit) => {
    assert.equal(url.pathname,'/web');
    return Response.json([reports[init.body === 'https://publisher.example/first' ? 0 : 1]]);
  });
  await write('items',[
    {key:first,itemType:'attachment',linkMode:'linked_url',title:'First file',note:'Notes on the first file',url:'https://publisher.example/first',collections:['SHELF001']},
    {key:second,itemType:'attachment',linkMode:'linked_url',title:'Second file',url:'https://publisher.example/second',collections:['SHELF002']},
  ]);
  const preview=()=>previewParentCitation(library,[first,second],new AbortController().signal);
  const stale=await preview();
  await write('items',[{key:second,version:currentIndex(db).items.get(second)!.version,title:'Renamed'}]);
  assert.throws(()=>createParentCitation(library,{token:stale.token,itemType:'report',choices:{}}),/changed/);
  assert.equal(currentIndex(db).items.size,2);
  const review=await preview();
  const input={token:review.token,itemType:'report',choices:{title:1}};
  db.exec(`CREATE TEMP TRIGGER parent_write_failure BEFORE UPDATE OF data ON items
    WHEN NEW.id='ATTACH02' AND NEW.data->>'$.parentItem' IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'simulated interruption'); END`);
  assert.throws(()=>createParentCitation(library,input),/simulated interruption/);
  assert.equal(currentIndex(db).items.size,2);
  assert.equal(currentIndex(db).items.get(first)!.data.parentItem,undefined);
  db.exec('DROP TRIGGER parent_write_failure');
  const created=createParentCitation(library,input);
  assert.deepEqual(createParentCitation(library,input),created);
  const {items,children}=currentIndex(db), parent=items.get(created.key)!.data;
  assert.equal(parent.title,reports[1].title);
  assert.equal(parent.reportNumber,'R-107');
  assert.equal(parent.date,'2017');
  assert.deepEqual(parent.creators,reports[0].creators);
  assert.deepEqual(new Set(parent.collections),new Set(['SHELF001','SHELF002']));
  assert.deepEqual(new Set(children.get(created.key)),new Set([first,second]));
  for(const key of [first,second]) assert.deepEqual(items.get(key)!.data.collections,[]);
  assert.equal(items.get(first)!.data.note,'Notes on the first file');
  await assert.rejects(preview(),/standalone/);
});
