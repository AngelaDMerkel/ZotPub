import type { DatabaseSync } from 'node:sqlite';
import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import { sourceMergeTargets } from './zotero-merge-history.ts';
import { nearDuplicateKeys } from './duplicate-matching.ts';
import { MissingCompanionError, bundleFiles, pdfBundle } from './pdf-bundle.ts';
import { existingManagedFile } from './managed-files.ts';
import { currentStamp } from './zotero-files.ts';
import { currentIndex, schema } from './web-read.ts';
import type { WebKind } from './web-versions.ts';
import { type Baseline, type Data, kinds, project, reconcile, same, SyncKeys } from './zotero-data.ts';
import type { Fields, RemoteLibrary, RemoteObject } from './zotero-client.ts';

export type Entry = {
  kind: WebKind;
  key: string;
  id: string;
  local: Data;
  remote: Data;
  row?: RemoteObject;
  source?: Fields;
  modified?: string;
  wrapper?: string;
  localStorage?: Fields;
  remoteStorage?: Fields;
  next: Data;
  base?: Baseline;
  conflict?: string;
  signature?: string;
  overlap?: 'reference' | 'attachment';
  mergeTarget?: string;
  awaitingKeeper?: { key: string; fields: string[] };
  keptParent?: [source: string, keeper: string];
  counterpart?: { data: Fields; side: 'local' | 'remote'; mergeFrom?: string; stagingParent?: string };
};
type Objects = Record<WebKind, Map<string, Fields>>;

export const label = (kind: WebKind, key: string) => kind + '/' + key;
const encode = (v: unknown) => JSON.stringify(v);
export function fingerprint(...values: unknown[]) {
  return createHash('sha256').update(encode(values)).digest('hex');
}
export function rejectionRevision(local: Data, remote: Data, version?: number, mergeTarget?: string) {
  return mergeTarget ? fingerprint(local, remote, version, mergeTarget) : fingerprint(local, remote, version);
}
function applyBindings(db: DatabaseSync, keys: SyncKeys, remote: RemoteLibrary) {
  const held = new Map<string, string[]>();
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_import_matches'").get()) return held;
  const candidates = new Map<string, string[]>();
  const localItems = currentIndex(db).items;
  for (const r of db.prepare('SELECT source,target FROM zotero_import_matches ORDER BY source').iterate()) {
    const source = String(r.source), target = String(r.target);
    if (source === target || !remote.items.has(source) || !localItems.has(target)) continue;
    const matches = candidates.get(target) || [];
    matches.push(source);
    candidates.set(target, matches);
  }
  for (const [target, matches] of candidates) {
    const key = keys.cloud('items', target);
    if (
      remote.items.has(key) ||
      db.prepare("SELECT 1 FROM zotero_sync_base WHERE kind='items' AND key=?").get(key)
    ) continue;
    const source = matches[0], owner = keys.reverse.items.get(source);
    if (matches.length !== 1 || localItems.has(source) || (owner && owner !== source)) {
      held.set(target, matches);
      continue;
    }
    db.prepare("INSERT OR IGNORE INTO zotero_sync_bindings VALUES('items',?,?)").run(target, matches[0]);
    const saved = db.prepare("SELECT remote FROM zotero_sync_bindings WHERE kind='items' AND local=?").get(
      target,
    );
    if (saved?.remote === matches[0]) keys.bind('items', target, matches[0]);
  }
  return held;
}

