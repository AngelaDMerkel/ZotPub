import { activeAttachment, hasVerifiedFileReceipts, PreservedFileCopies } from './zotero-files.ts';
import { preserveCounterparts, rememberAnnotationEdits } from './zotero-counterparts.ts';
import { rewriteConnectorNote } from './connector.ts';
import { matchesKeeper, observeMergeHistory, replacements } from './zotero-merge-history.ts';
import { estimateTransfers } from './zotero-transfer-review.ts';
import { migrateRelationOwners, prepareLegacyChildren } from './zotero-legacy.ts';
import { type Entry, label, plan, recordConflicts, rejectionRevision } from './zotero-plan.ts';
import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { RequestError, RetryMergeError, transaction, verifyLibraryMount } from './library.ts';
import { checkMountedImport } from './strict-duplicates.ts';
import { collectionWrite, itemWrite, transferPendingMemberships } from './library-writer.ts';
import { removeObject } from './web-write.ts';
import { type WebKind, webVersion } from './web-versions.ts';
import { hasPendingFileWrites, existingManagedFile, retryFileCleanup } from './managed-files.ts';
import { currentIndex } from './web-read.ts';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { changes, type Data, fingerprint, kinds, libraryItemPrefix, LocalSyncChange, project, same, SyncKeys } from './zotero-data.ts';
import {
  CloudError,
  type Fields,
  type VerifiedGroup,
  type GroupPermissions,
  noGroupAccess,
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
  comparison?: {
    token: string;
    username: string;
    downloads: number;
    uploads: number;
    conflicts: number;
    matched: number;
    previousMerges: number;
    duplicateReferences: number;
    duplicateFiles: number;
    counterparts: number;
    inheritedGroups: { id: number; name: string }[];
    files: { downloads: number; uploads: number; bytes: number } | null;
  };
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
  libraryVersion: number,
  manual: boolean,
) => Promise<void>;
/** A metadata-only library can still report an unavailable file on a requested check. */
async function missingFileNotice(db: DatabaseSync, root: string, signal: AbortSignal) {
  const items = currentIndex(db).items;
  const paths = db.prepare(`SELECT id,path FROM attachments
    UNION ALL SELECT id,path FROM zotero_pdf_members
    UNION ALL SELECT id,path FROM zotero_pdf_bundles`).all();
  for (const [index, row] of paths.entries()) {
    if (index && index % 128 === 0) await yieldToRequests(undefined, { signal });
    if (!activeAttachment(items, String(row.id))) continue;
    try {
      existingManagedFile(root, String(row.path));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return `File missing for ${row.id} at ${row.path}. File sync is unavailable. Check the bind mount and restore the missing file from your NAS backup.`;
      }
      return `Cannot read ${row.path} for ${row.id}. Check the NAS mount and its permissions.`;
    }
  }
  return '';
}

