import contextlib
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest

import test_directory_import as fixtures
from desktop_test_fixture import TARGET
from directory_import import execute
from test_export_zotero import seed
from export_zotero import export_library


class LibraryFidelityTest(unittest.TestCase):
    def test_stale_desktop_export_cannot_reverse_item_or_collection_trash(self):
        for initial in (0, 1):
            with self.subTest(initial=initial), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                nas, a, b = root/'nas', root/'a', root/'b'
                subprocess.run(['node', '--input-type=module', '-e', """
                    import {openLibrary,libraryTransaction} from './server/library.ts';
                    import {writeItemRecord} from './server/library-writer.ts';
                    const db = openLibrary(process.argv[1]), deleted = Number(process.argv[2]);
                    const dateAdded = '2026-01-20T00:00:00Z';
                    libraryTransaction(db, () => {
                        writeItemRecord(db,'PAPER222',{itemType:'book',title:'Test',deleted,dateAdded},dateAdded,true);
                        writeItemRecord(db,'NATE2222',{itemType:'note',parentItem:'PAPER222',note:'Child',dateAdded},dateAdded,true);
                        db.exec("INSERT INTO library_collection_write VALUES('local-shelf','Shelf',NULL,1)");
                        db.prepare("INSERT INTO web_collection_data VALUES('local-shelf',?)").run(JSON.stringify({deleted}));
                    });
                    db.close();
                """, str(nas), str(initial)], cwd=Path(__file__).resolve().parents[1], check=True)
                for profile in (a, b):
                    export_library(nas, profile)

                def replay(source):
                    manifest = {'files': [dict(path=f.relative_to(source).as_posix(), size=f.stat().st_size)
                                          for f in source.rglob('*') if f.is_file()]}
                    scan = execute('scan', source, nas, manifest)
                    manifest['duplicateReview'] = {d['key']: dict(target=d['target'], fields=list(d['fields']))
                                                   for d in scan['duplicates']}
                    report = execute('import', source, nas, manifest)
                    with contextlib.closing(sqlite3.connect(nas/'library.sqlite')) as db:
                        state, version = db.execute("SELECT coalesce(data->>'$.deleted',0),version FROM items WHERE id='PAPER222'").fetchone()
                        self.assertEqual(db.execute("SELECT data->>'$.parentItem' FROM items WHERE id='NATE2222'").fetchone(), ('PAPER222',))
                        shelf = db.execute("SELECT coalesce(data->>'$.deleted',0) FROM web_collection_data WHERE key='local-shelf'").fetchone()[0]
                        versions = db.execute("SELECT kind,key,version FROM web_versions ORDER BY kind,key").fetchall()
                    return (state,shelf,version,versions), report

                self.assertEqual(replay(a)[0][:2], (initial,initial))
                with contextlib.closing(sqlite3.connect(a/'zotero.sqlite')) as db, db:
                    if initial:
                        db.execute('DELETE FROM deletedItems')
                        db.execute('DELETE FROM deletedCollections')
                    else:
                        db.execute("INSERT INTO deletedItems(itemID) SELECT itemID FROM items WHERE key='PAPER222'")
                        db.execute("INSERT INTO deletedCollections(collectionID) SELECT collectionID FROM collections")
                changed, _ = replay(a)
                self.assertEqual(changed[:2], (1-initial,1-initial))
                for _ in range(2):
                    after, report = replay(b)
                    self.assertEqual(after, changed)
                    self.assertEqual({r['kind'] for r in report['records'] if 'NAS Trash state' in r.get('reason','')},
                                     {'collection','reference'})

    def test_unscoped_trash_receipt_cannot_authorize_the_first_replay(self):
        f = fixtures.DirectoryImport()
        f.setUp()
        self.addCleanup(f.doCleanups)
        f.use_local_profile()
        f.manifest['allowMissing'] = True
        f.run_job('import')
        with f.dst:
            f.dst.executescript("""DROP TABLE zotero_directory_trash_agreements;
                CREATE TABLE zotero_directory_trash(kind TEXT,id TEXT,deleted INTEGER,PRIMARY KEY(kind,id));
                INSERT INTO zotero_directory_trash VALUES('item','PAPER001',0),('collection','COLLECT1',0);""")
        with contextlib.closing(sqlite3.connect(f.input)) as db, db:
            db.execute('INSERT INTO deletedItems(itemID) VALUES(1)')
            db.execute('INSERT INTO deletedCollections(collectionID) VALUES(1)')
        for _ in range(2):
            f.run_job('import')
            self.assertIsNone(f.dst.execute("SELECT data->>'$.deleted' FROM items WHERE id='PAPER001'").fetchone()[0])
            self.assertIsNone(f.dst.execute("SELECT data FROM web_collection_data WHERE key='COLLECT1'").fetchone())
            self.assertEqual(f.dst.execute("SELECT count(*) FROM zotero_directory_trash WHERE deleted=0").fetchone()[0], 2)

    def test_stale_export_and_unrelated_anonymous_snapshot_preserve_current_edition(self):
        for anonymous in (False, True):
            with self.subTest(anonymous=anonymous), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                nas, first, second = root/'nas', root/'first', root/'second'
                (nas/'files').mkdir(parents=True)
                (nas/'files/edition.pdf').write_bytes(b'%PDF-old')
                with contextlib.closing(sqlite3.connect(nas/'library.sqlite')) as db, db:
                    db.executescript(TARGET)
                    db.execute("""INSERT INTO items(id,data,updated) VALUES('PAPERA23',
                        '{"itemType":"book","title":"Original edition"}','2026-01-01T00:00:00Z')""")
                    db.execute("""INSERT INTO items(id,data,updated) VALUES('FILEABC2',
                        '{"itemType":"attachment","parentItem":"PAPERA23","linkMode":"imported_file",
                        "filename":"edition.pdf","contentType":"application/pdf"}','2026-01-01T00:00:00Z')""")
                    db.execute("INSERT INTO attachments VALUES('FILEABC2','PAPERA23','edition.pdf','application/pdf','files/edition.pdf')")
                for source in (first, second):
                    export_library(nas, source)
                    if anonymous:
                        with contextlib.closing(sqlite3.connect(source/'zotero.sqlite')) as db, db:
                            db.execute("DELETE FROM settings WHERE setting='account'")
                            if source == second:
                                db.execute("UPDATE items SET dateModified='2026-01-02 00:00:00'")

                def replay(source):
                    manifest = {'renameSourceFiles': False, 'files': [
                        dict(path=f.relative_to(source).as_posix(), size=f.stat().st_size)
                        for f in source.rglob('*') if f.is_file()]}
                    scan = execute('scan', source, nas, manifest)
                    manifest['duplicateReview'] = {d['key']: dict(target=d['target'], fields=list(d['fields']))
                                                   for d in scan['duplicates']}
                    report = execute('import', source, nas, manifest)
                    return next(r for r in report['records'] if r['kind']=='files')

                def readback():
                    with contextlib.closing(sqlite3.connect(nas/'library.sqlite')) as db:
                        path, scope, baseline = db.execute("""SELECT path,scope,contents FROM attachments
                            JOIN zotero_directory_sources USING(id) JOIN zotero_directory_agreements USING(id)
                            WHERE id='FILEABC2' AND item_id='PAPERA23'""").fetchone()
                    return nas/path, scope, baseline

                self.assertEqual(replay(first)['status'], 'verified')
                (first/'storage/FILEABC2/edition.pdf').write_bytes(b'%PDF-new')
                self.assertEqual(replay(first)['status'], 'verified')
                receipt = readback()
                self.assertTrue(receipt[1].startswith('snapshot/' if anonymous else 'users/local/'))
                self.assertEqual(receipt[0].read_bytes(), b'%PDF-new')
                self.assertEqual(replay(second)['status'], 'preserved')
                self.assertEqual(readback(), receipt)
                self.assertEqual(receipt[0].read_bytes(), b'%PDF-new')
                # Verifying another profile's exact copy of a NAS edit must
                # leave the first profile's baseline and ownership untouched.
                receipt[0].write_bytes(b'%PDF-local')
                (second/'storage/FILEABC2/edition.pdf').write_bytes(b'%PDF-local')
                self.assertEqual(replay(second)['status'], 'verified')
                self.assertEqual(readback(), receipt)
                self.assertEqual(replay(first)['status'], 'preserved')
                self.assertEqual(receipt[0].read_bytes(), b'%PDF-local')

    def test_signed_in_copy_cannot_claim_an_export_receipt_from_its_local_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            nas, desktop = root / 'nas', root / 'desktop'
            (nas / 'files').mkdir(parents=True)
            (nas / 'files/edition.pdf').write_bytes(b'%PDF-original')
            with contextlib.closing(sqlite3.connect(nas / 'library.sqlite')) as db, db:
                db.executescript(TARGET)
                db.execute("""INSERT INTO items(id,data,updated) VALUES('FILEABC2',
                    '{"itemType":"attachment","linkMode":"imported_file","filename":"edition.pdf","contentType":"application/pdf"}',
                    '2026-01-01T00:00:00Z')""")
                db.execute("INSERT INTO attachments VALUES('FILEABC2','FILEABC2','edition.pdf','application/pdf','files/edition.pdf')")
            export_library(nas, desktop)
            def run():
                manifest = {'files': [dict(path=f.relative_to(desktop).as_posix(), size=f.stat().st_size)
                                      for f in desktop.rglob('*') if f.is_file()]}
                return execute('import', desktop, nas, manifest)
            self.assertEqual(run()['verified']['files'], 1)
            with contextlib.closing(sqlite3.connect(desktop / 'zotero.sqlite')) as db, db:
                db.execute("INSERT INTO settings VALUES('account','userID','222')")
            (desktop / 'storage/FILEABC2/edition.pdf').write_bytes(b'%PDF-other')
            report = run()
            self.assertIn('another Desktop library', next(r['reason'] for r in report['records'] if r['key']=='FILEABC2'))
            self.assertEqual((nas / 'files/edition.pdf').read_bytes(), b'%PDF-original')

    def test_reimport_exported_custom_keys_standalone_notes_and_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            nas, desktop = root / 'nas', root / 'desktop'
            (nas / 'files').mkdir(parents=True)
            (nas / 'files/edition.pdf').write_bytes(b'%PDF-edition')
            records = {
                'custom-book': dict(itemType='book', title='Book Title'),
                'custom-note': dict(itemType='note', parentItem='custom-book', note='<p>Book note</p>'),
                'custom-file': dict(itemType='attachment', parentItem='custom-book', linkMode='imported_file',
                                    filename='edition.pdf', contentType='application/pdf'),
                'custom-highlight': dict(itemType='annotation', parentItem='custom-file', annotationType='highlight',
                                         annotationText='Edition', annotationColor='#ffd400', annotationPosition='{}',
                                         annotationSortIndex='00000|000001|00000'),
                'NTEABCD2': dict(itemType='note', note='<p>Independent</p>'),
                'URLABCD2': dict(itemType='attachment', linkMode='linked_url', url='https://example.org'),
            }
            with contextlib.closing(sqlite3.connect(nas / 'library.sqlite')) as db, db:
                db.executescript(TARGET)
                db.executemany("INSERT INTO items(id,data,updated) VALUES(?,?,'2026-01-01T00:00:00Z')",
                               ((key, json.dumps(data)) for key, data in records.items()))
                db.execute("INSERT INTO attachments VALUES('custom-file','custom-book','edition.pdf','application/pdf','files/edition.pdf')")
            export_library(nas, desktop)
            with contextlib.closing(sqlite3.connect(nas / 'library.sqlite')) as db, db:
                keys = dict(db.execute("SELECT source,desktop FROM zotero_desktop_keys WHERE kind='items'"))
                db.execute("UPDATE items SET data=json_set(data,'$.note','Kept my edit') WHERE id='NTEABCD2'")
            with contextlib.closing(sqlite3.connect(desktop / 'zotero.sqlite')) as db, db:
                note = db.execute("""INSERT INTO items(itemTypeID,libraryID,key)
                    SELECT itemTypeID,1,'NEWKEY22' FROM itemTypesCombined WHERE typeName='note'""").lastrowid
                content = (f'<a href="zotero://open-pdf/library/items/{keys["custom-file"]}'
                           f'?annotation={keys["custom-highlight"]}">New note</a>')
                db.execute("""INSERT INTO itemNotes(itemID,parentItemID,note,title)
                    SELECT ?,itemID,?,'New note' FROM items WHERE key=?""", (note, content, keys['custom-book']))
            manifest = {'files': [dict(path=f.relative_to(desktop).as_posix(), size=f.stat().st_size)
                                  for f in desktop.rglob('*') if f.is_file()]}
            for _ in range(2):
                scan = execute('scan', desktop, nas, manifest)
                manifest['duplicateReview'] = {d['key']: dict(target=d['target'], fields=list(d['fields']))
                                               for d in scan['duplicates']}
                self.assertEqual(manifest['duplicateReview'][keys['custom-book']]['target'], 'custom-book')
                report = execute('import', desktop, nas, manifest)
                self.assertEqual(report['verified']['files'], 1)
                with contextlib.closing(sqlite3.connect(nas / 'library.sqlite')) as db:
                    saved = {k: json.loads(data) for k, data in db.execute('SELECT id,data FROM items')}
                    self.assertEqual(saved.keys(), records.keys() | {'NEWKEY22'})
                    self.assertEqual(saved['NTEABCD2']['note'], 'Kept my edit')
                    self.assertEqual(saved['URLABCD2']['url'], 'https://example.org')
                    self.assertEqual(saved['NEWKEY22']['parentItem'], 'custom-book')
                    self.assertIn('/items/custom-file?annotation=custom-highlight', saved['NEWKEY22']['note'])
                    self.assertEqual(saved['custom-note']['parentItem'], 'custom-book')
                    self.assertEqual(saved['custom-highlight']['parentItem'], 'custom-file')
                    key, parent, path = db.execute('SELECT id,item_id,path FROM attachments').fetchone()
                    self.assertEqual((key, parent, (nas/path).read_bytes()), ('custom-file', 'custom-book', b'%PDF-edition'))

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
