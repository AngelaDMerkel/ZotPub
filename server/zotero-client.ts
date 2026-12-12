import { setTimeout as delay } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { WebKind } from './web-versions.ts';

export type Fields = Record<string, any>;
export type RemoteObject = { key: string; version: number; data: Fields; links?: { attachment?: { href?: string } } };
export type RemoteLibrary = Record<WebKind, Map<string, RemoteObject>>;
export type Progress = (phase: string, done: number, total: number) => void;
export type SyncConfig = { apiKey: string; files: boolean; groupID?: number; groupMode?: 'read-only' | 'two-way' };
export type GroupPermissions = { read: boolean; write: boolean; filesRead: boolean; filesWrite: boolean };
export type VerifiedGroup = { id: number; name: string; version: number; permissions: GroupPermissions; importRestriction?: string };
export type GroupTarget = { id: number; account: number };
export const noGroupAccess = (): GroupPermissions => ({ read: false, write: false, filesRead: false, filesWrite: false });

/** Group key grants and the user's live group role independently restrict access. */
export function groupPermissions(access: Fields | undefined, group: Fields, userID: number): GroupPermissions {
  const role = (list: unknown) => Array.isArray(list) && list.includes(userID);
  const admin = group.owner === userID || role(group.admins);
  const member = admin || role(group.members);
  const grant = access?.groups?.[group.id] ?? access?.groups?.all;
  const read = !!(userID > 0 && member && grant?.library === true && group.libraryReading !== 'none');
  const write = read && grant?.write === true && (admin || group.libraryEditing === 'members');
  const filesRead = read && ['members','admins'].includes(group.fileEditing) && grant?.files !== false;
  const filesWrite = write && filesRead && (admin || group.fileEditing === 'members');
  return { read, write, filesRead, filesWrite };
}

export function syncConfig(env: NodeJS.ProcessEnv = process.env): SyncConfig | undefined {
  let apiKey = env.ZOTERO_API_KEY?.trim();
  if (!apiKey) {
    const customPath = env.ZOTERO_API_KEY_FILE?.trim();
    try {
      apiKey = readFileSync(customPath || '/run/secrets/zotero-api-key', 'utf8').trim();
    } catch (error) {
      if (customPath || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('Zotero sync key file could not be read.');
      }
    }
  }
  if (!apiKey) return;
  return { apiKey, files: !['false', '0', 'off', 'no'].includes(env.ZOTERO_SYNC_ATTACHMENT_FILES?.trim().toLowerCase() || '') };
}

export const validKey = (key: unknown): key is string =>
  typeof key === 'string' && /^[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}$/.test(key);

