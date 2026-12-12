import { itemWrite, writeItemRecord, WriteError } from './library-writer.ts';
import { isSource, normalizedDOI } from './duplicate-matching.ts';
import { findOpenAccessPDF, validPDF } from './public-pdf.ts';
import { matchesPDF } from './publisher-pdf.ts';
import { NoteLinks } from './note-links.ts';
import { ensureWebVersions, setWebFileHash } from './web-versions.ts';
import { CitationTranslationError, translateCitationText } from './citation-translation.ts';
import { fileStamp, isManagedFileReferenced, syncDirectory } from './managed-files.ts';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { key as newKey, libraryTransaction, transaction, verifyLibraryMount } from './library.ts';

type Fields = Record<string, unknown>;
type Collection = { id: string; name: string; parent_id: string | null };
type Session = { id: string; fingerprint: string; target: string; tags: string; note: string };
type SavedItem = { item_id: string; source: string; added_tags: string; added_note: string; added_note_key: string | null; owns_membership: number; filing_item: string | null };
type Target = { id: string; name: string; level: number; filesEditable: boolean };
export const serverName = 'zotpub';
export const connectorHeaders = {
  'X-Zotero-Version': serverName,
  'X-Zotero-Connector-API-Version': '3',
  'Cache-Control': 'no-store',
};
const rootTarget = 'L1';
const initialized = new WeakSet<DatabaseSync>();
const MAX_FILE = 128 * 1024 * 1024;

class BadRequest extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: connectorHeaders });
}

function isObject(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function object(value: unknown): Fields {
  if (!isObject(value)) throw new BadRequest('OBJECT_REQUIRED');
  return value;
}

function textField(value: unknown, label: string, max = 4096): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new BadRequest(label);
  return value;
}

function parse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new BadRequest('INVALID_JSON');
  }
}

function ensureMembershipOwnership(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('connector_items') WHERE name='owns_membership'").get()) {
    db.exec('ALTER TABLE connector_items ADD COLUMN owns_membership INTEGER NOT NULL DEFAULT 1');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('connector_items') WHERE name='filing_item'").get()) {
    db.exec('ALTER TABLE connector_items ADD COLUMN filing_item TEXT');
    db.exec('CREATE INDEX connector_filing_owner ON connector_items(coalesce(filing_item,item_id)) WHERE owns_membership');
  }
}

function independentFiling(db: DatabaseSync, ids: string) {
  const selected = '(SELECT value FROM json_each(?))';
  return db.prepare(`SELECT item_id,collection_id FROM memberships WHERE item_id IN ${selected}
    EXCEPT SELECT coalesce(c.filing_item,c.item_id),substr(s.target,2) FROM connector_items c JOIN connector_sessions s ON s.id=c.session_id
    WHERE coalesce(c.filing_item,c.item_id) IN ${selected} AND c.owns_membership AND s.target LIKE 'C%'`).all(ids,ids);
}

// When several standalone items contribute the same collection to a new parent,
// a Connector session cannot remove a filing that another item supplied independently.
export function transferConnectorFiling(db: DatabaseSync, keys: string[], parent: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='connector_items'").get()) return;
  ensureMembershipOwnership(db);
  const ids = JSON.stringify(keys);
  const clear = db.prepare(`UPDATE connector_items SET owns_membership=0
    WHERE item_id IN (SELECT value FROM json_each(?))
    AND session_id IN (SELECT id FROM connector_sessions WHERE target=?)`);
  for (const collection of new Set(independentFiling(db,ids).map(row=>row.collection_id))) {
    clear.run(ids,'C' + collection);
  }
  db.prepare('UPDATE connector_items SET filing_item=? WHERE item_id IN (SELECT value FROM json_each(?))').run(parent,ids);
}

export function mergeConnectorItems(db: DatabaseSync, keys: string[], keeper: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='connector_items'").get()) return;
  ensureMembershipOwnership(db);
  const selected = '(SELECT value FROM json_each(?))';
  const ids = JSON.stringify(keys);
  const sessions = db.prepare(`SELECT c.*,s.target FROM connector_items c JOIN connector_sessions s ON s.id=c.session_id
    WHERE c.item_id IN ${selected}`).all(ids);
  const independentCollections = new Set(independentFiling(db,ids).map(row=>row.collection_id));
  const filed = db.prepare(`SELECT c.session_id,c.source,s.target FROM connector_items c
    JOIN connector_sessions s ON s.id=c.session_id WHERE c.filing_item IN ${selected}`).all(ids);
  const moveFiling = db.prepare(`UPDATE connector_items SET filing_item=?,owns_membership=owns_membership AND ?
    WHERE session_id=? AND source=?`);
  for (const row of filed) {
    moveFiling.run(keeper,Number(!independentCollections.has(String(row.target).slice(1))),row.session_id,row.source);
  }
  if (!sessions.length) return;
  // A session may remove only values that it contributed exclusively to the merged record.
  const independentTags = new Set(db.prepare(`SELECT i.id,CASE WHEN t.type='object' THEN t.value->>'$.tag' ELSE t.atom END AS tag
    FROM items i,json_each(i.data,'$.tags') t WHERE i.id IN ${selected}
    EXCEPT SELECT c.item_id,t.value FROM connector_items c,json_each(c.added_tags) t WHERE c.item_id IN ${selected}`)
    .all(ids, ids).map(row => row.tag));
  const update = db.prepare('UPDATE connector_items SET item_id=?,added_tags=?,owns_membership=owns_membership AND ? WHERE session_id=? AND source=?');
  for (const row of sessions) {
    const tags = JSON.parse(String(row.added_tags)).filter((tag: string) => !independentTags.has(tag));
    const shared = !row.filing_item && independentCollections.has(String(row.target).slice(1));
    update.run(keeper, JSON.stringify(tags), Number(!shared), row.session_id, row.source);
  }
}