export function plan(db: DatabaseSync, keys: SyncKeys, remote: RemoteLibrary, dir: string) {
  const importHolds = applyBindings(db, keys, remote);
  for (const kind of kinds) for (const k of remote[kind].keys()) keys.local(kind, k);
  const index = currentIndex(db);
  const ambiguousNotes = new Set<string>();
  const local: Objects = { items: new Map(), collections: new Map() };
  const retired = new Set<string>(),
    wrappers = new Map<string, string>(),
    payloads = new Map<string, string>();
  const dates = new Map<string, Fields>();
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_source_dates'").get()) {
    for (const r of db.prepare('SELECT id,fields FROM zotero_source_dates').iterate()) {
      dates.set(String(r.id), JSON.parse(String(r.fields)));
    }
  }
  const packages = new Map<string, Fields>();
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_zip_formats'").get()) {
    for (
      const pkg of db.prepare(
        'SELECT z.*,n.filename AS logicalName,n.contentType AS logicalType FROM zotero_zip_formats z LEFT JOIN zotero_sync_snapshot_names n ON n.id=z.id WHERE z.primaryPath IS NOT NULL',
      ).iterate()
    ) {
      packages.set(String(pkg.id), {
        filename: pkg.logicalName || basename(String(pkg.primaryPath)),
        contentType: pkg.logicalType || pkg.contentType,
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
            parentItem: parent.parentItem || false,
            collections: parent.parentItem ? [] : parent.collections,
          };
        } else if (raw.itemType === 'note' && wrappers.has(raw.parentItem)) {
          raw = {
            ...raw,
            parentItem: index.items.get(raw.parentItem)?.data.parentItem || false,
            relations: {
              ...raw.relations,
              'dc:relation': [
                ...new Set(
                  [].concat(
                    raw.relations?.['dc:relation'] || [],
                    keys.itemPrefix(false) + wrappers.get(raw.parentItem),
                  ),
                ),
              ],
            },
          };
        }
        if (packages.has(id)) raw = { ...raw, ...packages.get(id) };
      }
      if (dates.has(id)) {
        raw = { ...raw };
        for (const [field, value] of Object.entries(dates.get(id)!)) {
          if (raw[field] === value && typeof value === 'string') {
            raw[field] = value.replace(/^\d{4}-\d\d-\d\d (?=.)/, '');
          }
        }
      }
      const data = project(kind, keys.convert(raw, id, true, kind, () => ambiguousNotes.add(id)));
      local[kind].set(keys.cloud(kind, id), data);
      for (const uri of data.relations?.['dc:replaces'] || []) {
        const prefix = keys.itemPrefix(true);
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
    remoteHashes = new Set<string>();
  for (const row of remote.items.values()) {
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
  const { cloudRetired, survivors, unpublished, awaitingKeeper } = sourceMergeTargets(db, keys, remote, local.items, bases, retired);
  const keptParents = new Set(db.prepare('SELECT * FROM zotero_sync_kept_parents').all().map(
    row => [row.child, row.source, row.keeper].join('/'),
  ));
  function targetParent(key: string, data: Data) {
    if (!data?.parentItem || data.deleted) return;
    const keep = survivors.get(data.parentItem);
    if (keep && !keptParents.has([key, data.parentItem, keep].join('/'))) return keep;
  }
  function redirect(key: string, data: Data): Data {
    const keep = targetParent(key, data);
    return keep ? { ...data, parentItem: keep } : data;
  }
  const removedParentsWithEdits = new Set<string>();
  const retiredWithLocalEdits = new Map<string, string[]>();
  const editedFiles = new Map<string, string>();
  const acknowledged =
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_sync_files'").get()
      ? db.prepare(
        'SELECT f.*,d.stamp,d.sha AS hashed FROM zotero_sync_files f LEFT JOIN zotero_sync_digests d ON d.key=? WHERE f.key=?',
      )
      : undefined;
  const recordedTitle = db.prepare(`SELECT coalesce(f.data->>'$.title',i.data->>'$.title') AS title
    FROM attachments a LEFT JOIN items i ON i.id=a.id LEFT JOIN web_file_data f ON f.key=a.id WHERE a.id=?`);
  function retiredAncestors(key: string, parent: (k: string) => string | undefined) {
    const roots: string[] = [], seen = new Set<string>();
    let ancestor: string | undefined = key;
    while (ancestor && !seen.has(ancestor)) {
      if (cloudRetired.has(ancestor)) roots.push(ancestor);
      seen.add(ancestor);
      ancestor = parent(ancestor);
    }
    return roots;
  }
  for (const [key, data] of local.items) {
    if (data.deleted) continue;
    const base = bases.get(label('items', key));
    const online = remote.items.get(key);
    const removedFile = data.itemType === 'attachment' && base?.remote && !base.remote.deleted &&
      (!online || online.data.deleted) && acknowledged;
    if (!cloudRetired.size && !removedFile) continue;
    // Materializing downloaded bytes gives an untitled attachment a filename
    // as its display title. That display fallback is not a local edit that
    // should fork an attachment immediately after Zotero deleted it.
    if (removedFile && !base?.local?.title && !base?.remote?.title) {
      const id = keys.local('items', key);
      if (data.title && data.title === index.files.get(id)?.name && recordedTitle.get(id)?.title == null) {
        delete data.title;
      }
    }
    const modified = !same(data, base?.local);
    if (!modified && data.itemType !== 'attachment') continue;
    const roots = retiredAncestors(key, (k) => local.items.get(k)?.parentItem);
    if (!roots.length && !removedFile) continue;
    if (data.itemType === 'attachment') {
      const id = keys.local('items', key), file = index.files.get(id), online = remote.items.get(key);
      if (
        file && (!online || online.data.deleted ||
          retiredAncestors(key, (k) => remote.items.get(k)?.data.parentItem).some((k) =>
            remote.items.get(k)?.data.deleted
          ))
      ) {
        const receipt = acknowledged?.get(id, key);
        try {
          const primary = existingManagedFile(dir, file.path), bundle = pdfBundle(db, id, dir);
          const stamp = bundle ? bundleFiles(dir, primary, bundle).stamp : currentStamp(primary);
          if (stamp && (receipt?.stamp !== stamp || receipt?.hashed !== receipt?.sha)) {
            editedFiles.set(key, stamp);
          }
        } catch (error) {
          // Loss of a local directory entry provides no evidence of an edit
          // that could supersede an explicit deletion from Zotero.
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof MissingCompanionError)) {
            editedFiles.set(key, 'unverified');
          }
        }
      }
    }
    if (!modified && !editedFiles.has(key)) continue;
    const evidence = fingerprint(key, data, editedFiles.get(key));
    for (const root of roots) {
      if (survivors.has(root)) {
        // A highlight may be the only edit when its attachment was also
        // removed online. Preserve that attachment before publishing the child.
        let child = key, parent = data.parentItem;
        while (parent && parent !== root) {
          const onlineChild = remote.items.get(child)?.data;
          if (onlineChild && !onlineChild.deleted && onlineChild.parentItem !== parent) {
            const nasEdition = reconcile(local.items.get(child)!, project('items', onlineChild),
              bases.get(label('items', child)), 'local').data;
            if (nasEdition?.parentItem === onlineChild.parentItem) break;
          }
          const row = remote.items.get(parent);
          if (row ? row.data.deleted : bases.get(label('items', parent))?.remote) {
            removedParentsWithEdits.add(parent);
          }
          child = parent;
          parent = local.items.get(child)?.parentItem;
        }
        continue;
      }
      const edits = retiredWithLocalEdits.get(root) || [];
      edits.push(evidence);
      retiredWithLocalEdits.set(root, edits);
    }
  }
  const unpublishedTrash = new Set<string>();
  function underUnpublishedTrash(key: string) {
    const path = new Set<string>();
    let k: string | undefined = key;
    for (;;) {
      if (!k || path.has(k) || survivors.has(k)) return false;
      if (unpublished.has(k) || unpublishedTrash.has(k)) break;
      const item = local.items.get(k);
      if (!item) return false;
      path.add(k);
      const baseline = bases.get(label('items', k));
      if (item.deleted && (!baseline?.remote || baseline.local?.deleted && baseline.remote.deleted)) break;
      k = item.parentItem;
    }
    for (const id of path) unpublishedTrash.add(id);
    return true;
  }
  const rejections = new Map(
    db.prepare('SELECT * FROM zotero_sync_rejections').all().map(
      (row) => [label(row.kind as WebKind, String(row.key)), row],
    ),
  );
  const entries = new Map<string, Entry>();
  for (const kind of kinds) {
    const known = [...bases.keys()].filter((k) => k.startsWith(kind + '/')).map((k) => k.split('/')[1]);
    for (const key of new Set([...remote[kind].keys(), ...local[kind].keys(), ...known])) {
      const id = keys.local(kind, key),
        l = local[kind].get(key) || null,
        row = remote[kind].get(key),
        r = row ? project(kind, row.data) : null;
      if (l && r && kind === 'items') {
        for (const field of schema.itemTypes[l.itemType]?.nativeDates || []) {
          if (Object.hasOwn(dates.get(id) || {}, field)) continue;
          const value = l[field];
          if (typeof value === 'string' && /^\d{4}-\d\d-\d\d /.test(value) && value.slice(11) === r[field]) {
            const original = { ...dates.get(id), [field]: value };
            db.exec(
              'CREATE TABLE IF NOT EXISTS zotero_source_dates(id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE, fields TEXT NOT NULL)',
            );
            db.prepare(
              'INSERT INTO zotero_source_dates VALUES(?,?) ON CONFLICT(id) DO UPDATE SET fields=excluded.fields',
            ).run(id, JSON.stringify(original));
            dates.set(id, original);
            l[field] = r[field];
          }
        }
      }
      const tag = label(kind, key), base = bases.get(tag);
      const mergeParent = kind === 'items' ? targetParent(key, l) || targetParent(key, r) : undefined;
      const reviewItem = kind === 'items' && (mergeParent || ambiguousNotes.has(id) ||
        editedFiles.has(key) || removedParentsWithEdits.has(key));
      if (base && !reviewItem && same(base.local, l) && same(base.remote, r)) continue;
      if (!r && l?.deleted && (!base || !base.remote && base.local?.deleted)) continue; // Never publish previously unlinked trash.
      let localStorage: Fields | undefined, remoteStorage: Fields | undefined;
      const storageFields = ['linkMode', 'filename', 'path'];
      const strip = (data: Data) =>
        data && Object.fromEntries(Object.entries(data).filter(([k]) => !storageFields.includes(k)));
      const storage = (data: Fields) =>
        Object.fromEntries(storageFields.filter((k) => k in data).map((k) => [k, data[k]]));
      if (
        kind === 'items' && l?.itemType === 'attachment' && r?.itemType === 'attachment' &&
        l.linkMode !== r.linkMode
      ) {
        localStorage = storage(l);
        remoteStorage = storage(r);
      }
      // Compare live records using the same parent identity on both sides and
      // in their common baseline. Keep raw records for writes and tombstones.
      const equivalentParents = mergeParent && l && r && !l.deleted && !r.deleted;
      const comparison = (data: Data) => {
        const record = equivalentParents ? redirect(key, data) : data;
        return localStorage ? strip(record) : record;
      };
      const decide = (choice?: 'local' | 'remote') => reconcile(
        comparison(l), comparison(r), base && { local: comparison(base.local), remote: comparison(base.remote) }, choice,
      );
      if (kind === 'items' && l && !r && !base?.remote && underUnpublishedTrash(key)) continue;
      const decision = decide();
      if (mergeParent) decision.data = redirect(key, decision.data);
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
      if (!base && kind === 'items' && l && !r && importHolds.has(id)) {
        reason = 'Possible duplicate: prior imports matched ' + importHolds.get(id)!.join(', ');
      }
      if (kind === 'items' && l && !l.deleted && survivors.has(key)) {
        decision.data = r;
        reason = undefined;
      } else if (
        kind === 'items' && l && !l.deleted && cloudRetired.has(key) &&
        (!r || r.deleted) && (!base || retiredWithLocalEdits.has(key))
      ) {
        reason = 'This key was merged online: reconcile it with the surviving reference';
      }
      if (kind === 'items' && l && !l.deleted && removedParentsWithEdits.has(key)) {
        reason = 'A locally edited child still needs its removed parent';
      }
      if (kind === 'items' && l && !l.deleted && editedFiles.has(key) && (!r || r.deleted)) {
        reason = 'The NAS file changed during an online removal';
      }
      if (kind === 'items' && (!l || l.deleted) && r?.itemType === 'attachment' && !r.deleted && base?.remote && !base.remote.deleted) {
        const prior = acknowledged?.get(id, key);
        if (prior && row?.data.md5 && (row.data.md5 !== prior.md5 ||
            (prior.format !== 'plain' && prior.version !== row.version))) {
          reason = 'The online file changed during a NAS removal';
        }
      }
      if (kind === 'items' && !l && r?.deleted && retired.has(key)) {
        decision.data = null;
        reason = undefined;
      }
      if (!base && l && r && l.itemType !== r.itemType) reason = 'Same key has different item types';
      const rejection = rejections.get(tag);
      const mergeTarget = mergeParent && decision.data?.parentItem === mergeParent ? mergeParent : undefined;
      const rejected = rejection && (rejection.signature === rejectionRevision(l, r, row?.version, mergeTarget) ||
        // Rejections recorded before destinations were stored can still be resolved.
        mergeTarget && rejection.signature === rejectionRevision(l, r, row?.version));
      if (rejected) reason = String(rejection.reason);
      else if (rejection) db.prepare('DELETE FROM zotero_sync_rejections WHERE kind=? AND key=?').run(kind, key);
      const entry: Entry = {
        kind,
        key,
        id,
        local: l,
        remote: r,
        row,
        source: index[kind].get(id)?.data,
        modified: index[kind].get(id)?.data.dateModified || index[kind].get(id)?.updated,
        wrapper: kind === 'items' ? payloads.get(id) : undefined,
        next: decision.data,
        localStorage,
        remoteStorage,
        mergeTarget,
        awaitingKeeper: kind === 'items' ? awaitingKeeper.get(key) : undefined,
        base,
      };
      if (reason?.startsWith('Possible duplicate')) {
        // Separate keys remain separate records. Only an explicit merge or a
        // verified import binding can establish common identity.
        entry.overlap = reason.startsWith('Possible duplicate attachment:') ? 'attachment' : 'reference';
      } else if (reason) {
        entry.signature = !rejected && kind === 'items' && (retiredWithLocalEdits.has(key) || editedFiles.has(key))
          ? fingerprint(reason, l, r, retiredWithLocalEdits.get(key)?.sort(), editedFiles.get(key))
          : fingerprint(reason, l, r);
        const saved = db.prepare(
          'SELECT choice FROM zotero_sync_conflicts WHERE kind=? AND key=? AND signature=?',
        ).get(kind, key, entry.signature);
        if (saved?.choice === 'local' || saved?.choice === 'remote') {
          entry.next = reason === decision.conflict
            ? decide(saved.choice).data
            : saved.choice === 'local'
            ? l
            : r;
          if (mergeParent && entry.next?.parentItem && survivors.has(entry.next.parentItem)) {
            entry.keptParent = [entry.next.parentItem, survivors.get(entry.next.parentItem)!];
          }
        } else if (rejected) {
          entry.conflict = reason;
        } else if (l && r && !l.deleted && !r.deleted) {
          const sameType = kind === 'collections' || l.itemType === r.itemType;
          entry.next = sameType ? decide('remote').data : r;
          entry.counterpart = { data: sameType ? decide('local').data! : l, side: 'local' };
        } else {
          // Honor the removal at the acknowledged key. Preserve a concurrently
          // edited record under an independent key before publishing the tombstone.
          const localSurvives = l && !l.deleted;
          entry.next = localSurvives ? r : l;
          const live = localSurvives ? l : r;
          if (live && !live.deleted) entry.counterpart = { data: live, side: localSurvives ? 'local' : 'remote' };
        }
      }
      const copy = entry.counterpart;
      if (copy?.side === 'local' && l?.parentItem) {
        const keep = targetParent(key, l);
        if (keep && (copy.data.parentItem === l.parentItem || copy.data.parentItem === keep)) {
          copy.mergeFrom = l.parentItem;
          copy.data = { ...copy.data, parentItem: keep };
          // Counterparts are reserved before downloading a new source. The
          // next plan moves the staged attachment in dependency order.
          if (!local.items.has(keep)) copy.stagingParent = l.parentItem;
        }
      }
      entries.set(tag, entry);
    }
  }
  // Removing a collection also removes memberships. A locally added membership
  // or an unresolved child must survive a concurrent collection deletion.
  const referenced = new Map<string, Map<string, Entry>>();
  for (const kind of kinds) {
    for (const key of new Set([...local[kind].keys(), ...remote[kind].keys()])) {
      const tag = label(kind, key),
        l = local[kind].get(key) || null,
        row = remote[kind].get(key),
        r = row ? project(kind, row.data) : null;
      const entry: Entry = entries.get(tag) ||
        {
          kind,
          key,
          id: keys.local(kind, key),
          local: l,
          remote: r,
          row,
          next: l || r,
          source: index[kind].get(keys.local(kind, key))?.data,
        };
      for (const data of entry.conflict ? [l, r] : [entry.next]) {
        for (const parent of [...(data?.collections || []), data?.parentCollection].filter(Boolean)) {
          const c = entries.get(label('collections', parent));
          if (!c || c.next) continue;
          const refs = referenced.get(parent) || new Map();
          refs.set(tag, entry);
          referenced.set(parent, refs);
        }
      }
    }
  }
  for (const [key, refs] of referenced) {
    const c = entries.get(label('collections', key))!;
    if (c.conflict) continue;
    const reason = 'A surviving record still references this collection';
    c.signature = fingerprint(
      reason,
      c.local,
      c.remote,
      [...refs].sort(([a], [b]) => a.localeCompare(b)).map(([tag, e]) => [tag, e.local, e.remote]),
    );
    const choice = db.prepare(
      "SELECT choice FROM zotero_sync_conflicts WHERE kind='collections' AND key=? AND signature=?",
    ).get(key, c.signature)?.choice;
    // Concurrently surviving memberships keep their collection and parentage.
    c.next = choice === 'local' ? c.local : choice === 'remote' ? c.remote : c.local || c.remote;
    if (c.next) continue;
    if ([...refs.values()].some((e) => e.conflict)) {
      c.conflict = 'Waiting for conflicting collection members';
      continue;
    }
    for (const [tag, e] of refs) {
      if (!e.next) continue;
      e.next = { ...e.next };
      if (e.next.parentCollection === key) delete e.next.parentCollection;
      if (e.next.collections) e.next.collections = e.next.collections.filter((v: string) => v !== key);
      entries.set(tag, e);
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
    if (e.awaitingKeeper) deps.push(['items', e.awaitingKeeper.key]);
    if (d?.parentItem) deps.push(['items', d.parentItem]);
    if (d?.parentCollection) deps.push(['collections', d.parentCollection]);
    for (const c of d?.collections || []) deps.push(['collections', c]);
    // Check unchanged intermediate attachments as well as direct children.
    if (
      cloudRetired.size && e.local && d?.parentItem && !d.deleted &&
      (!same(d, e.remote) || editedFiles.has(e.key))
    ) {
      const seen = new Set<string>();
      let ancestor: string | undefined = d.parentItem;
      while (ancestor && !seen.has(ancestor)) {
        seen.add(ancestor);
        const parent = entries.get(label('items', ancestor));
        const data = parent ? parent.next : local.items.get(ancestor) || remote.items.get(ancestor)?.data;
        if (cloudRetired.has(ancestor) && (!data || data.deleted || parent?.conflict)) {
          e.conflict = 'Move the child to the surviving reference before syncing';
          break;
        }
        ancestor = data?.parentItem;
      }
    }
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

export function recordConflicts(db: DatabaseSync, entries: Entry[]) {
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