export function randomZoteroKey() {
  const alphabet = '23456789ABCDEFGHIJKLMNPQRSTUVWXYZ';
  return Array.from(randomBytes(8), byte => alphabet[byte % alphabet.length]).join('');
}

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
  groupPermissions = noGroupAccess();
  private access: Fields | undefined;
  waitUntil = 0;

  constructor(config: SyncConfig, signal: AbortSignal, fetcher = fetch) {
    if (config.groupID !== undefined && (!Number.isSafeInteger(config.groupID) || config.groupID < 1)) {
      throw new Error('A positive Zotero group ID is required.');
    }
    this.config = { ...config };
    this.signal = signal;
    this.fetcher = fetcher;
  }

  async request(path: string, init: RequestInit = {}, allowRedirect = false) {
    const scope = this.config.groupID ? '/groups/' + this.config.groupID : '/users/' + this.userID;
    const url = new URL('https://api.zotero.org' + scope + path);
    if (!this.userID || !url.pathname.startsWith(scope + '/') || !/^\/(items|collections)(?:[/?]|$)/.test(path)) {
      throw new Error('Invalid Zotero library request.');
    }
    const file = /^\/items\/[^/?]+\/file(?:[?]|$)/.test(path);
    const write = !['GET', 'HEAD'].includes(init.method || 'GET');
    if (this.config.groupID && (!this.groupPermissions.read || (write && !this.groupPermissions.write) ||
        (file && !(write ? this.filesWritable : this.filesEnabled)))) {
      throw new CloudError(403, 'This Zotero group does not grant the requested library or file access.');
    }
    return this.apiRequest(url.pathname + url.search, init, allowRedirect);
  }

  private async apiRequest(path: string, init: RequestInit = {}, allowRedirect = false) {
    if (this.waitUntil > Date.now()) {
      await delay(this.waitUntil - Date.now(), undefined, { signal: this.signal });
    }
    const headers = new Headers(init.headers);
    headers.set('Zotero-API-Key', this.config.apiKey);
    headers.set('Zotero-API-Version', '3');
    const res = await this.fetcher('https://api.zotero.org' + path, {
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

  async identifyAccount(expectedAccount?: number) {
    this.groupPermissions = noGroupAccess();
    this.filesEnabled = this.filesWritable = false;
    const data = await (await this.apiRequest('/keys/current')).json();
    if (!Number.isSafeInteger(data.userID) || data.userID < 1) throw new CloudError(403, 'Invalid Zotero account.');
    if (expectedAccount && data.userID !== expectedAccount) {
      throw new CloudError(403, 'The key belongs to a different Zotero account. Restore the paired account key.');
    }
    this.access = data.access;
    this.userID = data.userID;
    this.username = String(data.username || data.userID);
  }

  async identify(expectedAccount?: number) {
    await this.identifyAccount(expectedAccount);
    await this.verifyLibrary();
  }

  async verifyLibrary() {
    const id = this.config.groupID;
    if (id !== undefined) {
      const grant = this.access?.groups?.[id] ?? this.access?.groups?.all;
      if (grant?.library !== true) throw new CloudError(403, 'The Zotero key has no access to this group.');
      const group = await this.readGroup(id);
      this.groupPermissions = group.permissions;
      if (!this.groupPermissions.read) throw new CloudError(403, 'The paired account no longer has access to this group.');
      if (this.config.groupMode === 'read-only') {
        this.groupPermissions = { ...this.groupPermissions, write: false, filesWrite: false };
      }
      this.filesEnabled = this.config.files && this.groupPermissions.filesRead;
      this.filesWritable = this.config.files && this.groupPermissions.filesWrite;
      return { ...group, permissions:this.groupPermissions };
    }
    const personal = this.access?.user;
    if (personal?.library !== true || personal.write !== true || personal.notes !== true) {
      throw new CloudError(403, 'The key needs personal library, notes and write access.');
    }
    this.filesWritable = this.filesEnabled = this.config.files && personal.files === true;
  }

  private async readGroup(id: number) {
    const row = await (await this.apiRequest('/groups/' + id)).json();
    if (row?.id !== id || row.data?.id !== id || typeof row.data.name !== 'string' || !Number.isSafeInteger(row.version)) {
      throw new Error('Zotero returned invalid group metadata.');
    }
    const permissions = groupPermissions(this.access, row.data, this.userID);
    const grant = this.access?.groups?.[id] ?? this.access?.groups?.all;
    let importRestriction: string | undefined;
    if (!permissions.write && grant?.write !== true) importRestriction = 'The configured API key does not grant write access to this group.';
    else if (!permissions.write) importRestriction = 'Your account cannot edit records in this group.';
    else if (!permissions.filesRead) importRestriction = 'File access is unavailable for this group with the connected account and API key.';
    else if (!permissions.filesWrite && row.data.fileEditing === 'admins') {
      importRestriction = 'Your account is a group member. Only group admins can edit files in this group.';
    }
    return { id, name: row.data.name, version: row.version, permissions, importRestriction };
  }

  async verifiedGroups(): Promise<VerifiedGroup[]> {
    if (!this.userID || this.config.groupID) throw new Error('Identify the paired account before discovering groups.');
    if (!Object.values(this.access?.groups || {}).some(grant => (grant as Fields)?.library === true)) return [];
    const versions = await (await this.apiRequest('/users/' + this.userID + '/groups?format=versions')).json();
    if (!versions || typeof versions !== 'object' || Array.isArray(versions)) throw new Error('Invalid Zotero group inventory.');
    const groups = [];
    for (const key of Object.keys(versions)) {
      const id = Number(key), grant = this.access?.groups?.[key] ?? this.access?.groups?.all;
      if (!Number.isSafeInteger(id) || id < 1 || String(id) !== key || grant?.library !== true) continue;
      try {
        const group = await this.readGroup(id);
        if (group.permissions.read) groups.push(group);
      } catch (error) {
        if (!(error instanceof CloudError) || ![403,404].includes(error.status)) throw error;
      }
    }
    return groups;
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
        if (old && old.version === v) remote[kind].set(key, old);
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

export async function verifyGroupAccess(config: SyncConfig, signal: AbortSignal, fetcher = fetch, target?: GroupTarget):
  Promise<{ userID:number; groups:VerifiedGroup[] }> {
  if (target && (!Number.isSafeInteger(target.account) || target.account < 1 ||
      !Number.isSafeInteger(target.id) || target.id < 1)) throw new CloudError(403, 'Invalid group or account.');
  const client = new ZoteroClient({ apiKey:config.apiKey, files:config.files, groupID:target?.id }, signal, fetcher);
  await client.identifyAccount();
  if (target) {
    // Never enumerate other memberships on a publication path. A changed
    // account invalidates the prior grants even if it belongs to this group.
    if (client.userID !== target.account) return { userID:client.userID, groups:[] };
    const group = await client.verifyLibrary();
    return { userID:client.userID, groups:group ? [group] : [] };
  }
  return { userID: client.userID, groups: await client.verifiedGroups() };
}
