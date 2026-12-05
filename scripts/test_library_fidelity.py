import contextlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

import test_directory_import as fixtures
from test_export_zotero import seed
from export_zotero import export_library


class LibraryFidelityTest(unittest.TestCase):
    def test_personal_trash_retains_files_parentage_and_local_restore_across_reimport(self):
        f = fixtures.DirectoryImport()
        f.setUp()
        self.addCleanup(f.doCleanups)
        with contextlib.closing(sqlite3.connect(f.input)) as src, src:
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified)"
                        " VALUES(12,2,1,'HIDDEN01','2025-01-01','2025-01-01')")
            src.execute("INSERT INTO itemAttachments(itemID,parentItemID,path,linkMode,contentType)"
                        " VALUES(12,13,'storage:appendix.pdf',0,'application/pdf')")
        appendix = f.source/'storage/HIDDEN01/appendix.pdf'
        appendix.parent.mkdir()
        appendix.write_bytes(b'%PDF-1.4 saved in trash')
        f.manifest['files'].append({'path':'storage/HIDDEN01/appendix.pdf','size':appendix.stat().st_size})
        next(x for x in f.manifest['files'] if x['path']=='zotero.sqlite')['size']=f.input.stat().st_size
        f.resolve()
        f.run_job('import')
        item = lambda key: json.loads(f.dst.execute('SELECT data FROM items WHERE id=?',(key,)).fetchone()[0])
        self.assertEqual(item('TRASH002')['deleted'],1)
        self.assertEqual(item('HIDDEN01')['parentItem'],'TRASH002')
        self.assertFalse(item('HIDDEN01').get('deleted'))
        path, = f.dst.execute("SELECT path FROM attachments WHERE id='HIDDEN01'").fetchone()
        self.assertEqual((f.data / path).read_bytes(),appendix.read_bytes())
        self.assertEqual(item('LINKED01')['linkMode'],'imported_file')
        with f.dst:
            f.dst.execute("UPDATE items SET data=json_remove(data,'$.deleted') WHERE id='TRASH002'")
        f.run_job('import')
        self.assertFalse(item('TRASH002').get('deleted'))

    def test_note_and_annotation_verification_respects_desktop_trash(self):
        # A child can inherit Trash state from its parent. Desktop stores only
        # explicitly trashed keys in deletedItems.
        for trashed, key, parent in [(5, 'CHILD001', 'PAPER001'), (1, 'CHILD001', 'PAPER001'),
                                     (9, 'ANNOT001', 'ATTACH01'), (2, 'ANNOT001', 'ATTACH01')]:
            with self.subTest(trashed=trashed), contextlib.ExitStack() as cleanup:
                f = fixtures.DirectoryImport()
                f.setUp()
                cleanup.callback(f.doCleanups)
                with contextlib.closing(sqlite3.connect(f.input)) as db, db:
                    db.execute('INSERT INTO deletedItems(itemID) VALUES(?)', (trashed,))
                next(row for row in f.manifest['files'] if row['path']=='zotero.sqlite')['size'] = f.input.stat().st_size
                f.resolve()
                for _ in range(2):
                    report = f.run_job('import')
                    self.assertEqual(next(r['status'] for r in report['records'] if r['key']==key), 'verified')
                    note = json.loads(f.dst.execute('SELECT data FROM items WHERE id=?', (key,)).fetchone()[0])
                    self.assertEqual(note['parentItem'], parent)
                    self.assertEqual(bool(note.get('deleted')), trashed in (5, 9))
                out = f.data.parent / 'roundtrip'
                export_library(f.data, out)
                with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
                    deleted = {k for k, in db.execute('SELECT key FROM items JOIN deletedItems USING(itemID)')}
                    mapped = dict(f.dst.execute("SELECT source,desktop FROM zotero_desktop_keys WHERE kind='items'"))
                    self.assertIn(mapped[key if trashed in (5, 9) else parent], deleted)
                    self.assertNotIn(mapped[parent if trashed in (5, 9) else key], deleted)

    def test_related_items_keep_foreign_targets_and_respect_a_removed_link_on_replay(self):
        f = fixtures.DirectoryImport()
        f.setUp()
        self.addCleanup(f.doCleanups)
        with contextlib.closing(sqlite3.connect(f.input)) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS settings(setting TEXT,key TEXT,value TEXT);
                CREATE TABLE IF NOT EXISTS relationPredicates(predicateID INTEGER PRIMARY KEY,predicate TEXT);
                CREATE TABLE IF NOT EXISTS itemRelations(itemID INTEGER,predicateID INTEGER,object TEXT);
                INSERT OR REPLACE INTO settings(setting,key,value) VALUES('account','userID','42');
                INSERT INTO relationPredicates(predicateID,predicate) VALUES(1234,'dc:relation');
                INSERT INTO itemRelations VALUES(1,1234,'http://zotero.org/users/42/items/CHILD001');
                INSERT INTO itemRelations VALUES(1,1234,'http://zotero.org/users/1/items/CHILD001');
            """)
        next(r for r in f.manifest['files'] if r['path']=='zotero.sqlite')['size'] = f.input.stat().st_size
        f.resolve()
        f.run_job('import')
        out = f.data.parent / 'roundtrip'
        export_library(f.data, out)
        with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
            targets = [r[0] for r in db.execute('SELECT object FROM itemRelations')]
            self.assertIn('http://zotero.org/users/1/items/CHILD001', targets)
            self.assertTrue(any('/users/local/' in target for target in targets))
        with f.dst:
            f.dst.execute("UPDATE items SET data=json_remove(data,'$.relations') WHERE id='PAPER001'")
        f.run_job('import')
        current = json.loads(f.dst.execute("SELECT data FROM items WHERE id='PAPER001'").fetchone()[0])
        self.assertFalse(current.get('relations'))

    def test_group_export_keeps_all_rows_and_relations_in_the_group(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)/'group'
            seed(root)
            with contextlib.closing(sqlite3.connect(root/'library.sqlite')) as db, db:
                db.executescript("CREATE TABLE zotpub_library_scope(groupID INTEGER PRIMARY KEY,name TEXT NOT NULL);"
                                 "INSERT INTO zotpub_library_scope VALUES(34567,'Research group');")
                db.execute("UPDATE items SET data=json_set(data,'$.relations',json(?)) WHERE id='PAPERABC'", (json.dumps(
                    {'dc:relation':['http://zotero.org/groups/34567/items/BKABCD89','http://zotero.org/users/1/items/BKABCD89']}),))
            out=Path(tmp)/'export'
            export_library(root,out)
            with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
                library, = db.execute("SELECT libraryID FROM groups WHERE groupID=34567 AND name='Research group'").fetchone()
                self.assertEqual(db.execute('SELECT DISTINCT libraryID FROM items').fetchall(),[(library,)])
                self.assertEqual(db.execute('SELECT DISTINCT libraryID FROM collections').fetchall(),[(library,)])
                uris={r[0] for r in db.execute('SELECT object FROM itemRelations')}
                self.assertIn('http://zotero.org/groups/34567/items/BKABCD89',uris)
                self.assertIn('http://zotero.org/users/1/items/BKABCD89',uris)
