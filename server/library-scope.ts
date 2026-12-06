import type { DatabaseSync } from 'node:sqlite';
import { validKey } from './zotero-client.ts';
import type { WebKind } from './web-versions.ts';

export type LocalLibrary = { id: number; type: 'user' | 'group'; name: string };
const personal: LocalLibrary = { id: 1, type: 'user', name: 'My Library' };
const scopes = new WeakMap<DatabaseSync, LocalLibrary>();

export function bindGroup(db: DatabaseSync, id: number, name: string) {
  const rows = db.prepare('SELECT groupID FROM zotpub_library_scope').all();
  if (rows.length !== 1 || rows[0].groupID !== id) throw new Error('Group directory identity mismatch.');
  scopes.set(db, { type: 'group', id, name });
}
export function localLibrary(db: DatabaseSync): LocalLibrary {
  const cached = scopes.get(db);
  if (cached) return cached;
  const marked = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='zotpub_library_scope' AND type='table'").get();
  if (marked) {
    const rows = db.prepare('SELECT groupID,name FROM zotpub_library_scope').all();
    if (rows.length !== 1 || !Number.isSafeInteger(rows[0].groupID) || Number(rows[0].groupID) < 1) {
      throw new Error('Invalid local group identity.');
    }
    const scope: LocalLibrary = { type: 'group', id: Number(rows[0].groupID), name: String(rows[0].name) };
    scopes.set(db, scope);
    return scope;
  }
  scopes.set(db, personal);
  return personal;
}
export const apiPrefix = (scope: LocalLibrary) => '/' + (scope.type === 'group' ? 'groups' : 'users') + '/' + scope.id;

// Read the sync worker's existing identities from the caller's SQLite snapshot.
// Export never allocates a binding or reserves a cloud key.
export function citationIdentity(db: DatabaseSync) {
  const scope = localLibrary(db);
  const localOwner = '/users/local/' + db.prepare('SELECT localUserKey FROM zotpub_catalog_identity WHERE id=1').get()!.localUserKey;
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'");
  const account = scope.type === 'user' && table.get('zotero_sync_state')
    ? db.prepare('SELECT account FROM zotero_sync_state WHERE id=1 AND approved=1').get()?.account : undefined;
  const owner = scope.type === 'group' ? apiPrefix(scope) : account ? '/users/' + account : undefined;
  const bindings = owner && table.get('zotero_sync_bindings');
  const reservations = owner && table.get('zotero_desktop_keys');
  const bound = bindings ? db.prepare('SELECT remote FROM zotero_sync_bindings WHERE kind=? AND local=?') : undefined;
  const reserved = reservations ? db.prepare('SELECT desktop FROM zotero_desktop_keys WHERE kind=? AND source=?') : undefined;
  const boundOwner = bindings ? db.prepare('SELECT local FROM zotero_sync_bindings WHERE kind=? AND remote=?') : undefined;
  const reservedOwner = reservations ? db.prepare('SELECT source FROM zotero_desktop_keys WHERE kind=? AND desktop=?') : undefined;
  const resolve = (kind: WebKind, local: string) => {
    const explicit = bound?.get(kind, local)?.remote;
    const mapped = explicit ?? reserved?.get(kind, local)?.desktop;
    const candidate = typeof mapped === 'string' ? mapped : local;
    // Explicit sync bindings supersede Desktop reservations in both directions.
    const occupied = !explicit && (boundOwner?.get(kind, candidate)?.local ?? reservedOwner?.get(kind, candidate)?.source);
    const remote = owner && (mapped || (scope.type === 'group' && validKey(candidate))) && (!occupied || occupied === local);
    const key = remote ? candidate : local;
    return {key, uri: 'http://zotero.org' + (remote ? owner : localOwner) + '/' + kind + '/' + encodeURIComponent(key)};
  };
  const relation = (uri: unknown) => {
    if (typeof uri !== 'string') return uri;
    const match = /^https?:\/\/zotero\.org(\/(?:users|groups)\/\d+)\/(items|collections)\/([\w-]+)$/.exec(uri);
    if (match && match[1] === apiPrefix(scope)) return resolve(match[2] as WebKind, match[3]).uri;
    // Sync distinguishes links to the real Zotero account 1 from internal
    // NAS links by storing the former with the www host.
    return uri.replace(/^(https?:\/\/)www\.zotero\.org\/users\/1\//, '$1zotero.org/users/1/');
  };
  // Pairing and key reservations can change independently of Web API item versions.
  const versionCoversIdentity = !account && !bindings && !reservations;
  return {resolve, relation, versionCoversIdentity};
}
export const filePrefix = (scope: LocalLibrary) => scope.type === 'group' ? '/groups/' + scope.id + '/files/' : '/files/';
export function libraryRoute(db: DatabaseSync, path: string) {
  const prefix = apiPrefix(localLibrary(db));
  return path === prefix ? '/' : path.startsWith(prefix + '/') ? path.slice(prefix.length) : undefined;
}
export function libraryPage(scope: LocalLibrary) {
  return scope.type === 'group' ? '/groups/' + scope.id + '/' +
    encodeURIComponent(scope.name.trim().toLowerCase().replace(/[^\p{L} ._-]/gu, '').replace(/\s/g, '_') || 'group') : '/library';
}