function ensurePromotedNotes(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('connector_items') WHERE name='added_note_key'").get()) {
    db.exec('ALTER TABLE connector_items ADD COLUMN added_note_key TEXT');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS connector_promoted_notes(
    session_id TEXT NOT NULL, source TEXT NOT NULL, note_key TEXT UNIQUE REFERENCES items(id) ON DELETE SET NULL,
    PRIMARY KEY(session_id,source), FOREIGN KEY(session_id,source) REFERENCES connector_items(session_id,source) ON DELETE CASCADE)`);
}

export function bindPromotedNotes(db: DatabaseSync, owner: string, notes: { key: string; note: string }[]) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='connector_items'").get()) return;
  ensurePromotedNotes(db);
  const insert = db.prepare('INSERT INTO connector_promoted_notes VALUES(?,?,?)');
  const sessions = db.prepare(`SELECT c.session_id,c.source,c.added_note,c.added_note_key FROM connector_items c
    WHERE c.item_id=? AND NOT EXISTS(SELECT 1 FROM connector_promoted_notes n WHERE n.session_id=c.session_id AND n.source=c.source)`)
    .all(owner);
  const existing = db.prepare(`SELECT id FROM items WHERE id=? AND data->>'$.itemType'='note'
    AND NOT EXISTS (SELECT 1 FROM connector_promoted_notes WHERE note_key=items.id)`);
  for (const session of sessions) {
    const index = notes.findLastIndex(note => session.added_note_key
      ? note.key === session.added_note_key : note.note && note.note === session.added_note);
    const key = index >= 0 ? notes.splice(index, 1)[0].key : existing.get(session.added_note_key)?.id ?? null;
    insert.run(session.session_id, session.source, key);
  }
}

export function rewriteConnectorNote(db: DatabaseSync, key: string, original: string, rewritten: string, embeddedKey?: string | null) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='connector_promoted_notes'").get()) return;
  ensurePromotedNotes(db);
  const binding = embeddedKey !== undefined
    ? 'c.item_id=? AND n.session_id IS NULL AND (c.added_note_key IS NULL OR c.added_note_key=?)'
    : '(CASE WHEN n.session_id IS NULL THEN c.added_note_key ELSE n.note_key END)=?';
  const params = embeddedKey !== undefined ? [key, embeddedKey, original] : [key, original];
  const bound = db.prepare(`SELECT c.session_id,c.source FROM connector_items c LEFT JOIN connector_promoted_notes n
    USING(session_id,source) WHERE ${binding} AND c.added_note=?`).get(...params);
  // The browser may echo its original draft after a library-side citation repair.
  if (bound) db.prepare('UPDATE connector_items SET added_note=? WHERE session_id=? AND source=?')
    .run(rewritten, bound.session_id, bound.source);
}

function canParentNote(item: Fields) {
  return !['note', 'attachment', 'annotation'].includes(String(item.itemType));
}

function updateSessionNote(db: DatabaseSync, session: string, row: SavedItem, parent: Fields, note: string) {
  const link = db.prepare('SELECT note_key FROM connector_promoted_notes WHERE session_id=? AND source=?')
    .get(session, row.source);
  let key = String((link ? link.note_key : row.added_note_key) || '');
  const current = key ? db.prepare('SELECT data FROM items WHERE id=?').get(key) : undefined;
  let data = current ? JSON.parse(String(current.data)) : undefined;
  const notes: unknown[] = Array.isArray(parent.notes) ? parent.notes : [];
  const position = !link && !current && row.added_note
    ? notes.findLastIndex(entry => isObject(entry) && entry.note === row.added_note &&
        (!key || entry.key === key))
    : -1;
  const prior = position >= 0 ? notes[position] as Fields : undefined;
  const now = new Date().toISOString();
  if (!link && !current && !canParentNote(parent)) {
    if (prior) notes.splice(position, 1);
    if (note) {
      key = String(prior?.key || newKey(db));
      new NoteLinks(db).prepareEdit(key, prior?.note, note);
      notes.push({ ...prior, key, note });
    }
    if (prior || note) parent.notes = notes;
    return note ? key : null;
  }
  if (prior) {
    const priorKey = typeof prior.key === 'string' && prior.key || newKey(db);
    const occupied = db.prepare('SELECT id FROM items WHERE id=? UNION ALL SELECT id FROM attachments WHERE id=?');
    if (!occupied.get(priorKey, priorKey)) {
      const { key: _key, ...legacy } = prior;
      data = { ...legacy, itemType: 'note', parentItem: row.item_id };
      key = insertCaptureItem(db, data, String(data.dateModified || parent.dateAdded || now), priorKey);
      notes.splice(position, 1);
      if (!notes.length) delete parent.notes;
    }
  }
  // A promoted wrapper note lives under the reference while the capture
  // receipt and uploaded bytes continue to identify the attachment.
  const noteParent = parent.itemType === 'attachment' && parent.parentItem || row.item_id;
  if (data && data.itemType === 'note' && !data.deleted &&
      (data.parentItem === row.item_id || data.parentItem === noteParent) && data.note === row.added_note) {
    if (note) {
      itemWrite(db, key, { note }, false, data, false, now);
    } else itemWrite(db, key, { deleted: 1 }, false, data, false, now);
  } else {
    // Preserve independent edits to a previously captured note.
    key = note ? insertCaptureItem(db, { itemType: 'note', parentItem: noteParent, note }, now) : '';
  }
  db.prepare(`INSERT INTO connector_promoted_notes(session_id,source,note_key) VALUES(?,?,?)
    ON CONFLICT(session_id,source) DO UPDATE SET note_key=excluded.note_key`).run(session, row.source, note ? key : null);
  return note ? key : null;
}

export function initializeConnector(db: DatabaseSync) {
  if (initialized.has(db)) return;
  ensureWebVersions(db);
  libraryTransaction(db, () => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS connector_sessions (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, target TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]',
      note TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS connector_items (
      session_id TEXT NOT NULL REFERENCES connector_sessions(id) ON DELETE CASCADE, source TEXT NOT NULL,
      item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, added_tags TEXT NOT NULL DEFAULT '[]',
      added_note TEXT NOT NULL DEFAULT '', added_note_key TEXT, captured_doi TEXT, PRIMARY KEY(session_id, source)
    );
    CREATE INDEX IF NOT EXISTS connector_items_by_item ON connector_items(item_id);
    CREATE TABLE IF NOT EXISTS connector_uploads (
      session_id TEXT NOT NULL REFERENCES connector_sessions(id) ON DELETE CASCADE, source TEXT NOT NULL,
      digest TEXT NOT NULL, attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
      PRIMARY KEY(session_id, source)
    );
    CREATE TABLE IF NOT EXISTS connector_link_captures(
      session_id TEXT NOT NULL REFERENCES connector_sessions(id) ON DELETE CASCADE, source TEXT NOT NULL,
      PRIMARY KEY(session_id,source)
    );
    CREATE TABLE IF NOT EXISTS connector_settings (id INTEGER PRIMARY KEY CHECK(id = 1), target TEXT NOT NULL);
    INSERT OR IGNORE INTO connector_settings VALUES (1, 'L1');
    CREATE VIEW IF NOT EXISTS connector_destinations AS
      WITH RECURSIVE visible AS (
        SELECT c.id,c.name,c.parent_id FROM collections c LEFT JOIN web_collection_data d ON d.key=c.id
        WHERE NOT coalesce(json_extract(d.data,'$.deleted'),0)
      ), active AS (
        SELECT * FROM visible WHERE parent_id IS NULL
        UNION ALL SELECT c.* FROM visible c JOIN active p ON c.parent_id=p.id
      ) SELECT * FROM active;
  `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('connector_items') WHERE name='captured_doi'").get()) {
      db.exec('ALTER TABLE connector_items ADD COLUMN captured_doi TEXT');
    }
    ensureMembershipOwnership(db);
    ensurePromotedNotes(db);
    repairLegacyCaptures(db);
  });
  initialized.add(db);
}

