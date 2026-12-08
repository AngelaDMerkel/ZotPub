import type { DatabaseSync } from 'node:sqlite';
import { existingManagedFile, hasPendingFileWrites } from './managed-files.ts';
import { isSource } from './duplicate-matching.ts';
import { libraryTransaction, RequestError } from './library.ts';
import { itemWrite, WriteError, writeItemRecord } from './library-writer.ts';
import { currentIndex } from './web-read.ts';
import { retireLegacyWrapper } from './item-merge.ts';

type Index = ReturnType<typeof currentIndex>;

// A historical Connector wrapper is metadata-only and physically owns its
// separate payload key. A regular standalone attachment owns its own bytes.
export function wrappedFile(index:Index, wrapper:string) {
  if (index.files.has(wrapper) || index.items.get(wrapper)?.data.itemType !== 'attachment') return;
  const attached = (index.children.get(wrapper) || []).filter(k=>index.items.get(k)?.data.itemType === 'attachment');
  if (!attached.length) return;
  const key = attached[0], file = index.files.get(key);
  if (attached.length !== 1 || !file || file.item_id !== wrapper || index.items.get(key)?.data.deleted)
    throw new RequestError(409,'The attachment wrapper has ambiguous file ownership. Its files were preserved.');
  return key;
}

// Called under the same write transaction as the new parent or the upgrade.
// Move the registered payload before retiring the wrapper, so child migration
// can never make the stored file its own parent or change its attachment key.
export function moveWrappedFile(db:DatabaseSync,index:Index,wrapper:string,payload:string,parent:string,root:string) {
  if (wrappedFile(index,wrapper) !== payload || hasPendingFileWrites(db,[wrapper,payload]))
    throw new RequestError(409,'The stored attachment changed. Review it after pending transfers finish.');
  try { existingManagedFile(root,index.files.get(payload)!.path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new RequestError(409,'The legacy payload is missing. Restore its registered file before moving it.');
  }
  const file = index.items.get(payload)!;
  const raw = db.prepare('SELECT data,updated FROM items WHERE id=?').get(wrapper)!;
  const source = {key:wrapper, data:JSON.parse(String(raw.data)),updated:String(raw.updated)};
  const dateAdded = file.data.dateAdded || source.data.dateAdded || source.updated;
  if (!db.prepare('SELECT 1 FROM items WHERE id=?').get(payload)) {
    writeItemRecord(db,payload,{...file.data,parentItem:parent,dateAdded,collections:[]},file.updated,true);
  }
  itemWrite(db,payload,{parentItem:parent,dateAdded,collections:[]},false,file.data);
  retireLegacyWrapper(db,source,payload,parent);
  // Keep the historical key addressable on the NAS. Desktop already exported
  // this pair as one payload; retain that alias after the physical owner moves.
  db.exec('CREATE TABLE IF NOT EXISTS zotpub_legacy_payloads(wrapper TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,payload TEXT NOT NULL)');
  db.prepare('INSERT OR REPLACE INTO zotpub_legacy_payloads VALUES(?,?)').run(wrapper,payload);
}

// Upgrade only wrappers already filed under an active reference. Unfiled
// captures retain both historical identities until explicitly parented.
export function repairParentedWrappers(db:DatabaseSync,root:string) {
  const rows = db.prepare(`SELECT DISTINCT w.id FROM attachments a JOIN items w ON w.id=a.item_id
    JOIN items p ON p.id=w.data->>'$.parentItem'
    WHERE a.id<>w.id AND w.data->>'$.itemType'='attachment' AND NOT coalesce(w.data->>'$.deleted',0)
    AND NOT coalesce(p.data->>'$.deleted',0) AND NOT EXISTS(SELECT 1 FROM attachments self WHERE self.id=w.id)`).all();
  for (const row of rows) {
    try {
      libraryTransaction(db,()=>{
        const index=currentIndex(db), key=String(row.id), wrapper=index.items.get(key);
        const parent=wrapper && index.items.get(wrapper.data.parentItem);
        if (!wrapper || wrapper.data.deleted || !parent || !isSource(parent.data)) return;
        const file=wrappedFile(index,key);
        if (file) moveWrappedFile(db,index,key,file,parent.key,root);
      });
    } catch (error) {
      if (!(error instanceof RequestError || error instanceof WriteError)) throw error;
      console.warn('Deferred legacy attachment migration', row.id, error.message);
    }
  }
}
