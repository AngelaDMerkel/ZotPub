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
  const existing = new Map(db.prepare('SELECT * FROM zotero_sync_merge_history').all().map(
    row => [row.source + '/' + row.keeper, row],
  ));
  const save = db.prepare(`INSERT INTO zotero_sync_merge_history VALUES(?,?,?)
    ON CONFLICT(source,keeper) DO UPDATE SET state=excluded.state`);
  for (const [keeper, row] of remote.items) {
    for (const source of replacements(row.data, prefix)) {
      const tag = source + '/' + keeper;
      const saved = existing.get(tag);
      existing.delete(tag);
      const current = remote.items.get(source), previous = prior.items.get(source);
      let state = saved?.state || 'new';
      if (current && !current.data.deleted || previous && !previous.data.deleted &&
          replacements(prior.items.get(keeper)?.data, prefix).has(source)) state = 'restored';
      if (state !== saved?.state) save.run(source, keeper, state);
    }
  }
  const remove = db.prepare('DELETE FROM zotero_sync_merge_history WHERE source=? AND keeper=?');
  for (const row of existing.values()) remove.run(row.source, row.keeper);
}

export function sourceMergeTargets(db: DatabaseSync, keys: SyncKeys, remote: RemoteLibrary,
  local: Map<string, Fields>, bases: Map<string, Baseline>, retired: Set<string>) {
  const cloudRetired = new Map<string, Set<string>>(), unpublished = new Set<string>();
  const classify = db.prepare('UPDATE zotero_sync_merge_history SET state=? WHERE source=? AND keeper=?');
  for (const row of db.prepare('SELECT * FROM zotero_sync_merge_history').all()) {
    const old = String(row.source), keep = String(row.keeper);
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
    if (source && (state === 'new' || state === 'unpublished' && !source.deleted)) {
      state = source.deleted && !bases.get('items/' + old)?.remote ? 'unpublished' : 'retired';
      classify.run(state, old, keep);
    }
    if (state === 'unpublished') unpublished.add(old);
    const claims = cloudRetired.get(old) || new Set<string>();
    const keeper = remote.items.get(keep);
    if (keeper && !keeper.data.deleted) claims.add(keep);
    cloudRetired.set(old, claims);
  }

  const survivors = new Map<string, string>();
  const awaitingKeeper = new Map<string, { key: string; fields: string[] }>();
  const heldKeeper = db.prepare(`SELECT 1 FROM zotero_sync_conflicts WHERE kind='items' AND key=?
    UNION ALL SELECT 1 FROM zotero_sync_rejections WHERE kind='items' AND key=? LIMIT 1`);
  const deletedOnNAS = db.prepare("SELECT 1 FROM web_deleted WHERE kind='items' AND key=?");
  for (const [old, claims] of cloudRetired) {
    if (claims.size !== 1 || unpublished.has(old)) continue;
    const [keep] = claims;
    const predecessor = remote.items.get(old)?.data;
    const keeper = remote.items.get(keep)!.data;
    const source = local.get(old), localKeeper = local.get(keep);
    if (predecessor && !predecessor.deleted || !isSource(keeper) ||
        (source || predecessor)?.itemType !== keeper.itemType) continue;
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
      const online = project('items', keeper);
      const final = reconcile(localKeeper || null, online, keeperBase);
      // A matching first-sync tombstone identifies an unchanged predecessor.
      // Otherwise its edits must survive the keeper's actual reconciliation.
      if (baseline || !predecessor || !matches(project('items', predecessor))) {
        if (final.conflict || !matches(final.data)) continue;
        if (!matches(online)) {
          if (heldKeeper.get(keep, keep)) continue;
          awaitingKeeper.set(old, { key: keep, fields });
        }
      }
    }
    survivors.set(old, keep);
  }
  return { cloudRetired, survivors, unpublished, awaitingKeeper };
}
