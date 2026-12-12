import { apiPrefix, localLibrary } from './library-scope.ts';
import { itemWrite, transferPendingMemberships, writeItemRecord } from './library-writer.ts';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ensureAttachmentOwner, key as newKey, object, RequestError, transaction, verifyLibraryMount } from './library.ts';
import { isSource } from './duplicate-matching.ts';
import { bindPromotedNotes, mergeConnectorItems, rewriteConnectorNote } from './connector.ts';
import { NoteLinks, redirectRelated } from './note-links.ts';
import { attachmentCopies, compareMergeFiles, type FileDigests } from './merge-files.ts';
import { captureDate, compatibleAttachmentGroups, linkedAttachmentGroups, assertStrictPair, automaticMergeEnabled, checkMountedImport, checkPendingReplacements, checkSourceUploads, compareStrictFiles } from './strict-duplicates.ts';
import { refreshIdentifiers } from './duplicate-identifiers.ts';
import { queueMergedFiles } from './pdf-naming.ts';
import { mergeFieldRecords } from './merge-fields.js';
import { itemAccessDate, normalizedTags } from './catalog.ts';
import { schema } from './web-schema.ts';
import { ensureWebVersions, objectVersion, webVersion } from './web-versions.ts';

type Data = Record<string, any>;
type Source = { key: string; data: Data; updated: string };
const canonical = (db: DatabaseSync, key: string) => 'http://zotero.org' + apiPrefix(localLibrary(db)) + '/items/' + key;

function readSources(db: DatabaseSync, input: unknown): Source[] {
  if (!Array.isArray(input) || input.length < 2 || input.length > 100) {
    throw new RequestError(400, 'Select between 2 and 100 source records.');
  }
  const seen = new Set<string>();
  const lookup = db.prepare('SELECT data,updated FROM items WHERE id=?');
  return input.map(entry => {
    const { key, version } = object(entry);
    if (typeof key !== 'string' || !key || seen.has(key) || !Number.isSafeInteger(version)) {
      throw new RequestError(400, 'Each source must have a distinct key and a version.');
    }
    seen.add(key);
    const row = lookup.get(key);
    if (!row || objectVersion(db, 'items', key) !== version) {
      throw new RequestError(409, 'A selected record changed. Reopen the merge to review it.');
    }
    const data = JSON.parse(String(row.data));
    if (data.deleted || data.parentItem || !Object.hasOwn(schema.itemTypes, data.itemType) ||
        ['note', 'attachment', 'annotation'].includes(data.itemType)) {
      throw new RequestError(400, 'Only active, top-level source records can be merged.');
    }
    return { key, data, updated: String(row.updated) };
  });
}

function combineMetadata(db: DatabaseSync, sources: Source[], choices: Record<string, unknown>) {
  const [keep] = sources;
  const type = keep.data.itemType;
  const projected: Data[] = mergeFieldRecords(sources.map(({ data, key, updated }) => ({
    ...data, key, accessDate: itemAccessDate(data, updated),
  })), type, schema);
  const titleField = schema.itemTypes[type].titleField ?? 'title';
  if (titleField !== 'title') {
    if (Object.hasOwn(choices, 'title')) {
      if (choices[titleField] && choices[titleField] !== choices.title) throw new RequestError(400, 'Conflicting title choices.');
      choices = { ...choices, [titleField]: choices.title };
      delete choices.title;
    }
  }
  const fields = new Set([titleField, 'creators', ...schema.itemTypes[type].fields]);
  const data = { ...keep.data };
  const dates = new Map<string, Source>();
  for (const field of Object.keys(choices)) {
    if (!fields.has(field)) throw new RequestError(400, 'Unknown merge field.');
  }
  for (const field of fields) {
    const available = projected.filter(record => {
      const value = record[field];
      if (field === 'creators') return Array.isArray(value) && value.some(person =>
        [person?.name, person?.firstName, person?.lastName].some(name => typeof name === 'string' && name.trim()));
      return typeof value === 'string' ? !!value.trim() : value != null;
    });
    const chosen = Object.hasOwn(choices, field)
      ? available.find(source => source.key === choices[field])
      : available[0];
    if (chosen) {
      data[field] = chosen[field];
      if (schema.itemTypes[type].nativeDates?.includes(field)) dates.set(field, sources.find(source => source.key === chosen.key)!);
    } else if (Object.hasOwn(choices, field)) throw new RequestError(400, 'Invalid source for ' + field + '.');
  }

  if (titleField !== 'title') data.title = data[titleField];
  Object.assign(data, combineTagsAndRelations(db, sources));
  if (sources.some(source => source.data.inPublications)) data.inPublications = true;
  return { data, dates };
}