function target(db: DatabaseSync) {
  const value = db.prepare('SELECT target FROM connector_settings WHERE id=1').get()!.target as string;
  return value !== rootTarget && !db.prepare('SELECT 1 FROM connector_destinations WHERE id=?').get(value.slice(1))
    ? rootTarget
    : value;
}

function selected(db: DatabaseSync) {
  const selectedId = target(db);
  const rows = db.prepare('SELECT id,name,parent_id FROM connector_destinations ORDER BY name COLLATE NOCASE, id')
    .all() as Collection[];
  const children = new Map<string | null, Collection[]>();
  for (const row of rows) {
    const list = children.get(row.parent_id) || [];
    if (!list.length) children.set(row.parent_id, list);
    list.push(row);
  }
  const targets: Target[] = [{ id: rootTarget, name: 'My Library', level: 0, filesEditable: true }];
  const stack = (children.get(null) || []).map((row) => ({ row, level: 1 })).reverse();
  while (stack.length) {
    const { row, level } = stack.pop()!;
    targets.push({ id: 'C' + row.id, name: row.name, level, filesEditable: true });
    const descendants = children.get(row.id) || [];
    for (let i = descendants.length - 1; i >= 0; i--) stack.push({ row: descendants[i], level: level + 1 });
  }
  const active = targets.find((t) => t.id === selectedId) || targets[0];
  return json({
    libraryID: 1,
    libraryName: 'My Library',
    libraryEditable: true,
    filesEditable: true,
    editable: true,
    id: active.id === rootTarget ? null : active.id,
    name: active.name,
    targets,
    tags: { L1: [] },
  });
}

function hash(value: string | Uint8Array) {
  return createHash('sha256').update(value).digest('hex');
}
function readSession(db: DatabaseSync, id: string): Session {
  const row = db.prepare('SELECT * FROM connector_sessions WHERE id=?').get(id);
  if (!row) throw new BadRequest('SESSION_NOT_FOUND');
  return row as Session;
}

// Only session metadata is expirable. Items and attachment files belong to the library.
function beginSession(db: DatabaseSync, id: string, fingerprint: string, destination?: string) {
  db.prepare('DELETE FROM connector_sessions WHERE created < unixepoch() - 30*86400').run();
  const existing = db.prepare('SELECT fingerprint FROM connector_sessions WHERE id=?').get(id);
  if (existing && existing.fingerprint !== fingerprint) throw new BadRequest('SESSION_EXISTS', 409);
  if (existing) return false;
  db.prepare('INSERT INTO connector_sessions(id,fingerprint,target) VALUES(?,?,?)').run(
    id,
    fingerprint,
    destination ?? target(db),
  );
  return true;
}

function insertCaptureItem(db: DatabaseSync, data: Fields, captured: string, key = newKey(db)) {
  const metadata = { ...data };
  if (data.accessDate === 'CURRENT_TIMESTAMP') metadata.accessDate = captured;
  if (Array.isArray(data.tags)) metadata.tags = normalizedCaptureTags(data.tags);
  itemWrite(db, key, metadata, false, undefined, false, captured);
  return key;
}

function normalizedCaptureTags(tags: unknown[]) {
  return tags.map(tag => typeof tag === 'string' ? { tag } : tag);
}

function capturedNote(value: unknown) {
  const note = typeof value === 'string' ? { note: value } : value;
  return isObject(note) && typeof note.note === 'string' ? note : undefined;
}

function linkedAttachment(value: unknown) {
  if (!isObject(value) || (value.snapshot !== false && value.linkMode !== 'linked_url') ||
      typeof value.url !== 'string' || !value.url.trim()) return undefined;
  const title = typeof value.title === 'string' && value.title || 'Attachment';
  const fields: Fields = { itemType: 'attachment', linkMode: 'linked_url', url: value.url, title };
  for (const field of ['note', 'tags', 'relations', 'accessDate', 'dateAdded', 'dateModified']) {
    if (field in value) fields[field] = value[field];
  }
  const contentType = value.contentType || value.mimeType;
  if (typeof contentType === 'string' && contentType) fields.contentType = contentType;
  return { attachment: value, data: fields };
}

function attachmentIdentity(parent: string, source: string) {
  return JSON.stringify([parent, source]);
}

