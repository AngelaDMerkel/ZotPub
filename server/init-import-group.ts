import { openLibrary } from './library.ts';
import { ensureWebVersions } from './web-versions.ts';

const [directory, id, name, owner] = process.argv.slice(2);
const account = Number(owner);
const group = Number(id);
if (!directory || !Number.isSafeInteger(group) || group <= 0 || !name || !Number.isSafeInteger(account) || account <= 0) throw new Error('Invalid group identity.');
const db = openLibrary(directory);
try {
  ensureWebVersions(db);
  db.exec('CREATE TABLE IF NOT EXISTS zotpub_library_scope(groupID INTEGER PRIMARY KEY CHECK(groupID>0),name TEXT NOT NULL)');
  const existing = db.prepare('SELECT groupID FROM zotpub_library_scope').all();
  if (existing.length && (existing.length !== 1 || existing[0].groupID !== group)) throw new Error('Group identity mismatch.');
  db.prepare('INSERT OR IGNORE INTO zotpub_library_scope VALUES(?,?)').run(group,name);
  db.exec('CREATE TABLE IF NOT EXISTS zotpub_group_account(account INTEGER PRIMARY KEY CHECK(account>0))');
  const owners = db.prepare('SELECT account FROM zotpub_group_account').all();
  if (owners.length && (owners.length !== 1 || owners[0].account !== account)) throw new Error('Group account mismatch.');
  db.prepare('INSERT OR IGNORE INTO zotpub_group_account VALUES(?)').run(account);
} finally {
  db.close();
}