// Desktop preserves the native sort prefix only when the selected value still matches its source.
function saveMergedDates(db: DatabaseSync, keep: Source, dates: Map<string, Source>) {
  if (!dates.size) return;
  const exists = (table: string) => db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(table);
  const stored = exists('zotero_source_dates') ? db.prepare('SELECT fields FROM zotero_source_dates WHERE id=?') : null;
  const pristine = exists('zotero_imported') ? db.prepare(`SELECT 1 FROM items i JOIN zotero_imported z ON z.id=i.id
    WHERE z.kind='item' AND i.id=? AND i.version=1 AND i.data->>'$.key'=i.id`) : null;
  const baseline: Data = {};
  for (const [field, source] of dates) {
    const row = stored?.get(source.key);
    const donor = schema.itemTypes[source.data.itemType];
    const base = schema.itemTypes[keep.data.itemType].baseFields?.[field] || field;
    const original = donor.fields.includes(field) ? field : donor.fields.find(f => (donor.baseFields?.[f] || f) === base);
    if (!original) continue;
    const value = source.data[original];
    if (row ? JSON.parse(String(row.fields))[original] === value : pristine?.get(source.key)) baseline[field] = value;
  }
  if (!Object.keys(baseline).length && !stored?.get(keep.key)) return;
  db.exec('CREATE TABLE IF NOT EXISTS zotero_source_dates(id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,fields TEXT NOT NULL)');
  db.prepare('INSERT INTO zotero_source_dates VALUES(?,?) ON CONFLICT(id) DO UPDATE SET fields=excluded.fields')
    .run(keep.key, JSON.stringify(baseline));
}

function combineTagsAndRelations(db: DatabaseSync, sources: Source[]) {
  const tags = new Map<string, Data>();
  const relations = new Map<string, Set<string>>();
  for (const source of sources) {
    for (const tag of normalizedTags(source.data.tags)) {
      if (!tags.has(tag.tag) || !tag.type) tags.set(tag.tag, tag);
    }
    for (const [name, value] of Object.entries(source.data.relations || {})) {
      const urls = relations.get(name) || new Set<string>();
      for (const url of Array.isArray(value) ? value : [value]) {
        if (typeof url === 'string') urls.add(url);
      }
      relations.set(name, urls);
    }
  }
  const replaces = relations.get('dc:replaces') || new Set<string>();
  for (const source of sources.slice(1)) replaces.add(canonical(db, source.key));
  relations.set('dc:replaces', replaces);
  return {
    tags: [...tags.values()],
    relations: Object.fromEntries([...relations].map(([name, urls]) =>
      [name, urls.size === 1 ? [...urls][0] : [...urls]]
    )),
  };
}

// Older imports embed children in the source JSON. Give them independent rows so
// emptying Trash or replaying an import cannot remove the transferred children.
function promoteChildren(db: DatabaseSync, source: Source, keep: string) {
  const insert = db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING');
  const imported = db.prepare("SELECT 1 FROM sqlite_master WHERE name='zotero_imported'").get() &&
    db.prepare("SELECT 1 FROM zotero_imported WHERE kind='item' AND id=?").get(source.key);
  const notes: { key: string; note: string }[] = [];
  for (const [field, itemType] of [['notes', 'note'], ['annotations', 'annotation']]) {
    if (!Array.isArray(source.data[field])) continue;
    for (const child of source.data[field]) {
      const data = typeof child === 'string' && itemType === 'note' ? { note: child } : child;
      if (!data || typeof data !== 'object') throw new RequestError(400, 'Invalid embedded ' + itemType + '.');
      const key = data.key || newKey(db);
      const parentItem = !data.parentItem || data.parentItem === source.key ? keep : data.parentItem;
      const result = insert.run(key, JSON.stringify({ ...data, itemType, parentItem }), data.dateModified || source.updated);
      if (!result.changes) {
        throw new RequestError(409, 'An embedded child and another item share a key. Both records were preserved.');
      }
      if (itemType === 'note') notes.push({ key, note: data.note });
      if (imported && data.key) db.prepare("INSERT OR IGNORE INTO zotero_imported VALUES('item',?)").run(key);
    }
    delete source.data[field];
  }
  bindPromotedNotes(db, source.key, notes);
}

