import { NoteLinks } from './note-links.ts';
import { ensureWebVersions } from './web-versions.ts';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { key as newKey, transaction } from './library.ts';

type Fields = Record<string, unknown>;
type Collection = { id: string; name: string; parent_id: string | null };
type Session = { id: string; fingerprint: string; target: string; tags: string; note: string };
type SavedItem = { item_id: string; source: string; added_tags: string; added_note: string; owns_membership: number };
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

function object(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequest('OBJECT_REQUIRED');
  return value as Fields;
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
}

export function mergeConnectorItems(db: DatabaseSync, keys: string[], keeper: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='connector_items'").get()) return;
  ensureMembershipOwnership(db);
  const selected = '(SELECT value FROM json_each(?))';
  const ids = JSON.stringify(keys);
  const sessions = db.prepare(`SELECT c.*,s.target FROM connector_items c JOIN connector_sessions s ON s.id=c.session_id
    WHERE c.item_id IN ${selected}`).all(ids);
  if (!sessions.length) return;
  // A session may remove only values that it contributed exclusively to the merged record.
  const independentTags = new Set(db.prepare(`SELECT i.id,CASE WHEN t.type='object' THEN t.value->>'$.tag' ELSE t.atom END AS tag
    FROM items i,json_each(i.data,'$.tags') t WHERE i.id IN ${selected}
    EXCEPT SELECT c.item_id,t.value FROM connector_items c,json_each(c.added_tags) t WHERE c.item_id IN ${selected}`)
    .all(ids, ids).map(row => row.tag));
  const independentCollections = new Set(db.prepare(`SELECT item_id,collection_id FROM memberships WHERE item_id IN ${selected}
    EXCEPT SELECT c.item_id,substr(s.target,2) FROM connector_items c JOIN connector_sessions s ON s.id=c.session_id
    WHERE c.item_id IN ${selected} AND c.owns_membership AND s.target LIKE 'C%'`).all(ids, ids).map(row => row.collection_id));
  const update = db.prepare('UPDATE connector_items SET item_id=?,added_tags=?,owns_membership=? WHERE session_id=? AND source=?');
  for (const row of sessions) {
    const tags = JSON.parse(String(row.added_tags)).filter((tag: string) => !independentTags.has(tag));
    const shared = independentCollections.has(String(row.target).slice(1));
    update.run(keeper, JSON.stringify(tags), shared ? 0 : row.owns_membership, row.session_id, row.source);
  }
}

