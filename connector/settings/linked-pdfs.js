async function readPublisherPDF(tabId, url, sourcePage = null, frameId = 0) {
  const maxBytes = 128 * 1024 * 1024;
  const target = {tabId,frameIds:[frameId]};
  const transfer = crypto.randomUUID();
  const [start] = await chrome.scripting.executeScript({target, args:[url,transfer,maxBytes,sourcePage],
    func: async (url, transfer, limit, sourcePage) => {
      // Toolbar URLs come from the document. Use its normal cross-origin policy.
      // A queued file may use credentials only within its publisher's own tab.
      if (sourcePage ? location.href !== sourcePage : new URL(url).origin !== location.origin) return;
      const response = await fetch(url,{mode:'cors',credentials:'same-origin',signal:AbortSignal.timeout(45000)});
      if (response.status !== 200 || !response.body || Number(response.headers.get('Content-Length')) > limit) return;
      const reader = response.body.getReader(), chunks = [];
      let size = 0;
      while (true) {
        const {done,value} = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) { await reader.cancel(); return; }
        chunks.push(value);
      }
      const blob = new Blob(chunks);
      if (!(await blob.slice(0,64).text()).trimStart().startsWith('%PDF-')) return;
      const transfers = globalThis.zotPubPDFTransfers ||= new Map();
      transfers.set(transfer,blob);
      setTimeout(() => transfers.delete(transfer),120000);
      return {size,disposition:response.headers.get('Content-Disposition')};
    }});
  if (!start?.result?.size) throw new Error('PDF unavailable in the publisher tab');
  const document = {tabId,documentIds:[start.documentId]};
  const chunks = [];
  try {
    // Chrome serializes injection results as JSON. Read bounded slices from the same document.
    for (let offset=0; offset<start.result.size; offset+=1024*1024) {
      const [chunk] = await chrome.scripting.executeScript({target:document,args:[transfer,offset],
        func: async (transfer,offset) => {
          const file = globalThis.zotPubPDFTransfers?.get(transfer);
          if (!file) return;
          return new Promise((resolve,reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result.split(',')[1]);
            reader.onerror = reject;
            reader.readAsDataURL(file.slice(offset,offset+1024*1024));
          });
        }});
      if (!chunk?.result) throw new Error('Publisher document changed');
      chunks.push(Uint8Array.from(atob(chunk.result), char => char.charCodeAt(0)));
    }
    return {
      blob:new Blob(chunks,{type:'application/pdf'}),
      filename:Zotero.ContentTypeHandler._getFilenameFromContentDisposition(start.result.disposition),
    };
  } finally {
    await chrome.scripting.executeScript({target:document,args:[transfer],func: transfer => {
      globalThis.zotPubPDFTransfers?.delete(transfer);
    }}).catch(() => {});
  }
}