function redirectLinks(db: DatabaseSync, redirects: Map<string, string>, now: string, links: NoteLinks) {
  const prefix = canonical(db, ''), survivors = new Set(redirects.values());
  const lookup = (id: string) => redirects.get(id);
  for (const [table, id] of [['items', 'id'], ['web_file_data', 'key']]) {
    const update = db.prepare(table === 'items'
      ? 'UPDATE items SET data=?,version=version+1,updated=? WHERE id=?'
      : 'UPDATE web_file_data SET data=? WHERE key=?');
    const updated = table === 'items' ? 'updated' : 'NULL';
    const rows = db.prepare(`SELECT ${id} AS key,data,${updated} AS updated FROM ${table} WHERE instr(data,'"dc:relation"')>0 OR instr(data,'"note"')>0 ORDER BY rowid`).iterate();
    for (const row of rows) {
      const data = JSON.parse(String(row.data));
      let changed = redirectRelated(data, String(row.key), prefix, lookup, survivors.has(String(row.key)));
      const originalNote = data.note;
      if (links.redirect(data, redirects, String(row.key))) {
        if (table === 'items' && data.itemType === 'note') rewriteConnectorNote(db, String(row.key), originalNote, data.note);
        changed = true;
      }
      for (const children of [data.notes, data.annotations]) {
        if (!Array.isArray(children)) continue;
        for (const child of children) {
          const previous = child?.note;
          if (child && links.redirect(child, redirects, child.key || String(row.key))) {
            if (table === 'items' && children === data.notes) rewriteConnectorNote(db, String(row.key), previous, child.note, child.key || null);
            changed = true;
          }
          if (child?.key && redirectRelated(child, child.key, prefix, lookup, survivors.has(child.key))) changed = true;
        }
      }
      if (changed) {
        const previousBytes = Buffer.byteLength(String(row.data));
        if (table === 'items') {
          update.run(...encodeUpdatedItem(data, previousBytes, String(row.updated), now), row.key);
        } else update.run(encodeMergedItem(data, previousBytes), row.key);
      }
    }
  }
}

function mergeMemberships(db: DatabaseSync, retired: string[], keeper: string) {
  db.prepare(`INSERT OR IGNORE INTO memberships SELECT ?,collection_id FROM memberships
    WHERE item_id IN (SELECT value FROM json_each(?))`).run(keeper, JSON.stringify(retired));
  transferPendingMemberships(db, retired, keeper);
}

function reparentChildren(db: DatabaseSync, ids: string, target: string, now: string) {
  const selected = '(SELECT value FROM json_each(?))';
  for (const [table, column] of [['items', 'id'], ['web_file_data', 'key']]) {
    const updated = table === 'items' ? 'updated' : 'NULL';
    const children = db.prepare(`SELECT ${column} AS key,data,${updated} AS updated FROM ${table}
      WHERE json_extract(data,'$.parentItem') IN ${selected} ORDER BY rowid`);
    const write = db.prepare(table === 'items'
      ? 'UPDATE items SET data=?,updated=?,version=version+1 WHERE id=?'
      : 'UPDATE web_file_data SET data=? WHERE key=?');
    for (const row of children.iterate(ids)) {
      const raw = String(row.data);
      const data = { ...JSON.parse(raw), parentItem: target };
      if (table === 'items') write.run(...encodeUpdatedItem(data, Buffer.byteLength(raw), String(row.updated), now), row.key);
      else write.run(encodeMergedItem(data, Buffer.byteLength(raw)), row.key);
    }
  }
  db.prepare(`UPDATE attachments SET item_id=? WHERE item_id IN ${selected}`).run(target, ids);
}

