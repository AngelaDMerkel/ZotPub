import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { openLibrary } from './library.ts';
import { metadataQueue } from './metadata-queue.ts';
import { metadataEvidence } from './metadata-evidence.ts';
import { needsParser } from './test-support/citation-pdf.ts';
import { fixture } from './test-support/zotero.ts';
import { webVersion } from './web-versions.ts';
import { currentIndex } from './catalog.ts';
import { applyPDFCitation, readCitationDocument, translationOutcome } from './pdf-citation.ts';
import { createParentCitation } from './parent-citation.ts';
import type { LibraryRuntime } from './library-runtime.ts';

const title = 'Research on the coast of Maine', key = 'PAPER222';
const article = {itemType:'journalArticle',title,DOI:'10.5555/shore'};
const period = 600000;
const snapshot = (volume:string) => '<head><meta name="citation_title" content="' + title +
  '"><meta name="citation_volume" content="' + volume + '"></head>';

const day = 86400000;
test('identifier outcomes distinguish no match and ambiguity from temporary failures',async t=>{
  const cases = [
    [Response.json([article]),'match'],
    [Response.json([]),'no-match'],
    [Response.json([article,article]),'ambiguous'],
    [new Response('No identifiers found',{status:501}),'no-match'],
    [new Response('No items returned for identifier',{status:501}),'transient'],
    [new Response('Try later',{status:503}),'transient'],
  ] as const;
  let i=0;
  t.mock.method(globalThis,'fetch',async()=>cases[i++][0]);
  for (const [,kind] of cases) {
    const result = await translationOutcome(article.DOI,'search',new AbortController().signal);
    assert.equal(result.kind,kind);
  }
});

test('503 retains a verified review without extending its expiry, then an empty response withdraws it',async t=>{
  const {db,dir,write}=fixture(t);
  await write({...article,key});
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  let calls=0, mode='match', events=0;
  t.mock.method(globalThis,'fetch',async()=>{
    calls++;
    return mode==='outage' ? new Response('offline',{status:503}) :
      Response.json(mode==='match' ? [{...article,date:'2024'}] : []);
  });
  const queue=metadataQueue(db,dir,()=>events++,{interval:period});
  t.after(()=>queue.close());
  const version=webVersion(db);
  await queue.run();
  const first=queue.openFields(key);
  const expiry=()=>db.prepare('SELECT expires FROM nas_metadata_reviews WHERE item=?').get(key)!.expires;
  const until=expiry();
  mode='outage';
  t.mock.timers.setTime(Date.now()+day);
  await queue.run();
  assert.deepEqual(queue.status(),{total:1,pending:0,ready:1,running:false,retrying:1,nextRetry:Date.now()+60000});
  assert.equal(expiry(),until);
  assert.deepEqual(queue.openFields(key).fields,{date:'2024'});
  await queue.run();
  assert.equal(calls,2);
  t.mock.timers.setTime(Date.now()+60000);
  await queue.run();
  assert.equal(queue.status().nextRetry,Date.now()+120000);
  mode='empty';
  t.mock.timers.setTime(Date.now()+120000);
  await queue.run();
  assert.equal(queue.ready().size,0);
  assert.equal(queue.status().retrying,0);
  assert.equal(events,2);
  assert.throws(()=>applyPDFCitation({db,dataDir:dir} as LibraryRuntime,key,first.token,['date'],{},true),{status:409});
  assert.equal(webVersion(db),version);
});

test('an outage never revives an expired or edited proposal, including open tokens',async t=>{
  const {db,dir,write}=fixture(t);
  await write({...article,key});
  const other='OTHER222';
  await write({...article,key:other});
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  let available=true;
  t.mock.method(globalThis,'fetch',async()=>available ?
    Response.json([{...article,date:'2024'}]) : new Response('offline',{status:503}));
  const queue=metadataQueue(db,dir,()=>{},{interval:period});
  t.after(()=>queue.close());
  await queue.run();
  const review=queue.openFields(key);
  available=false;
  t.mock.timers.setTime(Date.now()+day);
  await write({key:other,date:'2020'});
  await queue.run();
  assert.deepEqual([...queue.ready()],[key]);
  t.mock.timers.setTime(Date.now()+day);
  assert.equal(queue.ready().size,0);
  assert.throws(()=>queue.openFields(key),{status:409});
  assert.throws(()=>applyPDFCitation({db,dataDir:dir} as LibraryRuntime,key,review.token,['date'],{},true),{status:409});
  await queue.run();
  assert.equal(queue.ready().size,0);
  assert.equal(queue.status().retrying,2);
});

