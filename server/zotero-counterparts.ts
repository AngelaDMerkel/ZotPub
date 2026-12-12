import type { DatabaseSync } from 'node:sqlite';
import { key as newKey } from './library.ts';
import { collectionWrite, itemWrite } from './library-writer.ts';
import { currentIndex } from './catalog.ts';
import { changes, fingerprint, project, same, type Data, type SyncKeys } from './zotero-data.ts';
import { replacements } from './zotero-merge-history.ts';
import type { Entry } from './zotero-plan.ts';

export function rememberAnnotationEdits(db: DatabaseSync, keys: SyncKeys, entries: Entry[]) {
  const save = db.prepare('INSERT OR IGNORE INTO zotero_sync_local_annotations VALUES(?,?)');
  const forget = db.prepare('DELETE FROM zotero_sync_local_annotations WHERE source=? AND annotation=?');
  for (const e of entries) {
    if (e.kind !== 'items' || e.local?.itemType !== 'annotation' || !e.local.parentItem || e.local.deleted) continue;
    if (e.remote && !e.remote.deleted && e.remote.parentItem !== e.local.parentItem &&
        e.next?.parentItem === e.remote.parentItem && e.counterpart?.data.parentItem !== e.local.parentItem) {
      forget.run(keys.local('items', e.local.parentItem), e.id);
      continue;
    }
    if (!same(e.local, e.remote) && !same(e.local, e.base?.local) && (e.base || !e.remote)) {
      save.run(keys.local('items', e.local.parentItem), e.id);
    }
  }
}

// Compare the edition without the provenance link generated when saving it.
function removeOriginalLink(stored: Data, expected: Data, uri: string) {
  if (!stored?.relations?.['dc:relation'] || expected?.relations?.['dc:relation']?.includes(uri)) return;
  const related = stored.relations['dc:relation'].filter((value: string) => value !== uri);
  if (related.length) stored.relations['dc:relation'] = related;
  else delete stored.relations['dc:relation'];
  if (!Object.keys(stored.relations).length) delete stored.relations;
}