// A stored PDF replacing a URL needs a fresh Zotero key. Keep child identities,
// collection claims, Connector receipts and inbound references with the replacement.
export function retireReplacedAttachment(db: DatabaseSync, source: Source, stored: string, now: string) {
  promoteChildren(db,source,stored);
  mergeConnectorItems(db,[source.key],stored);
  transferPendingMemberships(db,[source.key],stored);
  reparentChildren(db,JSON.stringify([source.key]),stored,now);
  writeItemRecord(db,source.key,{...source.data,deleted:1,dateModified:now},now,false);
  redirectLinks(db,new Map([[source.key,stored]]),now,new NoteLinks(db));
}

// Preserve the same payload key Desktop export uses for a legacy wrapper,
// together with tags, notes, links and Connector receipts from both records.
export function retireLegacyWrapper(db:DatabaseSync, source:Source, stored:string, parent:string) {
  const [payload] = attachmentCopies(db,[{id:stored}]);
  const now = new Date().toISOString(), links = new NoteLinks(db);
  const change:Data = combineTagsAndRelations(db,[payload,source]);
  for (const field of ['title','url','accessDate','rights','charset']) {
    const value = source.data[field];
    if (value && (!payload.data[field] || field === 'title' && payload.data.title === payload.data.filename)) change[field]=value;
  }
  const parts = [payload,source].filter(s=>s.data.note);
  const scopes = parts.map(s=>links.flags(s.key,s.data.note));
  if (parts.length) change.note = parts.map(s=>s.data.note).join('\n');
  itemWrite(db,stored,change,false,payload.data);
  if (parts.length) links.save(stored,change.note,scopes.flat());
  retireReplacedAttachment(db,source,stored,now);
  // Zotero Desktop files attachment annotations beneath the payload and notes
  // beneath the reference. Keep both sides of the attachment/note relation.
  for (const row of db.prepare("SELECT id,data FROM items WHERE data->>'$.parentItem'=? AND data->>'$.itemType'='note'").all(stored)) {
    const note = JSON.parse(String(row.data)), key = String(row.id);
    const addRelated = (data:Data, id:string) => {
      const related = data.relations?.['dc:relation'];
      return {...data.relations,'dc:relation':[...new Set([...(Array.isArray(related) ? related : related ? [related] : []),canonical(db,id)])]};
    };
    itemWrite(db,key,{parentItem:parent,relations:addRelated(note,stored)},false,note);
    const current = attachmentCopies(db,[{id:stored}])[0];
    itemWrite(db,stored,{relations:addRelated(current.data,key)},false,current.data);
  }
}

const maxItemBytes = 1048576;
function encodeMergedItem(data: Data, previousBytes = 0) {
  const encoded = JSON.stringify(data);
  if (Buffer.byteLength(encoded) > Math.max(maxItemBytes, previousBytes)) throw new RequestError(413, 'Merged item metadata is too large.');
  return encoded;
}

// Share the importers' per-source value receipts so replay respects later library edits.
function rememberAttachmentContributions(db: DatabaseSync, copies: Source[], merged: Data, keeper: string, links: NoteLinks) {
  db.exec('CREATE TABLE IF NOT EXISTS zotero_import_values(source TEXT,field TEXT,value TEXT,PRIMARY KEY(source,field,value))');
  const insert = db.prepare('INSERT OR IGNORE INTO zotero_import_values VALUES(?,?,?)');
  const transfer = db.prepare("INSERT OR IGNORE INTO zotero_import_values SELECT ?,field,value FROM zotero_import_values WHERE source=? AND field='note-accounts'");
  for (const { key, data } of copies) {
    transfer.run(keeper, key);
    for (const { tag } of normalizedTags(data.tags)) insert.run(key, 'tags', tag.trim());
    for (const field of ['note', 'url', 'accessDate', 'rights']) {
      const value = data[field];
      const retained = field === 'note' || value === merged[field] || (field === 'accessDate' && captureDate(value));
      if (retained && typeof value === 'string' && value) {
        const flags = field === 'note' ? links.flags(key, value) : [];
        const scope = flags.map(f => f === null ? '?' : f ? '1' : '0').join('');
        const receipt = (scope ? 'scoped-note' : field) + ':' + createHash('sha256').update(scope ? scope + '\0' + value : value).digest('hex');
        insert.run(key, field === 'note' ? 'attachment-note' : 'scalars', receipt);
      }
    }
  }
}