test('old review records retain their original verification window after upgrade',async t=>{
  const {db,dir,write}=fixture(t);
  await write({...article,key});
  const first=metadataQueue(db,dir,()=>{},{interval:period,translate:async()=>({...article,date:'2024'})});
  await first.run();
  await first.close();
  const before = db.prepare('SELECT expires FROM nas_metadata_reviews').get()!.expires;
  db.exec('ALTER TABLE nas_metadata_reviews DROP COLUMN expires; ALTER TABLE nas_metadata_reviews DROP COLUMN failures');
  const second=metadataQueue(db,dir,()=>{},{interval:period});
  t.after(()=>second.close());
  assert.deepEqual([...second.ready()],[key]);
  assert.equal(db.prepare('SELECT expires FROM nas_metadata_reviews').get()!.expires,before);
});

test('ready and empty results survive restart without another lookup or a library version bump', async t=>{
  const dir = mkdtempSync(join(tmpdir(),'ready-reviews-'));
  let db = openLibrary(dir);
  let calls=0, events=0;
  const start = () => metadataQueue(db,dir,()=>{events++;},{
    interval:period,translate:async id=>{
      calls++;
      return id===article.DOI ? {...article,date:'2023'} : undefined;
    },
  });
  webVersion(db);
  const insert=db.prepare("INSERT INTO items(id,data,updated) VALUES(?,?,'2025-01-01')");
  insert.run(key,JSON.stringify(article));
  insert.run('BLANK222',JSON.stringify({...article,DOI:'10.5555/missing'}));
  const version=webVersion(db);
  let reviews=start();
  t.after(async()=>{await reviews.close();db.close();rmSync(dir,{recursive:true,force:true});});
  await Promise.all([reviews.run(),reviews.run()]);
  assert.deepEqual([...reviews.ready()],[key]);
  const first = reviews.openFields(key);
  assert.equal(first.fields.date,'2023');
  assert.equal(webVersion(db),version);
  assert.equal(calls,2);
  assert.equal(events,1);
  await reviews.close();
  db.close();
  db=openLibrary(dir);
  webVersion(db);
  reviews=start();
  assert.deepEqual([...reviews.ready()],[key]);
  await reviews.run();
  assert.notEqual(first.token,reviews.openFields(key).token);
  assert.equal(calls,2);
  db.exec("UPDATE items SET data=json_remove(data,'$.DOI') WHERE id='PAPER222'");
  assert.equal(reviews.ready().size,0);
  assert.throws(()=>reviews.openFields(key),{status:409});
  await reviews.run();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nas_metadata_reviews').get()!.n,1);
  assert.equal(events,2);
});

test('a pane opened after expiry learns when an identical suggestion becomes ready again',async t=>{
  const {db,dir,write}=fixture(t);
  await write({...article,key});
  const version = webVersion(db);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  let events = 0;
  const start = ()=>metadataQueue(db,dir,()=>events++,{
    interval:period,translate:async()=>({...article,date:'2024'}),
  });
  const first = start();
  await first.run();
  await first.close();
  assert.equal(events,1);
  t.mock.timers.setTime(Date.now()+2*day);
  const reopened = start();
  t.after(()=>reopened.close());
  assert.equal(reopened.ready().size,0);
  await reopened.run();
  assert.deepEqual([...reopened.ready()],[key]);
  assert.equal(events,2);
  t.mock.timers.setTime(Date.now()+day);
  await reopened.run();
  assert.equal(events,2,'an uninterrupted refresh of the same result is silent');
  assert.equal(webVersion(db),version);
  assert.ok(!currentIndex(db).items.get(key)!.data.date);
});

