import { DatabaseSync } from 'node:sqlite';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { ServerResponse } from 'node:http';
import { openBoundLibrary } from './bind-library.ts';
import { bindGroup, libraryPage } from './library-scope.ts';
import { RequestError } from './library.ts';
import { libraryRuntime, type LibraryRuntime } from './library-runtime.ts';
import { verifyGroupAccess, type GroupPermissions, type GroupTarget, type SyncConfig, type VerifiedGroup } from './zotero-client.ts';

type Access = {userID:number; groups:VerifiedGroup[]};
type Requirement = keyof GroupPermissions;
type Entry = { id:number; account:number; name:string; metadata:string; enabled:number; independentAccount:number | null; };
const lifetime = 30_000;
const fullAccess = (group?: VerifiedGroup) => !!(group?.permissions.read && group.permissions.write &&
  group.permissions.filesRead && group.permissions.filesWrite);
function permitted(group: VerifiedGroup | undefined, need: Requirement) {
  return need === 'write' || need === 'filesWrite' ? fullAccess(group) : !!group?.permissions[need];
}
const permissionDetail = 'Group sync is paused until the paired Zotero account has library and file read and write access.';

export function groupLibraries(db: DatabaseSync, root: string, config?: SyncConfig,
  verify = verifyGroupAccess, fetcher = fetch) {
  db.exec(`CREATE TABLE IF NOT EXISTS zotpub_groups(id INTEGER PRIMARY KEY,name TEXT NOT NULL,
    metadata TEXT NOT NULL DEFAULT '{}',account INTEGER,writable INTEGER NOT NULL DEFAULT 0,file_writable INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS zotpub_group_preferences(id INTEGER PRIMARY KEY REFERENCES zotpub_groups(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL,independentAccount INTEGER);`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('zotpub_group_preferences') WHERE name='independentAccount'").get()) {
    db.exec('ALTER TABLE zotpub_group_preferences ADD COLUMN independentAccount INTEGER');
  }
  const registry = db.prepare(`SELECT g.id,g.account,g.name,g.metadata,coalesce(p.enabled,1) enabled,p.independentAccount
    FROM zotpub_groups g LEFT JOIN zotpub_group_preferences p ON p.id=g.id ORDER BY g.name COLLATE NOCASE,g.id`);
  const registered = () => registry.all() as Entry[];
  const opened = new Map<number,LibraryRuntime>(), opening = new Map<number,Promise<LibraryRuntime>>();
  const openedAccounts = new Map<number,number>();
  const streams = new Map<ServerResponse,GroupTarget & {need:Requirement}>();
  let current: Access = {userID:0,groups:[]}, expires = 0, closed = false, epoch = 0, inventoryRevision = 0;
  const checks = new Map<number,{account:number; group?:VerifiedGroup; expires:number; revision:number}>();
  const renewing = new Map<number,Promise<void>>();
  let refreshing: Promise<Access> | undefined;
  const pendingPDFGroups = new Set<number>();
  let nextPDFProbe = 0;
  const controller = new AbortController();
  const paired = () => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_sync_state'").get() &&
    db.prepare('SELECT account,approved,enabled FROM zotero_sync_state WHERE id=1').get();
  function cachedGrant(id:number) {
    return checks.get(id) ?? { account:current.userID, group:current.groups.find(g=>g.id===id),
      expires, revision:inventoryRevision };
  }
  function access(row: Entry | undefined) {
    if (!row || closed) return;
    const personal = paired();
    const grant = cachedGrant(row.id);
    if (grant.expires <= Date.now() || row.account !== grant.account || personal?.account && personal.account !== row.account) return;
    return grant.group?.permissions.read ? grant.group : undefined;
  }
  async function verifyOne({id,account}:GroupTarget) {
    if (closed || !config || !Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(account) || account < 1) return;
    const pairedAccount = paired()?.account;
    if (pairedAccount && pairedAccount !== account) return;
    const started = epoch;
    const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(15_000)]);
    const result = await verify(config,signal,fetcher,{id,account}).catch(()=>undefined);
    if (closed) return;
    if (result && result.userID !== account) {
      // A catalog left behind by an older account cannot invalidate other
      // groups that already belong to the freshly identified account.
      if (current.userID !== result.userID) {
        current = {userID:result.userID,groups:[]};
        expires = 0;
        inventoryRevision = ++epoch;
      }
      for (const [key,check] of checks) {
        if (check.account !== result.userID) checks.delete(key);
      }
      updateOpened();
      return;
    }
    const owner = paired()?.account;
    const row = registered().find(r=>r.id===id);
    if (owner && owner !== account || row && row.account !== account) return;
    const group = !signal.aborted && result?.groups.length === 1 && result.groups[0].id === id
      ? result.groups[0] : undefined;
    // An older success must not reinstate a permission revoked during the request.
    const latest = cachedGrant(id);
    if (latest.revision > started && group && (latest.account !== account ||
        !latest.group || !fullAccess(latest.group))) return;
    checks.set(id,{account,group,expires:Date.now()+lifetime,revision:++epoch});
    updateOpened(id);
    return group;
  }
  function personalApproval(row: Entry) {
    const personal = paired();
    return !!(personal?.approved && personal.enabled && personal.account === row.account);
  }
  const canSync = (row: Entry, group?: VerifiedGroup) => !!(row.enabled && fullAccess(group) &&
    (row.independentAccount === row.account || personalApproval(row)));
  function updateOpened(only?:number) {
    if (closed) return;
    const rows = new Map(registered().map(row => [row.id,row]));
    for (const [res,{id,account,need}] of streams) {
      if (only !== undefined && id !== only) continue;
      if (rows.get(id)?.account !== account || !permitted(access(rows.get(id)),need)) res.destroy();
    }
    for (const [id,runtime] of opened) {
      if (only !== undefined && id !== only) continue;
      const row = rows.get(id), enabled = !!row && row.account === openedAccounts.get(id) && canSync(row,access(row));
      if (runtime.zoteroSync && runtime.zoteroSync.status.enabled !== enabled) runtime.zoteroSync.enable(enabled);
    }
  }
  function inspect<T>(row: Entry, read: (probe: DatabaseSync) => T) {
    const dir = join(realpathSync(root),'groups',String(row.id));
    if (realpathSync(dir) !== dir || !lstatSync(join(dir,'library.sqlite')).isFile()) {
      throw new RequestError(409,'The imported group directory is unavailable.');
    }
    const probe = new DatabaseSync(join(dir,'library.sqlite'),{readOnly:true});
    try {
      bindGroup(probe,row.id,row.name);
      if (probe.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotpub_group_account'").get()) {
        const owners = probe.prepare('SELECT account FROM zotpub_group_account').all();
        if (owners.length !== 1 || owners[0].account !== row.account) throw new RequestError(403,'Group library account mismatch.');
      }
      return {dir,value:read(probe)};
    } finally { probe.close(); }
  }
  async function open(row: Entry) {
    const cached = opened.get(row.id);
    if (cached) {
      if (openedAccounts.get(row.id) !== row.account) throw new RequestError(403,'Group library account mismatch.');
      return cached;
    }
    const pending = opening.get(row.id);
    if (pending) return pending;
    const task = (async () => {
      const {dir} = inspect(row,() => undefined);
      const groupDB = openBoundLibrary(dir,row.id);
      try {
        bindGroup(groupDB,row.id,row.name);
        if (groupDB.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_sync_state'").get()) {
          groupDB.prepare('UPDATE zotero_sync_state SET enabled=0 WHERE id=1').run();
        }
        const canPublish = () => {
          const latest = registered().find(r=>r.id===row.id);
          return latest?.account === row.account && fullAccess(access(latest));
        };
        const runtime = await libraryRuntime(groupDB,dir,{...config!,groupID:row.id},{
          fetcher,confirmGroupOnFirstSync:() => {
            const saved = registered().find(group => group.id === row.id);
            return !!saved && saved.independentAccount === null && personalApproval(saved);
          },
          onGroupAccess(permissions) {
            const known = cachedGrant(row.id);
            if (known.group && known.account === row.account && !fullAccess({...known.group,permissions})) {
              checks.set(row.id,{...known,group:{...known.group,permissions},revision:++epoch});
              updateOpened(row.id);
            }
          },
        },canPublish, async () => {
          const group = await verifyOne(row);
          return fullAccess(group) && canPublish();
        });
        const owner = groupDB.prepare('SELECT account FROM zotero_sync_state WHERE id=1').get();
        if (owner?.account && owner.account !== row.account) {
          await runtime.close();
          throw new RequestError(403,'Group synchronization belongs to a different account.');
        }
        groupDB.prepare('UPDATE zotero_sync_state SET account=? WHERE id=1 AND account IS NULL').run(row.account);
        opened.set(row.id,runtime);
        openedAccounts.set(row.id,row.account);
        updateOpened();
        return runtime;
      } catch (error) { groupDB.close(); throw error; }
    })();
    opening.set(row.id,task);
    try { return await task; } finally { opening.delete(row.id); }
  }
  function accept(snapshot: Access, started = epoch) {
    if (closed || started < inventoryRevision) return;
    current = snapshot;
    expires = Date.now() + lifetime;
    inventoryRevision = ++epoch;
    for (const [id, check] of checks) {
      if (check.revision <= started || check.account !== snapshot.userID) checks.delete(id);
    }
    updateOpened();
    for (const row of registered()) {
      const group = access(row);
      if (!opened.has(row.id) && (canSync(row,group) || pendingPDFGroups.has(row.id) && fullAccess(group))) {
        void open(row).then(() => pendingPDFGroups.delete(row.id))
          .catch(error => console.warn('Group library could not start:',row.id,error.message));
      }
    }
  }
  async function refresh(fresh = false) {
    if (closed || !config) return {userID:0,groups:[]};
    if (!fresh && expires > Date.now()) return current;
    if (!refreshing) {
      const serial = epoch;
      refreshing = verify(config,AbortSignal.any([controller.signal,AbortSignal.timeout(15_000)]),fetcher)
        .then(snapshot => { accept(snapshot,serial); return snapshot; })
        .catch(() => ({userID:0,groups:[]}))
        .finally(() => { refreshing = undefined; });
    }
    return refreshing;
  }
  const timer = setInterval(() => {
    if (closed) return;
    try {
      updateOpened();
      const rows = registered();
      // An opted-in group must resume after restart even with cloud sync off and no browser connected.
      if (config && Date.now() >= nextPDFProbe) {
        nextPDFProbe = Date.now()+60000;
        pendingPDFGroups.clear();
        for (const row of rows) {
          if (opened.has(row.id)) continue;
          try {
            const {value} = inspect(row, probe => probe.prepare(`SELECT 1 FROM web_settings WHERE data='true' AND key IN
              ('nasDownloadLinkedPDFs','nasTrashDuplicateFiles','nasAutomaticallyMergeDuplicates')`).get());
            if (value) pendingPDFGroups.add(row.id);
          } catch { /* Unavailable group storage is retried on the next probe. */ }
        }
      }
      // Renew open reviews and opted-in workers independently. A stalled
      // membership lookup cannot expire another group's permission.
      for (const row of rows) {
        if (!config || renewing.has(row.id) || cachedGrant(row.id).expires - Date.now() >= 10_000 ||
            !(opened.has(row.id) || pendingPDFGroups.has(row.id) ||
              row.enabled && (personalApproval(row) || row.independentAccount === row.account))) continue;
        const renewal = verifyOne(row).then(async group=>{
          if (!closed && !opened.has(row.id) && fullAccess(group) && fullAccess(access(row))) {
            await open(row);
            pendingPDFGroups.delete(row.id);
          }
        }).catch(error=>console.warn('Group library refresh deferred:',row.id,error.message))
          .finally(()=>renewing.delete(row.id));
        renewing.set(row.id,renewal);
      }
    } catch (error) { console.warn('Group library refresh deferred:', (error as Error).message); }
  },5000);
  timer.unref();
  function envelope(row: Entry, group: VerifiedGroup) {
    const metadata = JSON.parse(row.metadata || '{}'), page = libraryPage({id:row.id,type:'group',name:group.name});
    return { id:row.id,version:group.version,links:{self:{href:'/zapi/groups/'+row.id,type:'application/json'},
      alternate:{href:page,type:'text/html'}},meta:{},data:{...metadata,id:row.id,name:group.name,
      libraryEditing:fullAccess(group) ? 'members' : 'none',fileEditing:fullAccess(group) ? 'members' : 'none'} };
  }
  return {
    async verifiedImport(target?: GroupTarget) {
      const group = target && await verifyOne(target);
      if (target && !group) return;
      const verified = target && group ? {userID:target.account,groups:[group]} : await refresh(true);
      const personal = paired();
      if (closed || !verified.userID || personal?.account && personal.account !== verified.userID) return;
      // A discovery started before a publication check can finish after a
      // revocation. Never advertise the older grant back to the import worker.
      const groups = verified.groups.flatMap(({id})=>{
        const latest = cachedGrant(id);
        if (latest.account !== verified.userID || latest.expires <= Date.now() || !latest.group) return [];
        const g = latest.group;
        if (target && g !== group && !(fullAccess(g) && fullAccess(group))) return [];
        return [{id, name:g.name, ...g.permissions, importRestriction:g.importRestriction}];
      });
      return {account:verified.userID,groups};
    },
    verified(groups: VerifiedGroup[],userID: number) { accept({groups,userID}); },
    inheritedGroups() {
      return registered().flatMap(row => {
        const group = access(row);
        return row.enabled && row.independentAccount === null && group && fullAccess(group)
          ? [{id: row.id, name: group.name}] : [];
      });
    },
    updateOpened,
    async list() {
      const rows = registered();
      if (rows.length) await refresh();
      return rows.flatMap(row => { const group = access(row); return group ? [{group,object:envelope(row,group),writable:fullAccess(group)}] : []; });
    },
    uploadAuthorized(id: number, key: string, token: string) {
      const row = registered().find(row => row.id === id);
      if (!row) return false;
      return !!inspect(row,probe => probe.prepare("SELECT 1 FROM sqlite_schema WHERE name='web_uploads'").get() &&
        probe.prepare('SELECT 1 FROM web_uploads WHERE item=? AND token=? AND expires>unixepoch()').get(key,token)).value;
    },
    async require(id: number, need: Requirement, res?: ServerResponse) {
      const row = registered().find(row => row.id === id);
      if (!row) throw new RequestError(404,'Group library not found.');
      const grant = need === 'write' || need === 'filesWrite' || cachedGrant(id).expires <= Date.now()
        ? await verifyOne(row) : access(row);
      const allowed = () => !!grant && registered().some(r=>r.id===id && r.account===row.account) &&
        permitted(grant,need) && permitted(access(row),need);
      if (!allowed()) throw new RequestError(403,'The Zotero key lacks access to this group operation.');
      const runtime = await open(row);
      if (!allowed()) throw new RequestError(403,'Group access changed.');
      if (res) {
        streams.set(res,{id,account:row.account,need});
        res.once('close',() => streams.delete(res));
      }
      return runtime;
    },
    status(id: number) {
      const status = opened.get(id)?.zoteroSync?.status, row = registered().find(r => r.id === id);
      if (!fullAccess(access(row))) return {...status,enabled:false,phase:'Sync paused',detail:permissionDetail};
      return status;
    },
    enable(id: number, enabled: boolean) {
      const row = registered().find(row => row.id === id);
      if (!fullAccess(access(row))) throw new RequestError(403,permissionDetail);
      const runtime = opened.get(id);
      if (!row || !runtime || openedAccounts.get(id) !== row.account) throw new RequestError(409,'Open the verified group library first.');
      let independent = row.independentAccount;
      if (enabled && independent !== row.account && !personalApproval(row)) {
        // Switch the group itself into the existing first-sync review. Clear its
        // former inherited approval before persisting a standalone enablement.
        runtime.db.prepare('UPDATE zotero_sync_state SET approved=0 WHERE id=1 AND account=?').run(row.account);
        independent = row.account;
      }
      db.prepare('INSERT OR REPLACE INTO zotpub_group_preferences(id,enabled,independentAccount) VALUES(?,?,?)')
        .run(id,Number(enabled),independent);
      updateOpened();
    },
    async close() {
      closed = true;
      controller.abort();
      clearInterval(timer);
      for (const res of streams.keys()) res.destroy();
      await Promise.allSettled([refreshing,...renewing.values(),...opening.values()]);
      await Promise.all([...opened.values()].map(runtime => runtime.close()));
    },
    closeDatabases() {
      for (const runtime of opened.values()) runtime.db.close();
    },
  };
}
