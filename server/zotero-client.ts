import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import type { WebKind } from './web-versions.ts';

export type Fields = Record<string, any>;
export type RemoteObject = { key: string; version: number; data: Fields; links?: { attachment?: { href?: string } } };
export type RemoteLibrary = Record<WebKind, Map<string, RemoteObject>>;
export type Progress = (phase: string, done: number, total: number) => void;
export type SyncConfig = { apiKey: string; files: boolean; groupID?: number };

export function syncConfig(env: NodeJS.ProcessEnv = process.env): SyncConfig | undefined {
  let apiKey = env.ZOTERO_API_KEY?.trim();
  if (!apiKey && env.ZOTERO_API_KEY_FILE?.trim()) {
    try {
      apiKey = readFileSync(env.ZOTERO_API_KEY_FILE.trim(), 'utf8').trim();
    } catch {
      console.warn('Zotero sync key file could not be read.');
    }
  }
  if (!apiKey) return;
  const files = env.ZOTERO_SYNC_ATTACHMENT_FILES?.trim().toLowerCase();
  return { apiKey, files: !files || files === 'true' };
}

export const validKey = (key: unknown): key is string =>
  typeof key === 'string' && /^[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}$/.test(key);

export class CloudError extends Error {
  status: number;
  retryAt: number;
  constructor(status: number, message: string, retryAt = 0) {
    super(message);
    this.status = status;
    this.retryAt = retryAt;
  }
}

export function revision(response: Response) {
  const value = response.headers.get('Last-Modified-Version');
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('Zotero returned an invalid library version.');
  }
  return Number(value);
}

function withCreatorNameFields(record: Fields) {
  if (!Array.isArray(record.creators)) return record;
  return {
    ...record,
    creators: record.creators.map((creator: Fields) => {
      // Zotero requires both name fields in two-field mode, even for a mononym.
      if (!creator || typeof creator !== 'object' || 'name' in creator) return creator;
      if (typeof creator.lastName === 'string' && !('firstName' in creator)) {
        return { ...creator, firstName: '' };
      }
      if (typeof creator.firstName === 'string' && !('lastName' in creator)) {
        return { ...creator, lastName: '' };
      }
      return creator;
    }),
  };
}

export class ZoteroClient {
  readonly config: SyncConfig;
  readonly signal: AbortSignal;
  readonly fetcher: typeof fetch;
  userID = 0;
  username = '';
  filesEnabled = false;
  filesWritable = false;
  waitUntil = 0;

  constructor(config: SyncConfig, signal: AbortSignal, fetcher = fetch) {
    this.config = config;
    this.signal = signal;
    this.fetcher = fetcher;
  }

