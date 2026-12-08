import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import test from 'node:test';

const source = readFileSync(new URL('../settings/linked-pdfs.js',import.meta.url),'utf8');
const origin = 'https://library.example', publisher = 'https://publisher.example/report.pdf';
const job = {key:'older-item_3',token:'a'.repeat(64),url:publisher};
const selection = '/groups/71/field_studies/items/'+job.key;

function browser(path, options={}) {
  const tabs = [{id:1,active:true,url:origin+path},{id:2,url:publisher}];
  const requests = [], transfers = [];
  let alarm, reads=0;
  let finish;
  const done = new Promise(resolve => { finish=resolve; });
  const retry = options.retry || {};
  const chrome = {
    alarms:{get:async()=>true,onAlarm:{addListener:f=>{alarm=f;}}},
    tabs:{query:async()=>tabs,get:async id=>tabs.find(t=>t.id===id)},
    storage:{session:{get:async()=>({linkedPDFRetry:retry}),set:finish}},
    scripting:{executeScript:async ({args})=>{
      if(args.length===4) {
        reads++;
        if(options.changeSelection) tabs[0].url=origin+'/library';
        return [{documentId:'test',result:{size:3,disposition:null}}];
      }
      return [{result:args.length===2?'YWJj':true}];
    }},
  };
  const fetch=async (url,opts)=>{
    requests.push(url);
    if(url.endsWith('/connector/linkedPDFs')) return Response.json(options.jobs || [{...job,group:71}],{headers:{'X-Zotero-Connector-API-Version':'3'}});
    if(opts.method==='POST') {transfers.push(url);return new Response(null,{status:201});}
    return Response.json(job);
  };
  runInNewContext(source,{chrome,fetch,URL,Date,Blob,Response,AbortSignal,crypto,atob,
    NasConnection:{read:async()=>({origin,token:'fixture'})},
    Zotero:{ContentTypeHandler:{_getFilenameFromContentDisposition:()=>null}}});
  alarm({name:'nas-linked-pdfs'});
  return {done,requests,transfers,reads:()=>reads};
}

test('protected group downloads follow only a selected attachment on the paired Web Library',async()=>{
  const none=browser('/library');
  await none.done;
  assert.equal(none.reads(),0);
  const selected=browser(selection);
  await selected.done;
  assert.deepEqual(selected.transfers,[origin+'/groups/71/api/linked-pdfs/'+job.key]);
  const changed=browser(selection,{changeSelection:true});
  await changed.done;
  assert.equal(changed.reads(),1);
  assert.deepEqual(changed.transfers,[]);
});

test('an untried protected PDF is served before expired retries',async()=>{
  const jobs = Array.from({length:5},(_,i)=>({...job,group:0,key:'legacy_'+i,token:String(i).repeat(64)}));
  const retry = Object.fromEntries(jobs.slice(0,-1).map(j=>[j.token,Date.now()-1000]));
  const check=browser('/library',{jobs,retry});
  await check.done;
  assert.equal(check.transfers.length,4);
  assert.equal(check.transfers[0],origin+'/api/linked-pdfs/legacy_4');
});
