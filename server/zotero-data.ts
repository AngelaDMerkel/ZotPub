import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { currentIndex, schema } from './web-read.ts';
import { NoteLinks } from './note-links.ts';
import { type Fields, type RemoteLibrary, validKey } from './zotero-client.ts';
import type { WebKind } from './web-versions.ts';

export const kinds = ['collections', 'items'] as const;
export type Data = Fields | null;
export const same = (a: unknown, b: unknown) => equal(a, b);
const empty = (v: any) =>
  v == null || v === '' || v === false || v === 0 ||
  (typeof v === 'object' && !Object.keys(v).length);
const uri =
  /(https?:\/\/zotero\.org\/users\/(local\/[\w-]+|\d+)\/items\/|https?%3a%2f%2fzotero\.org%2fusers%2f(local%2f[\w-]+|\d+)%2fitems%2f|zotero:\/\/(?:select|open-pdf)\/library\/items\/|zotero%3a%2f%2f(?:select|open-pdf)%2flibrary%2fitems%2f)([\w-]+)/gi;

export function project(kind: WebKind, raw: Fields): Fields {
  const allowed = kind === 'collections' ? ['name', 'parentCollection', 'relations', 'deleted'] : [
    'itemType',
    'parentItem',
    'collections',
    'relations',
    'tags',
    'deleted',
    'inPublications',
    'dateAdded',
    ...(schema.itemTypes[raw.itemType]?.fields || []),
  ];
  if (kind === 'items') {
    if (raw.itemType === 'attachment') {
      allowed.push('linkMode', 'contentType', 'charset', 'note');
      if (raw.linkMode === 'linked_file') allowed.push('path');
      else if (raw.linkMode !== 'linked_url') allowed.push('filename');
    } else if (raw.itemType === 'note') allowed.push('note');
    else if (raw.itemType === 'annotation') {
      allowed.push(
        ...Object.keys(raw).filter((k) => k.startsWith('annotation') && k !== 'annotationIsExternal'),
      );
    } else allowed.push('creators');
  }
  const data: Fields = {};
  for (const field of allowed) {
    let val = raw[field];
    if (empty(val)) continue;
    if (field === 'dateAdded' || field === 'accessDate') {
      if (typeof val === 'string' && /^\d{4}-\d\d-\d\dT/.test(val) && Number.isFinite(Date.parse(val))) {
        val = new Date(val).toISOString().replace(/\.\d{3}Z$/, 'Z');
      }
    }
    if (field === 'deleted' || field === 'inPublications') val = 1;
    if (field === 'collections') val = [...new Set(val)].sort();
    if (field === 'tags') {
      val = val.map((t: Fields) => t.type ? { tag: t.tag, type: t.type } : { tag: t.tag }).sort((
        a: Fields,
        b: Fields,
      ) => String(a.tag).localeCompare(b.tag) || Number(a.type || 0) - Number(b.type || 0));
    }
    if (field === 'relations') {
      val = Object.fromEntries(
        Object.entries(val).map(([k, v]) => [k, [...new Set(Array.isArray(v) ? v : [v])].sort()]),
      );
    }
    if (field === 'creators') val = val.filter((c: Fields) => c.name || c.firstName || c.lastName);
    if (!empty(val)) data[field] = val;
  }
  return data;
}

export function changes(before: Fields, after: Fields) {
  const patch: Fields = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (same(before[key], after[key])) continue;
    patch[key] = after[key] ??
      (Array.isArray(before[key])
        ? []
        : key === 'relations'
        ? {}
        : ['deleted', 'parentItem', 'parentCollection', 'inPublications'].includes(key)
        ? false
        : '');
  }
  return patch;
}

export class LocalSyncChange extends Error {
  constructor(message = 'The NAS library changed. Refreshing the sync plan.') {
    super(message);
  }
}