// Protected PDFs are read in the publisher's own tab so its normal cookies and access checks apply.
// Only the paired worker receives the NAS credentials. A publisher tab never receives them.
(() => {
  const alarm = 'nas-linked-pdfs';
  let running = false;

  function selectedGroupAttachment(tab, serverOrigin) {
    if (!tab?.active || tab.incognito || tab.discarded || !tab.url) return;
    const url = new URL(tab.url);
    if (url.origin !== serverOrigin) return;
    // Match the Web Library's single-selection routes, including an attachment selected under a parent.
    const group = /^\/groups\/([1-9]\d*)\/[^/]+\//.exec(url.pathname);
    const item = /\/items\/([\w-]{1,128})(?:\/attachment\/([\w-]{1,128}))?(?:\/(?:item-list|item-details|reader))?\/?$/.exec(url.pathname);
    if (group && item && Number.isSafeInteger(Number(group[1]))) return {group:Number(group[1]),key:item[2] || item[1]};
  }

  async function processLinks() {
    const server = await NasConnection.read();
    if (!server) return;
    const headers = {Authorization:'Bearer ' + server.token};
    const options = {headers,credentials:'omit',redirect:'error',cache:'no-store'};
    const discover = {...options,headers:{...headers,'X-ZotPub-Article-PDF':'1'}};
    const pending = await fetch(server.origin+'/connector/linkedPDFs',{...discover,signal:AbortSignal.timeout(15000)});
    if (!pending.ok || !pending.headers.has('X-Zotero-Connector-API-Version')) return;
    // Older servers also send group jobs here. Protected group reads are always selected explicitly.
    const jobs = (await pending.json()).filter(job => job.group === 0);
    const tabs = await chrome.tabs.query({});
    const publishers = new Map();
    const articles = new Map();
    for (const tab of tabs) {
      if (tab.incognito || tab.discarded || !tab.url || !/^https?:\/\//.test(tab.url)) continue;
      const origin = new URL(tab.url).origin;
      if (origin === server.origin) {
        const selected = selectedGroupAttachment(tab,server.origin);
        if (selected) {
          try {
            const route = '/groups/'+selected.group+'/api/linked-pdfs/'+selected.key;
            const response = await fetch(server.origin+route,{...discover,signal:AbortSignal.timeout(15000)});
            if (response.status === 200) {
              const job = await response.json();
              if (job.key === selected.key) jobs.push({...job,group:selected.group,selectedTab:tab.id});
            }
          } catch { /* A closed or inaccessible group does not block other jobs. */ }
        }
        continue;
      }
      articles.set(tab.url.split('#')[0],tab);
      const previous = publishers.get(origin);
      if (!previous || tab.active || (!previous.active && tab.lastAccessed > previous.lastAccessed)) publishers.set(origin,tab);
    }
    const {linkedPDFRetry = {}} = await chrome.storage.session.get('linkedPDFRetry');
    const now = Date.now();
    const retry = Object.fromEntries(jobs.filter(job => linkedPDFRetry[job.token]).map(job => [job.token,linkedPDFRetry[job.token]]));
    // Untried links get a turn even when earlier failures have become eligible to retry.
    jobs.sort((a,b) => (retry[a.token] || 0) - (retry[b.token] || 0));
    let transfers = 0;
    for (const job of jobs) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(job.key) || !/^[a-f0-9]{64}$/.test(job.token) ||
          !Number.isSafeInteger(job.group) || job.group < 0) continue;
      const tab = job.article ? articles.get(job.url) : publishers.get(new URL(job.url).origin);
      if (!tab || retry[job.token] > now || transfers >= 4) continue;
      transfers++;
      try {
        const stillSelected = async () => {
          if (!job.group) return true;
          const selected = selectedGroupAttachment(await chrome.tabs.get(job.selectedTab),server.origin);
          return selected?.group === job.group && selected.key === job.key;
        };
        if (!await stillSelected()) continue;
        let url=job.url;
        if (job.article) {
          // Use the same page detector as a toolbar save. The NAS only
          // identifies the open article, never a credentialed fetch target.
          const [page] = await chrome.scripting.executeScript({target:{tabId:tab.id},args:[tab.url],
            func: source => {
              if (location.href!==source || !globalThis.Zotero?.PagePDF) return;
              const urls=Zotero.PagePDF.findURLs(document);
              if (urls.length===1 && new URL(urls[0]).origin===location.origin) return urls[0];
            }});
          url=page?.result;
          if (!url || new URL(url).origin!==new URL(tab.url).origin) throw new Error('No unique article PDF');
        }
        const pdf = await readPublisherPDF(tab.id,url,job.article ? tab.url : null);
        if (!await stillSelected()) continue;
        const current = await NasConnection.read();
        if (current?.origin !== server.origin || current.token !== server.token) return;
        const scope = job.group ? '/groups/'+job.group : '';
        const saved = await fetch(server.origin+scope+'/api/linked-pdfs/'+job.key,{
          ...options,method:'POST',headers:{...(job.article ? discover.headers : headers),'If-Match':'"'+job.token+'"','Content-Type':'application/pdf',
            ...(pdf.filename && {'X-ZotPub-Filename':encodeURIComponent(pdf.filename)})},
          body:pdf.blob,signal:AbortSignal.timeout(90000),
        });
        if (!saved.ok) throw new Error('Download deferred');
      } catch { retry[job.token] = now + 10*60*1000; }
    }
    await chrome.storage.session.set({linkedPDFRetry:retry});
  }

  chrome.alarms.onAlarm.addListener(event => {
    if (event.name !== alarm || running) return;
    running = true;
    processLinks().catch(() => {}).finally(() => { running = false; });
  });
  chrome.alarms.get(alarm).then(existing => {
    if (!existing) return chrome.alarms.create(alarm,{periodInMinutes:1});
  }).catch(() => {});
})();
