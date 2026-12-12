// Run alongside verify-connector-browser.cjs with LIBRARY_IMAGE, CHROME_EXECUTABLE
// and PLAYWRIGHT_MODULE. Only a temporary volume and synthetic records are used.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { LIBRARY_IMAGE, CHROME_EXECUTABLE } = process.env;
assert.ok(LIBRARY_IMAGE && CHROME_EXECUTABLE, 'Set LIBRARY_IMAGE and CHROME_EXECUTABLE');

const token = randomBytes(32).toString('hex');
const group = { id:1042, name:'Field studies', title:'Coastal sampling tables', bytes:'sample,value\n1,31\n' };
const cases = [
  { key:'STUDY222', title:'Tidal changes along the coast', DOI:'10.5555/tides', date:'2022',
    file:'FILEA222', label:'Unfiled survey', heading:'Measuring river depths across the floodplain' },
  { key:'STUDY333', title:'Seasonal changes in alpine vegetation', DOI:'10.5555/alpine', date:'2023',
    file:'FILEB222', label:'Unfiled manuscript', heading:'Tracking spring blooms on the mountain' },
];
const unchanged = { key:'STUDY444', title:'Existing citation fields already match', DOI:'10.5555/same', date:'2024' };
const unknown = { key:'STUDY555', title:'No matching citation fields available', DOI:'10.5555/missing' };

function docker(...args) {
  return execFileSync('docker',args,{encoding:'utf8',env:{...process.env,LIBRARY_TOKEN:token}}).trim();
}

