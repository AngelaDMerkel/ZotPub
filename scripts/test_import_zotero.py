"""Integration tests using Zotero's userdata.sql when ZOTERO_TEST_SCHEMA is set."""
import argparse
import base64
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest import mock
import zipfile

import pdf_naming
import import_zotero as imp


# Reduced fixture for offline tests. CI may supply the upstream DDL for compatibility tests.
SCHEMA = '''
CREATE TABLE libraries(libraryID INTEGER PRIMARY KEY,type TEXT,editable INT,filesEditable INT);
CREATE TABLE itemTypes(itemTypeID INTEGER PRIMARY KEY,typeName TEXT);
CREATE TABLE itemTypesCombined(itemTypeID INTEGER PRIMARY KEY,typeName TEXT);
CREATE TABLE fields(fieldID INTEGER PRIMARY KEY,fieldName TEXT);
CREATE TABLE fieldsCombined(fieldID INTEGER PRIMARY KEY,fieldName TEXT);
CREATE TABLE items(itemID INTEGER PRIMARY KEY,itemTypeID INT,libraryID INT,key TEXT,dateAdded TEXT,dateModified TEXT);
CREATE TABLE itemDataValues(valueID INTEGER PRIMARY KEY,value TEXT);
CREATE TABLE itemData(itemID INT,fieldID INT,valueID INT);
CREATE TABLE creators(creatorID INTEGER PRIMARY KEY,firstName TEXT,lastName TEXT,fieldMode INT);
CREATE TABLE itemCreators(itemID INT,creatorID INT,creatorTypeID INT,orderIndex INT);
CREATE TABLE creatorTypes(creatorTypeID INTEGER PRIMARY KEY,creatorType TEXT);
CREATE TABLE tags(tagID INTEGER PRIMARY KEY,name TEXT);
CREATE TABLE itemTags(itemID INT,tagID INT,type INT);
CREATE TABLE itemNotes(itemID INTEGER PRIMARY KEY,parentItemID INT,note TEXT,title TEXT);
CREATE TABLE itemAnnotations(itemID INTEGER PRIMARY KEY,parentItemID INT,type INT,text TEXT,comment TEXT,color TEXT,pageLabel TEXT,sortIndex TEXT,position TEXT,authorName TEXT,isExternal INT);
CREATE TABLE itemAttachments(itemID INTEGER PRIMARY KEY,parentItemID INT,path TEXT,linkMode INT,contentType TEXT);
CREATE TABLE collections(collectionID INTEGER PRIMARY KEY,collectionName TEXT,parentCollectionID INT,libraryID INT,key TEXT);
CREATE TABLE collectionItems(collectionID INT,itemID INT);
CREATE TABLE deletedItems(itemID INTEGER PRIMARY KEY);
CREATE TABLE deletedCollections(collectionID INTEGER PRIMARY KEY);
'''
TARGET = '''
CREATE TABLE collections(id TEXT PRIMARY KEY,name TEXT NOT NULL,parent_id TEXT REFERENCES collections);
CREATE TABLE items(id TEXT PRIMARY KEY,data TEXT NOT NULL,updated TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE memberships(item_id TEXT REFERENCES items, collection_id TEXT REFERENCES collections, PRIMARY KEY(item_id,collection_id));
CREATE TABLE attachments(id TEXT PRIMARY KEY,item_id TEXT NOT NULL REFERENCES items,name TEXT NOT NULL,mime TEXT NOT NULL,path TEXT NOT NULL);
'''