function saveLinkedAttachment(
  db: DatabaseSync, link: NonNullable<ReturnType<typeof linkedAttachment>>, parent: string, date: string,
  entries: { session: string; source: string }[],
) {
  const { attachment, data } = link;
  const url = String(attachment.url);
  const source = String(attachment.id || url);
  const uploaded = db.prepare('SELECT 1 FROM connector_uploads WHERE session_id=? AND source=?');
  // Preserve a payload already recorded for this source by an earlier release.
  if (entries.some(entry => uploaded.get(entry.session, attachmentIdentity(entry.source, source)))) return false;
  insertCaptureItem(db, { ...data, parentItem: parent }, date);
  const remember = db.prepare('INSERT OR IGNORE INTO connector_link_captures VALUES(?,?)');
  for (const entry of entries) {
    remember.run(entry.session, attachmentIdentity(entry.source, source));
    if (source !== url) remember.run(entry.session, attachmentIdentity(entry.source, url));
  }
  return true;
}

function repairLegacyCaptures(db: DatabaseSync) {
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?");
  const moveReservation = table.get('zotero_desktop_keys')
    ? db.prepare("UPDATE zotero_desktop_keys SET source=? WHERE kind='items' AND source=?") : undefined;
  const reservationExists = moveReservation
    ? db.prepare("SELECT 1 FROM zotero_desktop_keys WHERE kind='items' AND source=?") : undefined;
  const moveBinding = table.get('zotero_sync_bindings')
    ? db.prepare("UPDATE zotero_sync_bindings SET local=? WHERE kind='items' AND local=?") : undefined;
  const bindingExists = moveBinding
    ? db.prepare("SELECT 1 FROM zotero_sync_bindings WHERE kind='items' AND local=?") : undefined;
  const sessions = db.prepare('SELECT session_id AS session,source FROM connector_items WHERE item_id=?');
  const unbound = db.prepare(`SELECT c.session_id,c.source,c.added_note FROM connector_items c
    WHERE c.item_id=? AND c.added_note<>'' AND c.added_note_key IS NULL
      AND NOT EXISTS(SELECT 1 FROM connector_promoted_notes n WHERE n.session_id=c.session_id AND n.source=c.source)`);
  const bind = db.prepare('UPDATE connector_items SET added_note_key=? WHERE session_id=? AND source=?');
  const parents = db.prepare(`SELECT id,data,updated FROM items
    WHERE json_type(data,'$.notes')='array' OR json_type(data,'$.attachments')='array'`).all();
  for (const row of parents) {
    const parent = String(row.id);
    const item = JSON.parse(String(row.data));
    let changed = false;
    if (Array.isArray(item.notes)) {
      const used = new Set(item.notes.filter(isObject).map((note: Fields) => note.key));
      item.notes = item.notes.map((value: unknown, index: number) => {
        const note = capturedNote(value);
        if (!note || note.key) return value;
        let key: string;
        do { key = newKey(db); } while (used.has(key) || reservationExists?.get(key) || bindingExists?.get(key));
        used.add(key);
        const legacy = parent + '/note/' + index;
        moveReservation?.run(key, legacy);
        moveBinding?.run(key, legacy);
        changed = true;
        return { ...note, key };
      });
      const available = item.notes.filter(isObject);
      for (const session of unbound.all(parent)) {
        const index = available.findLastIndex((note: Fields) => note.key && note.note === session.added_note);
        if (index >= 0) bind.run(String(available.splice(index, 1)[0].key), session.session_id, session.source);
      }
    }
    if (Array.isArray(item.attachments)) {
      const entries = sessions.all(parent) as { session: string; source: string }[];
      item.attachments = item.attachments.filter((value: unknown) => {
        const link = linkedAttachment(value);
        if (!link) return true;
        const source = link.attachment.parentItem;
        const matching = source ? entries.filter(entry => entry.source === String(source)) : entries;
        const saved = saveLinkedAttachment(db, link, parent, String(row.updated), matching);
        changed ||= saved;
        return !saved;
      });
      if (!item.attachments.length) delete item.attachments;
    }
    if (changed) writeItemRecord(db, parent, item, null, false);
  }
}

function saveItem(db: DatabaseSync, session: Session, source: string | null, data: Fields) {
  const captured = new Date().toISOString();
  const { notes, attachments, ...parent } = data;
  if (source !== null && session.target !== rootTarget) parent.collections = [session.target.slice(1)];
  const key = insertCaptureItem(db, parent, captured);
  if (Array.isArray(notes)) {
    for (const value of notes) {
      const note = capturedNote(value);
      if (!note) continue;
      const { key: _key, version: _version, id: _id, collections: _collections, ...child } = note;
      insertCaptureItem(db, { ...child, itemType: 'note', parentItem: key }, captured);
    }
  }
  if (Array.isArray(attachments)) {
    const entries = source === null ? [] : [{ session: session.id, source }];
    for (const attachment of attachments) {
      const link = linkedAttachment(attachment);
      if (link) saveLinkedAttachment(db, link, key, captured, entries);
    }
  }
  // Child records inherit their parent’s collection and are not separate session targets.
  if (source === null) return key;
  db.prepare('INSERT INTO connector_items(session_id,source,item_id,captured_doi) VALUES(?,?,?,?)').run(
    session.id, source, key, captureDOI(parent) || null,
  );
  return key;
}

function saveItems(db: DatabaseSync, data: Fields, snapshot: boolean) {
  const id = textField(data.sessionID, 'SESSION_ID_REQUIRED', 256);
  let entries: { source: string; item: Fields }[];
  if (snapshot) {
    if (data.title !== undefined && typeof data.title !== 'string') throw new BadRequest('INVALID_TITLE');
    const url = textField(data.url || data.uri, 'URL_REQUIRED', 32768);
    entries = [{
      source: url,
      item: {
        itemType: 'webpage',
        title: data.title || url,
        url,
        accessDate: new Date().toISOString().slice(0, 10),
      },
    }];
  } else {
    if (!Array.isArray(data.items) || !data.items.length || data.items.length > 1000) {
      throw new BadRequest('ITEMS_REQUIRED');
    }
    entries = data.items.map((raw) => {
      const { id: sourceID, key: _key, version: _version, collections: _collections, ...item } = object(raw);
      const source = textField(String(sourceID ?? ''), 'ITEM_ID_REQUIRED', 32768);
      textField(item.itemType, 'ITEM_TYPE_REQUIRED', 128);
      if (typeof item.title !== 'string') item.title = '';
      return { source, item };
    });
  }
  if (new Set(entries.map((e) => e.source)).size !== entries.length) {
    throw new BadRequest('DUPLICATE_ITEM_ID');
  }
  const fingerprint = hash(
    snapshot
      ? JSON.stringify(['webpage', data.url || data.uri, data.title])
      : JSON.stringify(['items', entries]),
  );
  libraryTransaction(db, () => {
    if (!beginSession(db, id, fingerprint)) return;
    const session = readSession(db, id);
    for (const { source, item } of entries) saveItem(db, session, source, item);
  });
  return json({}, 201);
}

