import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { metadataEvidence } from './metadata-evidence.ts';
import { fixture } from './test-support/zotero.ts';
import { citationPDF, needsParser } from './test-support/citation-pdf.ts';
import { readCitationDocument } from './pdf-citation.ts';

const id = '10.5555/coast';
const title = 'Coastal migration and transport policy';
const record = {itemType:'journalArticle',title,DOI:id};
const signal = new AbortController().signal;

test('identifier waiters share one request per catalog and can cancel independently', async t=>{
  const {db,dir}=fixture(t);
  const second=fixture(t);
  const gate=Promise.withResolvers<void>();
  let calls=0;
  const shared:AbortSignal[]=[];
  const lookup=async (_id:string,abort:AbortSignal)=>{
    calls++;
    shared.push(abort);
    await gate.promise;
    return {kind:'match' as const,record};
  };
  const first=metadataEvidence({db,dataDir:dir},{lookup}).translator(()=>{});
  const other=metadataEvidence({db:second.db,dataDir:second.dir},{lookup}).translator(()=>{});
  const cancel=new AbortController();
  const one=first(id,'search',cancel.signal), two=first(id,'search',signal), three=other(id,'search',signal);
  await assert.rejects(first('https://example.org/','web',signal),{status:409});
  cancel.abort();
  await assert.rejects(one,{name:'AbortError'});
  assert.equal(calls,2);
  assert.equal(shared[0].aborted,false);
  gate.resolve();
  const answer=await two;
  assert.deepEqual(answer,record);
  assert.deepEqual(await three,record);
  answer!.title='Caller edit';
  assert.deepEqual(await first(id,'search',signal),record);
  assert.equal(calls,2);
});

test('work is bounded across catalogs, and abandoned requests free a slot',async t=>{
  const {db,dir}=fixture(t);
  const second=fixture(t);
  const gate=Promise.withResolvers<void>();
  const running:string[]=[];
  let cancelled='';
  const lookup=async (value:string,abort:AbortSignal)=>{
    running.push(value);
    await Promise.race([gate.promise,new Promise<never>((_,reject)=>{
      abort.addEventListener('abort',()=>{cancelled=value;reject(abort.reason);},{once:true});
    })]);
    return {kind:'no-match' as const};
  };
  const first=metadataEvidence({db,dataDir:dir},{lookup}).translator(()=>{});
  const more=metadataEvidence({db:second.db,dataDir:second.dir},{lookup}).translator(()=>{});
  const cancel=new AbortController(), skip=new AbortController();
  const a=first(id,'search',cancel.signal), b=first(id+'2','search',signal);
  const c=more(id+'3','search',skip.signal), d=more(id+'4','search',signal);
  assert.deepEqual(running,[id,id+'2']);
  skip.abort();
  await assert.rejects(c,{name:'AbortError'});
  cancel.abort();
  await assert.rejects(a,{name:'AbortError'});
  await setImmediate();
  assert.equal(cancelled,id);
  assert.deepEqual(running,[id,id+'2',id+'4']);
  gate.resolve();
  await Promise.all([b,d]);
});

test('a concurrent PDF read survives cancellation of a peer and rejects a replacement',needsParser,async t=>{
  const {db,dir,write}=fixture(t);
  const library={db,dataDir:dir}, key='FILE2222';
  await write({key,itemType:'attachment',linkMode:'imported_file',filename:'paper.pdf',contentType:'application/pdf'});
  const path=join(dir,'files/paper.pdf');
  writeFileSync(path,citationPDF(id,title));
  db.prepare("INSERT INTO attachments VALUES(?,?,'paper.pdf','application/pdf','files/paper.pdf')").run(key,key);
  let calls=0;
  const gate=Promise.withResolvers<void>();
  const evidence=metadataEvidence(library,{read:async (...args)=>{
    calls++;
    await gate.promise;
    return readCitationDocument(...args);
  }});
  const cancel=new AbortController();
  const first=evidence.readDocument(library,key,{},cancel.signal);
  const second=evidence.readDocument(library,key,{},signal);
  cancel.abort();
  await assert.rejects(first,{name:'AbortError'});
  gate.resolve();
  assert.equal((await second).evidence.fields.title,title);
  assert.equal(calls,1);
  const old=evidence.readDocument(library,key,{},signal);
  writeFileSync(path,citationPDF('10.5555/new','A newer edition of the same study'));
  await assert.rejects(old,{status:409});
  assert.equal(calls,2);
});