test('an edit or access loss during lookup cannot publish or open stale metadata',async t=>{
  const {db,dir,write}=fixture(t);
  await write({...article,key});
  let change=true, allowed=true, authorize=false;
  const reviews=metadataQueue(db,dir,()=>{},{
    interval:period, canReview:()=>allowed, authorize:async()=>authorize,
    translate:async()=>{
      if (change) { change=false; await write({key,date:'2016'}); }
      return {...article,date:'2023'};
    },
  });
  t.after(()=>reviews.close());
  await reviews.run();
  assert.equal(reviews.ready().size,0);
  await reviews.run();
  assert.equal(reviews.ready().size,0);
  authorize=true;
  await reviews.run();
  assert.deepEqual([...reviews.ready()],[key]);
  allowed=false;
  assert.equal(reviews.ready().size,0);
  assert.throws(()=>reviews.openFields(key),{status:403});
  assert.equal(currentIndex(db).items.get(key)!.data.date,'2016');
});

test('only actionable sources can be opened and a changed child invalidates its parent proposal',needsParser,async t=>{
  const {db,dir,write}=fixture(t);
  await write({key,itemType:'journalArticle',title});
  for(const [id,volume] of [['SOURCE22',''],['SOURCE23','3'],['SOURCE24','4']]) {
    await write({key:id,parentItem:key,itemType:'attachment',linkMode:'imported_file',filename:id+'.html',contentType:'text/html'});
    writeFileSync(join(dir,'files',id),snapshot(volume));
    db.prepare("INSERT INTO attachments VALUES(?,?,?,'text/html',?)").run(id,key,id+'.html','files/'+id);
  }
  const reviews=metadataQueue(db,dir,()=>{},{interval:period,translate:async()=>undefined});
  t.after(()=>reviews.close());
  await reviews.run();
  const proposal=reviews.openFields(key);
  assert.deepEqual(proposal.sources.map(s=>s.key).sort(),['SOURCE23','SOURCE24']);
  assert.equal(reviews.openFields(key,'SOURCE24').fields.volume,'4');
  assert.throws(()=>reviews.openFields(key,'SOURCE22'),{status:409});
  writeFileSync(join(dir,'files','SOURCE24'),snapshot('19'));
  assert.equal(reviews.ready().size,0);
  assert.throws(()=>reviews.openFields(key),{status:409});
  await reviews.run();
  assert.equal(reviews.openFields(key,'SOURCE24').fields.volume,'19');
  await write({key:'SOURCE24',parentItem:false});
  assert.equal(reviews.ready().size,0);
});

test('collection edits skip file checks and an external attachment move refreshes both owners',needsParser,async t=>{
  const {db,dir,write}=fixture(t);
  const next = 'OTHER222', untouched = 'THIRD222';
  for (const id of [key,next,untouched]) await write({key:id,itemType:'journalArticle',title});
  for (const [owner,id] of [[key,'MOVE2222'],[untouched,'KEEP2222']]) {
    writeFileSync(join(dir,'files',id),snapshot('12'));
    db.prepare("INSERT INTO attachments VALUES(?,?,?,'text/html',?)").run(id,owner,id+'.html','files/'+id);
  }
  db.exec("INSERT INTO collections VALUES('LIST2222','Original',null)");
  const queue = metadataQueue(db,dir,()=>{},{interval:period,translate:async()=>undefined});
  t.after(()=>queue.close());
  await queue.run();
  assert.deepEqual([...queue.ready()].sort(),[key,untouched]);
  const paths = t.mock.method(fs,'realpathSync');
  syncBuiltinESMExports();
  t.after(()=>{ paths.mock.restore(); syncBuiltinESMExports(); });
  const checked = ()=>new Set(paths.mock.calls.map(call=>String(call.arguments[0]).split('/').pop())
    .filter(name=>name?.endsWith('2222')));
  db.exec("UPDATE collections SET name='Renamed'");
  await queue.run();
  assert.equal(checked().size,0);
  const peer = openLibrary(dir);
  try {
    peer.prepare("INSERT INTO web_file_data VALUES('MOVE2222',?)").run(JSON.stringify({parentItem:next}));
    await queue.run();
    assert.deepEqual([...checked()],['MOVE2222']);
    assert.deepEqual([...queue.ready()].sort(),[next,untouched]);
    assert.equal(queue.status().total,2);
    assert.equal(db.prepare('SELECT 1 FROM nas_metadata_reviews WHERE item=?').get(key),undefined);
    peer.exec("DELETE FROM attachments WHERE id='MOVE2222'");
    await queue.run();
    assert.deepEqual([...queue.ready()],[untouched]);
    assert.equal(queue.status().total,1);
    assert.equal(db.prepare('SELECT 1 FROM nas_metadata_reviews WHERE item=?').get(next),undefined);
  } finally { peer.close(); }
});