// This function runs in the candidate image before its normal HTTP entry point.
// Stub outbound providers only. Chrome still talks to the packaged app and workers.
async function startFixture(group, cases, unchanged, unknown) {
  const { openLibrary } = await import('./server/library.ts');
  const { ensureWebVersions } = await import('./server/web-versions.ts');
  const { writeFileSync, appendFileSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const account = 47, root = '/data/groups/' + group.id;
  execFileSync('node',['server/init-import-group.ts',root,String(group.id),group.name,String(account)]);
  for (const dir of ['/data',root]) {
    const shared = dir === root;
    const db = openLibrary(dir);
    try {
      ensureWebVersions(db);
      const save = db.prepare("INSERT INTO items(id,data,updated) VALUES(?,?,'2026-01-01T00:00:00Z')");
      if (!shared) {
        db.exec(`CREATE TABLE zotpub_groups(id INTEGER PRIMARY KEY,name TEXT NOT NULL,metadata TEXT NOT NULL DEFAULT '{}',
          account INTEGER,writable INTEGER NOT NULL DEFAULT 0,file_writable INTEGER NOT NULL DEFAULT 0);
          INSERT INTO web_settings VALUES('nasRetrieveMetadata','true',1)`);
        db.prepare('INSERT INTO zotpub_groups VALUES(?,?,?,?,1,1)').run(group.id,group.name,'{}',account);
        for (const {key,title,DOI} of [...cases,unknown]) save.run(key,JSON.stringify({itemType:'journalArticle',title,DOI}));
        save.run(unchanged.key,JSON.stringify({itemType:'journalArticle',...unchanged}));
        for (const {file,label,heading} of cases) {
          const filename = file+'.html';
          save.run(file,JSON.stringify({itemType:'attachment',title:label,filename,linkMode:'imported_file',contentType:'text/html'}));
          db.prepare("INSERT INTO attachments VALUES(?,?,?,'text/html',?)").run(file,file,filename,'files/'+filename);
          writeFileSync(dir+'/files/'+filename,'<head><meta name="citation_title" content="'+heading+
            '"><meta name="citation_author" content="Chen, Mei"></head>');
        }
      }
      // Reuse both keys to make a wrong-library export detectable in the ZIP.
      save.run('RIVER222',JSON.stringify({itemType:'book',title:shared ? group.title : 'Personal observations'}));
      save.run('TABLE222',JSON.stringify({itemType:'attachment',parentItem:'RIVER222',linkMode:'imported_file',
        title:'Data',filename:'samples.csv',contentType:'text/csv'}));
      db.exec("INSERT INTO attachments VALUES('TABLE222','RIVER222','samples.csv','text/csv','files/samples.csv')");
      writeFileSync(dir+'/files/samples.csv',shared ? group.bytes : 'private sample');
    } finally {
      db.close();
    }
  }

  globalThis.fetch = async (input,init={}) => {
    const url = new URL(input);
    if (url.origin === 'https://api.zotero.org') {
      if (url.pathname === '/keys/current') return Response.json({userID:account,username:'researcher',
        access:{user:{library:true,write:true,notes:true,files:true},groups:{[group.id]:{library:true,write:true,files:true}}}});
      if (url.pathname === '/users/'+account+'/groups') return Response.json({[group.id]:1});
      if (url.pathname === '/groups/'+group.id) return Response.json({id:group.id,version:1,data:{
        id:group.id,name:group.name,type:'Private',members:[account],libraryReading:'members',libraryEditing:'members',fileEditing:'members',
      }});
    }
    appendFileSync('/tmp/lookups',JSON.stringify([url.pathname+url.search,init.body])+'\n');
    if (url.origin === 'http://translation:1969' && url.pathname === '/search') {
      const record = [...cases,unchanged].find(entry=>entry.DOI === init.body);
      return Response.json(record ? [{itemType:'journalArticle',title:record.title,DOI:record.DOI,date:record.date}] : []);
    }
    throw new Error('Unexpected external request from the test library.');
  };
  await import('./server/http.ts');
}

async function waitFor(read,description) {
  for (let i=0; i<120; i++) {
    if (await read()) return;
    await delay(150);
  }
  throw new Error(description);
}

async function selectReview(page,title,touch) {
  const row = page.getByText(title,{exact:true}).first();
  await row.waitFor();
  for (const skip of [unchanged,unknown]) assert.equal(await page.getByText(skip.title,{exact:true}).count(),0);
  if (touch) {
    await page.locator('.item-actions-touch:visible').tap();
    await page.getByText('Select Items',{exact:true}).tap();
  }
  if (touch) await row.tap();
  else await row.click();
  return row;
}

async function review(page,origin,request,article,touch) {
  const press = target => touch ? target.tap() : target.click();
  await page.goto(origin+'/library/metadata-review');
  const row = await selectReview(page,article.title,touch);
  const route = '/api/items/'+article.key+'/citation';
  const previewURL = origin+route+'?prepared=1';
  const open = page.getByRole('button',{name:'Find Missing Citation Fields'}).first();
  const dialog = page.getByRole('dialog',{name:'Review citation fields'});
  if (!touch) {
    // An interrupted preview must be dismissible, and must not overwrite a
    // later preview. The next request tests recovery from a failed lookup.
    let pending;
    await page.route(previewURL,route=>{ pending = route; },{times:1});
    await press(open);
    await waitFor(()=>pending,'Expected a cancellable citation preview');
    const aborted = page.waitForEvent('requestfailed',r=>r===pending.request());
    await press(dialog.getByRole('button',{name:'Cancel'}));
    await aborted;
    await pending.fulfill({status:200,json:{error:'stale response'}});
    await dialog.waitFor({state:'hidden'});
    await page.route(previewURL,route=>route.fulfill({status:409,json:{error:'Retry this preview.'}}),{times:1});
    await press(open);
    await dialog.getByRole('alert').filter({hasText:'Retry this preview.'}).waitFor();
  }
  const prepared = page.waitForResponse(r=>r.url()===previewURL && r.request().method()==='GET');
  await press(touch ? open : dialog.getByRole('button',{name:'Review again'}));
  const proposal = await (await prepared).json();
  assert.deepEqual(proposal.fields,{date:article.date});
  await dialog.getByRole('radio',{name:new RegExp('Identifier lookup.*'+article.date)}).waitFor();
  const path = '/zapi/users/1/items/'+article.key;
  assert.ok(!(await request(path)).data.date, 'A background lookup must wait for confirmation');
  const saved = page.waitForResponse(r=>r.url()===origin+route && r.request().method()==='POST');
  await press(dialog.getByRole('button',{name:'Save selected fields'}));
  const response = await saved;
  assert.equal(response.status(),200);
  assert.deepEqual(response.request().postDataJSON().fields,['date']);
  await dialog.waitFor({state:'hidden'});
  await row.waitFor({state:'hidden'});
  await page.waitForURL(/\/library\/metadata-review(?:\/item-list)?$/);
  assert.equal((await request(path)).data.date,article.date);

  const unfiled = await selectReview(page,article.label,touch);
  const parentURL = origin+'/api/items/parent-citation';
  const opening = page.waitForResponse(r=>r.url()===parentURL+'/preview');
  await press(page.getByRole('button',{name:'Create Parent from Metadata'}).first());
  assert.deepEqual((await opening).request().postDataJSON(),{keys:[article.file],prepared:true});
  const parent = page.getByRole('dialog',{name:'Create parent from metadata'});
  await parent.getByText(article.heading,{exact:false}).first().waitFor();
  const attachment = '/zapi/users/1/items/'+article.file;
  assert.ok(!(await request(attachment)).data.parentItem);
  const create = parent.getByRole('button',{name:'Create parent',exact:true});
  if (touch) {
    // Simulate an expired token at the server. A second preview cannot
    // create a parent until the user confirms the new token.
    const first = await (await opening).json();
    await page.route(parentURL,route=>route.continue({
      postData:JSON.stringify({...route.request().postDataJSON(),token:'expired'}),
    }),{times:1});
    const rejected = page.waitForResponse(r=>r.url()===parentURL);
    await press(create);
    assert.equal((await rejected).status(),409);
    const reopened = page.waitForResponse(r=>r.url()===parentURL+'/preview');
    await press(parent.getByRole('button',{name:'Review again'}));
    const second = await (await reopened).json();
    assert.notEqual(first.token,second.token);
    await parent.getByText(article.heading,{exact:false}).first().waitFor();
    assert.ok(!(await request(attachment)).data.parentItem);
  }
  const creating = page.waitForResponse(r=>r.url()===parentURL && r.request().method()==='POST');
  await press(create);
  const created = await creating;
  assert.equal(created.status(),201);
  const {key} = await created.json();
  await parent.waitFor({state:'hidden'});
  await unfiled.waitFor({state:'hidden'});
  assert.equal((await request(attachment)).data.parentItem,key);
  assert.equal((await request('/zapi/users/1/items/'+key)).data.title,article.heading);
}

async function exportGroup(page,origin,touch) {
  const press = target => touch ? target.tap() : target.click();
  await page.goto(origin+'/groups/'+group.id+'/field_studies');
  await page.getByText(group.title,{exact:true}).first().waitFor();
  if (touch) {
    await page.getByRole('button',{name:'Toggle navigation'}).tap();
    await page.getByText('Export Library',{exact:true}).filter({visible:true}).first().tap();
  } else await page.locator('[data-nas-library-export]:visible').click();
  const dialog = page.getByRole('dialog',{name:'Export for Zotero Desktop'});
  await dialog.filter({hasText:'Download a copy of '+group.name+' (group '+group.id+') to open in Zotero Desktop.'}).waitFor();
  const endpoint = origin+'/groups/'+group.id+'/api/desktop-exports';
  const [download,prepared] = await Promise.all([
    page.waitForEvent('download'),
    page.waitForResponse(r=>r.url()===endpoint && r.request().method()==='POST'),
    press(dialog.getByRole('button',{name:'Download ZIP'})),
  ]);
  assert.equal(prepared.status(),201);
  assert.ok(download.url().startsWith(endpoint+'/'));
  assert.equal(download.suggestedFilename(),'Zotero Desktop - Group '+group.id+'.zip');
  execFileSync('python3',['-B','-c',`import contextlib, sqlite3, sys, tempfile, zipfile
from pathlib import Path
with zipfile.ZipFile(sys.argv[1]) as archive, tempfile.TemporaryDirectory() as work:
    assert archive.testzip() is None
    path = Path(work) / "zotero.sqlite"
    path.write_bytes(archive.read("Zotero/zotero.sqlite"))
    with contextlib.closing(sqlite3.connect(path)) as db:
        assert db.execute("PRAGMA integrity_check").fetchone() == ('ok',)
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
        assert db.execute("SELECT groupID,name FROM groups").fetchall() == [(int(sys.argv[2]),sys.argv[3])]
        assert db.execute("SELECT key FROM items ORDER BY key").fetchall() == [('RIVER222',),('TABLE222',)]
        rows = db.execute("""SELECT parent.key,child.key,attachment.path
          FROM groups g JOIN items parent ON parent.libraryID=g.libraryID
          JOIN itemAttachments attachment ON attachment.parentItemID=parent.itemID
          JOIN items child ON child.itemID=attachment.itemID AND child.libraryID=g.libraryID""").fetchall()
        assert len(rows) == 1 and rows[0][:2] == ('RIVER222','TABLE222'), rows
        name = rows[0][2]
        assert name.startswith('storage:')
        assert archive.read('Zotero/storage/TABLE222/'+name[8:]) == sys.argv[4].encode()
`,await download.path(),String(group.id),group.name,group.bytes]);
}

async function main() {
  let browser,container;
  try {
    const source = 'await ('+startFixture.toString()+')('+[group,cases,unchanged,unknown].map(v=>JSON.stringify(v)).join(',')+');';
    container = docker('run','-d','-p','127.0.0.1::8080','-v','/data','-e','LIBRARY_TOKEN',
      '-e','ZOTERO_API_KEY=fixture',LIBRARY_IMAGE,'node','--input-type=module','-e',source);
    const origin = 'http://'+docker('port',container,'8080/tcp');
    const request = async path => {
      const response = await fetch(origin+path,{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(5000)});
      assert.equal(response.status,200,path);
      return response.json();
    };
    await waitFor(async()=> (await fetch(origin+'/health',{signal:AbortSignal.timeout(1500)}).catch(()=>null))?.ok,
      'Packaged library did not start');
    const ready = async()=> (await request('/zapi/users/1/items/top?searchKey=nas-metadata-review')).map(row=>row.key).sort();
    const expected = remaining => remaining.flatMap(item=>[item.key,item.file]).sort();
    await waitFor(async()=> (await ready()).length===expected(cases).length,'Missing prepared suggestions');
    assert.deepEqual(await ready(),expected(cases));
    browser = await chromium.launch({executablePath:CHROME_EXECUTABLE,headless:true,
      args:['--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']});
    for (const [i,touch] of [false,true].entries()) {
      const context = await browser.newContext({httpCredentials:{username:'library',password:token},hasTouch:touch,isMobile:touch,
        viewport:touch ? {width:390,height:850} : {width:1280,height:860}});
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      try {
        await review(page,origin,request,cases[i],touch);
        assert.deepEqual(await ready(),expected(cases.slice(i+1)));
        await exportGroup(page,origin,touch);
        console.log((touch ? 'Touch' : 'Desktop')+' verified prepared metadata approval and scoped group ZIP readback.');
      } finally { await context.close(); }
    }
    const calls = docker('exec',container,'cat','/tmp/lookups').split('\n').map(row=>JSON.parse(row));
    assert.deepEqual(calls.sort(),[...cases,unchanged,unknown].map(row=>['/search?text=0',row.DOI]).sort());
  } finally {
    try { await browser?.close(); } finally { if (container) docker('rm','-fv',container); }
  }
}

main().catch(error=>{ console.error(error); process.exitCode=1; });