// A mechanical link or parent change can fit even when inserting both timestamps would exceed the limit.
function encodeUpdatedItem(data: Data, previousBytes: number, updated: string, now: string): [string, string] {
  const stamped = JSON.stringify({ ...data, dateAdded: data.dateAdded || updated, dateModified: now });
  if (Buffer.byteLength(stamped) <= Math.max(maxItemBytes, previousBytes)) return [stamped, now];
  return [encodeMergedItem(data, previousBytes), updated];
}

function mergeAttachmentMetadata(db: DatabaseSync, copies: (Source & { hasItem: boolean })[], now: string, links: NoteLinks) {
  const [keep, ...others] = copies;
  Object.assign(keep.data, combineTagsAndRelations(db, copies));
  const notes: string[] = [], flags: (boolean | null)[] = [];
  const seen = new Set<string>();
  for (const copy of copies) {
    const note = copy.data.note;
    if (!note) continue;
    const scope = links.flags(copy.key, note);
    const identity = JSON.stringify([note, scope]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    notes.push(note);
    for (const local of scope) flags.push(local);
  }
  for (const field of ['url', 'accessDate', 'rights']) {
    const value = copies.find(copy => copy.data[field])?.data[field];
    if (value) keep.data[field] = value;
  }
  // Zotero has one accessDate field. Keep other capture times readable and
  // exportable in the attachment note, once per distinct timestamp.
  for (const date of new Set(others.map(copy => copy.data.accessDate))) {
    if (!captureDate(date) || date === keep.data.accessDate) continue;
    const paragraph = '<p>Also accessed on ' + date + '</p>';
    if (!notes.some(note => note.includes(paragraph))) notes.push(paragraph);
  }
  if (notes.length) keep.data.note = notes.join('\n');
  keep.data.dateAdded ||= keep.updated;
  keep.data.dateModified = now;
  const encoded = encodeMergedItem(keep.data);
  rememberAttachmentContributions(db, others, keep.data, keep.key, links);
  if (notes.length) links.save(keep.key, keep.data.note, flags);
  if (keep.hasItem) {
    db.prepare('UPDATE items SET data=?,updated=?,version=version+1 WHERE id=?').run(encoded, now, keep.key);
    db.prepare('DELETE FROM web_file_data WHERE key=?').run(keep.key);
  } else {
    db.prepare('INSERT INTO web_file_data VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data')
      .run(keep.key, encoded);
  }
  const retired = others.map(copy => copy.key);
  const ids = JSON.stringify(retired);
  reparentChildren(db, ids, keep.key, now);
  return ids;
}

function mergeAttachmentCopies(db: DatabaseSync, files: {id:string}[], now: string, links: NoteLinks) {
  const copies = attachmentCopies(db, files, now);
  for (const copy of copies) promoteChildren(db, copy, copies[0].key);
  const ids = mergeAttachmentMetadata(db, copies, now, links);
  const keep = copies[0];
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='zotero_zip_formats'").get()) {
    // Retain a known entry page on the surviving legacy snapshot.
    db.prepare(`INSERT OR IGNORE INTO zotero_zip_formats(id,primaryPath,contentType)
      SELECT ?,f.primaryPath,f.contentType FROM json_each(?) d JOIN zotero_zip_formats f ON f.id=d.value
      ORDER BY f.primaryPath IS NULL,d.key LIMIT 1`).run(keep.key, ids);
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='connector_uploads'").get()) {
    db.prepare('UPDATE connector_uploads SET attachment_id=? WHERE attachment_id IN (SELECT value FROM json_each(?))').run(keep.key, ids);
  }
  // Consolidation always preserves the original keys, primaries and
  // companions until the user explicitly empties Trash.
  for (const copy of copies.slice(1)) {
    const data = {...copy.data,deleted:1,dateModified:now};
    writeItemRecord(db,copy.key,data,now,!copy.hasItem);
    db.prepare('DELETE FROM web_file_data WHERE key=?').run(copy.key);
    db.prepare('INSERT OR IGNORE INTO nas_trashed_duplicates VALUES(?)').run(copy.key);
  }
}

export function trashDuplicateFilesEnabled(db: DatabaseSync) {
  return db.prepare("SELECT data FROM web_settings WHERE key='nasTrashDuplicateFiles'").get()?.data === 'true';
}