function ensurePromotedNotes(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS connector_promoted_notes(
    session_id TEXT NOT NULL, source TEXT NOT NULL, note_key TEXT UNIQUE REFERENCES items(id) ON DELETE SET NULL,
    PRIMARY KEY(session_id,source), FOREIGN KEY(session_id,source) REFERENCES connector_items(session_id,source) ON DELETE CASCADE)`);
}

export function bindPromotedNotes(db: DatabaseSync, owner: string, notes: { key: string; note: string }[]) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='connector_items'").get()) return;
  ensurePromotedNotes(db);
  const insert = db.prepare('INSERT INTO connector_promoted_notes VALUES(?,?,?)');
  const sessions = db.prepare(`SELECT c.session_id,c.source,c.added_note FROM connector_items c
    WHERE c.item_id=? AND NOT EXISTS(SELECT 1 FROM connector_promoted_notes n WHERE n.session_id=c.session_id AND n.source=c.source)`)
    .all(owner);
  for (const session of sessions) {
    const index = notes.findLastIndex((note) => note.note && note.note === session.added_note);
    const key = index < 0 ? null : notes.splice(index, 1)[0].key;
    insert.run(session.session_id, session.source, key);
  }
}

export function rewriteConnectorNote(db: DatabaseSync, key: string, original: string, rewritten: string, embedded = false) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='connector_promoted_notes'").get()) return;
  const binding = embedded ? 'c.item_id=? AND n.session_id IS NULL' : 'n.note_key=?';
  const bound = db.prepare(`SELECT c.session_id,c.source FROM connector_items c LEFT JOIN connector_promoted_notes n
    USING(session_id,source) WHERE ${binding} AND c.added_note=?`).get(key, original);
  if (!bound) return;
  db.prepare('UPDATE connector_items SET added_note=? WHERE session_id=? AND source=?')
    .run(rewritten, bound.session_id, bound.source);
  db.prepare('UPDATE connector_sessions SET note=? WHERE id=? AND note=?').run(rewritten, bound.session_id, original);
}

function updatePromotedNote(db: DatabaseSync, session: string, row: SavedItem, note: string) {
  const link = db.prepare('SELECT note_key FROM connector_promoted_notes WHERE session_id=? AND source=?')
    .get(session, row.source);
  if (!link) return false;
  if (note === row.added_note) return true;
  const now = new Date().toISOString();
  const old = link.note_key ? db.prepare('SELECT data FROM items WHERE id=?').get(link.note_key) : undefined;
  const data = old && JSON.parse(String(old.data));
  let key = null;
  if (data && !data.deleted && data.parentItem === row.item_id && data.note === row.added_note) {
    if (note) {
      new NoteLinks(db).prepareEdit(String(link.note_key), data.note, note);
      data.note = note;
    } else data.deleted = 1;
    data.dateModified = now;
    db.prepare('UPDATE items SET data=?,updated=?,version=version+1 WHERE id=?').run(
      JSON.stringify(data),
      now,
      link.note_key,
    );
    if (note) key = link.note_key;
  } else if (note) {
    key = newKey(db);
    db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?)').run(
      key,
      JSON.stringify({
        itemType: 'note',
        parentItem: row.item_id,
        note,
        dateAdded: now,
        dateModified: now,
      }),
      now,
    );
  }
  db.prepare('UPDATE connector_promoted_notes SET note_key=? WHERE session_id=? AND source=?').run(
    key,
    session,
    row.source,
  );
  return true;
}

function init(db: DatabaseSync) {
  if (initialized.has(db)) return;
  ensureWebVersions(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS connector_sessions (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, target TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]',
      note TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS connector_items (
      session_id TEXT NOT NULL REFERENCES connector_sessions(id) ON DELETE CASCADE, source TEXT NOT NULL,
      item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, added_tags TEXT NOT NULL DEFAULT '[]',
      added_note TEXT NOT NULL DEFAULT '', PRIMARY KEY(session_id, source)
    );
    CREATE TABLE IF NOT EXISTS connector_uploads (
      session_id TEXT NOT NULL REFERENCES connector_sessions(id) ON DELETE CASCADE, source TEXT NOT NULL,
      digest TEXT NOT NULL, attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
      PRIMARY KEY(session_id, source)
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
  ensureMembershipOwnership(db);
  ensurePromotedNotes(db);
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

function saveItem(db: DatabaseSync, session: Session, source: string | null, data: Fields) {
  const key = newKey(db);
  const captured = new Date().toISOString();
  const metadata = { ...data, dateAdded: data.dateAdded || captured };
  if (data.accessDate === 'CURRENT_TIMESTAMP') Object.assign(metadata, { accessDate: captured });
  db.prepare('INSERT INTO items(id,data,updated) VALUES(?,?,?)').run(key, JSON.stringify(metadata), captured);
  // Child records inherit their parent’s collection and are not separate session targets.
  if (source === null) return key;
  db.prepare('INSERT INTO connector_items(session_id,source,item_id) VALUES(?,?,?)').run(
    session.id,
    source,
    key,
  );
  if (session.target !== rootTarget) {
    db.prepare('INSERT INTO memberships(item_id,collection_id) VALUES(?,?)').run(
      key,
      session.target.slice(1),
    );
  }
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
  transaction(db, () => {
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
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(30000)]);
  const endpoint = new URL('/import', process.env.TRANSLATION_SERVER_URL || 'http://127.0.0.1:1969');
  let records: unknown;
  try {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body,
      redirect: 'error', signal,
    });
    if (!response.ok) {
      if (response.status === 413) throw new BadRequest('CITATION_FILE_TOO_LARGE', 413);
      if ((await response.text()).includes('No suitable translators found')) {
        throw new BadRequest('UNRECOGNIZED_CITATION_FILE', 422);
      }
      throw new BadRequest('CITATION_TRANSLATION_FAILED', 502);
    }
    records = await response.json();
    signal.throwIfAborted();
  } catch (error) {
    if (error instanceof BadRequest) throw error;
    throw new BadRequest('CITATION_TRANSLATOR_UNAVAILABLE', 503);
  }
  if (!Array.isArray(records)) throw new BadRequest('INVALID_TRANSLATOR_RESPONSE', 502);
  if (!records.length) throw new BadRequest('NO_CITATIONS_FOUND', 422);
  const items = records;
  return transaction(db, () => {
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
  return transaction(db, () => {
    const s = readSession(db, id);
    if (
      dest !== rootTarget &&
      (!dest.startsWith('C') || !db.prepare('SELECT 1 FROM connector_destinations WHERE id=?').get(dest.slice(1)))
    ) {
      throw new BadRequest('COLLECTION_NOT_FOUND');
    }
    const requestedTags: string[] = data.tags === undefined ? JSON.parse(s.tags) : tags(data.tags);
    const note = data.note === undefined ? s.note : data.note;
    if (typeof note !== 'string') throw new BadRequest('INVALID_NOTE');
    const rows = db.prepare('SELECT * FROM connector_items WHERE session_id=?').all(id) as SavedItem[];
    for (const row of rows) {
      const { item_id } = row;
      const peers = db.prepare(`SELECT c.added_tags,c.owns_membership,s.target FROM connector_items c
        JOIN connector_sessions s ON s.id=c.session_id WHERE c.item_id=? AND c.session_id!=?`).all(item_id, id);
      const peerTags = new Set<string>(peers.flatMap(peer => JSON.parse(String(peer.added_tags))));
      const peerOwns = (target: string) => peers.some(peer => peer.owns_membership && peer.target === target);
      let ownsMembership = row.owns_membership;
      if (dest !== s.target) {
        if (ownsMembership && s.target !== rootTarget && !peerOwns(s.target)) {
          db.prepare('DELETE FROM memberships WHERE item_id=? AND collection_id=?').run(
            item_id,
            s.target.slice(1),
          );
        }
        if (dest !== rootTarget) {
          ownsMembership = Number(db.prepare('INSERT OR IGNORE INTO memberships(item_id,collection_id) VALUES(?,?)')
            .run(item_id, dest.slice(1)).changes || peerOwns(dest));
        }
      }
      const original = db.prepare('SELECT data FROM items WHERE id=?').get(item_id)?.data as
        | string
        | undefined;
      if (!original) continue;
      const item = JSON.parse(original);
      const previous = new Set<string>(JSON.parse(row.added_tags));
      const base = (Array.isArray(item.tags) ? item.tags : []).filter((tag: unknown) =>
        !previous.has(String(tagName(tag))) || peerTags.has(String(tagName(tag)))
      );
      const retained = new Set(base.map(tagName));
      const addedTags = requestedTags.filter((tag) => !retained.has(tag) || peerTags.has(tag));
      if (previous.size || addedTags.length) item.tags = [...base, ...addedTags.filter(tag => !retained.has(tag)).map(tag => ({ tag }))];
      if ((row.added_note || note) && !updatePromotedNote(db, id, row, note)) {
        const notes: unknown[] = Array.isArray(item.notes) ? [...item.notes] : [];
        const index = row.added_note
          ? notes.findLastIndex((entry) =>
            entry && typeof entry === 'object' && (entry as Fields).note === row.added_note
          )
          : -1;
        const priorNote = index < 0 ? undefined : notes.splice(index, 1)[0] as Fields;
        if (note) {
          const key = String(priorNote?.key || newKey(db));
          new NoteLinks(db).prepareEdit(key, priorNote?.note, note);
          notes.push({ ...priorNote, key, note });
        }
        item.notes = notes;
      }
      const updated = JSON.stringify(item);
      if (original !== updated || dest !== s.target) {
        db.prepare('UPDATE items SET data=?, updated=?, version=version+1 WHERE id=?').run(
          updated,
          new Date().toISOString(),
          item_id,
        );
      }
      db.prepare('UPDATE connector_items SET owns_membership=?,added_tags=?,added_note=? WHERE session_id=? AND source=?').run(
        ownsMembership,
        JSON.stringify(addedTags),
        note,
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

function decodedTitle(raw: unknown) {
  if (typeof raw !== 'string') return '';
  const decoded = raw.replace(/^=\?UTF-8\?Q\?(.+)\?=$/i, (_, content: string) => {
    const bytes = content.replace(/_/g, ' ').replace(
      /=([A-F\d]{2})/gi,
      (_, hex) => String.fromCharCode(parseInt(hex, 16)),
    );
    return Buffer.from(bytes, 'latin1').toString('utf8');
  });
  return decoded.replace(/[\x00-\x1f\x7f/\\]/g, ' ').trim().slice(0, 250);
}

type Upload = {
  session: string;
  source: string;
  parent: string;
  url: string;
  title: string;
  mime: string;
  bytes: Uint8Array;
};
function sourcePdfName(file: Upload) {
  try {
    const basename = decodeURIComponent(new URL(file.url).pathname.split('/').pop() || '');
    if (/\.pdf$/i.test(basename)) return decodedTitle(basename);
  } catch { /* Some translators supply a title without a file URL. */ }
  return /\.pdf$/i.test(file.title) ? file.title : (file.title || 'Attachment') + '.pdf';
}
function storeUpload(db: DatabaseSync, dataDir: string, file: Upload, standalone: boolean) {
  if (!file.bytes.length) throw new BadRequest('EMPTY_ATTACHMENT');
  if (file.bytes.length > MAX_FILE) throw new BadRequest('ATTACHMENT_TOO_LARGE', 413);
  const digest = hash(file.bytes);
  const identity = JSON.stringify([file.parent, file.source]);
  const suffix =
    ({ 'application/pdf': '.pdf', 'application/epub+zip': '.epub', 'text/html': '.html' } as Record<
      string,
      string
    >)[file.mime] ?? '';
  const name = file.title || 'Attachment';
  let created: string | undefined;
  try {
    transaction(db, () => {
      if (standalone) {
        if (
          beginSession(db, file.session, hash(JSON.stringify(['standalone', file.url, file.title, digest])))
        ) {
          saveItem(db, readSession(db, file.session), file.parent, {
            itemType: 'attachment',
            url: file.url,
            title: name,
            contentType: file.mime,
          });
        }
      }
      readSession(db, file.session);
      const parent = db.prepare('SELECT item_id FROM connector_items WHERE session_id=? AND source=?').get(
        file.session,
        file.parent,
      );
      if (!parent) throw new BadRequest('PARENT_ITEM_NOT_FOUND');
      const exists = db.prepare('SELECT digest FROM connector_uploads WHERE session_id=? AND source=?').get(
        file.session,
        identity,
      );
      if (exists) {
        if (digest !== exists.digest) throw new BadRequest('ATTACHMENT_EXISTS', 409);
        return;
      }
      const id = newKey(db);
      const path = 'files/' + randomUUID() + suffix;
      mkdirSync(join(dataDir, 'files'), { recursive: true });
      const absolute = join(dataDir, path);
      // Open exclusively so an identifier collision cannot replace an existing file.
      const fd = openSync(absolute, 'wx', 0o600);
      created = absolute;
      try {
        writeFileSync(fd, file.bytes);
      } finally {
        closeSync(fd);
      }
      const filename = file.mime === 'application/pdf' ? sourcePdfName(file) : name;
      db.prepare('INSERT INTO attachments(id,item_id,name,mime,path) VALUES(?,?,?,?,?)').run(
        id,
        parent.item_id,
        filename,
        file.mime,
        path,
      );
      if (filename !== name) {
        db.prepare('INSERT INTO web_file_data(key,data) VALUES(?,?)').run(
          id,
          JSON.stringify({ title: name }),
        );
      }
      db.prepare('INSERT INTO connector_uploads(session_id,source,digest,attachment_id) VALUES(?,?,?,?)').run(
        file.session,
        identity,
        digest,
        id,
      );
      db.prepare('UPDATE items SET version=version+1,updated=? WHERE id=?').run(
        new Date().toISOString(),
        parent.item_id,
      );
    });
  } catch (error) {
    if (created) unlinkSync(created);
    throw error;
  }
  return json(standalone ? { canRecognize: false } : {}, 201);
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
  const bytes = new Uint8Array(await req.arrayBuffer());
  return storeUpload(db, dataDir, {
    session,
    source,
    parent,
    url,
    mime,
    title: decodedTitle(meta.title),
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
    bytes: Buffer.from(data.snapshotContent),
  }, false);
}

export async function connector(request: Request, db: DatabaseSync, dataDir: string): Promise<Response> {
  const action = new URL(request.url).pathname.slice('/connector/'.length);
  try {
    init(db);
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
        return json(false);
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
    if (error instanceof BadRequest) return json({ error: error.message }, error.status);
    throw error;
  }
}
