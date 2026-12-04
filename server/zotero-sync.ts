import { basename } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { RequestError, RetryMergeError, transaction } from './library.ts';
import { checkMountedImport } from './strict-duplicates.ts';
import { nearDuplicateKeys } from './duplicate-matching.ts';
import { currentIndex } from './web-read.ts';
import { collectionWrite, itemWrite, removeObject } from './web-write.ts';
import { type WebKind, webVersion } from './web-versions.ts';
import { retryFileCleanup } from './managed-files.ts';
import {
  type Baseline,
  changes,
  type Data,
  kinds,
  LocalSyncChange,
  project,
  reconcile,
  same,
  SyncKeys,
} from './zotero-data.ts';
import {
  CloudError,
  type Fields,
  type RemoteLibrary,
  type RemoteObject,
  type SyncConfig,
  ZoteroClient,
} from './zotero-client.ts';

export type JobStatus = {
  phase: string;
  detail: string;
  busy: boolean;
  done: number;
  total: number;
  last: string;
  enabled: boolean;
  review: boolean;
};
export type LocalRevision = {
  check: () => void;
  published: () => void;
  recordReceipt: (save: () => void) => void;
};
type FileSync = (
  client: ZoteroClient,
  remote: RemoteLibrary,
  keys: SyncKeys,
  held: Set<string>,
  report: (phase: string, n: number, total: number) => void,
  revision: LocalRevision,
) => Promise<void>;
type Entry = {
  kind: WebKind;
  key: string;
  id: string;
  local: Data;
  remote: Data;
  row?: RemoteObject;
  source?: Fields;
  wrapper?: string;
  next: Data;
  base?: Baseline;
  conflict?: string;
  signature?: string;
};
type Objects = Record<WebKind, Map<string, Fields>>;

