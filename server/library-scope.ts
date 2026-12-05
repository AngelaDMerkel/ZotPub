import type { DatabaseSync } from 'node:sqlite';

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
export const filePrefix = (scope: LocalLibrary) => scope.type === 'group' ? '/groups/' + scope.id + '/files/' : '/files/';
export function libraryRoute(db: DatabaseSync, path: string) {
  const prefix = apiPrefix(localLibrary(db));
  return path === prefix ? '/' : path.startsWith(prefix + '/') ? path.slice(prefix.length) : undefined;
}
export function libraryPage(scope: LocalLibrary) {
  return scope.type === 'group' ? '/groups/' + scope.id + '/' +
    encodeURIComponent(scope.name.trim().toLowerCase().replace(/[^\p{L} ._-]/gu, '').replace(/\s/g, '_') || 'group') : '/library';
}
