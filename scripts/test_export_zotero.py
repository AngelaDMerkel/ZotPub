"""Exercise the native catalog, both NAS item representations, and attached file packaging."""
import contextlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
import zipfile

from export_zotero import export_library
from test_import_zotero import TARGET


def seed(root):
    root.mkdir(exist_ok=True)
    files = root / 'files'
    files.mkdir()
    (files / '2024').mkdir()
    (files / '2024' / 'forest.pdf').write_bytes(b'%PDF-1.4\nfixture\n%%EOF')
    (files / 'image').write_bytes(b'image fixture')
    with zipfile.ZipFile(files / 'snapshot', 'w') as archive:
        archive.writestr('index.html', '<img src="assets/fig.png">')
        archive.writestr('assets/fig.png', b'figure fixture')
    with contextlib.closing(sqlite3.connect(root / 'library.sqlite')) as db, db:
        db.executescript(TARGET)
        db.executescript("""
            CREATE TABLE web_collection_data(key TEXT PRIMARY KEY, data TEXT);
            CREATE TABLE web_file_data(key TEXT PRIMARY KEY, data TEXT);
            CREATE TABLE web_settings(key TEXT PRIMARY KEY, data TEXT,version INTEGER);
            CREATE TABLE zotero_imported(kind TEXT,id TEXT,PRIMARY KEY(kind,id));
            INSERT INTO collections VALUES('FIELDABC','Field studies',NULL),('CITYABCD','Urban ecology','FIELDABC');
            INSERT INTO web_collection_data VALUES('CITYABCD','{"deleted":1}');
            INSERT INTO zotero_imported VALUES('attachment','ARCHABCD');
        """)
        records = {
            'PAPERABC': {'itemType':'journalArticle','title':'Listening to the urban forest','date':'2024-03-19',
                         'creators':[{'firstName':'Ana','lastName':'Ramírez','creatorType':'author'},
                                     {'name':'Field Institute','creatorType':'contributor'}],
                         'tags':[{'tag':'canopy','type':1}], 'relations':{'dc:relation':['http://zotero.org/users/1/items/BKABCD89']},
                         'notes':[{'key':'LEGACYAB','note':'<p>Field notes</p>'}],
                         'annotations':[{'key':'ANNABCDE','parentItem':'FILEABCD','annotationType':'highlight',
                           'annotationColor':'#ffd400','annotationText':'Canopy cover','annotationSortIndex':'00000|000001|00000',
                           'annotationPosition':'{"pageIndex":0,"rects":[[10,10,40,20]]}'}]},
            'TRASHABC': {'itemType':'journalArticle','title':'Superseded edition','deleted':1},
            'BKABCD89': {'itemType':'book','title':'Urban soundscapes','inPublications':True},
            'NTEABCDE': {'itemType':'note','parentItem':'PAPERABC','note':'<p>Transect</p><img data-attachment-key="IMAGEABC">'},
            'IMAGEABC': {'itemType':'attachment','parentItem':'NTEABCDE','linkMode':'embedded_image','filename':'leaf.png'},
            'ARCHABCD': {'itemType':'attachment','parentItem':'PAPERABC','linkMode':'imported_url','url':'https://example.org/paper'},
            'WEBABCDE': {'itemType':'attachment','parentItem':'PAPERABC','linkMode':'linked_url','url':'https://example.org/field'},
        }
        for key, data in records.items():
            db.execute("INSERT INTO items(id,data,updated) VALUES(?,?,'2024-03-19T14:22:10Z')", (key,json.dumps(data)))
        db.execute("INSERT INTO memberships VALUES('PAPERABC','CITYABCD')")
        db.executemany('INSERT INTO attachments VALUES(?,?,?,?,?)', [
            ('FILEABCD','PAPERABC','forest.pdf','application/pdf','files/2024/forest.pdf'),
            ('IMAGEABC','NTEABCDE','leaf.png','image/png','files/image'),
            ('ARCHABCD','PAPERABC','index.html.zip','application/zip','files/snapshot')])
        db.execute("INSERT INTO web_file_data VALUES('FILEABCD',?)", (json.dumps({'title':'Accepted manuscript','tags':['PDF']}),))
        db.execute("INSERT INTO web_settings VALUES('tagColors','[]',1)")


class DesktopExportTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.nas = self.root / 'nas'
        seed(self.nas)

    def test_directory_is_a_native_personal_library(self):
        out = self.root / 'Desktop'
        self.assertEqual(export_library(self.nas, out), (10, 2, 3, []))
        self.assertEqual((out/'storage/FILEABCD/forest.pdf').read_bytes(), (self.nas/'files/2024/forest.pdf').read_bytes())
        self.assertEqual((out/'storage/ARCHABCD/assets/fig.png').read_bytes(), b'figure fixture')
        self.assertEqual((out/'storage/IMAGEABC/leaf.png').read_bytes(), b'image fixture')
        self.assertFalse((out/'export-report.txt').exists())
        with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
            self.assertEqual(db.execute('PRAGMA integrity_check').fetchone(), ('ok',))
            self.assertFalse(db.execute('PRAGMA foreign_key_check').fetchall())
            self.assertEqual(db.execute("SELECT version FROM version WHERE schema='userdata'").fetchone()[0], 131)
            self.assertEqual(db.execute("SELECT count(*) FROM items WHERE synced=0 AND libraryID=1").fetchone()[0], 10)
            docs = dict(db.execute('SELECT key,path FROM items JOIN itemAttachments USING(itemID)'))
            self.assertEqual(docs, {'ARCHABCD':'storage:index.html', 'FILEABCD':'storage:forest.pdf','IMAGEABC':'storage:leaf.png','WEBABCDE':None})
            self.assertEqual(db.execute('SELECT p.key,a.type FROM itemAnnotations a JOIN items p ON p.itemID=a.parentItemID').fetchone(), ('FILEABCD',1))
            self.assertEqual(db.execute("SELECT p.key,a.linkMode FROM itemAttachments a JOIN items p ON p.itemID=a.parentItemID WHERE a.linkMode=4").fetchone(),('NTEABCDE',4))
            self.assertEqual(db.execute('SELECT firstName,lastName,fieldMode FROM creators JOIN itemCreators USING(creatorID) ORDER BY orderIndex').fetchall(), [('Ana','Ramírez',0),('','Field Institute',1)])
            self.assertEqual(db.execute('SELECT name,type FROM tags JOIN itemTags USING(tagID) ORDER BY name').fetchall(), [('PDF',0),('canopy',1)])
            self.assertEqual(db.execute('SELECT key FROM deletedCollections JOIN collections USING(collectionID)').fetchone()[0],'CITYABCD')
            self.assertEqual(db.execute('SELECT c.key,p.key FROM collectionItems m JOIN collections c USING(collectionID) JOIN items p USING(itemID)').fetchone(),('CITYABCD','PAPERABC'))
            self.assertEqual(db.execute("SELECT value FROM itemDataValues WHERE value LIKE '%2024-03-19 2024-03-19%'").fetchone()[0], '2024-03-19 2024-03-19')
            self.assertTrue(db.execute('SELECT object FROM itemRelations').fetchone()[0].endswith('/items/BKABCD89'))
        with self.assertRaisesRegex(ValueError,'already exists'):
            export_library(self.nas, out)

    def test_zip_reports_missing_bytes_and_excludes_nas_files(self):
        (self.nas/'files/2024/forest.pdf').unlink()
        (self.nas/'files/private-untracked').write_text('unused')
        out = self.root/'Desktop.zip'
        counts = export_library(self.nas, out, zipped=True)
        self.assertEqual(counts[:3], (10,2,2))
        with zipfile.ZipFile(out) as z:
            self.assertIsNone(z.testzip())
            self.assertEqual(set(z.namelist()), {'Zotero/storage/','Zotero/zotero.sqlite','Zotero/export-report.txt',
                'Zotero/storage/ARCHABCD/index.html','Zotero/storage/ARCHABCD/assets/fig.png','Zotero/storage/IMAGEABC/leaf.png'})
            self.assertIn('FILEABCD: file unavailable on the NAS, forest.pdf', z.read('Zotero/export-report.txt').decode())

    def test_marked_zip_and_legacy_annotation(self):
        from import_zotero import record_zip_format
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            # A user's ZIP may have exactly the name and members of a packed HTML snapshot.
            record_zip_format(db, 'ARCHABCD', None, 'application/zip')
            data = json.loads(db.execute("SELECT data FROM items WHERE id='PAPERABC'").fetchone()[0])
            data['annotations'][0]['parentItem'] = 'legacy-attachment'
            db.execute("UPDATE items SET data=? WHERE id='PAPERABC'", (json.dumps(data),))
        out = self.root/'marked'
        _, _, _, warnings = export_library(self.nas, out)
        self.assertEqual(len(warnings), 1)
        with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
            path = db.execute("SELECT path FROM itemAttachments JOIN items USING(itemID) WHERE key='ARCHABCD'").fetchone()[0]
            self.assertEqual(path, 'storage:index.html.zip')
            self.assertEqual((out/'storage/ARCHABCD/index.html.zip').read_bytes(), (self.nas/'files/snapshot').read_bytes())
            parent = db.execute('SELECT p.key FROM itemAnnotations a JOIN items p ON p.itemID=a.parentItemID').fetchone()[0]
            self.assertRegex(parent, r'^[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}$')
            self.assertFalse(db.execute('PRAGMA foreign_key_check').fetchall())

    def test_invalid_snapshot_is_not_published(self):
        with zipfile.ZipFile(self.nas/'files/snapshot','a') as z:
            z.writestr('../outside', b'bad member')
        for zipped in (True, False):
            out = self.root/'out'
            with self.assertRaisesRegex(ValueError,'unsafe attachment path'):
                export_library(self.nas, out, zipped=zipped)
            self.assertFalse(out.exists())
        self.assertFalse(list(self.nas.glob('.desktop-pins-*')))