async function importCitations(req: Request, db: DatabaseSync) {
  const sessionID = textField(new URL(req.url).searchParams.get('session'), 'SESSION_ID_REQUIRED', 256);
  const body = await req.text();
  if (!body.trim()) throw new BadRequest('EMPTY_CITATION_FILE');
  const fingerprint = hash('import\0' + body);
  const receipt = () => json(db.prepare(`
    SELECT i.id, json_extract(i.data, '$.itemType') AS itemType, json_extract(i.data, '$.title') AS title
    FROM connector_items ci JOIN items i ON i.id=ci.item_id WHERE ci.session_id=? ORDER BY ci.rowid
  `).all(sessionID), 201);
  const existing = db.prepare('SELECT fingerprint FROM connector_sessions WHERE id=?').get(sessionID);
  if (existing) {
    if (existing.fingerprint !== fingerprint) throw new BadRequest('SESSION_EXISTS', 409);
    return receipt();
  }

  const destination = target(db);
  const items = await translateCitationText(body, req.signal);
  return libraryTransaction(db, () => {
    if (beginSession(db, sessionID, fingerprint, destination)) {
      if (destination !== rootTarget && !db.prepare('SELECT 1 FROM connector_destinations WHERE id=?').get(destination.slice(1))) {
        throw new BadRequest('COLLECTION_NOT_FOUND', 409);
      }
      const session = readSession(db, sessionID);
      const keys = new Map<string, string>();
      // Zotero API JSON emits each parent before its child notes and attachments.
      for (const [index, record] of items.entries()) {
        const { key, version: _version, collections: _collections, parentItem, ...data } = object(record);
        textField(data.itemType, 'ITEM_TYPE_REQUIRED', 128);
        if (parentItem !== undefined && parentItem !== false) {
          const parent = keys.get(String(parentItem));
          if (!parent) throw new BadRequest('INVALID_IMPORTED_PARENT', 422);
          data.parentItem = parent;
        }
        const localKey = saveItem(db, session, data.parentItem ? null : String(index), data);
        if (typeof key === 'string') keys.set(key, localKey);
      }
    }
    return receipt();
  });
}

function tags(value: unknown): string[] {
  if (value === undefined) return [];
  const parts = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(parts) || parts.some((t) => typeof t !== 'string')) throw new BadRequest('INVALID_TAGS');
  return [...new Set((parts as string[]).map((t) => t.trim()).filter(Boolean))];
}
function tagName(value: unknown) {
  return typeof value === 'string'
    ? value
    : value && typeof value === 'object'
    ? (value as Fields).tag
    : undefined;
}

function updateSession(db: DatabaseSync, data: Fields) {
  const id = textField(data.sessionID, 'SESSION_ID_REQUIRED', 256);
  const dest = textField(data.target, 'TARGET_REQUIRED', 256);
  return libraryTransaction(db, () => {
    const s = readSession(db, id);
    if (
      dest !== rootTarget &&
      (!dest.startsWith('C') || !db.prepare('SELECT 1 FROM connector_destinations WHERE id=?').get(dest.slice(1)))
    ) {
      throw new BadRequest('COLLECTION_NOT_FOUND');
    }
    const lastClientTags: string[] = JSON.parse(s.tags);
    const requestedTags = data.tags === undefined ? lastClientTags : tags(data.tags);
    const newlyRequested = new Set(requestedTags.filter(tag => !lastClientTags.includes(tag)));
    const note = data.note === undefined ? s.note : data.note;
    if (typeof note !== 'string') throw new BadRequest('INVALID_NOTE');
    const rows = db.prepare('SELECT * FROM connector_items WHERE session_id=?').all(id) as SavedItem[];
    for (const row of rows) {
      const { item_id } = row;
      const original = db.prepare('SELECT data FROM items WHERE id=?').get(item_id)?.data as string | undefined;
      if (!original) continue;
      const item = JSON.parse(original);
      const filingKey = item.itemType === 'attachment' && item.parentItem || item_id;
      const peers = db.prepare(`SELECT added_tags FROM connector_items WHERE item_id=? AND session_id!=?`).all(item_id, id);
      const peerTags = new Set<string>(peers.flatMap(peer => JSON.parse(String(peer.added_tags))));
      let ownsMembership = row.owns_membership;
      let filingItem = row.filing_item;
      let collections: Set<string> | undefined;
      if (dest !== s.target) {
        // The capture still owns its attachment, tags, and notes. Filing follows
        // its current parent, including sessions for siblings of the same parent.
        const filingPeers = db.prepare(`SELECT DISTINCT s.target FROM connector_items c
          JOIN connector_sessions s ON s.id=c.session_id
          WHERE c.session_id<>? AND c.owns_membership AND coalesce(c.filing_item,c.item_id)=?`)
          .all(id,filingKey);
        const peerOwns = (target:string) => filingPeers.some(peer=>peer.target === target);
        collections = new Set(db.prepare('SELECT collection_id FROM memberships WHERE item_id=?').all(filingKey)
          .map(member => String(member.collection_id)));
        if (ownsMembership && (filingItem || item_id) === filingKey && s.target !== rootTarget && !peerOwns(s.target)) {
          collections.delete(s.target.slice(1));
        }
        filingItem = filingKey === item_id ? null : filingKey;
        ownsMembership = 0;
        if (dest !== rootTarget) {
          const collection = dest.slice(1);
          ownsMembership = Number(!collections.has(collection) || peerOwns(dest));
          collections.add(collection);
        }
      }
      if (collections && filingKey !== item_id) {
        itemWrite(db,filingKey,{collections:[...collections]},false,undefined);
        collections = undefined;
      }
      const previous = new Set<string>(JSON.parse(row.added_tags));
      const base = (Array.isArray(item.tags) ? item.tags : []).filter((tag: unknown) =>
        !previous.has(String(tagName(tag))) || peerTags.has(String(tagName(tag)))
      );
      const retained = new Set(base.map(tagName));
      // The popup resends all tags on note and destination edits. Only a new
      // request or an existing ownership receipt can claim an assignment.
      const addedTags = requestedTags.filter(tag =>
        (newlyRequested.has(tag) || previous.has(tag)) && (!retained.has(tag) || peerTags.has(tag))
      );
      if (previous.size || addedTags.length) item.tags = [...base, ...addedTags.filter(tag => !retained.has(tag)).map(tag => ({ tag }))];
      const nextNote = note === s.note ? row.added_note : note;
      const noteKey = nextNote === row.added_note ? row.added_note_key :
        updateSessionNote(db, id, row, item, nextNote);
      if (original !== JSON.stringify(item) || collections) {
        const before = JSON.parse(original);
        if (JSON.stringify(before.notes) !== JSON.stringify(item.notes)) {
          // Older sessions can own an embedded note on an attachment. Preserve the
          // recorded identity while removing or editing that exact legacy entry.
          writeItemRecord(db, item_id, item, new Date().toISOString(), false, collections && [...collections]);
        } else {
          const change: Fields = {};
          if (Array.isArray(item.tags)) change.tags = normalizedCaptureTags(item.tags);
          if (collections) change.collections = [...collections];
          itemWrite(db, item_id, change, false, before);
        }
      }
      db.prepare('UPDATE connector_items SET owns_membership=?,filing_item=?,added_tags=?,added_note=?,added_note_key=? WHERE session_id=? AND source=?').run(
        ownsMembership, filingItem,
        JSON.stringify(addedTags),
        nextNote,
        noteKey,
        id,
        row.source,
      );
    }
    db.prepare('UPDATE connector_sessions SET target=?,tags=?,note=? WHERE id=?').run(
      dest,
      JSON.stringify(requestedTags),
      note,
      id,
    );
    db.prepare('UPDATE connector_settings SET target=? WHERE id=1').run(dest);
    return json({});
  });
}

