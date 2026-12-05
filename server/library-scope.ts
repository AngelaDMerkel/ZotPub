import type { DatabaseSync } from 'node:sqlite';

export type LocalLibrary = { id: number; type: 'user' | 'group'; name: string };
const personal: LocalLibrary = { id: 1, type: 'user', name: 'My Library' };
const scopes = new WeakMap<DatabaseSync, LocalLibrary>();

export function bindGroup(db: DatabaseSync, id: number, name: string) {
  const rows = db.prepare('SELECT groupID FROM zotpub_library_scope').all();
  if (rows.length !== 1 || rows[0].groupID !== id) throw new Error('Group directory identity mismatch.');
  scopes.set(db, { type: 'group', id, name });
}
export const localLibrary = (db: DatabaseSync) => scopes.get(db) ?? personal;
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