class LibraryImport(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        source, data, dav = (root / name for name in ('input', 'target', 'webdav'))
        for directory in (source, data, dav):
            directory.mkdir()
        self.options = argparse.Namespace(source=source, data=data, webdav_dir=dav, webdav_url=None, max_file_mib=4)
        self.input = source / 'zotero.sqlite'
        schema = Path(os.environ['ZOTERO_TEST_SCHEMA']).read_text() if 'ZOTERO_TEST_SCHEMA' in os.environ else SCHEMA
        with contextlib.closing(sqlite3.connect(self.input)) as con, con:
            con.executescript(schema)
            con.executescript('''
                INSERT INTO libraries(libraryID,type,editable,filesEditable) VALUES(1,'user',1,1),(2,'group',1,1);
                INSERT INTO collections(collectionID,collectionName,parentCollectionID,libraryID,key) VALUES
                    (1,'Papers',NULL,1,'COLLECT1'),(2,'Subfolder',1,1,'COLLECT2'),(3,'Trash',NULL,1,'COLLECT3'),(4,'Inside trash',3,1,'COLLECT4');
                INSERT INTO deletedCollections(collectionID) VALUES(3);
                INSERT INTO itemTypes(itemTypeID,typeName) VALUES(1,'journalArticle'),(2,'attachment'),(3,'note'),(4,'annotation');
                INSERT INTO fields(fieldID,fieldName) VALUES(1,'title'),(2,'date'),(3,'abstractNote');
                INSERT INTO itemDataValues(valueID,value) VALUES(1,'Research paper'),(2,'2024-00-00 Spring 2024'),(3,'Abstract text');
                INSERT INTO itemData(itemID,fieldID,valueID) VALUES(1,1,1),(1,2,2),(1,3,3);
                INSERT INTO creators(creatorID,firstName,lastName,fieldMode) VALUES(1,'Jane','Smith',0),(2,'','Institute',1);
                INSERT INTO itemCreators(itemID,creatorID,creatorTypeID,orderIndex) VALUES(1,2,1,1),(1,1,1,0);
                INSERT INTO creatorTypes(creatorTypeID,creatorType) VALUES(1,'author');
                INSERT INTO tags(tagID,name) VALUES(1,'Research');
                INSERT INTO itemTags(itemID,tagID,type) VALUES(1,1,1);
                INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(5,1,'<p>Note text</p>','Note text');
                INSERT INTO itemAnnotations(itemID,parentItemID,type,text,comment,color,pageLabel,sortIndex,position,isExternal)
                    VALUES(9,2,1,'Selected phrase','My comment','#ffff00','2','1','{}',0);
                INSERT INTO itemAttachments(itemID,parentItemID,path,linkMode,contentType) VALUES
                    (2,1,'storage:paper.pdf',0,'application/pdf'),(3,1,'storage:remote.pdf',1,'application/pdf'),
                    (4,1,'storage:index.html',1,'text/html'),(6,1,'attachments:outside.pdf',2,'application/pdf');
                INSERT INTO collectionItems(collectionID,itemID) VALUES(2,1),(3,1);
                INSERT INTO deletedItems(itemID) VALUES(7);
            ''')
            con.executemany("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(?,?,?,?,'2024-07-01 12:00:00','2024-07-02 14:00:00')", [
                (1,1,1,'PAPER001'),(2,2,1,'ATTACH01'),(3,2,1,'ATTACH02'),(4,2,1,'ATTACH03'),(5,3,1,'CHILD001'),
                (6,2,1,'LINKED01'),(7,1,1,'TRASH001'),(8,1,2,'GROUP001'),(9,4,1,'ANNOT001')])
        (source / 'storage' / 'ATTACH01').mkdir(parents=True)
        (source / 'storage' / 'ATTACH01' / 'paper.pdf').write_bytes(b'%PDF-local')
        self.remote = dav / 'ATTACH02.zip'
        with zipfile.ZipFile(self.remote, 'w') as zf:
            zf.writestr(base64.b64encode(b'remote.pdf').decode() + '%ZB64', b'%PDF-remote')
            zf.writestr('.zotero-ft-cache', b'cache')
        with zipfile.ZipFile(dav / 'ATTACH03.zip', 'w') as zf:
            zf.writestr('index.html','<h1>Snapshot</h1>'); zf.writestr('assets/image.png',b'asset')
        self.dst = sqlite3.connect(data / 'library.sqlite')
        self.addCleanup(self.dst.close)
        self.dst.executescript(TARGET)

    def run_import(self):
        with contextlib.redirect_stderr(io.StringIO()):
            return imp.run(self.options)

    def test_first_mounted_file_preserves_desktop_dates_until_enrichment(self):
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(2,NULL,'Original note','')")
        def attached():
            return json.loads(self.dst.execute("SELECT data FROM web_file_data WHERE key='ATTACH01'").fetchone()[0])
        for _ in range(2):
            self.run_import()
            self.assertEqual(attached()['dateAdded'], '2024-07-01T12:00:00Z')
            self.assertEqual(attached()['dateModified'], '2024-07-02T14:00:00Z')
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('INSERT INTO itemTags(itemID,tagID,type) VALUES(2,1,0)')
        self.run_import()
        self.assertEqual(attached()['dateAdded'], '2024-07-01T12:00:00Z')
        self.assertGreater(attached()['dateModified'], '2024-07-02T14:00:00Z')

    def test_unchanged_mounted_replay_needs_no_webdav_files(self):
        self.run_import()
        self.options.webdav_dir = None
        for mode in ('skip', None):
            self.options.duplicates = mode
            counts = self.run_import()
            self.assertEqual((counts['attachments'], counts['attachment_errors'], counts['missing_files']), (0, 0, 0))

    def test_personal_library_and_repeat(self):
        before = hashlib.sha256(self.input.read_bytes()).digest()
        result = self.run_import()
        self.assertEqual(result, {'collections':2,'items':1,'attachments':3,'linked_or_unstored':1,'missing_files':0,'attachment_errors':0})
        self.assertEqual(hashlib.sha256(self.input.read_bytes()).digest(), before)
        item, updated = self.dst.execute('SELECT data,updated FROM items').fetchone()
        item = json.loads(item)
        self.assertEqual([item['key'], item['title'], item['date'], updated], ['PAPER001','Research paper','Spring 2024','2024-07-02T14:00:00Z'])
        self.assertEqual(item['creators'][0]['firstName'], 'Jane'); self.assertEqual(item['creators'][1]['name'],'Institute')
        self.assertEqual(item['tags'], [{'tag':'Research','type':1}]); self.assertEqual(item['notes'][0]['key'],'CHILD001')
        highlight = item['annotations'][0]
        self.assertEqual((highlight['key'], highlight['parentItem'], highlight['annotationType'], highlight['annotationComment']),
                         ('ANNOT001', 'ATTACH01', 'highlight', 'My comment'))
        self.assertEqual(self.dst.execute('SELECT * FROM memberships').fetchall(), [('PAPER001','COLLECT2')])
        attachments = dict(self.dst.execute('SELECT name,path FROM attachments'))
        self.assertEqual((self.options.data / attachments['remote.pdf']).read_bytes(), b'%PDF-remote')
        with zipfile.ZipFile(self.options.data / attachments['index.html.zip']) as archive:
            self.assertEqual(archive.namelist(), ['index.html','assets/image.png'])
        with self.dst:
            self.dst.execute("UPDATE items SET data='{}'"); self.dst.execute('DELETE FROM memberships'); self.dst.execute("DELETE FROM attachments WHERE id='ATTACH01'")
        again = self.run_import(); self.assertEqual((again['attachments'],again['items'],again['collections']), (0,0,0))
        self.assertEqual(self.dst.execute('SELECT data FROM items').fetchone()[0],'{}'); self.assertEqual(self.dst.execute('SELECT * FROM memberships').fetchall(),[])

    def test_mounted_import_holds_transfer_barrier_until_files_are_published(self):
        copy_files = imp.copy_files
        def while_copying(*args):
            marker, = self.options.data.glob('.mounted-import-*.sqlite')
            with contextlib.closing(sqlite3.connect(marker.as_uri() + '?mode=ro', uri=True, timeout=0)) as probe:
                with self.assertRaisesRegex(sqlite3.OperationalError, 'locked'):
                    probe.execute('SELECT count(*) FROM sqlite_schema').fetchone()
            return copy_files(*args)
        with mock.patch.object(imp, 'copy_files', side_effect=while_copying) as publishing:
            self.run_import()
        publishing.assert_called_once()
        self.assertEqual(list(self.options.data.glob('.mounted-import-*.sqlite')), [])

    def test_mounted_import_releases_full_metadata_between_references(self):
        import weakref
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            for n in range(20,45):
                src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(?,1,1,?,'2025-01-01','2025-01-01')",
                            (n, f'{n:08d}'))
        metadata = imp.metadata
        live = weakref.WeakValueDictionary()
        class Payload(dict):
            pass
        def track(src, item, *args, **kwargs):
            result = Payload(metadata(src,item,*args,**kwargs))
            live[item['key']] = result
            self.assertLessEqual(len(live), 2)
            return result
        with mock.patch.object(imp,'metadata', side_effect=track):
            self.assertGreaterEqual(self.run_import()['items'],25)

    def test_cli_membership_removed_locally_stays_removed(self):
        self.run_import()
        with self.dst:
            self.dst.execute("DELETE FROM memberships WHERE item_id='PAPER001'")
        self.run_import()
        self.assertEqual(self.dst.execute('SELECT * FROM memberships').fetchall(), [])

    def test_duplicate_cli_fills_missing_fields_and_reparents_new_files(self):
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.executescript("""
                INSERT INTO fields(fieldID,fieldName) VALUES(8,'DOI');
                INSERT INTO itemDataValues(valueID,value) VALUES(20,'https://doi.org/10.1234/CANOPY');
                INSERT INTO itemData(itemID,fieldID,valueID) VALUES(1,8,20);
            """)
        with self.dst:
            self.dst.execute("INSERT INTO items(id,data,updated) VALUES(?,?,?)",
                             ('NAS00001',json.dumps({'itemType':'journalArticle','title':'Keep this','DOI':'10.1234/canopy'}),'2025'))
        self.options.duplicates = 'fill-missing'
        self.assertEqual(self.run_import()['filled_duplicate_records'],1)
        data = json.loads(self.dst.execute("SELECT data FROM items WHERE id='NAS00001'").fetchone()[0])
        self.assertEqual((data['title'],data['abstractNote']),('Keep this','Abstract text'))
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='PAPER001'").fetchone())
        self.assertEqual(self.dst.execute("SELECT item_id FROM attachments WHERE id='ATTACH01'").fetchone()[0],'NAS00001')
        self.assertEqual(self.run_import()['skipped_duplicates'],1)

    def test_local_cli_uses_library_pdf_naming_setting(self):
        pdf_naming.initialize(self.dst)
        pdf_naming.set_setting(self.dst, False)
        self.run_import()
        row = self.dst.execute("SELECT path FROM attachments WHERE id='ATTACH01'").fetchone()
        self.assertEqual(row, ('files/2024/paper.pdf',))
        self.assertEqual((self.options.data / row[0]).read_bytes(), b'%PDF-local')
        pdf_naming.set_setting(self.dst, True)
        self.assertFalse(pdf_naming.drain(self.dst, self.options.data)['errors'])
        named = self.dst.execute("SELECT path FROM attachments WHERE id='ATTACH01'").fetchone()[0]
        self.assertTrue(named.endswith(' - 2024 - Research paper.pdf'))
        self.assertEqual((self.options.data / named).read_bytes(), b'%PDF-local')
        self.assertEqual(self.run_import()['attachments'], 0)

    def test_unsafe_archive_then_retry(self):
        with zipfile.ZipFile(self.remote,'w') as arc:
            arc.writestr('remote.pdf',b'%PDF-good'); arc.writestr('../escape',b'bad')
        result = self.run_import(); self.assertEqual((result['attachments'],result['attachment_errors']), (2,1))
        self.assertFalse((self.options.data / 'escape').exists())
        with zipfile.ZipFile(self.remote,'w') as arc:
            arc.writestr('remote.pdf',b'%PDF-new')
        result = self.run_import(); self.assertEqual((result['attachments'],result['attachment_errors'],result['items']), (1,0,0))

    def test_missing_archive_and_symlink(self):
        self.remote.unlink()
        stored = self.options.source / 'storage' / 'ATTACH01' / 'paper.pdf'
        stored.unlink(); stored.symlink_to(self.options.data / 'library.sqlite')
        result = self.run_import(); self.assertEqual((result['missing_files'], result['attachment_errors']), (1,1))

    def test_incomplete_source_and_unsafe_dav_url(self):
        Path(str(self.input) + '-wal').write_bytes(b'needs checkpoint')
        with self.assertRaisesRegex(imp.ImportProblem,'journal'):
            self.run_import()
        for url in ('http://host/dav','https://user:pass@host/path','file:///tmp/x'):
            with self.assertRaises(imp.ImportProblem): imp.dav_headers(url)

    def test_dav_get_and_basic_auth(self):
        self.options.webdav_dir=None; self.options.webdav_url='https://example.test/dav/zotero/'
        def get(req, timeout):
            self.assertEqual(req.headers['Authorization'], 'Basic dXNlcjpwdw==')
            self.assertEqual(timeout, 45)
            if req.full_url.endswith('ATTACH02.zip'):
                return io.BytesIO(self.remote.read_bytes())
            raise imp.error.HTTPError(req.full_url, 404, 'Not found', {}, None)
        with mock.patch.dict(os.environ, WEBDAV_USERNAME='user', WEBDAV_PASSWORD='pw'), mock.patch('import_zotero.request.build_opener') as opener:
            opener.return_value.open.side_effect = get
            result = self.run_import()
        self.assertEqual((result['attachments'],result['missing_files']), (2,1))
        self.assertEqual(opener.return_value.open.call_count, 2)


if __name__ == '__main__':
    unittest.main()
