import { NasError, request } from '../nas-http.js';

const base = '/api/directory-imports';
const storageKey = 'nas-directory-import-job';

export function rememberedJob(id) {
  // Only the opaque job ID survives a reload. Folder contents stay in this tab.
  try {
    if (id === null) sessionStorage.removeItem(storageKey);
    else if (id !== undefined) sessionStorage.setItem(storageKey, id);
    return sessionStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

export function jobURL(id, suffix = '') {
  return base + '/' + encodeURIComponent(id) + suffix;
}

export function readFolder(fileList) {
  const files = new Map();
  let folder;
  for (const file of fileList) {
    const parts = file.webkitRelativePath.split('/').map((part) => part.normalize('NFC'));
    const root = parts.shift();
    if (
      !root || (folder && folder !== root) || !parts.length ||
      parts.some((p) => !p || p === '.' || p === '..')
    ) {
      throw new NasError('Select one Zotero data folder.');
    }
    folder = root;
    const path = parts.join('/');
    const database = ['zotero.sqlite', 'zotero.sqlite-journal', 'zotero.sqlite-wal', 'zotero.sqlite-shm']
      .includes(path);
    const stored = parts.length >= 3 && parts[0] === 'storage' && /^[A-Z0-9]{8}$/.test(parts[1]);
    if (
      !database &&
      (!stored ||
        parts.slice(2).some((p) =>
          p === '.DS_Store' || p.startsWith('._') || /^\.zotero-(?:ft-|reader-)/.test(p)
        ))
    ) continue;
    if (files.has(path)) {
      throw new NasError('Two files share the same normalized path. Check the source folder.');
    }
    files.set(path, file);
  }
  if (!files.has('zotero.sqlite')) throw new NasError('Choose the folder containing zotero.sqlite.');
  if (['zotero.sqlite-wal', 'zotero.sqlite-journal'].some((p) => files.get(p)?.size)) {
    throw new NasError('Quit Zotero and select a fresh copy of its data folder.');
  }
  return { folder, files };
}

export function createJob(source, signal) {
  return request(base, 'POST', signal, {
    folder: source.folder,
    files: Array.from(source.files, ([path, file]) => ({ path, size: file.size })),
  });
}

export function normalizeRelative(path) {
  return String(path || '').normalize('NFC').replace(/\\/g, '/').replace(/^attachments:/, '');
}

export function linkedFile(files, doc) {
  const expected = normalizeRelative(doc.relativePath);
  if (!expected.includes('/')) return null;
  const matches = Array.from(files).filter((file) =>
    file.name.normalize('NFC') === doc.name.normalize('NFC')
  );
  const byPath = matches.filter((file) => {
    const rel = normalizeRelative(file.webkitRelativePath);
    // Include the selected root folder so identically named documents can be distinguished.
    return rel && (expected === rel || expected.endsWith('/' + rel) || rel.endsWith('/' + expected));
  });
  if (byPath.length === 1) return byPath[0];
  // A plain basename cannot identify a linked document without explicit file selection.
  return null;
}

export function pauseForPoll(signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, 500);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function upload(url, file, signal, onProgress) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => onProgress?.(Math.min(file.size, e.loaded));
    xhr.onabort = () => {
      cleanup();
      reject(new DOMException('Transfer paused', 'AbortError'));
    };
    xhr.onerror = () => {
      cleanup();
      reject(new NasError('Reconnect to the NAS and retry.'));
    };
    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
        return;
      }
      let message = 'File transfer failed.';
      try {
        message = JSON.parse(xhr.responseText).error || message;
      } catch { /* Non-JSON proxy error. */ }
      reject(new NasError(message, xhr.status));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    xhr.send(file);
  });
}
