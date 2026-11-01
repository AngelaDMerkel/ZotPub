"""Rebuild the exporter's empty database from a fresh, offline Zotero Desktop 10 profile."""
import argparse
import contextlib
import gzip
from pathlib import Path
import sqlite3
import tempfile

CATALOGS = (
    'fieldFormats', 'charsets', 'fileTypes', 'fileTypeMimeTypes', 'syncObjectTypes',
    'itemTypes', 'itemTypesCombined', 'fields', 'fieldsCombined', 'itemTypeFields',
    'itemTypeFieldsCombined', 'baseFieldMappings', 'baseFieldMappingsCombined',
    'creatorTypes', 'itemTypeCreatorTypes',
)
VERSIONS = {'userdata': 131, 'triggers': 18, 'system': 32, 'compatibility': 9, 'globalSchema': 44}


def make_template(source, output):
    with tempfile.TemporaryDirectory() as tmp, contextlib.ExitStack() as stack:
        src = stack.enter_context(contextlib.closing(sqlite3.connect(source.resolve().as_uri() + '?mode=ro', uri=True)))
        src.execute('BEGIN')
        if dict(src.execute('SELECT schema,version FROM version WHERE schema IN (?,?,?,?,?)', tuple(VERSIONS))) != VERSIONS:
            raise ValueError('Expected the Zotero 10.0.9 release schema. Review schema changes before updating.')
        if src.execute('SELECT count(*) FROM items').fetchone()[0] or src.execute('SELECT count(*) FROM libraries').fetchone()[0] != 1:
            raise ValueError('Use a newly initialized, empty personal data directory.')
        db_path = Path(tmp) / 'empty.sqlite'
        with contextlib.closing(sqlite3.connect(db_path)) as db, db:
            for (ddl,) in src.execute("""SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
                    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name"""):
                db.execute(ddl)
            for table in CATALOGS:
                rows = src.execute(f'SELECT * FROM {table}')
                params = ','.join('?' for _ in rows.description)
                db.executemany(f'INSERT INTO {table} VALUES({params})', rows)
            db.executemany('INSERT INTO version VALUES(?,?)', sorted(VERSIONS.items()))
            db.execute("INSERT INTO libraries(libraryID,type,editable,filesEditable) VALUES(1,'user',1,1)")
            db.executemany('INSERT INTO settings VALUES(?,?,?)', src.execute("""SELECT * FROM settings WHERE
                (setting='globalSchema' AND key='data') OR (setting='client' AND key IN ('lastVersion','lastCompatibleVersion'))"""))
            if db.execute('PRAGMA foreign_key_check').fetchone():
                raise ValueError('Invalid catalog in template')
        output.write_bytes(gzip.compress(db_path.read_bytes(), mtime=0))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path, help='zotero.sqlite from a fresh, closed Zotero data directory')
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    make_template(args.source, args.output)
