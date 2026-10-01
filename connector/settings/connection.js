// Loaded only in the connector worker and its preferences page. Keep credentials
// out of upstream's synced preference map, config editor, and debug logging.
const NasConnection = (() => {
  function isZotPub(version) {
    return version === 'zotpub';
  }

  function validate(address, token) {
    let url;
    try { url = new URL(address); } catch { /* Report an actionable message below. */ }
    const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (!url || (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
        || url.username || url.password || url.href !== url.origin + '/') {
      throw new Error('Enter the HTTPS server address without a path. HTTP is supported on localhost.');
    }
    if (typeof token !== 'string' || !/^[!-~]+$/.test(token)) {
      throw new Error('Enter the library token without spaces.');
    }
    return { origin: url.origin, token };
  }

  // IndexedDB is shared by the extension worker and extension pages, but is
  // separate from the web origins where the connector injects content scripts.
  function access(mode, operation) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open('nas-server-connection', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('settings');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('settings', mode);
        const request = operation(tx.objectStore('settings'));
        tx.oncomplete = () => { db.close(); resolve(request.result); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    });
  }

  async function read() {
    let config = await access('readonly', store => store.get('server'));
    if (!config) {
      // Existing installations may still be paired using pair.py.
      const file = await fetch(chrome.runtime.getURL('nas-endpoint.json')).catch(() => null);
      if (!file?.ok) return null;
      try {
        config = await file.json();
      } catch {
        throw new Error('The existing pairing file is invalid. Enter the server address and library token.');
      }
    }
    return validate(config.origin, config.token);
  }

  // A capture carries its destination through worker restarts without retaining old credentials.
  async function sessionPrefix(origin) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(origin));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('') + '.';
  }

  async function newSession(config) {
    if (!config) throw new Error('Open Connector Options to connect to the server.');
    return await sessionPrefix(config.origin) + crypto.randomUUID();
  }

  async function checkSession(origin, id) {
    if (typeof id !== 'string' || !id.startsWith(await sessionPrefix(origin))) {
      throw new Error('The server connection changed. Reload the page and start a new capture.');
    }
  }

  async function check(config) {
    let response;
    try {
      response = await fetch(config.origin + '/connector/ping', {
        headers: { Authorization: 'Bearer ' + config.token }, credentials: 'omit',
        redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new Error('Could not reach the server. Check the address and your network connection.');
    }
    if ([401, 403].includes(response.status)) throw new Error('The server rejected the library token.');
    if (!response.ok || !response.headers.has('X-Zotero-Connector-API-Version')) {
      throw new Error('This address did not respond as a Zotero connector server.');
    }
  }

  return { isZotPub, validate, read, newSession, checkSession, check, save: config => access('readwrite', store => store.put(config, 'server')) };
})();