// A single source needs no citation merge, retirement or change of parent.
// Share the complete-file comparison and history with source merges.
export async function consolidateAttachments(db: DatabaseSync, root: string, owner: string,
  authorize: () => Promise<boolean>, cache?: FileDigests, signal?: AbortSignal) {
  const version = objectVersion(db,'items',owner);
  const files = await compareStrictFiles(db,root,[owner],signal,cache);
  if (!files.duplicates.length || !await authorize()) return false;
  return transaction(db, () => {
    signal?.throwIfAborted();
    verifyLibraryMount(db,root);
    checkMountedImport(root);
    const parent = db.prepare(`SELECT data,updated FROM items WHERE id=? AND NOT EXISTS
      (SELECT 1 FROM zotero_sync_preserved_items WHERE key=items.id)`).get(owner);
    if (!trashDuplicateFilesEnabled(db) || !parent || !isSource(JSON.parse(String(parent.data))) ||
        version !== objectVersion(db,'items',owner)) return false;
    checkSourceUploads(db,[owner]);
    files.verify();
    const groups = compatibleAttachmentGroups(db,files.duplicates,true,true);
    if (!groups.length) return false;
    db.exec('UPDATE web_clock SET batch=version+1 WHERE id=1');
    const links = new NoteLinks(db), redirects = new Map<string,string>();
    const now = new Date().toISOString();
    const data = JSON.parse(String(parent.data));
    // Older captures can host highlights in the citation JSON even when
    // parentItem points to an attachment. Promote them before moving children.
    if (data.annotations || data.notes) {
      promoteChildren(db,{key:owner,data,updated:String(parent.updated)},owner);
      writeItemRecord(db,owner,data,now,false);
    }
    for (const copies of groups) {
      mergeAttachmentCopies(db,copies,now,links);
      for (const copy of copies.slice(1)) redirects.set(copy.id,copies[0].id);
    }
    redirectLinks(db,redirects,now,links);
    queueMergedFiles(db,owner);
    files.verifyBytes();
    db.exec('UPDATE web_clock SET batch=NULL WHERE id=1');
    return true;
  });
}

type Comparison = Awaited<ReturnType<typeof compareMergeFiles>>;

function attachmentPlan(db:DatabaseSync, keys:string[], files:Comparison, manual:boolean) {
  files.verify();
  const duplicates = compatibleAttachmentGroups(db,files.duplicates,!manual);
  const linked = linkedAttachmentGroups(db,keys);
  if (manual) checkPendingReplacements(db,[...duplicates,...linked]);
  else checkSourceUploads(db,keys);
  // Changing the keeper, a duplicate, or a companion after opening the
  // dialog must not silently change which copies the user agrees to trash.
  const groups = [...duplicates,...linked].map(group=>group.map(copy=>({
    key:copy.id,version:objectVersion(db,'items',copy.id),
    ...('pinned' in copy && {stamp:copy.stamp, members:copy.pinned.map(member=>member.stamp)}),
  })));
  const token = createHash('sha256').update(JSON.stringify([apiPrefix(localLibrary(db)),keys,groups])).digest('hex');
  const count = groups.reduce((total,group)=>total+group.length-1,0);
  return {duplicates,linked,review:{token,count,includesLinks:linked.length>0}};
}

export async function previewMerge(db:DatabaseSync, input:Record<string,unknown>, root:string, signal:AbortSignal) {
  ensureWebVersions(db);
  verifyLibraryMount(db,root);
  checkMountedImport(root);
  const keys = readSources(db,input.items).map(s=>s.key);
  const files = await compareMergeFiles(db,root,keys,signal);
  signal.throwIfAborted();
  return transaction(db,()=>{
    verifyLibraryMount(db,root);
    checkMountedImport(root);
    readSources(db,input.items);
    return attachmentPlan(db,keys,files,true).review;
  });
}