const label = (kind: WebKind, key: string) => kind + '/' + key;
const encode = (v: unknown) => JSON.stringify(v);
function fingerprint(...values: unknown[]) {
  return createHash('sha256').update(encode(values)).digest('hex');
}
function tables(db: DatabaseSync) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS zotero_sync_state(id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER DEFAULT 0,account INTEGER,approved INTEGER DEFAULT 0,last TEXT DEFAULT '');
    INSERT OR IGNORE INTO zotero_sync_state(id) VALUES(1);
    CREATE TABLE IF NOT EXISTS zotero_sync_cache_owner(id INTEGER PRIMARY KEY CHECK(id=1),user INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS zotero_sync_lease(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS zotero_sync_checkpoint(user INTEGER PRIMARY KEY,version INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS zotero_sync_base(kind TEXT,key TEXT,local TEXT,remote TEXT,PRIMARY KEY(kind,key));
    CREATE TABLE IF NOT EXISTS zotero_sync_cache(kind TEXT,key TEXT,version INTEGER,data TEXT NOT NULL,PRIMARY KEY(kind,key));
    CREATE TABLE IF NOT EXISTS zotero_sync_conflicts(kind TEXT,key TEXT,signature TEXT,reason TEXT,local TEXT,remote TEXT,choice TEXT,PRIMARY KEY(kind,key));
    CREATE TABLE IF NOT EXISTS zotero_sync_bindings(kind TEXT,local TEXT,remote TEXT,PRIMARY KEY(kind,local),UNIQUE(kind,remote));
    CREATE TABLE IF NOT EXISTS zotero_import_values(source TEXT,field TEXT,value TEXT,PRIMARY KEY(source,field,value));`,
  );
}

function cache(db: DatabaseSync): RemoteLibrary {
  const result: RemoteLibrary = { items: new Map(), collections: new Map() };
  for (const r of db.prepare('SELECT * FROM zotero_sync_cache').iterate()) {
    const key = String(r.key);
    result[r.kind as WebKind].set(key, { key, version: Number(r.version), data: JSON.parse(String(r.data)) });
  }
  return result;
}
function saveCache(db: DatabaseSync, before: RemoteLibrary, after: RemoteLibrary) {
  const save = db.prepare('INSERT OR REPLACE INTO zotero_sync_cache VALUES(?,?,?,?)');
  const remove = db.prepare('DELETE FROM zotero_sync_cache WHERE kind=? AND key=?');
  for (const kind of kinds) {
    for (const [key, row] of after[kind]) {
      if (before[kind].get(key)?.version !== row.version) {
        save.run(kind, key, row.version, encode(row.data));
      }
    }
    for (const key of before[kind].keys()) if (!after[kind].has(key)) remove.run(kind, key);
  }
}

function applyBindings(db: DatabaseSync, keys: SyncKeys, remote: RemoteLibrary) {
  const bind = (kind: WebKind, local: string, cloud: string) => {
    const previous = keys.maps[kind].get(local);
    if (previous) keys.reverse[kind].delete(previous);
    keys.maps[kind].set(local, cloud);
    keys.reverse[kind].set(cloud, local);
  };
  for (const r of db.prepare('SELECT * FROM zotero_sync_bindings').iterate()) {
    bind(r.kind as WebKind, String(r.local), String(r.remote));
  }
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_import_matches'").get()) return;
  const candidates = new Map<string, string[]>();
  const localItems = currentIndex(db).items;
  for (const r of db.prepare('SELECT source,target FROM zotero_import_matches').iterate()) {
    const source = String(r.source), target = String(r.target);
    if (
      source === target || !remote.items.has(source) || !localItems.has(target) || localItems.has(source) ||
      remote.items.has(keys.cloud('items', target)) ||
      (keys.reverse.items.has(source) && keys.reverse.items.get(source) !== source)
    ) continue;
    const matches = candidates.get(target) || [];
    matches.push(source);
    candidates.set(target, matches);
  }
  for (const [target, matches] of candidates) {
    if (matches.length !== 1) continue;
    if (
      db.prepare("SELECT 1 FROM zotero_sync_base WHERE kind='items' AND key=?").get(
        keys.cloud('items', target),
      )
    ) continue;
    db.prepare("INSERT OR IGNORE INTO zotero_sync_bindings VALUES('items',?,?)").run(target, matches[0]);
    const saved = db.prepare("SELECT remote FROM zotero_sync_bindings WHERE kind='items' AND local=?").get(
      target,
    );
    if (saved?.remote === matches[0]) bind('items', target, matches[0]);
  }
}

function plan(db: DatabaseSync, keys: SyncKeys, remote: RemoteLibrary) {
  applyBindings(db, keys, remote);
  const index = currentIndex(db);
  const local: Objects = { items: new Map(), collections: new Map() };
  const retired = new Set<string>(),
    wrappers = new Map<string, string>(),
    payloads = new Map<string, string>();
  const packages = new Map<string, Fields>();
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_zip_formats'").get()) {
    for (
      const pkg of db.prepare('SELECT * FROM zotero_zip_formats WHERE primaryPath IS NOT NULL').iterate()
    ) {
      packages.set(String(pkg.id), {
        filename: basename(String(pkg.primaryPath)),
        contentType: pkg.contentType,
      });
    }
  }
  for (const [id, file] of index.files) {
    if (
      id !== file.item_id && index.items.get(file.item_id)?.data.itemType === 'attachment' &&
      !index.files.has(file.item_id)
    ) {
      wrappers.set(file.item_id, id);
      payloads.set(id, file.item_id);
    }
  }
  for (const kind of kinds) {
    for (const [id, entity] of index[kind]) {
      if (kind === 'items' && wrappers.has(id)) continue;
      let raw = entity.data;
      if (kind === 'items') {
        const wrapper = payloads.get(id);
        if (wrapper) {
          const parent = index.items.get(wrapper)!.data;
          const overlay = db.prepare('SELECT data FROM web_file_data WHERE key=?').get(id);
          raw = {
            ...raw,
            ...parent,
            filename: raw.filename,
            contentType: raw.contentType,
            ...JSON.parse(String(overlay?.data || '{}')),
            parentItem: false,
          };
        } else if (raw.itemType === 'note' && wrappers.has(raw.parentItem)) {
          raw = {
            ...raw,
            parentItem: false,
            relations: {
              ...raw.relations,
              'dc:relation': [
                ...new Set(
                  [].concat(
                    raw.relations?.['dc:relation'] || [],
                    'http://zotero.org/users/1/items/' + wrappers.get(raw.parentItem),
                  ),
                ),
              ],
            },
          };
        }
        if (packages.has(id)) raw = { ...raw, ...packages.get(id) };
      }
      const data = project(kind, keys.convert(raw, id, true));
      local[kind].set(keys.cloud(kind, id), data);
      for (const uri of data.relations?.['dc:replaces'] || []) {
        const prefix = 'http://zotero.org/users/' + keys.user + '/items/';
        if (typeof uri === 'string' && uri.replace('https://', 'http://').startsWith(prefix)) {
          retired.add(uri.split('/').pop()!);
        }
      }
    }
  }
  const all = new Map([...local.items].map(([id, data]) => [id, { data }]));
  for (const [id, row] of remote.items) if (!all.has(id)) all.set(id, { data: row.data });
  const possible = nearDuplicateKeys(all);
  // A shared name is only a candidate for review. Bytes may be unavailable with
  // file sync disabled, and two PDFs named article.pdf can be different papers.
  const remoteFiles = new Map<string, Fields[]>(),
    remoteHashes = new Set<string>(),
    cloudRetired = new Set<string>();
  for (const [key, row] of remote.items) {
    const replaced = row.data.relations?.['dc:replaces'];
    for (const value of Array.isArray(replaced) ? replaced : replaced ? [replaced] : []) {
      if (
        typeof value === 'string' &&
        value.replace('https://', 'http://').startsWith('http://zotero.org/users/' + keys.user + '/items/')
      ) cloudRetired.add(value.split('/').pop()!);
    }
    if (
      row.data.itemType !== 'attachment' || row.data.deleted ||
      !['imported_file', 'imported_url', 'embedded_image'].includes(row.data.linkMode)
    ) continue;
    const owner = String(row.data.parentItem || '');
    if (row.data.md5) remoteHashes.add(owner + '/' + row.data.md5);
    if (!row.data.filename) continue;
    const name = owner + '/' + row.data.filename;
    const group = remoteFiles.get(name) || [];
    group.push(row.data);
    remoteFiles.set(name, group);
  }
  const bases = new Map<string, Baseline>();
  for (const r of db.prepare('SELECT * FROM zotero_sync_base').iterate()) {
    bases.set(label(r.kind as WebKind, String(r.key)), {
      local: JSON.parse(String(r.local)),
      remote: JSON.parse(String(r.remote)),
    });
  }
  const entries = new Map<string, Entry>();
  for (const kind of kinds) {
    const known = [...bases.keys()].filter((k) => k.startsWith(kind + '/')).map((k) => k.split('/')[1]);
    for (const key of new Set([...remote[kind].keys(), ...local[kind].keys(), ...known])) {
      const id = keys.local(kind, key),
        l = local[kind].get(key) || null,
        row = remote[kind].get(key),
        r = row ? project(kind, row.data) : null;
      const tag = label(kind, key), base = bases.get(tag);
      if (base && same(base.local, l) && same(base.remote, r)) continue;
      if (!r && l?.deleted && (!base || !base.remote && base.local?.deleted)) continue; // Never publish previously unlinked trash.
      const decision = reconcile(l, r, base);
      let reason = decision.conflict;
      if (
        !base && !l && r &&
        ((kind === 'items' && retired.has(key)) ||
          db.prepare('SELECT 1 FROM web_deleted WHERE kind=? AND key=?').get(kind, id))
      ) reason = 'Previously removed or merged on the NAS';
      if (!base && l && !r && kind === 'items' && possible.has(key)) {
        reason = 'Possible duplicate: review in Duplicates before uploading';
      }
      if (
        !base && kind === 'items' && l?.itemType === 'attachment' && !r &&
        ['imported_file', 'imported_url', 'embedded_image'].includes(l.linkMode)
      ) {
        const hash = index.items.get(id)?.data.md5;
        const owner = String(l.parentItem || '');
        if (
          hash && remoteHashes.has(owner + '/' + hash) ||
          (remoteFiles.get(owner + '/' + l.filename) || []).some((a) => !hash || !a.md5 || hash === a.md5)
        ) {
          reason = 'Possible duplicate attachment: compare files before uploading another copy';
        }
      }
      if (!base && kind === 'items' && l && !r && cloudRetired.has(key)) {
        reason = 'This key was merged online: reconcile it with the surviving reference';
      }
      if (kind === 'items' && !l && r?.deleted && retired.has(key)) {
        decision.data = null;
        reason = undefined;
      }
      if (!base && l && r && l.itemType !== r.itemType) reason = 'Same key has different item types';
      const entry: Entry = {
        kind,
        key,
        id,
        local: l,
        remote: r,
        row,
        source: index[kind].get(id)?.data,
        wrapper: kind === 'items' ? payloads.get(id) : undefined,
        next: decision.data,
        base,
      };
      if (reason) {
        entry.signature = fingerprint(reason, l, r);
        const saved = db.prepare(
          'SELECT choice FROM zotero_sync_conflicts WHERE kind=? AND key=? AND signature=?',
        ).get(kind, key, entry.signature);
        if (saved?.choice === 'local' || saved?.choice === 'remote') {
          entry.next = reason === decision.conflict
            ? reconcile(l, r, base, saved.choice).data
            : saved.choice === 'local'
            ? l
            : r;
        } else entry.conflict = reason;
      }
      entries.set(tag, entry);
    }
  }
  // Removing a collection also removes memberships. A locally added membership
  // or an unresolved child must survive a concurrent collection deletion.
  const inspectReferences = (data: Data) => {
    if (!data) return;
    for (const parent of [...(data.collections || []), data.parentCollection].filter(Boolean)) {
      const candidate = entries.get(label('collections', parent));
      if (candidate && !candidate.next) {
        candidate.conflict = 'A surviving record still references this collection';
      }
    }
  };
  for (const kind of kinds) {
    for (const key of new Set([...local[kind].keys(), ...remote[kind].keys()])) {
      const e = entries.get(label(kind, key));
      if (e && !e.conflict) inspectReferences(e.next);
      else {
        inspectReferences(local[kind].get(key) || null);
        inspectReferences(remote[kind].get(key)?.data || null);
      }
    }
  }
  // A withheld parent also withholds new descendants and membership references.
  const ordered: Entry[] = [], visiting = new Set<string>(), visited = new Set<string>();
  function visit(e: Entry) {
    const tag = label(e.kind, e.key);
    if (visited.has(tag)) return;
    if (visiting.has(tag)) {
      e.conflict = 'Circular library hierarchy';
      return;
    }
    visiting.add(tag);
    const d = e.next;
    const deps: [WebKind, string][] = [];
    if (d?.parentItem) deps.push(['items', d.parentItem]);
    if (d?.parentCollection) deps.push(['collections', d.parentCollection]);
    for (const c of d?.collections || []) deps.push(['collections', c]);
    for (const [kind, key] of deps) {
      const parent = entries.get(label(kind, key));
      if (parent) {
        visit(parent);
        if (parent.conflict || !parent.next) e.conflict = 'Waiting for ' + kind + '/' + key;
      } else if (!local[kind].has(key) && !remote[kind].has(key)) {
        e.conflict = 'Waiting for ' + kind + '/' + key;
      }
    }
    visiting.delete(tag);
    visited.add(tag);
    ordered.push(e);
  }
  for (const e of entries.values()) visit(e);
  return [...ordered.filter((e) => e.next), ...ordered.filter((e) => !e.next).reverse()];
}

function recordConflicts(db: DatabaseSync, entries: Entry[]) {
  const active = new Set(entries.filter((e) => e.conflict || e.signature).map((e) => label(e.kind, e.key)));
  for (const r of db.prepare('SELECT kind,key FROM zotero_sync_conflicts').all()) {
    if (!active.has(label(r.kind as WebKind, String(r.key)))) {
      db.prepare('DELETE FROM zotero_sync_conflicts WHERE kind=? AND key=?').run(r.kind, r.key);
    }
  }
  const save = db.prepare(
    `INSERT INTO zotero_sync_conflicts VALUES(?,?,?,?,?,?,NULL) ON CONFLICT(kind,key) DO UPDATE SET
    signature=excluded.signature,reason=excluded.reason,local=excluded.local,remote=excluded.remote,choice=CASE WHEN signature=excluded.signature THEN choice END`,
  );
  for (const e of entries) {
    if (e.conflict) {
      save.run(
        e.kind,
        e.key,
        e.signature || fingerprint(e.conflict, e.local, e.remote),
        e.conflict,
        encode(e.local),
        encode(e.remote),
      );
    }
  }
}

export function createZoteroSync(db: DatabaseSync, dir: string, config: SyncConfig | undefined, options: {
  fetcher?: typeof fetch;
  interval?: number;
  files?: FileSync;
  afterWrite?: () => Promise<void>;
} = {}) {
  if (!config) return;
  tables(db);
  const state = () => db.prepare('SELECT * FROM zotero_sync_state WHERE id=1').get()!;
  const initial = state(), worker = randomUUID();
  const ownsLease = () =>
    db.prepare('SELECT owner FROM zotero_sync_lease WHERE id=1 AND expires>unixepoch()').get()?.owner ===
      worker;
  let status: JobStatus = {
    phase: 'Ready to sync',
    detail: '',
    busy: false,
    done: 0,
    total: 0,
    last: String(initial.last),
    enabled: !!initial.enabled,
    review: false,
  };
  let active: Promise<void> | undefined,
    controller: AbortController | undefined,
    closed = false,
    nextRun = 0,
    retryPending = false,
    observed = -1;
  let preview: { user: number; local: number; remote: number } | undefined;
  const report = (phase: string, done: number, total: number) => {
    status = { ...status, phase, detail: '', done, total };
  };
  async function execute(confirm: boolean, signal: AbortSignal) {
    const client = new ZoteroClient(config!, signal, options.fetcher);
    try {
      report('Checking for changes', 0, 0);
      checkMountedImport(dir);
      await client.identify();
      const s = state();
      if (s.account && s.account !== client.userID) {
        throw new Error('The key belongs to a different Zotero account. Restore the paired account key.');
      }
      const owner = db.prepare('SELECT user FROM zotero_sync_cache_owner WHERE id=1').get();
      if (owner?.user !== client.userID) {
        transaction(db, () => {
          db.exec(
            'DELETE FROM zotero_sync_cache; DELETE FROM zotero_sync_conflicts; DELETE FROM zotero_sync_bindings; DELETE FROM zotero_sync_checkpoint',
          );
          db.prepare('INSERT OR REPLACE INTO zotero_sync_cache_owner VALUES(1,?)').run(client.userID);
        });
      }
      const prior = cache(db);
      const checkpoint = db.prepare('SELECT version FROM zotero_sync_checkpoint WHERE user=?').get(
        client.userID,
      );
      const { remote, version } = await client.snapshot(
        prior,
        report,
        checkpoint ? Number(checkpoint.version) : undefined,
      );
      signal.throwIfAborted();
      const planSnapshot = transaction(db, () => {
        checkMountedImport(dir);
        const keys = new SyncKeys(db, client.userID);
        saveCache(db, prior, remote);
        db.prepare('INSERT OR REPLACE INTO zotero_sync_checkpoint VALUES(?,?)').run(client.userID, version);
        return { keys, entries: plan(db, keys, remote), version: webVersion(db) };
      });
      const { keys, entries } = planSnapshot;
      let localVersion = planSnapshot.version, cloudVersion = version;
      const checkLocal = () => {
        signal.throwIfAborted();
        checkMountedImport(dir);
        if (!state().enabled) throw new Error('Sync was disabled.');
        if (!ownsLease()) throw new LocalSyncChange('Another sync worker took over.');
        if (webVersion(db) !== localVersion) throw new LocalSyncChange();
      };
      const issues = entries.filter((e) => e.conflict);
      transaction(db, () => recordConflicts(db, entries));
      if (!s.approved) {
        if (
          !confirm || !preview || preview.user !== client.userID || preview.local !== localVersion ||
          preview.remote !== version
        ) {
          preview = { user: client.userID, local: localVersion, remote: version };
          const uploads = entries.filter((e) => !e.conflict && !same(e.next, e.remote)).length;
          const downloads = entries.filter((e) => !e.conflict && !same(e.next, e.local)).length;
          status = {
            ...status,
            phase: 'Review first sync',
            detail: client.username + ' · ' + downloads + ' to download, ' + uploads + ' to upload, ' +
              issues.length + ' to review. Select Sync to confirm.',
            review: true,
          };
          return;
        }
        transaction(db, () => {
          checkLocal();
          db.prepare('UPDATE zotero_sync_state SET account=?,approved=1 WHERE id=1').run(client.userID);
        });
        preview = undefined;
        status.review = false;
      }
      // Remote acknowledgments survive a local edit. Only the worker that still
      // owns the account's lease may advance them, even if an old response arrives late.
      const recordReceipt = (save: () => void) =>
        transaction(db, () => {
          if (!ownsLease()) throw new LocalSyncChange('Another sync worker took over.');
          save();
        });
      const saveBase = db.prepare('INSERT OR REPLACE INTO zotero_sync_base VALUES(?,?,?,?)');
      const saveRemote = db.prepare('INSERT OR REPLACE INTO zotero_sync_cache VALUES(?,?,?,?)');
      // An online ACK belongs to the snapshot that was sent. Persist it for every accepted
      // batch member before testing whether an import/rename invalidated the remaining NAS work.
      // Remote-only fields still waiting to be applied must remain visible on the next pull.
      function acknowledge(entry: Entry, row: RemoteObject | null) {
        const seen = entry.local, intended = entry.next;
        const online = row ? project(entry.kind, row.data) : null;
        if (online && seen && intended) {
          for (const field of Object.keys(changes(seen, intended))) {
            if (Object.hasOwn(seen, field)) online[field] = seen[field];
            else delete online[field];
          }
        }
        saveBase.run(entry.kind, entry.key, encode(seen), encode(online));
      }
      let count = 0;
      const uploaded = new Map<string, RemoteObject>();
      for (const [position, e] of entries.entries()) {
        checkLocal();
        if (e.conflict) continue;
        const { kind, key, id } = e;
        let nas = e.next, online = e.next, returned = e.row;
        // Retain recoverable items and file bytes when the other side emptied its trash.
        if (!nas && kind === 'items' && e.local) nas = { ...e.local, deleted: 1 };
        if (!online && kind === 'items' && e.remote) online = { ...e.remote, deleted: 1 };
        // Do not infer a deletion from an object that never existed on that side.
        if (!e.local && !e.next) nas = null;
        if (!e.remote && !e.next) online = null;
        if (!same(e.remote, online)) {
          report('Uploading changes', count, entries.length);
          const patch = online ? changes(e.remote || {}, online) : null;
          const tag = label(kind, key);
          if (uploaded.has(tag)) {
            returned = uploaded.get(tag);
            uploaded.delete(tag);
          } else if (patch && e.next) {
            const payload: Fields[] = [];
            const sending = new Map<string, Entry>();
            for (const next of entries.slice(position, position + 50)) {
              if (next.kind !== kind || next.conflict || !next.next || same(next.next, next.remote)) break;
              sending.set(next.key, next);
              payload.push({
                ...changes(next.remote || {}, next.next),
                key: next.key,
                version: next.row?.version || 0,
              });
            }
            const batch = await client.writeBatch(
              kind,
              payload,
              cloudVersion,
              (rows) =>
                recordReceipt(() => {
                  for (const [k, v] of rows) acknowledge(sending.get(k)!, v);
                }),
            );
            cloudVersion = batch.version;
            returned = batch.rows.get(key);
            for (const [k, v] of batch.rows) if (k !== key) uploaded.set(label(kind, k), v);
          } else {
            const result = await client.write(kind, key, patch, cloudVersion, e.row?.version || 0);
            recordReceipt(() => acknowledge(e, result.row));
            cloudVersion = result.version;
            returned = result.row || undefined;
          }
          checkLocal();
        }
        transaction(db, () => {
          checkLocal();
          let actual = nas;
          if (!same(e.local, nas)) {
            report('Applying changes', count, entries.length);
            const old = keys.convert(e.local || {}, id, false);
            const incoming = nas ? keys.convert(nas, id, false) : null;
            db.exec('UPDATE web_clock SET batch=version+1 WHERE id=1');
            if (!incoming) removeObject(db, kind, id, dir);
            else if (kind === 'collections') collectionWrite(db, id, changes(old, incoming), false);
            else {
              const patch = changes(old, incoming);
              if (e.row?.data.dateModified) patch.dateModified = e.row.data.dateModified;
              if (e.wrapper) {
                const wrapperData = JSON.parse(
                  String(db.prepare('SELECT data FROM items WHERE id=?').get(e.wrapper)!.data),
                );
                if (incoming?.parentItem) {
                  throw new Error('Review the standalone attachment move for ' + id + '.');
                }
                itemWrite(db, e.wrapper, patch, false, wrapperData, true);
                const overlay = db.prepare('SELECT data FROM web_file_data WHERE key=?').get(id);
                db.prepare('INSERT OR REPLACE INTO web_file_data VALUES(?,?)').run(
                  id,
                  encode({ ...JSON.parse(String(overlay?.data || '{}')), ...patch }),
                );
              } else {
                const saved = itemWrite(db, id, patch, false, e.source, true);
                actual = project(kind, { ...nas, dateAdded: saved.dateAdded || nas?.dateAdded });
              }
              if (typeof nas?.note === 'string' && typeof patch.note === 'string') {
                const flags = Array.from(
                  nas.note.matchAll(
                    /https?(?::\/\/|%3a%2f%2f)zotero\.org(?:\/users\/|%2fusers%2f)(local(?:\/|%2f)[\w-]+|\d+)(?:\/items\/|%2fitems%2f)[\w-]+/gi,
                  ),
                  (m) => m[1] === String(client.userID),
                );
                keys.notes.save(id, patch.note, flags);
              }
            }
            db.exec('UPDATE web_clock SET batch=NULL WHERE id=1');
          }
          // Record what each side actually acknowledged, including server normalization.
          saveBase.run(kind, key, encode(actual), encode(returned ? project(kind, returned.data) : null));
          if (returned) {
            remote[kind].set(key, returned);
            if (returned !== e.row) saveRemote.run(kind, key, returned.version, encode(returned.data));
          } else {
            remote[kind].delete(key);
            db.prepare('DELETE FROM zotero_sync_cache WHERE kind=? AND key=?').run(kind, key);
          }
          db.prepare('DELETE FROM zotero_sync_conflicts WHERE kind=? AND key=?').run(kind, key);
          localVersion = webVersion(db);
        });
        count++;
      }
      retryFileCleanup(db, dir);
      await options.afterWrite?.();
      checkLocal();
      if (config!.files) {
        await options.files?.(
          client,
          remote,
          keys,
          new Set(issues.map((e) => e.key)),
          report,
          {
            check: checkLocal,
            recordReceipt,
            published: () => {
              localVersion = webVersion(db);
            },
          },
        );
      }
      await options.afterWrite?.();
      const last = new Date().toISOString();
      transaction(db, () => {
        checkLocal();
        db.prepare('UPDATE zotero_sync_state SET last=? WHERE id=1').run(last);
      });
      status = {
        ...status,
        phase: issues.length ? 'Review needed' : 'Up to date',
        detail: issues.length ? issues.length + ' records held. ' + issues[0].conflict : '',
        done: 0,
        total: 0,
        last,
      };
      observed = localVersion;
    } finally {
      nextRun = Math.max(nextRun, client.waitUntil);
    }
  }
  function start(confirm = false) {
    if (active || closed || !status.enabled || Date.now() < nextRun) return;
    const lease = db.prepare(`INSERT INTO zotero_sync_lease VALUES(1,?,unixepoch()+60)
      ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires=excluded.expires WHERE expires<=unixepoch()`)
      .run(worker);
    if (!lease.changes) return;
    const ac = new AbortController();
    controller = ac;
    status.busy = true;
    const heartbeat = setInterval(() => {
      try {
        if (
          !state().enabled ||
          !db.prepare(
            'UPDATE zotero_sync_lease SET expires=unixepoch()+60 WHERE owner=? AND expires>unixepoch()',
          ).run(worker).changes
        ) ac.abort();
      } catch {
        ac.abort();
      }
    }, 15000);
    heartbeat.unref();
    retryPending = false;
    active = execute(confirm, ac.signal).catch((err) => {
      // A completed rename or import usually needs just one fresh plan. An active
      // mounted transfer or a continually changing library yields to the next tick.
      if (err instanceof LocalSyncChange && !ac.signal.aborted && ownsLease() && Date.now() >= nextRun) {
        return execute(false, ac.signal);
      }
      throw err;
    }).catch((err) => {
      if (ac.signal.aborted) return;
      const localBusy = err instanceof RetryMergeError || err instanceof LocalSyncChange;
      retryPending = true;
      status = {
        ...status,
        phase: localBusy ? 'Waiting to sync' : 'Sync paused',
        detail: err instanceof Error ? err.message : 'Unable to sync.',
        done: 0,
        total: 0,
      };
      nextRun = Math.max(
        nextRun,
        Date.now() +
          (localBusy
            ? options.interval ?? 5000
            : err instanceof CloudError && err.status === 412
            ? 5000
            : 60000),
      );
    }).finally(() => {
      clearInterval(heartbeat);
      db.prepare('DELETE FROM zotero_sync_lease WHERE owner=?').run(worker);
      status.busy = false;
      active = undefined;
      controller = undefined;
    });
  }
  let pollAt = 0;
  const tick = () => {
    if (closed) return;
    status.enabled = !!state().enabled;
    if (!status.enabled || active || (status.review && !retryPending) || Date.now() < nextRun) return;
    if (retryPending || Date.now() >= pollAt || webVersion(db) !== observed) {
      pollAt = Date.now() + 60000;
      start();
    }
  };
  const ticker = setInterval(tick, options.interval ?? 5000);
  ticker.unref();
  return {
    get status() {
      return { ...status };
    },
    enable(enabled: boolean) {
      db.prepare('UPDATE zotero_sync_state SET enabled=? WHERE id=1').run(Number(enabled));
      status.enabled = enabled;
      if (enabled) start();
      else {
        controller?.abort();
        status = { ...status, phase: 'Ready to sync', detail: '', review: false, done: 0, total: 0 };
        preview = undefined;
      }
    },
    run() {
      if (!status.enabled) throw new RequestError(409, 'Enable Zotero sync in Settings first.');
      start(status.review);
    },
    async settle() {
      await active;
    },
    async close() {
      closed = true;
      clearInterval(ticker);
      controller?.abort();
      await active;
    },
  };
}