function decodedHeader(raw: unknown) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/^=\?UTF-8\?Q\?(.+)\?=$/i, (_, content: string) => {
    const bytes = content.replace(/_/g, ' ').replace(
      /=([A-F\d]{2})/gi,
      (_, hex) => String.fromCharCode(parseInt(hex, 16)),
    );
    return Buffer.from(bytes, 'latin1').toString('utf8');
  });
}

function decodedTitle(raw: unknown) {
  return decodedHeader(raw).replace(/[\x00-\x1f\x7f/\\]/g, ' ').trim().slice(0, 250);
}

type Upload = {
  session: string;
  source: string;
  parent: string;
  url: string;
  title: string;
  mime: string;
  bytes: Uint8Array;
  filename?: string;
};
export function attachmentBasename(value: unknown) {
  return typeof value === 'string' && value && value !== '.' && value !== '..' &&
    !/[/\\\x00-\x1f\x7f]/.test(value) && !/^[a-z]:/i.test(value) && Buffer.byteLength(value) <= 255 ? value : undefined;
}
function sourceFilename(file: Pick<Upload, 'url' | 'title' | 'filename'>, extension = '') {
  if (file.filename) return file.filename;
  const hasExtension = (value: string) => extension === '.html' ? /\.x?html?$/i.test(value) :
    value.toLowerCase().endsWith(extension);
  try {
    const name = attachmentBasename(decodeURIComponent(new URL(file.url).pathname.split('/').pop() || ''));
    if (name && hasExtension(name) && !/\.(?:cgi|php|aspx?|jsp|do|action)$/i.test(name)) return name;
  } catch { /* Some translators supply a title without a file URL. */ }
  const title = attachmentBasename(file.title) || 'Attachment';
  return hasExtension(title) ? title : title + extension;
}
// The temporary hard link is the ownership receipt on either side of SQLite COMMIT.
// A crash before link() leaves only a private stage. After link(), both names
// identify the same inode until the attachment row and retry receipt commit.
const captureDirectory = '.connector-staging';
const captureName = /^([a-f0-9-]{36}(?:\.(?:pdf|epub|html|xhtml))?)\.([a-f0-9]{64})$/;

function retireCapture(db: DatabaseSync, root: string, name: string) {
  const match = captureName.exec(name);
  if (!match) return;
  verifyLibraryMount(db, root);
  const directory = join(root, captureDirectory);
  if (!lstatSync(directory).isDirectory()) throw new Error('Invalid Connector staging directory.');
  const stage = join(directory, name);
  const staged = lstatSync(stage, {bigint:true, throwIfNoEntry:false});
  if (!staged?.isFile()) return;
  const relative = 'files/' + match[1], file = join(root, relative);
  const visible = lstatSync(file, {bigint:true, throwIfNoEntry:false});
  if (visible?.isFile() && visible.dev === staged.dev && visible.ino === staged.ino
      && !isManagedFileReferenced(db, relative)) {
    if (visible.size <= BigInt(MAX_FILE) && hash(readFileSync(stage)) === match[2]
        && fileStamp(lstatSync(file, {bigint:true})) === fileStamp(visible)) {
      unlinkSync(file);
      syncDirectory(join(root, 'files'));
    } else {
      console.warn('Preserving independently changed Connector file:', relative);
    }
  }
  unlinkSync(stage);
  syncDirectory(directory);
}

export function recoverConnectorCaptures(db: DatabaseSync, root: string) {
  verifyLibraryMount(db, root);
  const directory = join(root, captureDirectory);
  const entry = lstatSync(directory, {throwIfNoEntry:false});
  if (!entry) return;
  if (!entry.isDirectory()) throw new Error('Invalid Connector staging directory.');
  transaction(db, () => {
    for (const name of readdirSync(directory)) retireCapture(db, root, name);
  });
}

