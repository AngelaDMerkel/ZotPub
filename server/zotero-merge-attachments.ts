import type { DatabaseSync } from 'node:sqlite';
import { hasPendingFileWrites, existingManagedFile, currentStamp } from './managed-files.ts';
import { MissingCompanionError, bundleFiles, pdfBundle } from './pdf-bundle.ts';
import { currentIndex } from './catalog.ts';
import type { Fields, RemoteLibrary } from './zotero-client.ts';
import { type Baseline, changes, fingerprint, project, reconcile, same, type SyncKeys } from './zotero-data.ts';
import { activeItem, isStoredAttachment } from './zotero-files.ts';
import { keeperEditCheck, opposingEdition, type sourceMergeTargets } from './zotero-merge-history.ts';

// Add verified attachment destinations to the source merge plan. Keep evidence
// for local editions, pending uploads and the final pre-publication checks.
export function planMergeAttachments(db: DatabaseSync, dir: string, keys: SyncKeys, remote: RemoteLibrary,
  local: Map<string, Fields>, bases: Map<string, Baseline>, targets: ReturnType<typeof sourceMergeTargets>, filesEnabled: boolean) {
  const { cloudRetired, survivors, unpublished, awaitingKeeper, restoreKeepers, opposedFiles, held } = targets;
  const index = currentIndex(db);
  const removedParentsWithEdits = new Set<string>();
  const retiredWithLocalEdits = new Map<string, string[]>();
  const editedFiles = new Map<string, string>();
  const acknowledged =
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotero_sync_files'").get()
      ? db.prepare(
        'SELECT f.*,d.stamp,d.sha AS hashed FROM zotero_sync_files f LEFT JOIN zotero_sync_digests d ON d.key=? WHERE f.key=?',
      )
      : undefined;
  const sourceHashes = new Map(db.prepare('SELECT * FROM zotero_sync_merge_storage').all().map(
    row => [row.source + '/' + row.keeper, String(row.md5)],
  ));
  const proofs = new Map<string, () => boolean>();
  const fileHolds = new Set<string>();
  const waitingForFile = new Map<string, { key: string; version: number }>();
  function holdFile(key: string, reason: string) {
    fileHolds.add(key);
    if (!held.has(key)) held.set(key, reason);
  }
  function fileEdition(key: string) {
    const id = keys.local('items', key), file = index.files.get(id);
    if (!file) return;
    const receipt = acknowledged?.get(id, key);
    const stamp = () => {
      const primary = existingManagedFile(dir, file.path), bundle = pdfBundle(db, id, dir);
      return bundle ? bundleFiles(dir, primary, bundle).stamp : currentStamp(primary);
    };
    const matches = (observed: string | undefined) => !!observed && !!receipt &&
      observed === receipt.stamp && receipt.hashed === receipt.sha;
    const current = () => {
      try { return matches(stamp()); } catch { return false; }
    };
    return { receipt, stamp, matches, current };
  }
  function attachmentTargets() {
    for (const [old, claims] of cloudRetired) {
      const source = local.get(old), prior = bases.get('items/' + old);
      if (claims.size !== 1 || !source || unpublished.has(old) || held.has(old) ||
          remote.items.has(old) && !remote.items.get(old)!.data.deleted) continue;
      if (prior?.local?.deleted && !source.deleted) continue;
      const link = source.itemType === 'attachment' && source.linkMode === 'linked_url';
      if (!link && !isStoredAttachment(source)) continue;
      const [keep] = claims;
      const row = remote.items.get(keep)!;
      const localKeeper = local.get(keep);
      const opposing = opposedFiles.get(old) === keep;
      if (link) {
        if (row.data.itemType !== 'attachment' || row.data.linkMode !== 'linked_url' || !source.url || source.url !== row.data.url ||
            localKeeper && (localKeeper.linkMode !== 'linked_url' || localKeeper.url !== source.url)) continue;
      } else if (!isStoredAttachment(row.data)) continue;
      if (!activeItem(remote.items, keep) || row.data.contentType !== source.contentType || held.has(keep)) continue;
      const uploadIds = [keys.local('items', old), keys.local('items', keep)];
      if (localKeeper?.deleted) {
        // Opposite merges now leave both keys in the catalog. Only restore a
        // counterpart retired in the same local write as its reciprocal claim.
        // Separate manual Trash operations and later edits must remain held.
        const base = bases.get('items/' + keep);
        const version = index.items.get(uploadIds[0])?.version;
        if (!opposing || !base?.local || base.local.deleted || !base.remote || base.remote.deleted ||
            localKeeper.parentItem !== source.parentItem ||
            !version || version !== index.items.get(uploadIds[1])?.version ||
            Object.keys(changes(base.local, localKeeper)).some(field => !['deleted','parentItem'].includes(field)) ||
            (!link && !db.prepare('SELECT 1 FROM nas_trashed_duplicates WHERE item=?').get(uploadIds[1]))) continue;
      }
      if (hasPendingFileWrites(db, uploadIds)) {
        holdFile(old, 'Waiting for the Web Library upload on a merged attachment');
        continue;
      }
      const target = project('items', row.data);
      const parent = survivors.get(source.parentItem) || source.parentItem;
      if (parent !== target.parentItem || held.has(source.parentItem) || held.has(parent)) continue;
      const changed = prior?.local ? Object.keys(changes(prior.local, source)) : Object.keys(source);
      if (opposing) {
        if (!same(opposingEdition({ ...source, parentItem:parent }, keep, keys.itemPrefix(true)),
            opposingEdition(target, old, keys.itemPrefix(true)))) continue;
      }
      const check = opposing ? undefined : keeperEditCheck(keep,
        changed.filter(field => !['dateAdded','parentItem','deleted'].includes(field)),
        source, local.get(keep), target, bases.get('items/' + keep));
      if (check === false) continue;

      let verifyEdition: () => boolean;
      if (link) {
        // A legacy wrapper may own a payload under a different item key.
        const stored = db.prepare('SELECT 1 FROM attachments WHERE id IN (?,?) OR item_id IN (?,?) LIMIT 1');
        const [donor, keeper] = uploadIds;
        verifyEdition = () => !stored.get(donor, keeper, donor, keeper);
        if (!verifyEdition()) continue;
      } else {
        const from = fileEdition(old);
        const to = fileEdition(keep), hash = row.data.md5;
        if (localKeeper?.deleted && (!from || !to)) continue;
        const agreed = from?.receipt?.md5 || sourceHashes.get(old + '/' + keep);
        if (!agreed || hash !== agreed || from && !from.current() || to && (!to.current() || to.receipt?.md5 !== hash)) continue;
        // Plain PDF/EPUB annotations address the primary document. For other
        // formats and recorded packages require matching verified whole-file
        // or tree receipts, including the current online destination revision.
        const document = ['application/pdf','application/epub+zip'].includes(source.contentType) &&
          (!from || from.receipt?.format === 'plain') && (!to || to.receipt?.format === 'plain');
        if (from && to && from.receipt?.sha !== to.receipt?.sha) continue;
        if (!document) {
          if (!from?.receipt || !to?.receipt || from.receipt.format !== to.receipt.format) continue;
          if (to.receipt.version !== row.version) {
            // A metadata-only merge increments the keeper version too. Let the
            // file worker verify its full package before choosing a counterpart.
            if (filesEnabled) {
              holdFile(old, 'Waiting for the replacement file edition on ' + keep);
              waitingForFile.set(old, { key:keep, version:row.version });
            }
            continue;
          }
        }
        if (opposing && from && !to && !filesEnabled) continue;
        verifyEdition = () => (!from || from.current()) && (!to || to.current());
      }
      if (opposing) {
        restoreKeepers.add(keep);
        awaitingKeeper.set(old, { key:keep, expected:{} });
      } else if (check) awaitingKeeper.set(old, check);
      survivors.set(old, keep);
      const proof = () => !hasPendingFileWrites(db, uploadIds) && verifyEdition();
      proofs.set(old, proof);
      if (localKeeper?.deleted) proofs.set(keep, proof);
    }
  }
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
  // A browser authorization can be staged without advancing the Web API
  // item version. Check it here and again in the metadata write transaction.
  const watchedUploads = new Map<string, string[]>();
  for (const [key, data] of local) {
    if (data.deleted) continue;
    const base = bases.get('items/' + key);
    const online = remote.items.get(key);
    const removedFile = data.itemType === 'attachment' && base?.remote && !base.remote.deleted &&
      (!online || online.data.deleted) && acknowledged;
    if (data.itemType === 'attachment') {
      const roots = retiredAncestors(key, k => local.get(k)?.parentItem)
        .filter(k => !remote.items.has(k) || remote.items.get(k)!.data.deleted);
      if (roots.length || base?.remote && (!online || online.data.deleted)) {
        const id = keys.local('items', key);
        const pending = hasPendingFileWrites(db, [id]);
        for (const owner of new Set([key, ...roots])) {
          const watch = watchedUploads.get(owner) || [];
          watch.push(id);
          watchedUploads.set(owner, watch);
          if (pending) holdFile(owner, 'Waiting for the Web Library upload on ' + key);
        }
      }
    }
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
  }
  attachmentTargets();
  for (const [old, keep] of opposedFiles) {
    if (survivors.get(old) === keep || waitingForFile.has(old)) continue;
    const reason = 'Opposing merges: verify the NAS attachment ' + old + ' and the online attachment ' + keep +
      ' before retiring their sources.';
    for (const key of [old, keep, local.get(old)?.parentItem, remote.items.get(keep)?.data.parentItem]) {
      if (key) holdFile(key, reason);
    }
  }
  for (const [key, data] of local) {
    if (data.deleted) continue;
    const base = bases.get('items/' + key), online = remote.items.get(key);
    const removedFile = data.itemType === 'attachment' && base?.remote && !base.remote.deleted && (!online || online.data.deleted);
    if (!cloudRetired.size && !removedFile) continue;
    const modified = !same(data, base?.local);
    if (!modified && data.itemType !== 'attachment') continue;
    const roots = retiredAncestors(key, (k) => local.get(k)?.parentItem);
    if (!roots.length && !removedFile) continue;
    if (data.itemType === 'attachment') {
      const edition = fileEdition(key);
      if (
        edition && (!online || online.data.deleted ||
          retiredAncestors(key, (k) => remote.items.get(k)?.data.parentItem).some((k) =>
            remote.items.get(k)?.data.deleted
          ))
      ) {
        try {
          const stamp = edition.stamp();
          if (stamp && !edition.matches(stamp)) editedFiles.set(key, stamp);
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
      // Follow the NAS edition of this child through unchanged intermediate
      // attachments. A child already moved online does not need its old tree.
      let child = key;
      const removed: string[] = [];
      while (child !== root) {
        const data = local.get(child)!, parent = data.parentItem;
        const onlineChild = remote.items.get(child)?.data;
        if (onlineChild && !onlineChild.deleted && onlineChild.parentItem !== parent) {
          const edition = reconcile(data, project('items', onlineChild), bases.get('items/' + child), 'local').data;
          if (edition?.parentItem === onlineChild.parentItem) break;
        }
        if (parent !== root) {
          if (survivors.has(parent)) break;
          const row = remote.items.get(parent);
          if (row ? row.data.deleted : bases.get('items/' + parent)?.remote) removed.push(parent);
        }
        child = parent;
      }
      if (child !== root) continue;
      if (survivors.has(root)) {
        for (const parent of removed) removedParentsWithEdits.add(parent);
        continue;
      }
      const edits = retiredWithLocalEdits.get(root) || [];
      edits.push(evidence);
      retiredWithLocalEdits.set(root, edits);
    }
  }
  for (const key of new Set([...removedParentsWithEdits, ...retiredWithLocalEdits.keys()])) {
    const source = local.get(key), online = remote.items.get(key);
    if (!isStoredAttachment(source) || survivors.has(key) || held.has(key) || online && !online.data.deleted) continue;
    try {
      if (fileEdition(key)?.stamp()) continue;
    } catch {
      // A registered path or an incomplete package does not supply a file
      // with which to preserve the locally edited tree.
    }
    const reason = 'Cannot verify the replacement file for ' + key + '. Restore the NAS edition or assign its highlights to the correct file.';
    holdFile(key, reason);
    if (survivors.has(source!.parentItem)) holdFile(source!.parentItem, reason);
  }
  return { removedParentsWithEdits, retiredWithLocalEdits, editedFiles, watchedUploads, proofs, fileHolds, waitingForFile,
    fileReceipt: (id: string, key: string) => acknowledged?.get(id, key) };
}
