"""Inspect and resolve pending item and collection sync conflicts."""
import argparse
import contextlib
import json
import os
import sqlite3
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data', type=Path, default=Path(os.environ.get('APP_DATA', '/data')))
    parser.add_argument('action', choices=['list', 'show', 'resolve'], nargs='?', default='list')
    parser.add_argument('kind', choices=['items', 'collections'], nargs='?')
    parser.add_argument('key', nargs='?')
    parser.add_argument('--keep', choices=['local', 'remote'])
    parser.add_argument('--revision', help='Review revision printed by show')
    args = parser.parse_args()
    if args.action != 'list' and not (args.kind and args.key):
        parser.error('Specify an object kind and key.')
    if args.action == 'resolve' and not (args.keep and args.revision):
        parser.error('Specify --keep and the --revision from show.')
    path = (args.data / 'library.sqlite').resolve()
    if not path.is_file():
        parser.error('Library database not found.')
    with contextlib.closing(sqlite3.connect(path.as_uri() + '?mode=rw', uri=True)) as db:
        db.row_factory = sqlite3.Row
        if args.action == 'resolve':
            db.execute('BEGIN IMMEDIATE')
        rows = []
        has_conflict_table = db.execute("SELECT 1 FROM sqlite_schema WHERE name='zotero_sync_conflicts'").fetchone()
        kinds = [args.kind] if args.kind else ['items', 'collections']
        for kind in (kinds if has_conflict_table else []):
            sql = 'SELECT * FROM zotero_sync_conflicts WHERE kind=?'
            params = [kind]
            if args.key:
                sql += ' AND key=?'
                params.append(args.key)
            for r in db.execute(sql, params):
                row = dict(r)
                if args.action == 'resolve':
                    if row['signature'] != args.revision:
                        parser.error('The conflict changed. Review the current copies again.')
                    if row['reason'].startswith(('Edit the note ', 'Move the child ', 'Opposing merges:', 'Cannot verify the replacement file ')):
                        parser.error(row['reason'])
                    if row['reason'].startswith('Waiting for '):
                        parser.error('Resolve the parent first.')
                    db.execute('UPDATE zotero_sync_conflicts SET choice=? WHERE key=? AND kind=?',
                               (args.keep, args.key, kind))
                    row['choice'] = args.keep
                output = dict(kind=kind, key=r['key'], reason=r['reason'], choice=row['choice'])
                if args.action == 'show':
                    output.update(revision=r['signature'], local=json.loads(r['local']),
                                  remote=json.loads(r['remote']))
                rows.append(output)
        if args.action != 'list' and not rows:
            parser.error('No pending conflict for that key.')
        db.commit()
        print(json.dumps(rows, indent=2, ensure_ascii=False))


if __name__ == '__main__':
    main()