/** Publish file bytes and catalog changes together. A replay can return without staging any bytes. */
export function withStoredCapture<T>(db: DatabaseSync, dataDir: string, bytes: Uint8Array, suffix: string, digest: string,
  publish: (stageFile: () => string) => T): T {
  let staged: string | undefined;
  try {
    return libraryTransaction(db, () => publish(() => {
      const basename = randomUUID() + suffix;
      const path = 'files/' + basename;
      verifyLibraryMount(db, dataDir);
      const directory = join(dataDir, captureDirectory);
      if (mkdirSync(directory, {recursive:true, mode:0o700})) syncDirectory(dataDir);
      if (!lstatSync(directory).isDirectory()) throw new Error('Invalid Connector staging directory.');
      const nameOnDisk = basename + '.' + digest;
      const stage = join(directory, nameOnDisk);
      const fd = openSync(stage, 'wx', 0o600);
      staged = nameOnDisk;
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncDirectory(directory);
      verifyLibraryMount(db, dataDir);
      linkSync(stage, join(dataDir, path));
      syncDirectory(join(dataDir, 'files'));
      verifyLibraryMount(db, dataDir);
      return path;
    }));
  } finally {
    if (staged) {
      try { transaction(db, () => retireCapture(db, dataDir, staged!)); }
      catch { console.warn('Connector staging cleanup is pending:', staged); }
    }
  }
}

function captureDOI(fields: Fields) {
  if (!isSource(fields)) return '';
  return normalizedDOI(fields.DOI) || normalizedDOI(/^DOI:\s*(\S+)/im.exec(String(fields.extra || ''))?.[1]);
}

type CaptureParent = { item_id: string; data: string; captured_doi: string | null };

function captureParent(db: DatabaseSync, session: string, source: string) {
  return db.prepare(`SELECT c.item_id,i.data,c.captured_doi FROM connector_items c JOIN items i ON i.id=c.item_id
    WHERE c.session_id=? AND c.source=?`).get(session, source) as CaptureParent | undefined;
}

function verifiedCaptureDOI(parent: CaptureParent, data = JSON.parse(parent.data)) {
  const doi = captureDOI(data);
  // Older sessions have no original DOI. Keep their existing resolver and upload behavior.
  if (parent.captured_doi && doi !== parent.captured_doi) throw new BadRequest('RESOLVER_ITEM_CHANGED', 409);
  return doi;
}

function storeUpload(db: DatabaseSync, dataDir: string, file: Upload, standalone: boolean) {
  if (!file.bytes.length) throw new BadRequest('EMPTY_ATTACHMENT');
  if (file.bytes.length > MAX_FILE) throw new BadRequest('ATTACHMENT_TOO_LARGE', 413);
  const digest = hash(file.bytes);
  const identity = attachmentIdentity(file.parent, file.source);
  const suffix =
    ({ 'application/pdf': '.pdf', 'application/epub+zip': '.epub', 'text/html': '.html', 'application/xhtml+xml': '.xhtml' } as Record<
      string,
      string
    >)[file.mime] ?? '';
  const name = file.title || 'Attachment';
  const source = URL.parse(file.url);
  const webSource = source && ['http:', 'https:'].includes(source.protocol) && !source.username && !source.password;
  withStoredCapture(db, dataDir, file.bytes, suffix, digest, stageFile => {
    if (standalone) {
      if (
        beginSession(db, file.session, hash(JSON.stringify(['standalone', file.url, file.title, digest])))
      ) {
        saveItem(db, readSession(db, file.session), file.parent, {
          itemType: 'attachment',
          title: name,
          contentType: file.mime,
        });
      }
    }
    readSession(db, file.session);
    const parent = captureParent(db, file.session, file.parent);
    if (!parent) throw new BadRequest('PARENT_ITEM_NOT_FOUND');
    const exists = db.prepare('SELECT digest FROM connector_uploads WHERE session_id=? AND source=?').get(
      file.session,
      identity,
    );
    if (exists) {
      if (digest !== exists.digest) throw new BadRequest('ATTACHMENT_EXISTS', 409);
      return;
    }
    if (db.prepare('SELECT 1 FROM connector_link_captures WHERE session_id=? AND source=?').get(file.session, identity)) {
      return;
    }
    // Check in the write transaction, after idempotent replays and before publishing bytes.
    if (!standalone && file.mime === 'application/pdf' && parent.captured_doi) verifiedCaptureDOI(parent);
    const owner = parent.item_id;
    const id = standalone ? owner : newKey(db);
    const path = stageFile();
    const filename = sourceFilename(file, suffix);
    db.prepare('INSERT INTO library_file_write VALUES(?,?,?,?,?,1)').run(id, owner, filename, file.mime, path);
    const metadata = {
      itemType: 'attachment', filename, title: name, contentType: file.mime,
      ...(webSource ? { linkMode: 'imported_url', url: file.url } : { linkMode: 'imported_file' }),
      ...(standalone ? {} : { parentItem: owner }),
    };
    itemWrite(db, id, metadata, false, undefined);
    setWebFileHash(db, id, path, createHash('md5').update(file.bytes).digest('hex'));
    db.prepare('INSERT INTO connector_uploads(session_id,source,digest,attachment_id) VALUES(?,?,?,?)').run(
      file.session,
      identity,
      digest,
      id,
    );
    if (!standalone) {
      // Legacy callers use the source row version when editing its file list.
      const row = db.prepare('SELECT data FROM items WHERE id=?').get(owner)!;
      writeItemRecord(db, owner, JSON.parse(String(row.data)), new Date().toISOString(), false);
    }
  });
  return json(standalone ? { canRecognize: false } : {}, 201);
}

