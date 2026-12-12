import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { openLibrary } from './library.ts';
import { metadataQueue } from './metadata-queue.ts';
import { needsParser } from './test-support/citation-pdf.ts';
import { fixture } from './test-support/zotero.ts';
import { webVersion } from './web-versions.ts';
import { currentIndex } from './web-read.ts';
import { createParentCitation } from './parent-citation.ts';
import type { LibraryRuntime } from './library-runtime.ts';

const title = 'Research on the coast of Maine', key = 'PAPER222';
const article = {itemType:'journalArticle',title,DOI:'10.5555/shore'};
const period = 600000;
const snapshot = (volume:string) => '<head><meta name="citation_title" content="' + title +
  '"><meta name="citation_volume" content="' + volume + '"></head>';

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