export async function mergeItems(db: DatabaseSync, input: Record<string, unknown>, dataDir: string, mode: 'manual' | 'strict' | 'automatic' = 'manual', cache?: FileDigests,
  authorize?: () => Promise<boolean>) {
  ensureWebVersions(db);
  if (mode !== 'manual' && (Object.keys(input).some(field => field !== 'items') ||
      !Array.isArray(input.items) || input.items.length !== 2)) {
    throw new RequestError(400, 'Expected one pair of source records.');
  }
  if (mode !== 'manual') refreshIdentifiers(db);
  const sources = readSources(db, input.items);
  // The first source is the record the user chose to keep.
  const [keep, ...others] = sources;
  if (mode !== 'manual' && sources.some(source => source.data.itemType !== keep.data.itemType)) {
    throw new RequestError(409, 'Only active records of the same item type qualify.');
  }
  const { data, dates } = combineMetadata(db, sources, object(input.fields ?? {}));
  const compare = mode !== 'manual' ? compareStrictFiles : compareMergeFiles;
  const files = await compare(db, dataDir, sources.map(source => source.key), undefined, cache);
  if (authorize && !await authorize()) throw new RequestError(403,'The library is no longer writable.');
  return transaction(db, () => {
    verifyLibraryMount(db,dataDir);
    const current = readSources(db, input.items);
    checkMountedImport(dataDir);
    if (mode === 'automatic' && !automaticMergeEnabled(db)) throw new RequestError(409, 'Automatic merging is off.');
    if (mode !== 'manual') assertStrictPair(db, current);
    const {duplicates,linked,review} = attachmentPlan(db,sources.map(s=>s.key),files,mode==='manual');
    if (input.reviewToken !== undefined && input.reviewToken !== review.token)
      throw new RequestError(409,'The duplicate attachments changed. Review the merge again.');
    const now = new Date().toISOString();
    const retired = others.map(source => source.key);
    const ids = JSON.stringify(retired);
    db.exec('UPDATE web_clock SET batch=version+1 WHERE id=1');
    const write = db.prepare('UPDATE items SET data=?,version=version+1,updated=? WHERE id=?');
    saveMergedDates(db, keep, dates);
    keep.data = data;
    for (const source of sources) promoteChildren(db, source, keep.key);
    mergeConnectorItems(db, sources.map(source => source.key), keep.key);
    for (const source of sources) {
      if (source !== keep) source.data.deleted = 1;
      source.data.dateAdded ||= source.updated;
      source.data.dateModified = now;
      write.run(source === keep ? encodeMergedItem(source.data) : JSON.stringify(source.data), now, source.key);
    }
    const selected = '(SELECT value FROM json_each(?))';
    const selection = JSON.stringify(sources.map(source => source.key));
    const moves = db.prepare(`SELECT id,owner FROM web_attachment_owners WHERE owner!=stored_owner
      AND (owner IN ${selected} OR stored_owner IN ${selected})`).all(selection, selection);
    for (const move of moves) {
      if (!ensureAttachmentOwner(db, String(move.owner))) throw new RequestError(409, 'The attachment owner could not be identified.');
      db.prepare('UPDATE attachments SET item_id=? WHERE id=?').run(move.owner, move.id);
    }
    mergeMemberships(db, retired, keep.key);
    const links = new NoteLinks(db);
    const redirects = new Map(retired.map(key => [key, keep.key]));
    for (const group of linked) {
      const copies = group.map(({ id, data, updated }) => ({ key: id, data, updated, hasItem: true }));
      const keys = group.map(link => link.id);
      for (const copy of copies) promoteChildren(db, copy, keys[0]);
      mergeConnectorItems(db, keys, keys[0]);
      mergeMemberships(db, keys.slice(1), keys[0]);
      mergeAttachmentMetadata(db, copies, now, links);
      for (const copy of copies.slice(1)) {
        writeItemRecord(db,copy.key,{...copy.data,deleted:1,dateModified:now},now,false);
      }
      for (const copy of copies.slice(1)) redirects.set(copy.key, copies[0].key);
    }
    reparentChildren(db, ids, keep.key, now);
    for (const copies of duplicates) {
      mergeAttachmentCopies(db,copies,now,links);
      for (const file of copies.slice(1)) redirects.set(file.id, copies[0].id);
    }
    redirectLinks(db, redirects, now, links);
    queueMergedFiles(db, keep.key);
    if (duplicates.length) files.verifyBytes();
    db.exec('UPDATE web_clock SET batch=NULL WHERE id=1');
    return { key: keep.key, version: webVersion(db) };
  });
}
