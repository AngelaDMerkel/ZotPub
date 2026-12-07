import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { normalizedDOI, bookISBN, numberedChapter, captureIdentity, isSource, titleReviewBuckets, reviewConstraints } from './duplicate-matching.ts';
import { ensureWebVersions, webVersion } from './web-versions.ts';

// Each connection owns its normalized index. The watermark and index updates participate
// in the same SQLite snapshot/transaction, including rollback. Other writers need no UDF.
export function refreshIdentifiers(db: DatabaseSync) {
  ensureWebVersions(db);
  const ownSnapshot = !db.isTransaction;
  if (ownSnapshot) db.exec('BEGIN');
  try {
    db.exec(`CREATE TEMP TABLE IF NOT EXISTS duplicate_ids(item TEXT, identifier TEXT, itemType TEXT, chapter TEXT, PRIMARY KEY(item,identifier)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS temp.duplicate_owners ON duplicate_ids(identifier,item);
      CREATE TEMP TABLE IF NOT EXISTS duplicate_titles(item TEXT, bucket TEXT, doi TEXT, isbn TEXT,
        edition TEXT, volume TEXT, chapter TEXT, year TEXT, side TEXT, PRIMARY KEY(item,bucket)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS temp.duplicate_title_owners ON duplicate_titles(bucket,item);
      CREATE TEMP TABLE IF NOT EXISTS duplicate_watermark(id INTEGER PRIMARY KEY,version INTEGER NOT NULL)`);
    const revision = webVersion(db);
    const previous = db.prepare('SELECT version FROM temp.duplicate_watermark WHERE id=1').get();
    if (previous?.version !== revision) {
      const rows = previous
        ? db.prepare(`SELECT k.key AS id,i.data FROM
            (SELECT key FROM web_versions WHERE kind='items' AND version>?
             UNION SELECT key FROM web_deleted WHERE kind='items' AND version>?) k
            LEFT JOIN items i ON i.id=k.key`).iterate(previous.version, previous.version)
        : db.prepare('SELECT id,data FROM items').iterate();
      const remove = db.prepare('DELETE FROM temp.duplicate_ids WHERE item=?');
      const add = db.prepare('INSERT INTO temp.duplicate_ids(item,identifier,itemType,chapter) VALUES(?,?,?,?)');
      const removeTitles = db.prepare('DELETE FROM temp.duplicate_titles WHERE item=?');
      const addTitle = db.prepare('INSERT INTO temp.duplicate_titles VALUES(?,?,?,?,?,?,?,?,?)');
      for (const row of rows) {
        if (previous) {
          remove.run(row.id);
          removeTitles.run(row.id);
        }
        if (!row.data) continue;
        const data = JSON.parse(String(row.data));
        if (!isSource(data)) continue;
        const doi = normalizedDOI(data.DOI), isbn = bookISBN(data);
        const capture = captureIdentity(data);
        const [reviewDOI, reviewISBN = '', edition = '', volume = '', chapter = ''] = reviewConstraints(data);
        for (const { token, year, side } of titleReviewBuckets(data)) {
          // A title on a different item type is a manual review candidate;
          // only a same-type title competes for an automatic citation match.
          addTitle.run(row.id, JSON.stringify([data.itemType, token]), reviewDOI, reviewISBN, edition, volume, chapter, year || '', side || '');
        }
        if (doi) add.run(row.id, doi, data.itemType, '');
        if (isbn) add.run(row.id, isbn, data.itemType, numberedChapter(data));
        if (capture) add.run(row.id, 'capture:' + createHash('sha256').update(capture).digest('hex'), data.itemType, '');
      }
      db.prepare('INSERT OR REPLACE INTO temp.duplicate_watermark VALUES(1,?)').run(revision);
    }
    if (ownSnapshot) db.exec('COMMIT');
  } catch (err) {
    if (ownSnapshot) db.exec('ROLLBACK');
    throw err;
  }
}

// A distinct item type can share a DOI with two exact captures. An overlapping
// third owner of the same type still makes that capture pair ambiguous.
export function uniqueIdentifierPair(db: DatabaseSync, keys: string[], capture = false, overlapping?: Set<string>) {
  if (keys.length !== 2 || keys[0] >= keys[1]) return false;
  const [left, right] = keys;
  const shared = db.prepare(`SELECT 1 FROM temp.duplicate_ids a JOIN temp.duplicate_ids b USING(identifier,chapter)
    WHERE a.item=? AND b.item=? AND (a.identifier GLOB 'capture:*')=? LIMIT 1`).get(left, right, Number(capture));
  if (!shared) return false;

  const others = db.prepare(`SELECT y.item FROM temp.duplicate_ids x JOIN temp.duplicate_ids y USING(identifier)
      WHERE x.item IN ($left,$right) AND y.item NOT IN ($left,$right)
        AND (x.chapter='' OR y.chapter='' OR x.chapter=y.chapter)
        AND ($capture=0 OR x.itemType=y.itemType)
    UNION ALL
    SELECT y.item FROM temp.duplicate_titles x JOIN temp.duplicate_titles y USING(bucket)
      WHERE x.item IN ($left,$right) AND y.item NOT IN ($left,$right)
        AND (x.side='' OR x.side!=y.side) AND (x.year='' OR y.year='' OR x.year=y.year)
        AND (x.doi='' OR y.doi='' OR x.doi=y.doi)
        AND (x.isbn='' OR y.isbn='' OR x.isbn=y.isbn)
        AND (x.edition='' OR y.edition='' OR x.edition=y.edition)
        AND (x.volume='' OR y.volume='' OR x.volume=y.volume)
        AND (x.chapter='' OR y.chapter='' OR x.chapter=y.chapter)`);
  let unique = true;
  for (const row of others.iterate({ left, right, capture: Number(capture) })) {
    if (!overlapping) return false;
    overlapping.add(String(row.item));
    unique = false;
  }
  return unique;
}
