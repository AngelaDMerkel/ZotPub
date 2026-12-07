// Protected PDFs are read in the publisher's own tab so its normal cookies and access checks apply.
// Only the paired worker receives the NAS credentials. A publisher tab never receives them.
(() => {
  const alarm = 'nas-linked-pdfs';
  const maxBytes = 128 * 1024 * 1024;
  let running = false;

  async function readPDF(tabId, url) {
    const target = { tabId };
    const transfer = crypto.randomUUID();
    const [start] = await chrome.scripting.executeScript({target, args:[url,transfer,maxBytes],
      func: async (url, transfer, limit) => {
        if (new URL(url).origin !== location.origin) return;
        const response = await fetch(url,{mode:'cors',credentials:'same-origin',signal:AbortSignal.timeout(45000)});
        if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > limit) return;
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
        globalThis.zotPubLinkedPDF = {transfer,blob};
        setTimeout(() => { if (globalThis.zotPubLinkedPDF?.transfer === transfer) delete globalThis.zotPubLinkedPDF; },120000);
        return size;
      }});
    if (!start?.result) throw new Error('PDF unavailable in the publisher tab');
    const document = {tabId,documentIds:[start.documentId]};
    const chunks = [];
    try {
      // Chrome serializes injection results as JSON. Read bounded slices from the same document.
      for (let offset=0; offset<start.result; offset+=1024*1024) {
        const [chunk] = await chrome.scripting.executeScript({target:document,args:[transfer,offset],
          func: async (transfer,offset) => {
            const file = globalThis.zotPubLinkedPDF;
            if (file?.transfer !== transfer) return;
            return new Promise((resolve,reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result.split(',')[1]);
              reader.onerror = reject;
              reader.readAsDataURL(file.blob.slice(offset,offset+1024*1024));
            });
          }});
        if (!chunk?.result) throw new Error('Publisher document changed');
        chunks.push(Uint8Array.from(atob(chunk.result), char => char.charCodeAt(0)));
      }
      return new Blob(chunks,{type:'application/pdf'});
    } finally {
      await chrome.scripting.executeScript({target:document,args:[transfer],func: transfer => {
        if (globalThis.zotPubLinkedPDF?.transfer === transfer) delete globalThis.zotPubLinkedPDF;
      }}).catch(() => {});
    }
  }

  async function processLinks() {
    const server = await NasConnection.read();
    if (!server) return;
    const headers = {Authorization:'Bearer ' + server.token};
    const options = {headers,credentials:'omit',redirect:'error',cache:'no-store'};
    const pending = await fetch(server.origin+'/connector/linkedPDFs',{...options,signal:AbortSignal.timeout(15000)});
    if (!pending.ok || !pending.headers.has('X-Zotero-Connector-API-Version')) return;
    const jobs = await pending.json();
    const tabs = await chrome.tabs.query({});
    const publishers = new Map();
    for (const tab of tabs) {
      if (tab.incognito || tab.discarded || !tab.url || !/^https?:\/\//.test(tab.url)) continue;
      const origin = new URL(tab.url).origin;
      if (origin === server.origin) continue;
      const previous = publishers.get(origin);
      if (!previous || tab.active || (!previous.active && tab.lastAccessed > previous.lastAccessed)) publishers.set(origin,tab);
    }
    const {linkedPDFRetry = {}} = await chrome.storage.session.get('linkedPDFRetry');
    const now = Date.now();
    const retry = Object.fromEntries(Object.entries(linkedPDFRetry).filter(([,time]) => time > now));
    let transfers = 0;
    for (const job of jobs) {
      if (!/^[A-Z0-9]{8}$/.test(job.key) || !/^[a-f0-9]{64}$/.test(job.token) ||
          !Number.isSafeInteger(job.group) || job.group < 0) continue;
      const tab = publishers.get(new URL(job.url).origin);
      if (!tab || retry[job.token] || transfers >= 4) continue;
      transfers++;
      try {
        const pdf = await readPDF(tab.id,job.url);
        const current = await NasConnection.read();
        if (current?.origin !== server.origin || current.token !== server.token) return;
        const scope = job.group ? '/groups/'+job.group : '';
        const saved = await fetch(server.origin+scope+'/api/linked-pdfs/'+job.key,{
          ...options,method:'POST',headers:{...headers,'If-Match':'"'+job.token+'"','Content-Type':'application/pdf'},
          body:pdf,signal:AbortSignal.timeout(90000),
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