async function attachmentResolver(request: Request, db: DatabaseSync, dir: string, save: boolean,
  resolvePDF: typeof findOpenAccessPDF) {
  const data = object(parse(await request.text()));
  const session = textField(data.sessionID, 'SESSION_ID_REQUIRED', 256);
  const parent = textField(String(data.itemID ?? ''), 'ITEM_ID_REQUIRED', 32768);
  const source = textField(data.attachmentID ?? 'resolver-pdf', 'ATTACHMENT_ID_REQUIRED', 32768);
  const readTarget = () => {
    const row = captureParent(db, session, parent);
    if (!row) return;
    const fields = JSON.parse(row.data);
    const doi = verifiedCaptureDOI(row, fields);
    if (doi) return {id:row.item_id, doi, citation:{...fields, DOI:doi}};
  };
  if (!save) return json(!!readTarget());

  // The same source ID is used by the browser fallback. A delayed response or replay
  // must not attach a second version of the article to this save session.
  const receipt = db.prepare(`SELECT coalesce(d.data->>'$.title',a.name) AS title FROM connector_uploads u
    JOIN attachments a ON a.id=u.attachment_id LEFT JOIN web_file_data d ON d.key=a.id
    WHERE u.session_id=? AND u.source=?`);
  const saved = () => receipt.get(session, attachmentIdentity(parent, source));
  const previous = saved();
  if (previous) return json(previous.title, 201);
  const target = readTarget();
  if (!target) throw new BadRequest('NO_ATTACHMENT_RESOLVER', 404);
  let file;
  try {
    // A repository can return a complete PDF for another work. Check each
    // location before it can claim the browser's primary attachment receipt.
    let verified: Buffer | undefined;
    const accept = async (bytes: Buffer) => {
      if (!await matchesPDF(target.citation, bytes, request.signal)) return false;
      verified = bytes;
      return true;
    };
    const candidate = await resolvePDF(target.doi, request.signal, undefined, accept);
    if (candidate && (candidate.bytes === verified || await accept(candidate.bytes))) file = candidate;
  } catch { /* A service failure leaves the browser's page-file fallback available. */ }
  const current = readTarget();
  if (current?.id !== target.id || current?.doi !== target.doi) throw new BadRequest('RESOLVER_ITEM_CHANGED', 409);
  const completed = saved();
  if (completed) return json(completed.title, 201);
  if (!file || request.signal.aborted) throw new BadRequest('OPEN_ACCESS_PDF_UNAVAILABLE', 404);
  const title = 'Open-Access PDF';
  storeUpload(db, dir, {session, parent, source, title, mime:'application/pdf',
    bytes:file.bytes, filename:attachmentBasename(file.filename), url:file.url}, false);
  const stored = saved();
  if (!stored) throw new BadRequest('RESOLVER_ATTACHMENT_NOT_STORED', 409);
  return json(stored.title, 201);
}

async function binary(req: Request, db: DatabaseSync, dataDir: string, standalone: boolean) {
  const meta = object(parse(req.headers.get('x-metadata') || 'null'));
  const session = textField(
    meta.sessionID || new URL(req.url).searchParams.get('sessionID'),
    'SESSION_ID_REQUIRED',
    256,
  );
  const url = typeof meta.url === 'string' ? meta.url : '';
  const parent = textField(String((standalone ? url : meta.parentItemID) ?? ''), 'PARENT_REQUIRED', 32768);
  const source = textField(String(meta.id || url), 'ATTACHMENT_ID_REQUIRED', 32768);
  const mime = (req.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim()
    .toLowerCase();
  if (!/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(mime)) {
    throw new BadRequest('INVALID_CONTENT_TYPE');
  }
  const bytes = Buffer.from(await req.arrayBuffer());
  if (meta.validatePDF === true && mime === 'application/pdf' && !validPDF(bytes)) throw new BadRequest('INCOMPLETE_PDF', 422);
  return storeUpload(db, dataDir, {
    session,
    source,
    parent,
    url,
    mime,
    title: decodedTitle(meta.title),
    filename: attachmentBasename(decodedHeader(meta.filename)),
    bytes,
  }, standalone);
}

function singleFile(db: DatabaseSync, dir: string, data: Fields) {
  const session = textField(data.sessionID, 'SESSION_ID_REQUIRED', 256);
  const url = textField(data.url, 'URL_REQUIRED', 32768);
  const parent = Array.isArray(data.items) && data.items.length ? String(object(data.items[0]).id) : url;
  if (typeof data.snapshotContent !== 'string' || !data.snapshotContent) {
    throw new BadRequest('SNAPSHOT_REQUIRED');
  }
  return storeUpload(db, dir, {
    session,
    source: 'singlefile:' + url,
    parent,
    url,
    mime: 'text/html',
    title: decodedTitle(data.title) || 'Snapshot',
    filename: attachmentBasename(data.filename),
    bytes: Buffer.from(data.snapshotContent),
  }, false);
}

export async function connector(request: Request, db: DatabaseSync, dataDir: string, resolvePDF = findOpenAccessPDF): Promise<Response> {
  const action = new URL(request.url).pathname.slice('/connector/'.length);
  try {
    initializeConnector(db);
    if (request.method === 'GET' && action === 'ping') {
      return new Response(serverName + ' connector server is available', { headers: connectorHeaders });
    }
    if (request.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    if (action === 'saveAttachment' || action === 'saveStandaloneAttachment') {
      return await binary(request, db, dataDir, action === 'saveStandaloneAttachment');
    }
    switch (action) {
      case 'ping':
        return json({
          prefs: {
            automaticSnapshots: true,
            downloadAssociatedFiles: true,
            supportsAttachmentUpload: true,
            supportsTagsAutocomplete: false,
            canUserAddNote: true,
            reportActiveURL: false,
          },
        });
      case 'getSelectedCollection':
        return selected(db);
      case 'proxies':
      case 'getClientHostnames':
        return json([]);
      case 'delaySync':
      case 'getRecognizedItem':
        return new Response(null, { status: 204, headers: connectorHeaders });
      case 'hasAttachmentResolvers':
      case 'saveAttachmentFromResolver':
        return await attachmentResolver(request, db, dataDir, action === 'saveAttachmentFromResolver', resolvePDF);
      case 'import':
        return await importCitations(request, db);
      case 'saveItems':
      case 'saveSnapshot':
        return saveItems(db, object(parse(await request.text())), action === 'saveSnapshot');
      case 'saveSingleFile':
        return singleFile(db, dataDir, object(parse(await request.text())));
      case 'updateSession':
        return updateSession(db, object(parse(await request.text())));
      default:
        return json({ error: 'UNSUPPORTED_CONNECTOR_METHOD' }, 404);
    }
  } catch (error) {
    if (error instanceof BadRequest || error instanceof CitationTranslationError || error instanceof WriteError) return json({ error: error.message }, error.status);
    throw error;
  }
}