export type Baseline = { local: Data; remote: Data };
export type Decision = { data: Data; conflict?: string };
export function reconcile(local: Data, remote: Data, base?: Baseline, prefer?: 'local' | 'remote'): Decision {
  if (same(local, remote)) return { data: local };
  if (!base && (!local || !remote)) return { data: local || remote };
  if (base && same(local, base.local)) return { data: remote };
  if (base && same(remote, base.remote)) return { data: local };
  if (
    !local || !remote || base && local.deleted !== remote.deleted &&
      (local.deleted !== base.local?.deleted || remote.deleted !== base.remote?.deleted)
  ) {
    return prefer
      ? { data: prefer === 'local' ? local : remote }
      : { data: null, conflict: 'Deletion conflicts with an edit' };
  }
  const data: Fields = {}, conflicts: string[] = [];
  for (
    const key of new Set([
      ...Object.keys(local),
      ...Object.keys(remote),
      ...Object.keys(base?.local || {}),
      ...Object.keys(base?.remote || {}),
    ])
  ) {
    const l = local[key], r = remote[key], a = base?.local?.[key], b = base?.remote?.[key];
    let value;
    if (same(l, r) || same(r, b)) value = l;
    else if (same(l, a)) value = r;
    else if (key === 'dateAdded') value = [l, r].filter(Boolean).sort()[0];
    else if (['tags', 'collections'].includes(key)) {
      const stringify = (v: unknown) => JSON.stringify(v);
      const ls = new Set((l || []).map(stringify)), rs = new Set((r || []).map(stringify));
      const prior = new Set([...(a || []), ...(b || [])].map(stringify));
      value = [...new Set([...ls, ...rs])].filter((v) => !prior.has(v) || ls.has(v) && rs.has(v)).sort().map(
        (v) => JSON.parse(String(v)),
      );
    } else if (prefer) value = prefer === 'local' ? l : r;
    else conflicts.push(key);
    if (!empty(value)) data[key] = value;
  }
  return { data, conflict: conflicts.length ? 'Different ' + conflicts.join(', ') : undefined };
}

export function libraryItemPrefix(user: number, groupID?: number) {
  return 'http://zotero.org/' + (groupID ? 'groups/' + groupID : 'users/' + user) + '/items/';
}