test('pending work survives unrelated edits and a cancelled upload wakes its parent without a clock tick',needsParser,async t=>{
  const {db,dir,write}=fixture(t);
  const calls:string[]=[];
  for (let i=0;i<10;i++) await write({key:'PAPER22'+i,...article,DOI:article.DOI+i});
  const parent = 'SOURCE22', child = 'FILE2222';
  await write({key:parent,itemType:'journalArticle',title});
  writeFileSync(join(dir,'files',child),snapshot('8'));
  db.prepare("INSERT INTO attachments VALUES(?,?,?,'text/html',?)").run(child,parent,child+'.html','files/'+child);
  db.exec("CREATE TABLE web_uploads(item TEXT,phase TEXT,expires INTEGER)");
  db.prepare("INSERT INTO web_uploads VALUES(?,'ready',unixepoch()+600)").run(child);
  const queue=metadataQueue(db,dir,()=>{},{interval:period,translate:async id=>{calls.push(id!); return undefined;}});
  t.after(()=>queue.close());
  await queue.run();
  assert.ok(queue.status().pending>0);
  db.exec("INSERT INTO collections VALUES('LIST2222','Set',null)");
  await queue.run();
  assert.equal(queue.status().pending,0);
  assert.equal(queue.ready().size,0);
  const version = webVersion(db);
  db.exec('DELETE FROM web_uploads');
  await queue.run();
  assert.equal(webVersion(db),version);
  assert.equal(queue.openFields(parent).fields.volume,'8');
  assert.equal(calls.length,10);
  assert.equal(new Set(calls).size,10);
});

test('only definitive empty local reads survive days and restarts until an input or parser change',needsParser,async t=>{
  const {db,dir,write}=fixture(t);
  await write({key,itemType:'journalArticle',title});
  const file = 'FIRST222', path = join(dir,'files',file);
  writeFileSync(path,snapshot(''));
  db.prepare("INSERT INTO attachments VALUES(?,?,?,'text/html',?)").run(file,key,file+'.html','files/'+file);
  const blank = 'EMPTY222';
  await write({...article,key:blank});
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  let parses=0, searches=0;
  const start = ()=>metadataQueue(db,dir,()=>{},{interval:period,evidence:metadataEvidence({db,dataDir:dir},{
    read:async (...args)=>{ parses++; return readCitationDocument(...args); },
    lookup:async ()=>{ searches++; return {kind:'no-match'}; },
  })});
  let queue = start();
  t.after(()=>queue.close());
  await queue.run();
  assert.equal(queue.ready().size,0);
  await queue.close();
  queue = start();
  for (let i=0; i<3; i++) {
    t.mock.timers.setTime(Date.now()+day);
    await queue.run();
  }
  assert.deepEqual({parses,searches},{parses:1,searches:4});
  const row = db.prepare('SELECT signature FROM nas_metadata_reviews WHERE item=?').get(key)!;
  assert.match(String(row.signature),/^[a-f0-9]{64}\/[a-f0-9]{64}$/);
  db.prepare("UPDATE nas_metadata_reviews SET signature=substr(signature,1,65)||'earlier-parser' WHERE item=?").run(key);
  t.mock.timers.setTime(Date.now()+day);
  await queue.run();
  assert.equal(parses,2);
  await write({key,date:'2020'});
  await queue.run();
  assert.equal(parses,3);
  writeFileSync(path,snapshot('19'));
  t.mock.timers.setTime(Date.now()+5*60000);
  await queue.run();
  assert.equal(parses,4);
  assert.equal(queue.openFields(key).fields.volume,'19');
});

