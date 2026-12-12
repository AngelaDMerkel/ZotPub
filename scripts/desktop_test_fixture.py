"""Build disposable Desktop and NAS libraries for import and export tests."""
import base64
import contextlib
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
import zipfile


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


class DesktopSchemaCase(unittest.TestCase):
    """Cases that exercise the input schema run again against pinned Zotero Desktop."""

    def desktop_fixture(self, fixture_type):
        fixture = fixture_type()
        self.addCleanup(fixture.doCleanups)
        fixture.setUp()
        return fixture


class DesktopLibraryFixture(DesktopSchemaCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        source, data, dav = (root / name for name in ('input', 'target', 'webdav'))
        for directory in (source, data, dav):
            directory.mkdir()
        self.source, self.data, self.webdav_dir = source, data, dav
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
        with zipfile.ZipFile(dav / 'ATTACH02.zip', 'w') as zf:
            zf.writestr(base64.b64encode(b'remote.pdf').decode() + '%ZB64', b'%PDF-remote')
            zf.writestr('.zotero-ft-cache', b'cache')
        with zipfile.ZipFile(dav / 'ATTACH03.zip', 'w') as zf:
            zf.writestr('index.html','<h1>Snapshot</h1>'); zf.writestr('assets/image.png',b'asset')
        self.dst = sqlite3.connect(data / 'library.sqlite')
        self.addCleanup(self.dst.close)
        self.dst.executescript(TARGET)