// Share key reservations with native Desktop exports. Custom NAS keys cannot be
// sent to Zotero; references and merges must use the same stable key on every retry.
export class SyncKeys {
  db: DatabaseSync;
  user: number;
  groupID?: number;
  maps = { items: new Map<string, string>(), collections: new Map<string, string>() };
  reverse = { items: new Map<string, string>(), collections: new Map<string, string>() };
  notes: NoteLinks;
  remote: RemoteLibrary;
  constructor(db: DatabaseSync, user: number, remote: RemoteLibrary, groupID?: number) {
    this.groupID = groupID;
    this.remote = remote;
    this.db = db;
    this.user = user;
    this.notes = new NoteLinks(db);
    db.exec(
      'CREATE TABLE IF NOT EXISTS zotero_desktop_keys(kind TEXT,source TEXT,desktop TEXT NOT NULL,PRIMARY KEY(kind,source),UNIQUE(kind,desktop))',
    );
    for (const row of db.prepare('SELECT * FROM zotero_desktop_keys').iterate()) {
      const kind = row.kind as WebKind;
      this.maps[kind].set(String(row.source), String(row.desktop));
      this.reverse[kind].set(String(row.desktop), String(row.source));
    }
    // Explicit sync bindings override Desktop export reservations in both directions.
    const bindings = db.prepare('SELECT kind,local,remote FROM zotero_sync_bindings').all();
    for (const r of bindings) {
      const kind = r.kind as WebKind, local = String(r.local);
      const old = this.maps[kind].get(local);
      if (old && this.reverse[kind].get(old) === local) this.reverse[kind].delete(old);
      this.maps[kind].delete(local);
    }
    for (const r of bindings) this.bind(r.kind as WebKind, String(r.local), String(r.remote));
    const index = currentIndex(db);
    for (const kind of kinds) {
      const keys = [...index[kind].keys()];
      for (const key of keys.filter(validKey)) this.cloud(kind, key);
      for (const key of keys) this.cloud(kind, key);
    }
  }
  cloud(kind: WebKind, key: string): string {
    const known = this.maps[kind].get(key);
    if (known) return known;
    let target = key;
    const alphabet = '23456789ABCDEFGHIJKLMNPQRSTUVWXYZ';
    const reservation = this.db.prepare('SELECT source FROM zotero_desktop_keys WHERE kind=? AND desktop=?');
    const occupied = (candidate: string) => {
      const owner = reservation.get(kind, candidate)?.source;
      return this.reverse[kind].has(candidate) || (owner !== undefined && owner !== key) ||
        (candidate !== key && this.remote[kind].has(candidate));
    };
    for (let salt = 0; !validKey(target) || occupied(target); salt++) {
      target = Array.from(
        createHash('sha256').update(key + '/' + salt).digest().subarray(0, 8),
        (v) => alphabet[v % alphabet.length],
      ).join('');
    }
    const original = this.db.prepare('SELECT desktop FROM zotero_desktop_keys WHERE kind=? AND source=?').get(
      kind,
      key,
    );
    if (!original) this.db.prepare('INSERT INTO zotero_desktop_keys VALUES(?,?,?)').run(kind, key, target);
    else if (original.desktop !== target) {
      this.db.prepare('INSERT INTO zotero_sync_bindings VALUES(?,?,?)').run(kind, key, target);
    }
    this.maps[kind].set(key, target);
    this.reverse[kind].set(target, key);
    return target;
  }
  bind(kind: WebKind, local: string, remote: string) {
    const prior = this.maps[kind].get(local);
    if (prior && this.reverse[kind].get(prior) === local) this.reverse[kind].delete(prior);
    const displaced = this.reverse[kind].get(remote);
    if (displaced && displaced !== local && this.maps[kind].get(displaced) === remote) {
      this.maps[kind].delete(displaced);
    }
    this.maps[kind].set(local, remote);
    this.reverse[kind].set(remote, local);
  }
  local(kind: WebKind, key: string) {
    const known = this.reverse[kind].get(key);
    if (known) return known;
    if (!this.maps[kind].has(key)) return key;
    let id, salt = 0;
    do {
      id = 'sync-' + createHash('sha256').update(kind + '/' + key + '/' + salt++).digest('hex').slice(0, 24);
    } while (this.maps[kind].has(id));
    this.db.prepare('INSERT INTO zotero_sync_bindings VALUES(?,?,?)').run(kind, id, key);
    this.bind(kind, id, key);
    return id;
  }
  itemPrefix(outbound: boolean) {
    return libraryItemPrefix(outbound ? this.user : 1, this.groupID);
  }
  convert(
    input: Fields,
    localKey: string,
    outbound: boolean,
    kind: WebKind = 'items',
    onAmbiguous?: () => void,
  ) {
    const key = (kind: WebKind, k: string) => outbound ? this.cloud(kind, k) : this.local(kind, k);
    const data = { ...input };
    if (data.parentItem) data.parentItem = key('items', data.parentItem);
    if (data.parentCollection) data.parentCollection = key('collections', data.parentCollection);
    if (data.collections) data.collections = data.collections.map((k: string) => key('collections', k));
    const flags = outbound && typeof data.note === 'string' ? this.notes.flags(localKey, data.note) : [];
    let i = 0;
    const translate = (text: string, note: boolean, onOwner?: (own: boolean) => void) => {
      if (this.groupID) {
        // Group URIs already identify their library on both sides. Map only
        // this group's keys, including encoded annotation provenance.
        const groupURI = /((?:https?:\/\/zotero\.org\/groups\/|zotero:\/\/(?:select|open-pdf)\/groups\/)(\d+)\/(items|collections)\/|(?:https?%3a%2f%2fzotero\.org%2fgroups%2f|zotero%3a%2f%2f(?:select|open-pdf)%2fgroups%2f)(\d+)%2f(items|collections)%2f)([\w-]+)/gi;
        return text.replace(groupURI, (whole, prefix, plain, type, encoded, encodedType, id) => {
          const owned = Number(plain || encoded) === this.groupID;
          onOwner?.(owned);
          return owned ? prefix + key((type || encodedType).toLowerCase() as WebKind, id) : whole;
        });
      }
      return text.replace(uri, (whole, prefix, user, encoded, k) => {
        if (user || encoded) {
          const owner = user || encoded.replace(/%2f/gi, '/');
          const own = outbound ? (note ? flags[i++] : owner === '1') : owner === String(this.user);
          if (own === null) {
            if (!onAmbiguous) throw new Error('Ambiguous citation ownership in ' + localKey);
            onAmbiguous();
            return whole;
          }
          onOwner?.(!!own);
          if (!own) return whole;
          prefix = prefix.replace(
            /(\/users\/|%2fusers%2f).+(\/items\/|%2fitems%2f)$/i,
            (_m: string, a: string, b: string) => a + (outbound ? this.user : 1) + b,
          );
        } else onOwner?.(true);
        return prefix + key('items', k);
      });
    };
    if (data.relations) {
      data.relations = Object.fromEntries(
        Object.entries(data.relations).map((
          [predicate, values],
        ) => [
          predicate,
          (Array.isArray(values) ? values : [values]).map((v) => {
            const target = String(v);
            // Keep foreign account 1 distinct from the NAS's synthetic /users/1
            // namespace, including when the two accounts use the same item key.
            if (this.groupID) return translate(target, false);
            if (this.user !== 1) {
              if (!outbound && /^https?:\/\/zotero\.org\/users\/1\/(?:items|collections)\//i.test(target)) {
                return target.replace('://zotero.org/', '://www.zotero.org/');
              }
              if (
                outbound && /^https?:\/\/www\.zotero\.org\/users\/1\/(?:items|collections)\//i.test(target)
              ) {
                return target.replace('://www.zotero.org/', '://zotero.org/');
              }
            }
            const collection = /^(https?:\/\/zotero\.org\/users\/)(\d+)\/collections\/([\w-]+)$/i.exec(
              target,
            );
            if (collection && collection[2] === String(outbound ? 1 : this.user)) {
              return collection[1] + (outbound ? this.user : 1) + '/collections/' +
                key('collections', collection[3]);
            }
            return translate(target, false);
          }),
        ]),
      );
    }
    if (typeof data.note === 'string') {
      // Consume ownership receipts in note order, including links inside encoded
      // provenance. A bare annotation key belongs to the library of its attachment.
      const remap = (value: any): any => {
        if (typeof value === 'string') return translate(value, true);
        if (Array.isArray(value)) return value.map(remap);
        if (!value || typeof value !== 'object') return value;
        const mapped: Fields = { ...value };
        let own = !Object.hasOwn(value, 'attachmentURI');
        for (const [field, v] of Object.entries(value)) {
          if (field === 'attachmentURI' && typeof v === 'string') {
            mapped[field] = translate(v, true, (local) => {
              own = local;
            });
          } else mapped[field] = remap(v);
        }
        if (own) {
          for (const field of ['attachmentKey', 'annotationKey']) {
            if (typeof mapped[field] === 'string') mapped[field] = key('items', mapped[field]);
          }
        }
        return mapped;
      };
      const note = data.note;
      let result = '', end = 0;
      for (const match of note.matchAll(/(data-(?:annotation|citation|citation-items)=)(["'])(.*?)\2/gi)) {
        result += translate(note.slice(end, match.index), true);
        end = match.index + match[0].length;
        let value;
        try {
          value = JSON.parse(decodeURIComponent(match[3]));
        } catch {
          result += translate(match[0], true);
          continue;
        }
        const mapped = remap(value);
        result += same(value, mapped)
          ? match[0]
          : match[1] + match[2] + encodeURIComponent(JSON.stringify(mapped)).replaceAll("'", '%27') +
            match[2];
      }
      data.note = (result + translate(note.slice(end), true))
        .replace(
          /(zotero:\/\/open-pdf\/library\/items\/[\w-]+\?[^"'<>\s]*?\bannotation=)([\w-]+)/gi,
          (whole: string, a: string, k: string) => this.groupID ? whole : a + key('items', k),
        ).replace(
          /(zotero:\/\/open-pdf\/groups\/(\d+)\/items\/[\w-]+\?[^"'< >\s]*?\bannotation=)([\w-]+)/gi,
          (whole: string, prefix: string, group: string, id: string) =>
            Number(group) === this.groupID ? prefix + key('items', id) : whole,
        ).replace(
          /(data-attachment-key=["'])([\w-]+)(["'])/gi,
          (_m: string, a: string, k: string, b: string) => a + key('items', k) + b,
        );
    }
    return data;
  }
}
