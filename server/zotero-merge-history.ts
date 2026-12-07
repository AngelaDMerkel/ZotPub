import type { DatabaseSync } from 'node:sqlite';
import { isSource } from './duplicate-matching.ts';
import { type Fields, type RemoteLibrary, validKey } from './zotero-client.ts';
import { type Baseline, changes, project, reconcile, same, type SyncKeys } from './zotero-data.ts';

export function replacements(record: Fields | undefined, prefix: string) {
  const values = record?.relations?.['dc:replaces'];
  const sources = new Set<string>();
  for (const value of Array.isArray(values) ? values : [values]) {
    const uri = typeof value === 'string' ? value.replace('https://', 'http://') : '';
    const key = uri.startsWith(prefix) && uri.slice(prefix.length);
    if (validKey(key)) sources.add(key);
  }
  return sources;
}

// Keep these observations with the coherent cloud snapshot. Per-item write
// receipts can advance at different times when sync is interrupted.
export function observeMergeHistory(db: DatabaseSync, prefix: string, prior: RemoteLibrary, remote: RemoteLibrary) {
  const forget = db.prepare('DELETE FROM zotero_sync_retired_sources WHERE key=?');
  for (const row of db.prepare('SELECT key FROM zotero_sync_retired_sources').all()) {
    const current = remote.items.get(String(row.key));
    if (current && !current.data.deleted) forget.run(row.key);
  }
  const existing = new Map(db.prepare('SELECT * FROM zotero_sync_merge_history').all().map(
    row => [row.source + '/' + row.keeper, row],
  ));
  const save = db.prepare(`INSERT INTO zotero_sync_merge_history VALUES(?,?,?)
    ON CONFLICT(source,keeper) DO UPDATE SET state=excluded.state`);
  const knownFile = db.prepare(`SELECT 1 FROM zotero_sync_base WHERE kind='items' AND key=? AND
    local->>'$.itemType'='attachment' AND remote->>'$.itemType'='attachment'`);
  const rememberFile = db.prepare('INSERT OR IGNORE INTO zotero_sync_merge_storage VALUES(?,?,?)');
  for (const [keeper, row] of remote.items) {
    for (const source of replacements(row.data, prefix)) {
      const tag = source + '/' + keeper;
      const saved = existing.get(tag);
      existing.delete(tag);
      const current = remote.items.get(source), previous = prior.items.get(source);
      let state = saved?.state || 'new';
      const priorClaim = replacements(prior.items.get(keeper)?.data, prefix).has(source);
      if (current && !current.data.deleted) {
        // An established library can see a new replacement claim one batch
        // before the old key is retired. Both live on first observation of a
        // library, or a key returning after retirement, is historical evidence.
        if (!saved && previous && !previous.data.deleted && !priorClaim) state = 'publishing';
        else if (state !== 'publishing') state = 'restored';
      } else if (state === 'publishing') {
        state = 'new';
      } else if (previous && !previous.data.deleted && priorClaim) {
        state = 'restored';
      }
      if (state !== saved?.state) save.run(source, keeper, state);
      // Preserve the predecessor's previously observed storage version even
      // when the same cloud snapshot removes its record. Metadata-only peers
      // have no local file receipt with which to identify their annotations.
      const previousFile = previous?.data;
      if (state !== 'restored' && row.data.itemType === 'attachment' && previousFile?.itemType === 'attachment' &&
          !previousFile.deleted && typeof previousFile.md5 === 'string' && /^[a-f0-9]{32}$/.test(previousFile.md5) && knownFile.get(source)) {
        rememberFile.run(source, keeper, previousFile.md5);
      }
    }
  }
  const remove = db.prepare('DELETE FROM zotero_sync_merge_history WHERE source=? AND keeper=?');
  for (const row of existing.values()) remove.run(row.source, row.keeper);
}

// Each side may merge the same two sources before seeing the other's choice.
// Compare their live editions in cloud-key space. The two opposing links and
// per-record creation times describe identity, not a citation-field conflict.
export function opposingEdition(data: Fields, peer: string, prefix: string) {
  const fields = project('items', data);
  delete fields.dateAdded;
  if (fields.relations) {
    const history = fields.relations['dc:replaces'] || [];
    const remaining = history.filter((uri: unknown) => typeof uri !== 'string' || uri.replace('https://', 'http://') !== prefix + peer);
    if (remaining.length) fields.relations['dc:replaces'] = remaining;
    else delete fields.relations['dc:replaces'];
    if (!Object.keys(fields.relations).length) delete fields.relations;
  }
  return fields;
}