test('an unreadable PDF still gets another attempt without a file or record change',needsParser,async t=>{
  const {db,dir,write}=fixture(t);
  await write({key,itemType:'journalArticle',title});
  writeFileSync(join(dir,'files','broken.pdf'),'invalid PDF');
  db.prepare("INSERT INTO attachments VALUES('BROKEN22',?,'broken.pdf','application/pdf','files/broken.pdf')").run(key);
  let reads=0;
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const evidence=metadataEvidence({db,dataDir:dir},{read:async (...args)=>{
    reads++;
    return readCitationDocument(...args);
  }});
  const queue = metadataQueue(db,dir,()=>{},{interval:period,evidence});
  t.after(()=>queue.close());
  await queue.run();
  t.mock.timers.setTime(Date.now()+day);
  await queue.run();
  assert.equal(reads,2);
  assert.equal(queue.ready().size,0);
});

test('the reference and its snapshots share a failed DOI request only until the next pass',needsParser,async t=>{
  const {db,dir,write}=fixture(t);
  await write({key,...article});
  const files = ['FIRST222','OTHER222','THIRD222'];
  for (const id of files) {
    writeFileSync(join(dir,'files',id),snapshot('2'));
    db.prepare("INSERT INTO attachments VALUES(?,?,?,'text/html',?)").run(id,key,id+'.html','files/'+id);
  }
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const calls:string[] = [];
  let offline = true;
  t.mock.method(globalThis,'fetch',async (_url:URL,init:RequestInit)=>{
    calls.push(String(init.body));
    return offline ? new Response('offline',{status:503}) : Response.json([{...article,date:'2024'}]);
  });
  const queue=metadataQueue(db,dir,()=>{},{interval:period});
  t.after(()=>queue.close());
  await queue.run();
  assert.deepEqual(calls,[article.DOI]);
  assert.equal(queue.ready().size,0);
  assert.equal(queue.status().retrying,1);
  offline = false;
  t.mock.timers.setTime(Date.now()+60000);
  await queue.run();
  assert.deepEqual(calls,[article.DOI,article.DOI]);
  assert.equal(queue.status().retrying,0);
  assert.deepEqual(queue.openFields(key).sources.map(source=>source.key).sort(),[key,...files].sort());
});

test('a temporary failure on one source does not hide a current sibling or retain a withdrawn one',needsParser,async t=>{
  const {db,dir,write}=fixture(t);
  await write({key,itemType:'journalArticle',title});
  for (const id of ['FIRST222','OTHER222']) {
    const url = 'https://doi.org/10.5555/'+id;
    await write({key:id,parentItem:key,itemType:'attachment',linkMode:'imported_url',url,filename:id+'.html',contentType:'text/html'});
    writeFileSync(join(dir,'files',id),snapshot(''));
    db.prepare("INSERT INTO attachments VALUES(?,?,?,'text/html',?)").run(id,key,id+'.html','files/'+id);
  }
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  let pass=1;
  t.mock.method(globalThis,'fetch',async (_url:URL,init:RequestInit)=>{
    const DOI = String(init.body), first = DOI.endsWith('first222');
    if (first && pass!==2) return new Response('offline',{status:503});
    return Response.json(!first && pass===3 ? [] : [{...article, DOI, volume:'3'}]);
  });
  const queue=metadataQueue(db,dir,()=>{},{interval:period});
  t.after(()=>queue.close());
  const keys=()=>queue.openFields(key).sources.map(row=>row.key).sort();
  await queue.run();
  assert.deepEqual(keys(),['OTHER222']);
  pass++;
  t.mock.timers.setTime(Date.now()+60000);
  await queue.run();
  assert.deepEqual(keys(),['FIRST222','OTHER222']);
  pass++;
  t.mock.timers.setTime(Date.now()+day);
  await queue.run();
  assert.deepEqual(keys(),['FIRST222']);
  assert.equal(queue.status().retrying,1);
});