  async request(path: string, init: RequestInit = {}, allowRedirect = false) {
    if (this.waitUntil > Date.now()) {
      await delay(this.waitUntil - Date.now(), undefined, { signal: this.signal });
    }
    const headers = new Headers(init.headers);
    headers.set('Zotero-API-Key', this.config.apiKey);
    headers.set('Zotero-API-Version', '3');
    const prefix = path === '/keys/current' ? '' : '/users/' + this.userID;
    const res = await this.fetcher('https://api.zotero.org' + prefix + path, {
      ...init,
      headers,
      redirect: 'manual',
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(120000)]),
    });
    const retry = res.headers.get('Retry-After') || '0';
    const seconds = /^\d+$/.test(retry)
      ? Number(retry)
      : Math.max(0, (Date.parse(retry) - Date.now()) / 1000);
    const backoff = Math.max(Number(res.headers.get('Backoff') || 0), seconds || 0);
    if (Number.isFinite(backoff) && backoff > 0) this.waitUntil = Date.now() + backoff * 1000;
    if (
      res.ok || (res.status === 304 && headers.has('If-Modified-Since-Version')) ||
      (allowRedirect && [301, 302, 303, 307, 308].includes(res.status))
    ) return res;
    await res.body?.cancel();
    const reasons: Record<number, string> = {
      401: 'The Zotero API key is invalid.',
      403: 'The Zotero API key lacks the required access.',
      409: 'Zotero is updating the library. Retrying later.',
      412: 'The online library changed. Refreshing before retry.',
      413: 'Zotero Storage quota exceeded. Library data can still sync.',
      429: 'Zotero has asked this client to wait.',
    };
    throw new CloudError(
      res.status,
      reasons[res.status] || 'Zotero returned HTTP ' + res.status + '.',
      this.waitUntil,
    );
  }

  async identify() {
    const data = await (await this.request('/keys/current')).json();
    const access = data.access?.user;
    if (
      !Number.isSafeInteger(data.userID) || data.userID < 1 || !access?.library || !access.write ||
      !access.notes
    ) {
      throw new CloudError(403, 'The key needs personal library, notes and write access.');
    }
    this.filesEnabled = this.config.files && !!access.files;
    this.filesWritable = this.filesEnabled;
    this.userID = data.userID;
    this.username = String(data.username || data.userID);
  }

  // Read an internally consistent manifest, including Trash. A missing key in a
  // complete manifest denotes deletion only when we previously acknowledged it.
  async snapshot(cache: () => RemoteLibrary, progress: Progress, checkpoint?: number) {
    const remote: RemoteLibrary = { collections: new Map(), items: new Map() };
    let version: number | undefined, cached: RemoteLibrary | undefined;
    const check = (res: Response) => {
      const next = revision(res);
      if (version !== undefined && version !== next) {
        throw new CloudError(412, 'The online library changed during download.');
      }
      version = next;
    };
    for (const kind of ['collections', 'items'] as const) {
      const url = '/' + kind + '?includeTrashed=1&';
      const headers: Record<string, string> = {};
      if (kind === 'collections' && checkpoint !== undefined) {
        headers['If-Modified-Since-Version'] = String(checkpoint);
      }
      const res = await this.request(url + 'format=versions', { headers });
      if (res.status === 304) return { remote: undefined, version: checkpoint! };
      cached ??= cache();
      check(res);
      const versions = await res.json();
      if (!versions || typeof versions !== 'object' || Array.isArray(versions)) {
        throw new Error('Invalid Zotero manifest.');
      }
      const needed = [];
      for (const [key, v] of Object.entries(versions)) {
        if (!validKey(key) || !Number.isSafeInteger(v) || Number(v) < 1) {
          throw new Error('Invalid Zotero object version.');
        }
        const old = cached[kind].get(key);
        if (old?.version === v) remote[kind].set(key, old);
        else needed.push(key);
      }
      for (let start = 0; start < needed.length; start += 50) {
        progress('Downloading ' + kind, start, needed.length);
        const keys = needed.slice(start, start + 50);
        const param = kind === 'items' ? 'itemKey' : 'collectionKey';
        const batch = await this.request(url + param + '=' + keys.join(',') + '&limit=50');
        check(batch);
        const rows = await batch.json();
        if (!Array.isArray(rows)) throw new Error('Invalid Zotero object response.');
        for (const row of rows) {
          if (!keys.includes(row.key) || row.version !== versions[row.key] || row.data?.key !== row.key) {
            throw new Error('Invalid Zotero object.');
          }
          remote[kind].set(row.key, row);
        }
        if (keys.some((key) => !remote[kind].has(key))) {
          throw new CloudError(412, 'An online object changed while downloading.');
        }
      }
    }
    return { remote, version: version! };
  }

  async write(kind: WebKind, key: string, data: Fields | null, version: number, objectVersion: number) {
    const headers = { 'If-Unmodified-Since-Version': String(version), 'Content-Type': 'application/json' };
    if (!data) {
      const name = kind === 'items' ? 'itemKey' : 'collectionKey';
      const res = await this.request('/' + kind + '?' + name + '=' + key, { method: 'DELETE', headers });
      return { version: revision(res), row: null };
    }
    const result = await this.writeBatch(kind, [{ ...data, key, version: objectVersion }], version);
    return { version: result.version, row: result.rows.get(key)! };
  }

  async writeBatch(
    kind: WebKind,
    payload: Fields[],
    version: number,
    acknowledge?: (rows: Map<string, RemoteObject>) => void,
    reject?: (key: string, error: CloudError) => void,
  ) {
    const res = await this.request('/' + kind, {
      method: 'POST',
      headers: {
        'If-Unmodified-Since-Version': String(version),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(kind === 'items' ? payload.map(withCreatorNameFields) : payload),
    });
    const result = await res.json(), rows = new Map<string, RemoteObject>();
    const libraryVersion = revision(res);
    let failure: Error | undefined;
    // Zotero may accept some siblings in a rejected batch. A later failed object
    // must not discard the acknowledgment of an earlier (or later) successful one.
    const unchanged: Fields[] = [];
    for (const [i, object] of payload.entries()) {
      const error = result.failed?.[i];
      if (error) {
        const problem = new CloudError(
          Number(error.code),
          'Zotero rejected ' + kind + '/' + object.key + ': ' + String(error.message).slice(0, 250),
        );
        if (reject && [400, 403, 413, 422].includes(problem.status)) reject(object.key, problem);
        else failure ??= problem;
        continue;
      }
      const row = result.successful?.[i];
      if (
        row?.key === object.key && row.data?.key === object.key && Number.isSafeInteger(row.version) &&
        row.version <= libraryVersion
      ) rows.set(object.key, row);
      else if (result.unchanged?.[i] === object.key) unchanged.push(object);
      else failure ??= new Error('Zotero did not acknowledge ' + object.key + '.');
    }
    try {
      for (const object of unchanged) {
        const row = await (await this.request('/' + kind + '/' + object.key)).json();
        if (row?.key !== object.key || row.data?.key !== object.key || row.version !== object.version) {
          throw new CloudError(412, 'Zotero changed after acknowledging ' + object.key + '.');
        }
        rows.set(object.key, row);
      }
    } finally {
      if (rows.size) acknowledge?.(rows);
    }
    if (failure) throw failure;
    return { rows, version: libraryVersion };
  }
}