export function preserveCounterparts(db: DatabaseSync, keys: SyncKeys, entries: Entry[], created: Set<string>) {
  const receipt = db.prepare('SELECT copy FROM zotero_sync_conflict_copies WHERE kind=? AND original=? AND signature=?');
  const protect = db.prepare('INSERT OR IGNORE INTO zotero_sync_preserved_items VALUES(?)');
  if (!entries.some(e => e.counterpart)) return false;
  const index = currentIndex(db);
  const planned = new Map(entries.map(e => [e.kind + '/' + e.id, e]));
  const allocated = new Set<string>();
  const copies = new Map<string, string>();
  const work: Entry[] = [];
  for (const e of entries) {
    if (!e.counterpart || !e.signature) continue;
    // A lost cloud acknowledgment can add our accepted independent fields to
    // the remote snapshot. Identify the edition by the values it preserves.
    const { side, data, mergeFrom } = e.counterpart;
    const originalURI = keys.itemPrefix(true) + e.key;
    // Keep the NAS edition's identity stable if the online destination changes
    // between reservation and publication. Also recognize destination-based
    // receipts written by earlier releases.
    const signature = fingerprint(side, mergeFrom ? { ...data, parentItem: mergeFrom } : data);
    const known = receipt.get(e.kind, e.id, signature);
    let copy = known && String(known.copy);
    if (!copy && mergeFrom) {
      const previous = receipt.get(e.kind, e.id, fingerprint(side, data));
      if (previous) copy = String(previous.copy);
    }
    // A receipt identifies a past reservation. The owner may since have
    // edited or removed that copy, locally or in this incoming snapshot.
    // Keep outstanding file reservations until the byte worker finishes.
    if (copy && !created.has(e.kind + '/' + copy) &&
        !(e.kind === 'items' && db.prepare('SELECT 1 FROM zotero_sync_attachment_forks WHERE source=? AND sibling=?').get(e.id, copy))) {
      const current = index[e.kind].get(copy);
      const edit = planned.get(e.kind + '/' + copy);
      let ambiguous = false;
      const live = !current || current.data.deleted ? null : (edit ? edit.next :
        keys.convert(current.data, copy, true, e.kind, () => { ambiguous = true; }));
      const stored = live && project(e.kind, live);
      if (stored && !data.dateAdded) delete stored.dateAdded;
      if (e.kind === 'items') removeOriginalLink(stored, data, originalURI);
      if (ambiguous || !same(stored, data)) {
        db.prepare('DELETE FROM zotero_sync_conflict_copies WHERE kind=? AND original=? AND copy=?').run(e.kind, e.id, copy);
        copy = undefined;
      }
    }
    if (!copy && side === 'local' && data.itemType === 'attachment') {
      const pending = db.prepare(`SELECT r.signature,f.sibling FROM zotero_sync_attachment_forks f
        JOIN zotero_sync_conflict_copies r ON r.kind='items' AND r.original=f.source AND r.copy=f.sibling
        WHERE f.source=?`).get(e.id);
      if (pending) {
        // A previous release could have signed with an intermediate keeper.
        // Reuse those bytes only for an exact metadata match modulo that move.
        const parents = replacements(keys.remote.items.get(data.parentItem)?.data, keys.itemPrefix(true));
        // A local merge can reparent this attachment before the cloud sees
        // any replacement link. The reservation predates that parent change.
        for (const parent of [e.base?.local?.parentItem, e.base?.remote?.parentItem, e.remote?.parentItem]) {
          if (parent) parents.add(parent);
        }
        const sibling = String(pending.sibling), staged = index.items.get(sibling)?.data;
        if (staged?.parentItem) parents.add(keys.cloud('items', staged.parentItem));
        // A local merge also rewrites the reserved sibling's owned citations.
        // Compare the current staged edition, discounting only the Related Item
        // link we added to identify its original.
        let ambiguous = false;
        const stagedData = staged && project('items', keys.convert(staged, sibling, true, 'items', () => { ambiguous = true; }));
        if (stagedData) removeOriginalLink(stagedData, data, originalURI);
        if ((!ambiguous && same(stagedData, data)) ||
            [...parents].some(parentItem => fingerprint(side, { ...data, parentItem }) === pending.signature)) {
          copy = String(pending.sibling);
        } else {
          // Finish the pending byte copy before reserving a different edition
          // of this attachment. The file worker then requests a fresh plan.
          e.conflict = 'Waiting for the previous attachment copy';
          continue;
        }
      }
    }
    if (copy && !known) {
      db.prepare('UPDATE zotero_sync_conflict_copies SET signature=? WHERE kind=? AND original=? AND copy=?')
        .run(signature, e.kind, e.id, copy);
    }
    if (!copy) {
      do { copy = newKey(db); } while (keys.remote[e.kind].has(copy) || keys.reverse[e.kind].has(copy) ||
          allocated.has(copy));
      db.prepare('INSERT INTO zotero_sync_conflict_copies VALUES(?,?,?,?)').run(e.kind, e.id, copy, signature);
      created.add(e.kind + '/' + copy);
      allocated.add(copy);
      work.push(e);
    }
    copies.set(e.kind + '/' + e.id, copy);
  }
  function depth(e: Entry) {
    let id: string | undefined = e.id, d = 0;
    const seen = new Set<string>();
    while (id && !seen.has(id)) {
      seen.add(id);
      const parent: Data | undefined = index[e.kind].get(id)?.data;
      id = parent?.parentItem || parent?.parentCollection;
      d++;
    }
    return d;
  }
  // A counterparty may have retired the whole tree. Create its local edition
  // parent-first so that the attachment and annotation stay associated.
  for (const e of work.sort((a,b) => depth(a) - depth(b))) {
    const part = e.counterpart!, copy = copies.get(e.kind + '/' + e.id)!;
    // An edited online payload can be the sole surviving set of bytes after a
    // NAS deletion. Preserve its storage identity, downloading to the new NAS
    // item. The retired NAS key keeps a separate reservation if restored later.
    const remoteFile = part.side === 'remote' && part.data.itemType === 'attachment' &&
      ['imported_file','imported_url','embedded_image'].includes(part.data.linkMode);
    if (remoteFile) {
      let retired: string;
      do { retired = newKey(db); } while (keys.remote.items.has(retired) || keys.reverse.items.has(retired) || allocated.has(retired));
      const bind = db.prepare(`INSERT INTO zotero_sync_bindings VALUES('items',?,?)
        ON CONFLICT(kind,local) DO UPDATE SET remote=excluded.remote`);
      bind.run(e.id, retired);
      keys.bind('items', e.id, retired);
      bind.run(copy, e.key);
      keys.bind('items', copy, e.key);
    }
    const data = keys.convert(part.data, e.id, false, e.kind);
    if (part.side === 'local') {
      if (part.stagingParent) data.parentItem = keys.local('items', part.stagingParent);
      if (data.parentItem) data.parentItem = copies.get('items/' + data.parentItem) || data.parentItem;
      if (data.parentCollection) data.parentCollection = copies.get('collections/' + data.parentCollection) || data.parentCollection;
    }
    if (e.kind === 'collections') collectionWrite(db, copy, data, true);
    else {
      // Keep local-only fields (including attachment and annotation metadata)
      // that the Zotero API projection omits. Convert mapped keys back to NAS IDs.
      const local = part.side === 'local' && e.local && e.source;
      const fields = local ? { ...local, ...changes(keys.convert(e.local!, e.id, false), data) } : data;
      for (const field of ['key','version','notes','annotations','attachments','md5','mtime']) delete fields[field];
      // Related Items exposes the connection between the two independent records.
      const related = fields.relations?.['dc:relation'];
      if (!remoteFile) fields.relations = { ...fields.relations, 'dc:relation': [...new Set([
        ...(Array.isArray(related) ? related : related ? [related] : []), keys.itemPrefix(false) + e.id,
      ])] };
      itemWrite(db, copy, fields, false, undefined, true);
      if (local && typeof fields.note === 'string' && fields.note === local.note) {
        keys.notes.save(copy, fields.note, keys.notes.flags(e.id, fields.note));
      }
      protect.run(e.id);
      protect.run(copy);
      if (part.side === 'local' && index.files.has(e.id)) {
        db.prepare('INSERT INTO zotero_sync_attachment_forks(source,sibling) VALUES(?,?)').run(e.id, copy);
      }
      if (remoteFile) {
        for (const id of index.children.get(e.id) || []) {
          const remote = keys.remote.items.get(keys.cloud('items', id));
          const local = index.items.get(id)?.data;
          if (local && !local.deleted && !remote?.data.deleted && remote?.data.parentItem === e.key) {
            itemWrite(db, id, { parentItem: copy }, false, local, true);
          }
        }
      }
      if (part.side === 'local') {
        for (const child of index.children.get(e.id) || []) {
          const row = index.items.get(child)!.data;
          if (row.deleted || copies.has('items/' + child)) continue;
          const childKey = keys.cloud('items', child);
          const remote = keys.remote.items.get(childKey);
          const annotation = row.itemType === 'annotation';
          const localAnnotation = annotation &&
            db.prepare('SELECT 1 FROM zotero_sync_local_annotations WHERE source=? AND annotation=?').get(e.id, child);
          // Notes and files created independently online retain their original
          // parent. Local-only children and annotations on the NAS edition follow
          // the preserved edition, including when the original has been removed.
          if (!remote || localAnnotation || ((e.next?.deleted || !e.next) &&
              !annotation && (remote.data.deleted || remote.data.parentItem === e.key))) {
            itemWrite(db, child, { parentItem: copy }, false, row, true);
          }
        }
      }
    }
  }
  return work.length > 0;
}