export type KeeperCheck = { key: string; expected: Fields };

export function matchesKeeper(check: KeeperCheck, data: Fields | null | undefined) {
  return !!data && !data.deleted && Object.keys(check.expected).every(field => same(check.expected[field], data[field]));
}

// A donor's local edits may retire only when they survive the keeper's own
// three-way reconciliation. Wait for its cloud acknowledgement when necessary.
export function keeperEditCheck(key: string, fields: string[], donor: Fields, local: Fields | undefined,
  online: Fields, baseline: Baseline | undefined): KeeperCheck | false | undefined {
  if (!fields.length) return;
  const check = { key, expected:Object.fromEntries(fields.map(field => [field, donor[field]])) };
  const final = reconcile(local || null, online, baseline);
  if (final.conflict || !matchesKeeper(check, final.data)) return false;
  if (!matchesKeeper(check, online)) return check;
}

export function sourceMergeTargets(db: DatabaseSync, keys: SyncKeys, remote: RemoteLibrary,
  local: Map<string, Fields>, bases: Map<string, Baseline>, retired: Set<string>) {
  const cloudRetired = new Map<string, Set<string>>(), unpublished = new Set<string>();
  const confirmedTypes = new Map(db.prepare('SELECT * FROM zotero_sync_retired_sources').all().map(
    row => [String(row.key), String(row.itemType)],
  ));
  const classify = db.prepare('UPDATE zotero_sync_merge_history SET state=? WHERE source=? AND keeper=?');
  for (const row of db.prepare('SELECT * FROM zotero_sync_merge_history').all()) {
    const old = String(row.source), keep = String(row.keeper);
    if (row.state === 'publishing') continue;
    if (row.state === 'restored') {
      // A previously observed live key may disappear before the first sync is
      // confirmed. Keep that evidence of deletion without redirecting children.
      if (!bases.has('items/' + old) && !remote.items.has(old) && !cloudRetired.has(old)) {
        cloudRetired.set(old, new Set());
      }
      continue;
    }
    const source = local.get(old);
    let state = row.state;
    if (source) {
      const base = bases.get('items/' + old);
      if (source.deleted && !base?.local && !base?.remote) state = 'unpublished';
      else if (state === 'new' || state === 'unpublished' && !source.deleted) {
        state = source.deleted && !base?.remote && !confirmedTypes.has(old) ? 'unpublished' : 'retired';
      }
      if (state !== row.state) classify.run(state, old, keep);
    }
    if (state === 'unpublished') unpublished.add(old);
    const claims = cloudRetired.get(old) || new Set<string>();
    const keeper = remote.items.get(keep);
    if (keeper && !keeper.data.deleted) claims.add(keep);
    cloudRetired.set(old, claims);
  }

  const survivors = new Map<string, string>();
  const opposedFiles = new Map<string, string>();
  const restoreKeepers = new Set<string>(), held = new Map<string, string>();
  const awaitingKeeper = new Map<string, KeeperCheck>();
  const deletedOnNAS = db.prepare("SELECT 1 FROM web_deleted WHERE kind='items' AND key=?");
  const localClaims = new Map<string, Set<string>>(), prefix = keys.itemPrefix(true);
  if (cloudRetired.size) for (const [key, data] of local) {
    if (!isSource(data)) continue;
    for (const old of replacements(data, prefix)) {
      const claims = localClaims.get(old) || new Set<string>();
      claims.add(key);
      localClaims.set(old, claims);
    }
  }
  for (const [old, claims] of cloudRetired) {
    if (claims.size > 1 && isSource(local.get(old) || {}) &&
        [...claims].some(keep => replacements(local.get(old), keys.itemPrefix(true)).has(keep))) {
      const reason = 'Opposing merges: multiple online survivors claim ' + old + '. Reconcile the source history before syncing.';
      for (const key of [old, ...claims]) held.set(key, reason);
    }
    if (claims.size !== 1 || unpublished.has(old)) continue;
    const [keep] = claims;
    const predecessor = remote.items.get(old)?.data;
    const keeper = remote.items.get(keep)!.data;
    const source = local.get(old), localKeeper = local.get(keep);
    if (isSource(keeper) && (!predecessor || predecessor.deleted)) {
      // Different peers can also merge overlapping (rather than identical)
      // pairs. Neither independently chosen survivor may be retired while
      // the two libraries still disagree about the end of that chain.
      const competing = new Set<string>();
      if (!localKeeper || localKeeper.deleted) {
        for (const other of localClaims.get(keep) || []) {
          if (other !== old && !localClaims.get(old)?.has(other)) competing.add(other);
        }
      }
      if (!source || source.deleted) {
        for (const other of localClaims.get(old) || []) {
          if (other !== keep && !replacements(keeper, prefix).has(other) && !localClaims.get(keep)?.has(other)) competing.add(other);
        }
      }
      if (competing.size) {
        const reason = 'Opposing merges: reconcile the overlapping source histories for ' + [old,keep,...competing].join(', ') + '.';
        for (const key of [old,keep,...competing]) held.set(key, reason);
        continue;
      }
    }
    // A restored, active NAS record can have historical claims against it.
    // A reciprocal conflict requires a retired local keeper, or the keeper
    // already restored from this online merge during an interrupted run.
    if (source && !source.deleted && !keeper.deleted && (!predecessor || predecessor.deleted) &&
        (!localKeeper || localKeeper.deleted || replacements(localKeeper, prefix).has(old)) &&
        replacements(source, prefix).has(keep)) {
      if (source.itemType === 'attachment' && keeper.itemType === 'attachment') {
        opposedFiles.set(old, keep);
        continue;
      }
      const keeperBase = bases.get('items/' + keep)?.local;
      const localChanges = localKeeper && keeperBase && Object.keys(changes(keeperBase, localKeeper))
        .filter(field => !['deleted', 'dateAdded'].includes(field));
      const onlineEdition = project('items', keeper);
      const compatible = isSource(source) && isSource(keeper) && localKeeper &&
        same(opposingEdition(source, keep, prefix), opposingEdition(keeper, old, prefix)) &&
        (localKeeper.deleted ? localChanges && localChanges.every(field =>
          same(localKeeper[field], onlineEdition[field])) :
          same(opposingEdition(localKeeper, old, prefix), opposingEdition(keeper, old, prefix)));
      if (compatible) {
        restoreKeepers.add(keep);
        survivors.set(old, keep);
        awaitingKeeper.set(old, { key:keep, expected:{} });
      } else {
        const reason = 'Opposing merges: reconcile the NAS edition ' + old + ' with the online edition ' + keep +
          ' before syncing these records.';
        held.set(old, reason);
        held.set(keep, reason);
      }
      continue;
    }
    const oldType = (source || predecessor || bases.get('items/' + old)?.local)?.itemType || confirmedTypes.get(old);
    if (predecessor && !predecessor.deleted || !isSource(keeper) ||
        !isSource({ itemType: oldType })) continue;
    const keeperBase = bases.get('items/' + keep);
    if (localKeeper) {
      if (!isSource(localKeeper) || localKeeper.itemType !== keeper.itemType) continue;
    } else if (retired.has(keep) || keeperBase?.local || deletedOnNAS.get(keys.local('items', keep))) continue;

    const baseline = bases.get('items/' + old)?.local;
    if (source && !source.deleted && !same(source, baseline)) {
      if (baseline?.deleted) continue;
      const fields = baseline ? Object.keys(changes(baseline, source)) : Object.keys(source);
      const matches = (record: Fields | null) => record &&
        fields.every(field => field === 'dateAdded' || same(source[field], record[field]));
      if (baseline || !predecessor || !matches(project('items', predecessor))) {
        const check = keeperEditCheck(keep, fields.filter(field => field !== 'dateAdded'), source, localKeeper,
          project('items', keeper), keeperBase);
        if (check === false) continue;
        if (check) awaitingKeeper.set(old, check);
      }
    }
    survivors.set(old, keep);
  }
  return { cloudRetired, survivors, unpublished, awaitingKeeper, restoreKeepers, opposedFiles, held };
}
