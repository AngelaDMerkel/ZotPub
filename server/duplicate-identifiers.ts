import type { DatabaseSync } from 'node:sqlite';
import { normalizedDOI, bookISBN } from './duplicate-matching.ts';
import { ensureWebVersions, webVersion } from './web-versions.ts';

// Each connection owns its normalized index. The watermark and index updates participate
// in the same SQLite snapshot/transaction, including rollback. Other writers need no UDF.
export function refreshIdentifiers(db: DatabaseSync) {
  ensureWebVersions(db);
  const ownSnapshot = !db.isTransaction;
  if (ownSnapshot) db.exec('BEGIN');
  try {
    db.exec(`CREATE TEMP TABLE IF NOT EXISTS duplicate_ids(item TEXT, identifier TEXT, PRIMARY KEY(item,identifier)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS temp.duplicate_owners ON duplicate_ids(identifier,item);
      CREATE TEMP TABLE IF NOT EXISTS duplicate_watermark(id INTEGER PRIMARY KEY,version INTEGER NOT NULL)`);
    const revision = webVersion(db);
    const previous = db.prepare('SELECT version FROM temp.duplicate_watermark WHERE id=1').get();
    if (previous?.version !== revision) {
      const columns = "i.data->>'$.itemType' AS itemType,i.data->>'$.DOI' AS DOI,i.data->>'$.ISBN' AS ISBN,i.data->>'$.deleted' AS deleted,i.data->>'$.parentItem' AS parent";
      const rows = previous
        ? db.prepare(`SELECT k.key AS id,${columns} FROM
            (SELECT key FROM web_versions WHERE kind='items' AND version>?
             UNION SELECT key FROM web_deleted WHERE kind='items' AND version>?) k
            LEFT JOIN items i ON i.id=k.key`).iterate(previous.version, previous.version)
        : db.prepare(`SELECT i.id,${columns} FROM items i`).iterate();
      const remove = db.prepare('DELETE FROM temp.duplicate_ids WHERE item=?');
      const add = db.prepare('INSERT INTO temp.duplicate_ids VALUES(?,?)');
      for (const row of rows) {
        if (previous) remove.run(row.id);
        if (!row.itemType || row.deleted || row.parent || ['note','attachment','annotation'].includes(String(row.itemType))) continue;
        for (const id of [normalizedDOI(row.DOI), bookISBN(row)]) if (id) add.run(row.id, id);
      }
      db.prepare('INSERT OR REPLACE INTO temp.duplicate_watermark VALUES(1,?)').run(revision);
    }
    if (ownSnapshot) db.exec('COMMIT');
  } catch (err) {
    if (ownSnapshot) db.exec('ROLLBACK');
    throw err;
  }
}

// A and B must share an identifier, and neither may share any identifier with a third owner.
export function uniqueIdentifierPair(db: DatabaseSync, keys: string[]) {
  if (keys.length !== 2 || keys[0] >= keys[1]) return false;
  return !!db.prepare(`SELECT 1 FROM temp.duplicate_ids a JOIN temp.duplicate_ids b USING(identifier)
    WHERE a.item=$left AND b.item=$right AND NOT EXISTS (
      SELECT 1 FROM temp.duplicate_ids x JOIN temp.duplicate_ids y USING(identifier)
      WHERE x.item IN ($left,$right) AND y.item NOT IN ($left,$right)) LIMIT 1`).get({ left: keys[0], right: keys[1] });
}