const encode = JSON.stringify;
function databaseBusy(error: unknown) {
  const code = Number((error as { errcode?: number })?.errcode) & 255;
  return code === 5 || code === 6;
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
    CREATE TABLE IF NOT EXISTS zotero_sync_conflict_copies(kind TEXT,original TEXT,copy TEXT,signature TEXT,
      PRIMARY KEY(kind,original,signature),UNIQUE(kind,copy));
    CREATE TABLE IF NOT EXISTS zotero_sync_preserved_items(key TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS zotero_sync_attachment_forks(source TEXT PRIMARY KEY,sibling TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS zotero_sync_local_annotations(source TEXT NOT NULL,annotation TEXT NOT NULL,PRIMARY KEY(source,annotation));
    CREATE TABLE IF NOT EXISTS zotero_sync_merge_history(source TEXT,keeper TEXT,state TEXT NOT NULL,PRIMARY KEY(source,keeper));
    CREATE TABLE IF NOT EXISTS zotero_sync_retired_sources(key TEXT PRIMARY KEY,itemType TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS zotero_sync_merge_storage(source TEXT,keeper TEXT,md5 TEXT NOT NULL,PRIMARY KEY(source,keeper),
      FOREIGN KEY(source,keeper) REFERENCES zotero_sync_merge_history(source,keeper) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS zotero_sync_kept_parents(child TEXT,source TEXT,keeper TEXT,PRIMARY KEY(child,source,keeper),
      FOREIGN KEY(source,keeper) REFERENCES zotero_sync_merge_history(source,keeper) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS zotero_sync_rejections(kind TEXT,key TEXT,signature TEXT,reason TEXT,PRIMARY KEY(kind,key));
    CREATE TABLE IF NOT EXISTS zotero_sync_snapshot_names(id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,filename TEXT NOT NULL,contentType TEXT NOT NULL);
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

export function createZoteroSync(db: DatabaseSync, dir: string, config: SyncConfig | undefined, options: {
  fetcher?: typeof fetch;
  confirmGroupOnFirstSync?: boolean | (() => boolean);
  onVerifiedGroups?: (groups: VerifiedGroup[], userID: number) => void | Promise<void>;
  inheritedGroups?: () => { id: number; name: string }[];
  onGroupAccess?: (permissions: GroupPermissions) => void | Promise<void>;
  interval?: number;
  files?: FileSync;
  afterWrite?: () => Promise<void>;
} = {}) {
  if (!config) return;
  if (config.groupID !== undefined && (!Number.isSafeInteger(config.groupID) || config.groupID < 1)) {
    throw new Error('A positive Zotero group ID is required.');
  }
  const marked = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotpub_library_scope'").get();
  const identities = marked ? db.prepare('SELECT groupID FROM zotpub_library_scope').all() : [];
  if (marked && (identities.length !== 1 || identities[0].groupID !== config.groupID) ||
      config.groupID !== undefined && !marked) {
    throw new Error('The library directory belongs to a different Zotero sync scope.');
  }
  tables(db);
  const state = () => db.prepare('SELECT * FROM zotero_sync_state WHERE id=1').get()!;
  // A copied database or a misrouted service must never publish another
  // library's pending edits using an already approved sync identity.
  const scope = config.groupID === undefined ? 'personal' : 'groups/' + config.groupID;
  db.exec('CREATE TABLE IF NOT EXISTS zotero_sync_scope(id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL)');
  transaction(db, () => {
    const saved = db.prepare('SELECT scope FROM zotero_sync_scope WHERE id=1').get();
    if (saved && saved.scope !== scope || !saved && config.groupID !== undefined && state().approved) {
      throw new Error('The saved library is paired to a different Zotero sync scope.');
    }
    db.prepare('INSERT OR IGNORE INTO zotero_sync_scope VALUES(1,?)').run(scope);
  });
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
  let settled: { remote: number; readOnly: boolean; database: number; phase: string; detail: string } | undefined;
  let unavailableFile = '';
  const databaseVersion = () => Number(db.prepare('PRAGMA data_version').get()!.data_version);
  let preview: { token: string; signature: string } | undefined;
  const report = (phase: string, done: number, total: number) => {
    status = { ...status, phase, detail: '', done, total };
  };
  async function execute(confirm: string | undefined, signal: AbortSignal, manual: boolean) {
    const client = new ZoteroClient(config!, signal, options.fetcher);
    const checkOwner = () => {
      verifyLibraryMount(db, dir);
      signal.throwIfAborted();
      if (!ownsLease() || !state().enabled) throw new LocalSyncChange();
    };
    try {
      report('Checking for changes', 0, 0);
      checkMountedImport(dir);
      const s = state();
      try {
        await client.identifyAccount(Number(s.account) || undefined);
        checkOwner();
        if (!config!.groupID && options.onVerifiedGroups) {
          // Group discovery cannot prevent a verified personal account from syncing.
          let groups: VerifiedGroup[] = [];
          try { groups = await client.verifiedGroups(); } catch (error) {
            if (signal.aborted) throw error;
          }
          checkOwner();
          await options.onVerifiedGroups(groups, client.userID);
        }
      } catch (error) {
        if (!config!.groupID && options.onVerifiedGroups) await options.onVerifiedGroups([], Number(s.account) || client.userID);
        throw error;
      }
      await client.verifyLibrary();
      checkOwner();
      if (config!.groupID) await options.onGroupAccess?.(client.groupPermissions);
      const readOnly = !!config!.groupID && !client.groupPermissions.write;
      const owner = db.prepare('SELECT user FROM zotero_sync_cache_owner WHERE id=1').get();
      if (owner?.user !== client.userID) {
        transaction(db, () => {
          checkOwner();
          db.exec(
            'DELETE FROM zotero_sync_cache; DELETE FROM zotero_sync_merge_history; DELETE FROM zotero_sync_retired_sources; DELETE FROM zotero_sync_conflicts; DELETE FROM zotero_sync_bindings; DELETE FROM zotero_sync_checkpoint',
          );
          db.prepare('INSERT OR REPLACE INTO zotero_sync_cache_owner VALUES(1,?)').run(client.userID);
        });
      }
      let cached: RemoteLibrary | undefined;
      const readCache = () => cached ??= cache(db);
      const checkpoint = db.prepare('SELECT version FROM zotero_sync_checkpoint WHERE user=?').get(
        client.userID,
      );
      const snapshot = await client.snapshot(
        readCache,
        report,
        checkpoint ? Number(checkpoint.version) : undefined,
      );
      signal.throwIfAborted();
      const { version } = snapshot;
      async function fileNotice(phase: string, detail: string) {
        if (client.filesEnabled) unavailableFile = '';
        else if (manual || unavailableFile) unavailableFile = await missingFileNotice(db, dir, signal);
        return unavailableFile ? { phase:'Review needed', detail:[unavailableFile, detail].filter(Boolean).join(' ') } : {phase, detail};
      }
      const idle = () =>
        !client.filesEnabled && s.approved && settled?.remote === version &&
        settled.readOnly === readOnly && settled.database === databaseVersion() && observed === webVersion(db) &&
        !db.prepare('SELECT 1 FROM zotero_sync_conflicts WHERE choice IS NOT NULL LIMIT 1').get();
      if (!snapshot.remote && idle()) {
        retryFileCleanup(db, dir);
        await options.afterWrite?.();
        const last = new Date().toISOString();
        const done = transaction(db, () => {
          signal.throwIfAborted();
          checkMountedImport(dir);
          if (!ownsLease() || !state().enabled) throw new LocalSyncChange();
          if (!idle()) return false;
          db.prepare('UPDATE zotero_sync_state SET last=? WHERE id=1').run(last);
          return true;
        });
        if (done) {
          status = { ...status, ...await fileNotice(settled!.phase, settled!.detail), done: 0, total: 0, last };
          return;
        }
      }
      settled = undefined;
      const prior = readCache(), remote = snapshot.remote ?? prior;
      const planSnapshot = transaction(db, () => {
        checkOwner();
        checkMountedImport(dir);
        observeMergeHistory(db, libraryItemPrefix(client.userID, config!.groupID), prior, remote);
        saveCache(db, prior, remote);
        db.prepare('INSERT OR REPLACE INTO zotero_sync_checkpoint VALUES(?,?)').run(client.userID, version);
        const initialVersion = webVersion(db);
        if (!s.approved) db.exec('SAVEPOINT review_only');
        const keys = new SyncKeys(db, client.userID, remote, config!.groupID);
        if (!config!.groupID) for (const kind of kinds) migrateRelationOwners(db, keys, kind);
        prepareLegacyChildren(db, keys);
        let entries = plan(db, keys, remote, dir, client.filesEnabled);
        // Sign the original decisions. Simulated copy keys are random and
        // discarded with the savepoint until the comparison is confirmed.
        const inputs = !s.approved && entries.map((e) =>
          [e.kind, e.key, e.conflict, e.next, e.signature, e.counterpart]
        ).sort(([a, k], [b, j]) => String(a).localeCompare(String(b)) || String(k).localeCompare(String(j)));
        const created = new Set<string>();
        if (readOnly) {
          for (const e of entries) {
            if (!same(e.local, e.base?.local ?? null) && !same(e.local, e.remote)) {
              e.conflict = 'Local changes retained in this read-only Zotero group.';
            } else {
              e.next = e.remote;
              e.counterpart = undefined;
              e.localStorage = e.remoteStorage = undefined;
            }
          }
        } else {
          // The confirmation and preview use the same plan, including the
          // independent records and parent changes needed to preserve edits.
          rememberAnnotationEdits(db, keys, entries);
          while (preserveCounterparts(db, keys, entries, created)) entries = plan(db, keys, remote, dir, client.filesEnabled);
        }
        if (!s.approved) {
          const files = client.filesEnabled ? estimateTransfers(db, dir, keys, remote, entries) : null;
          const mergePrefix = keys.itemPrefix(true);
          const mergeHistory = (d: Data) =>
            d && !d.deleted && !d.parentItem && !['attachment', 'annotation', 'note'].includes(d.itemType) &&
            replacements(d, mergePrefix).size > 0;
          const uploads = entries.filter(e => !e.conflict && !same(e.next && { ...e.next, ...e.remoteStorage }, e.remote));
          const counts = {
            matched: entries.filter((e) =>
              e.local && e.remote && e.local.itemType === e.remote.itemType
            ).length,
            previousMerges: entries.filter((e) =>
              e.kind === 'items' && (mergeHistory(e.local) || mergeHistory(e.remote))
            ).length,
            duplicateReferences: uploads.filter(e => e.overlap === 'reference' && !created.has(label(e.kind, e.id))).length,
            duplicateFiles: uploads.filter(e => e.overlap === 'attachment' && !created.has(label(e.kind, e.id))).length,
            counterparts: created.size,
            uploads: uploads.length,
            downloads: entries.filter(e => !e.conflict && !same(e.next && { ...e.next, ...e.localStorage }, e.local)).length,
            conflicts: entries.filter(e => e.conflict).length,
            inheritedGroups: config!.groupID ? [] : options.inheritedGroups?.() ?? [],
          };
          const signature = fingerprint(
            client.userID,
            initialVersion,
            version,
            files,
            counts,
            inputs,
          );
          const inherited = options.confirmGroupOnFirstSync;
          const confirmedGroup = !!config!.groupID && (typeof inherited === 'function' ? inherited() : inherited === true);
          if (!confirmedGroup && (!confirm || confirm !== preview?.token || signature !== preview.signature)) {
            checkOwner();
            db.exec('ROLLBACK TO review_only; RELEASE review_only');
            if (preview?.signature !== signature) preview = { signature, token: randomUUID() };
            const comparison = {
              token: preview.token,
              username: client.username,
              ...counts,
              files: files && { downloads: files.downloads, uploads: files.uploads, bytes: files.bytes },
            };
            status = {
              ...status,
              phase: 'Review first sync',
              detail: 'Open the comparison to confirm.',
              review: true,
              comparison,
            };
            return null;
          }
          db.exec('RELEASE review_only');
          checkOwner();
          db.prepare('UPDATE zotero_sync_state SET account=?,approved=1 WHERE id=1').run(client.userID);
          preview = undefined;
          status.review = false;
          delete status.comparison;
        }
        checkOwner();
        recordConflicts(db, entries);
        return { keys, entries, version: webVersion(db), database: databaseVersion() };
      });
      if (!planSnapshot) return;
      const { keys, entries } = planSnapshot;
      let localVersion = planSnapshot.version, cloudVersion = version;
      const issues = entries.filter((e) => e.conflict);
      const checkLocal = () => {
        verifyLibraryMount(db, dir);
        signal.throwIfAborted();
        checkMountedImport(dir);
        if (!state().enabled) throw new Error('Sync was disabled.');
        if (!ownsLease() || webVersion(db) !== localVersion) throw new LocalSyncChange();
      };
      // Remote acknowledgments survive a local edit. Only the worker that still
      // owns the account's lease may advance them, even if an old response arrives late.
      const recordReceipt = (save: () => void) =>
        transaction(db, () => {
          if (!ownsLease()) throw new LocalSyncChange('Another sync worker took over.');
          save();
        });
      const saveBase = db.prepare('INSERT OR REPLACE INTO zotero_sync_base VALUES(?,?,?,?)');
      const saveRemote = db.prepare('INSERT OR REPLACE INTO zotero_sync_cache VALUES(?,?,?,?)');
      const receiptsWithArchiveHash = client.filesEnabled && db.prepare(
        "SELECT 1 FROM pragma_table_info('zotero_sync_files') WHERE name='archiveMD5'",
      ).get();
      const verifiedFormat = receiptsWithArchiveHash
        ? "(format='plain' OR (format IN ('archive','working','wrapped') AND length(archiveMD5)=32 AND archiveMD5 NOT GLOB '*[^0-9a-f]*'))"
        : "format='plain'";
      const advanceFileVersion = client.filesEnabled && hasVerifiedFileReceipts(db)
        ? db.prepare(`UPDATE zotero_sync_files SET version=? WHERE key=? AND version=? AND md5=? AND mtime IS ? AND ${verifiedFormat}`)
        : undefined;
      // An online ACK belongs to the snapshot that was sent. Persist it for every accepted
      // batch member before testing whether an import/rename invalidated the remaining NAS work.
      // Remote-only fields still waiting to be applied must remain visible on the next pull.
      function acknowledge(entry: Entry, row: RemoteObject | null) {
        const seen = entry.local, intended = entry.next && { ...entry.next, ...entry.localStorage };
        const online = row ? project(entry.kind, row.data) : null;
        if (online && seen && intended) {
          for (const field of Object.keys(changes(seen, intended))) {
            if (Object.hasOwn(seen, field)) online[field] = seen[field];
            else delete online[field];
          }
        }
        saveBase.run(entry.kind, entry.key, encode(seen), encode(online));
        const before = entry.row;
        // A version-guarded metadata write preserves the file we previously
        // verified when its storage fields are identical on the accepted record.
        if (
          advanceFileVersion && row?.data.itemType === 'attachment' && before && row.data.md5 &&
          ['md5', 'mtime', 'filename', 'linkMode', 'contentType'].every((field) =>
            row.data[field] === before.data[field]
          )
        ) {
          advanceFileVersion.run(
            row.version,
            row.key,
            before.version,
            row.data.md5,
            Number(row.data.mtime) || null,
          );
        }
      }
      const held = new Set(issues.map((e) => label(e.kind, e.key)));
      function dependencies(e: Entry) {
        const d = e.next;
        return [...(d?.collections || []), d?.parentCollection].filter(Boolean).map((k) =>
          label('collections', k)
        )
          .concat(d?.parentItem ? [label('items', d.parentItem)] : [])
          .concat((e.keeperChecks || []).map(check => label('items', check.key)));
      }
      function verifyKeepers(e: Entry) {
        for (const check of e.keeperChecks || []) {
          const keeper = remote.items.get(check.key);
          if (!keeper || !matchesKeeper(check, project('items', keeper.data))) {
            throw new LocalSyncChange('Refreshing the acknowledged merge survivor.');
          }
        }
      }
      function rejectEntry(e: Entry, error: CloudError) {
        e.conflict = error.message;
        e.signature = fingerprint(e.conflict, e.local, e.remote);
        held.add(label(e.kind, e.key));
        recordReceipt(() => {
          db.prepare('INSERT OR REPLACE INTO zotero_sync_rejections VALUES(?,?,?,?)').run(
            e.kind,
            e.key,
            rejectionRevision(e.local, e.remote, e.row?.version, e.mergeTarget),
            e.conflict!,
          );
          db.prepare('INSERT OR REPLACE INTO zotero_sync_conflicts VALUES(?,?,?,?,?,?,NULL)').run(
            e.kind,
            e.key,
            e.signature!,
            e.conflict!,
            encode(e.local),
            encode(e.remote),
          );
        });
        issues.push(e);
      }
      let count = 0;
      const uploaded = new Map<string, RemoteObject>();
      for (const [position, e] of entries.entries()) {
        checkLocal();
        if (e.conflict) continue;
        if (e.verifyMergeFile && !e.verifyMergeFile()) throw new LocalSyncChange('The merged file edition changed.');
        const pending = dependencies(e).find((dep) => held.has(dep));
        if (pending) {
          e.conflict = 'Waiting for ' + pending;
          held.add(label(e.kind, e.key));
          issues.push(e);
          continue;
        }
        verifyKeepers(e);
        const { kind, key, id } = e;
        let nas = e.next, online = e.next, returned = e.row;
        // Retain recoverable items and file bytes when the other side emptied its trash.
        if (nas && e.localStorage) nas = { ...nas, ...e.localStorage };
        if (online && e.remoteStorage) online = { ...online, ...e.remoteStorage };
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
              if (
                next.kind !== kind || next.conflict || !next.next ||
                same({ ...next.next, ...next.remoteStorage }, next.remote) || dependencies(next).some((dep) =>
                  held.has(dep) || sending.has(dep.split('/')[1]) && dep.startsWith(kind + '/')
                )
              ) {
                break;
              }
              verifyKeepers(next);
              if (next.verifyMergeFile && !next.verifyMergeFile()) throw new LocalSyncChange('The merged file edition changed.');
              sending.set(next.key, next);
              payload.push({
                ...changes(next.remote || {}, { ...next.next, ...next.remoteStorage }),
                ...(kind === 'items' && !next.row && next.modified &&
                    Number.isFinite(Date.parse(next.modified))
                  ? { dateModified: new Date(next.modified!).toISOString().replace(/\.\d{3}Z$/, 'Z') }
                  : {}),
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
              (k, error) => rejectEntry(sending.get(k)!, error),
            );
            cloudVersion = batch.version;
            returned = batch.rows.get(key);
            for (const [k, v] of batch.rows) if (k !== key) uploaded.set(label(kind, k), v);
            if (e.conflict) continue;
          } else {
            let result;
            try {
              result = await client.write(kind, key, patch, cloudVersion, e.row?.version || 0);
            } catch (error) {
              if (error instanceof CloudError && [400, 413, 422].includes(error.status)) {
                rejectEntry(e, error);
                continue;
              }
              throw error;
            }
            recordReceipt(() => acknowledge(e, result.row));
            cloudVersion = result.version;
            returned = result.row || undefined;
          }
          checkLocal();
        }
        try {
          transaction(db, () => {
            checkLocal();
            if (e.verifyMergeFile && !e.verifyMergeFile()) throw new LocalSyncChange('The merged file edition changed.');
            if (e.watchedUploads && hasPendingFileWrites(db, e.watchedUploads)) {
              throw new LocalSyncChange('A browser upload started during the merge.');
            }
            if (e.pendingMembershipTarget && (!nas || nas.deleted) && (!online || online.deleted)) {
              transferPendingMemberships(db, [id], e.pendingMembershipTarget);
            }
            let actual = nas;
            if (!same(e.local, nas)) {
              report('Applying changes', count, entries.length);
              const old = keys.convert(e.local || {}, id, false, kind);
              const incoming = nas ? keys.convert(nas, id, false, kind) : null;
              db.exec('UPDATE web_clock SET batch=version+1 WHERE id=1');
              if (!incoming) removeObject(db, kind, id, dir);
              else if (kind === 'collections') collectionWrite(db, id, changes(old, incoming), false);
              else {
                const patch = changes(old, incoming);
                if (
                  db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_zip_formats'").get() &&
                  db.prepare('SELECT 1 FROM zotero_zip_formats WHERE id=? AND primaryPath IS NOT NULL').get(
                    id,
                  ) &&
                  ('filename' in patch || 'contentType' in patch)
                ) {
                  db.prepare('INSERT OR REPLACE INTO zotero_sync_snapshot_names VALUES(?,?,?)').run(
                    id,
                    String(incoming.filename || ''),
                    String(incoming.contentType || ''),
                  );
                }
                if (e.row?.data.dateModified) patch.dateModified = e.row.data.dateModified;
                if (e.wrapper) {
                  const wrapperData = JSON.parse(
                    String(db.prepare('SELECT data FROM items WHERE id=?').get(e.wrapper)!.data),
                  );

                  itemWrite(db, e.wrapper, patch, false, wrapperData, true);
                  const overlay = db.prepare('SELECT data FROM web_file_data WHERE key=?').get(id);
                  const fileData = { ...JSON.parse(String(overlay?.data || '{}')), ...patch };
                  delete fileData.parentItem;
                  delete fileData.collections;
                  db.prepare('INSERT INTO library_file_metadata_write VALUES(?,?)').run(id, encode(fileData));
                } else {
                  const saved = itemWrite(db, id, patch, false, e.source, true);
                  actual = project(kind, { ...nas, dateAdded: saved.dateAdded || nas?.dateAdded });
                }
                if (e.redirectedNote && typeof old.note === 'string' && typeof patch.note === 'string') {
                  rewriteConnectorNote(db, id, e.source?.note ?? old.note, patch.note);
                }
                if (!config!.groupID && typeof nas?.note === 'string' && typeof patch.note === 'string') {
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
            if (e.retiredSourceType && (!nas || nas.deleted) && (!returned || returned.data.deleted)) {
              db.prepare('INSERT OR REPLACE INTO zotero_sync_retired_sources VALUES(?,?)').run(key, e.retiredSourceType);
            }
            if (e.keptMerges) {
              const save = db.prepare('INSERT OR IGNORE INTO zotero_sync_kept_parents VALUES(?,?,?)');
              for (const [source, keeper] of e.keptMerges) save.run(key, source, keeper);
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
            db.prepare('DELETE FROM zotero_sync_rejections WHERE kind=? AND key=?').run(kind, key);
            localVersion = webVersion(db);
          });
        } catch (error) {
          const code = Number((error as { status?: number }).status);
          if (![400, 413, 422].includes(code)) throw error;
          e.row = returned;
          e.remote = returned ? project(kind, returned.data) : null;
          rejectEntry(
            e,
            new CloudError(code, 'NAS rejected ' + kind + '/' + key + ': ' + (error as Error).message),
          );
          continue;
        }
        count++;
      }
      transaction(db, () => {
        checkLocal();
        recordConflicts(db, entries);
      });
      if (entries.some(e => !e.conflict && e.deferredLinks?.some(check => {
        const keeper = remote.items.get(check.key);
        return !held.has(label('items', check.key)) && keeper && matchesKeeper(check, project('items', keeper.data));
      }))) throw new LocalSyncChange('Applying citations to the acknowledged merge survivors.');
      retryFileCleanup(db, dir);
      await options.afterWrite?.();
      checkLocal();
      const localCopies = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_sync_attachment_forks'").get() &&
        db.prepare('SELECT 1 FROM zotero_sync_attachment_forks LIMIT 1').get();
      if (client.filesEnabled || localCopies) {
        await options.files?.(
          client,
          remote,
          keys,
          new Set(issues.filter((e) => e.kind === 'items').map((e) => e.key)),
          report,
          {
            check: checkLocal,
            recordReceipt,
            published: () => {
              localVersion = webVersion(db);
            },
          },
          cloudVersion,
          manual,
        ).catch(async error => {
          if (error instanceof PreservedFileCopies) await options.afterWrite?.();
          throw error;
        });
      }
      await options.afterWrite?.();
      if (client.filesEnabled && entries.some(e => e.waitingForFile)) {
        const receipt = db.prepare('SELECT version FROM zotero_sync_files WHERE key=?');
        if (entries.some(e => e.waitingForFile && receipt.get(e.waitingForFile.key)?.version === e.waitingForFile.version)) {
          throw new LocalSyncChange('Using the verified replacement file edition.');
        }
      }
      const last = new Date().toISOString();
      transaction(db, () => {
        checkLocal();
        db.prepare('UPDATE zotero_sync_state SET last=? WHERE id=1').run(last);
      });
      status = {
        ...status,
        phase: issues.length ? 'Review needed' : 'Up to date',
        detail: [issues.length ? issues.length + ' records held. ' + issues[0].conflict : '',
          readOnly ? 'This Zotero group is read-only.' : '',
          config!.files && !client.filesEnabled ? 'Attachment files need file access on the Zotero key.' : '']
          .filter(Boolean).join(' '),
        done: 0,
        total: 0,
        last,
      };
      observed = localVersion;
      if (!client.filesEnabled && entries.every(entry => entry.conflict && !entry.recheckFiles)) {
        settled = {
          remote: version,
          readOnly,
          database: planSnapshot.database,
          phase: status.phase,
          detail: status.detail,
        };
      }
      Object.assign(status, await fileNotice(status.phase, status.detail));
    } catch (error) {
      if (config!.groupID && (!client.groupPermissions.read || error instanceof CloudError && [401,403].includes(error.status))) {
        await options.onGroupAccess?.(noGroupAccess());
      }
      throw error;
    } finally {
      nextRun = Math.max(nextRun, client.waitUntil);
    }
  }
  function deferDatabase(error: unknown) {
    const busy = databaseBusy(error);
    retryPending = true;
    status = {
      ...status,
      phase: busy ? 'Waiting to sync' : 'Sync paused',
      detail: busy ? 'Waiting for the library database.' : String(error),
      done: 0,
      total: 0,
    };
    nextRun = Math.max(nextRun, Date.now() + (busy ? options.interval ?? 5000 : 60000));
  }
  function start(confirm?: string, manual = false) {
    if (active || closed || !status.enabled || Date.now() < nextRun) return;
    try {
      const lease = db.prepare(`INSERT INTO zotero_sync_lease VALUES(1,?,unixepoch()+60)
        ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires=excluded.expires WHERE owner=excluded.owner OR expires<=unixepoch()`)
        .run(worker);
      if (!lease.changes) return;
    } catch (error) {
      deferDatabase(error);
      return;
    }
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
    async function run() {
      // A concurrent NAS edit and the publication of its version copy can each
      // require one new metadata snapshot. Bound retries independently.
      let retryEdit = true, retryCopies = true;
      for (;;) {
        try {
          await execute(confirm, ac.signal, manual);
          return;
        } catch (error) {
          if (ac.signal.aborted || !ownsLease() || Date.now() < nextRun) throw error;
          if (error instanceof PreservedFileCopies && retryCopies) retryCopies = false;
          else if (error instanceof LocalSyncChange && retryEdit) retryEdit = false;
          else throw error;
          confirm = undefined;
        }
      }
    }
    active = run().catch((err) => {
      if (ac.signal.aborted) return;
      const localBusy = err instanceof RetryMergeError || err instanceof LocalSyncChange || databaseBusy(err);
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
      try {
        db.prepare('DELETE FROM zotero_sync_lease WHERE owner=?').run(worker);
      } catch (error) {
        deferDatabase(error);
      }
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
  const ticker = setInterval(() => {
    try {
      tick();
    } catch (error) {
      deferDatabase(error);
    }
  }, options.interval ?? 5000);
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
        delete status.comparison;
      }
    },
    run(reviewToken?: string) {
      if (!status.enabled) throw new RequestError(409, 'Enable Zotero sync in Settings first.');
      start(reviewToken, true);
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