test('an expired source cannot hide a refreshed sibling or authorize an old selection',needsParser,async t=>{
  const {db,dir,write}=fixture(t);
  await write({key,itemType:'journalArticle',title});
  const old = 'FIRST222', fresh = 'OTHER222';
  for (const id of [old,fresh]) {
    await write({key:id,parentItem:key,itemType:'attachment',linkMode:'imported_url',
      url:'https://doi.org/10.5555/'+id,filename:id+'.html',contentType:'text/html'});
    writeFileSync(join(dir,'files',id),snapshot(''));
    db.prepare("INSERT INTO attachments VALUES(?,?,?,'text/html',?)").run(id,key,id+'.html','files/'+id);
  }
  const start = Date.now(), version = webVersion(db);
  t.mock.timers.enable({apis:['Date'],now:start});
  const offline = new Set<string>();
  const open = ()=>metadataQueue(db,dir,()=>{},{interval:period,evidence:metadataEvidence({db,dataDir:dir},{
    lookup:async DOI=>{
      const id = DOI.split('/')[1].toUpperCase();
      return offline.has(id) ? {kind:'transient'} :
        {kind:'match',record:{...article,DOI,volume:id===old ? '3' : '4'}};
    },
  })});
  let queue = open();
  t.after(()=>queue.close());
  const sources = ()=>queue.openFields(key).sources.map(row=>row.key).sort();
  await queue.run();
  assert.deepEqual(sources(),[old,fresh]);
  offline.add(old);
  t.mock.timers.setTime(start+2*day-15000);
  await queue.run();
  assert.deepEqual(sources(),[old,fresh]);
  await queue.close();
  queue = open();
  const selected = queue.openFields(key,old);
  const healthy = queue.openFields(key,fresh);
  assert.ok(queue.status().nextRetry! > start+2*day);
  t.mock.timers.setTime(start+2*day);
  await queue.run();
  assert.deepEqual([...queue.ready()],[key]);
  assert.deepEqual(sources(),[fresh]);
  assert.equal(queue.openFields(key).fields.volume,'4');
  assert.throws(()=>queue.openFields(key,old),{status:409});
  const approve = (id:string,token:string)=>applyPDFCitation({db,dataDir:dir} as LibraryRuntime,id,token,['volume'],{},true);
  assert.throws(()=>approve(old,selected.token),{status:409});
  assert.equal(webVersion(db),version);
  // The next outage cannot reset the earlier deadline or invalidate an
  // unchanged selection from the source that was just reverified.
  offline.add(fresh);
  t.mock.timers.setTime(start+2*day+60000);
  await queue.run();
  assert.deepEqual(sources(),[fresh]);
  approve(fresh,healthy.token);
  assert.equal(currentIndex(db).items.get(key)!.data.volume,'4');
});

test('an overlay-only standalone attachment can be reviewed beside a reference',needsParser,async t=>{
  const {db,dir,write}=fixture(t);
  await write({key,...article});
  const bytes = '<head><meta name="citation_title" content="Different title"><meta name="citation_author" content="Ada Lee"></head>';
  const path = join(dir,'files','legacy.html');
  writeFileSync(path,bytes);
  db.exec(`INSERT INTO attachments VALUES('FILE2222','PAPER222','legacy.html','text/html','files/legacy.html');
    INSERT INTO web_file_data VALUES('FILE2222','{"parentItem":false}')`);
  const reviews=metadataQueue(db,dir,()=>{},{interval:period,translate:async()=>({...article,date:'2025'})});
  t.after(()=>reviews.close());
  await reviews.run();
  assert.deepEqual([...reviews.ready()].sort(),['FILE2222',key]);
  const review=reviews.openParents(['FILE2222']);
  const parent=createParentCitation({db,dataDir:dir} as LibraryRuntime,{token:review.token,itemType:review.itemType,choices:{}});
  assert.equal(currentIndex(db).items.get('FILE2222')!.data.parentItem,parent.key);
  assert.ok(!reviews.ready().has('FILE2222'));
  assert.equal(readFileSync(path,'utf8'),bytes);
});
