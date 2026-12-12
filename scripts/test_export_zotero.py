"""Exercise the native catalog, both NAS item representations, and attached file packaging."""
import contextlib
import gzip
import hashlib
import errno
import os
import re
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import quote, unquote
import zipfile

from desktop_export_data import desktop_keys, multipart_date
from export_zotero import TEMPLATE, export_library, publish_zip, rename_new
import directory_import
import pdf_bundle
from desktop_data import record_zip_format
from desktop_test_fixture import TARGET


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
        record_zip_format(db, 'ARCHABCD', 'index.html', 'text/html')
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

    def test_unrepresentable_pdf_bundle_cannot_publish_a_desktop_export(self):
        primary = self.nas / 'files/2024/forest.pdf'
        stored = primary.read_bytes()
        companion = self.nas / 'files/bundle.zip'
        with zipfile.ZipFile(companion, 'w') as archive:
            archive.writestr('forest.pdf', stored)
            archive.writestr('assets', b'a file')
            archive.writestr('assets/readme.txt', b'a different file')
        archived = companion.read_bytes()
        with contextlib.closing(sqlite3.connect(self.nas / 'library.sqlite')) as db, db:
            pdf_bundle.initialize(db)
            db.execute('INSERT INTO zotero_pdf_bundles VALUES(?,?,?,?,?)',
                       ('FILEABCD', 'forest.pdf', 'files/bundle.zip', hashlib.sha256(archived).hexdigest(),
                        hashlib.md5(stored).hexdigest()))
        for zipped, name in [(False, 'Desktop'), (True, 'Desktop.zip')]:
            with self.subTest(zipped=zipped):
                output = self.root / name
                with self.assertRaisesRegex(ValueError, 'paths collide between a file and a directory'):
                    export_library(self.nas, output, zipped=zipped)
                self.assertFalse(output.exists())
                self.assertEqual(primary.read_bytes(), stored)
                self.assertEqual(companion.read_bytes(), archived)

    def stage_working_pdf(self, members):
        primary = self.nas / 'files/2024/forest.pdf'
        package = self.root / 'source.zip'
        with zipfile.ZipFile(package, 'w') as archive:
            archive.writestr('forest.pdf', primary.read_bytes())
            for name, contents in members.items():
                archive.writestr(name, contents)
        with contextlib.closing(sqlite3.connect(self.nas / 'library.sqlite')) as db:
            with db:
                pdf_bundle.initialize(db)
                db.execute('BEGIN IMMEDIATE')
                pdf_bundle.materialize(db, self.nas, 'FILEABCD', package, 'forest.pdf')
            pdf_bundle.recover_stages(db, self.nas)
            return dict(db.execute("SELECT member,path FROM zotero_pdf_members WHERE id='FILEABCD'"))

    def test_pdf_bundle_desktop_zip_preserves_names_with_a_portability_warning(self):
        members = {'assets/readme.txt': b'lowercase', 'ASSETS/README.txt': b'uppercase',
                   'aux.txt': b'valid Zotero companion', 'figures/e\u0301.png': b'decomposed name'}
        paths = self.stage_working_pdf(members)
        primary = self.nas / 'files/2024/forest.pdf'
        primary.write_bytes(b'%PDF-edited')
        members['aux.txt'] = b'edited companion'
        (self.nas / paths['aux.txt']).write_bytes(members['aux.txt'])
        output = self.root / 'Desktop.zip'
        self.assertIn('Original companion paths preserved', export_library(self.nas, output, zipped=True)[3][0])
        with zipfile.ZipFile(output) as export:
            prefix = 'Zotero/storage/FILEABCD/'
            self.assertEqual({name[len(prefix):]: export.read(name) for name in export.namelist() if name.startswith(prefix)},
                             {'forest.pdf': b'%PDF-edited', **members})
            self.assertIn(b'Original companion paths preserved', export.read('Zotero/export-report.txt'))
        folder = self.root / 'Desktop'
        with patch('export_zotero.case_insensitive_folder', return_value=True):
            with self.assertRaisesRegex(ValueError, 'paths collide on a case-insensitive filesystem'):
                export_library(self.nas, folder)
        self.assertFalse(folder.exists())
        self.assertEqual(primary.read_bytes(), b'%PDF-edited')
        self.assertEqual((self.nas / paths['aux.txt']).read_bytes(), b'edited companion')
        self.assertEqual({f.relative_to(self.nas).as_posix() for f in (self.nas / 'files').rglob('*') if f.is_file()},
                         {'files/2024/forest.pdf', 'files/image', 'files/snapshot', *paths.values()})

    def test_missing_companion_reports_an_incomplete_export_with_available_files(self):
        paths = self.stage_working_pdf({'support.txt': b'companion'})
        (self.nas / paths['support.txt']).unlink()
        output = self.root / 'Desktop.zip'
        warnings = export_library(self.nas, output, zipped=True)[3]
        self.assertIn('FILEABCD: attachment companion unavailable (support.txt)', warnings)
        with zipfile.ZipFile(output) as archive:
            self.assertIn('FILEABCD: attachment companion unavailable (support.txt)',
                          archive.read('Zotero/export-report.txt').decode())
            self.assertIn('Zotero/storage/FILEABCD/forest.pdf', archive.namelist())
            self.assertIn('Zotero/storage/IMAGEABC/leaf.png', archive.namelist())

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

    def test_replacement_history_retains_the_previous_exported_key(self):
        collision = desktop_keys(['CUSTOM01'])['CUSTOM01']
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            for key,title in [('CUSTOM01','Earlier source'), (collision,'Different paper')]:
                db.execute("INSERT INTO items(id,data,updated) VALUES(?,?,'2025-01-01T00:00:00Z')", (key,json.dumps({'itemType':'book','title':title})))
        first = self.root/'first'
        export_library(self.nas, first)
        with contextlib.closing(sqlite3.connect(first/'zotero.sqlite')) as db:
            previous, = db.execute("SELECT key FROM items JOIN itemData USING(itemID) JOIN itemDataValues USING(valueID) WHERE value='Earlier source'").fetchone()
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            self.assertNotEqual(previous, collision)
            db.execute("DELETE FROM items WHERE id IN ('CUSTOM01',?)", (collision,))
            db.execute("UPDATE items SET data=json_set(data,'$.relations',json(?)) WHERE id='BKABCD89'",
                       (json.dumps({'dc:replaces':'http://zotero.org/users/1/items/CUSTOM01'}),))
        later = self.root/'later'
        export_library(self.nas, later)
        with contextlib.closing(sqlite3.connect(later/'zotero.sqlite')) as db:
            local, = db.execute("SELECT value FROM settings WHERE key='localUserKey'").fetchone()
            uri, = db.execute("SELECT object FROM itemRelations JOIN items USING(itemID) JOIN relationPredicates USING(predicateID) WHERE key='BKABCD89' AND predicate='dc:replaces'").fetchone()
            self.assertEqual(uri, f'http://zotero.org/users/local/{local}/items/{previous}')

    def test_snapshot_entry_point_survives_a_merge_into_an_unmarked_copy(self):
        (self.nas/'files/legacy').write_bytes((self.nas/'files/snapshot').read_bytes())
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            db.execute("INSERT INTO items(id,data,updated) VALUES('NEWPAPER',?,'2025-01-01T00:00:00Z')",
                       (json.dumps({'itemType':'journalArticle','title':'Other edition'}),))
            db.execute("INSERT INTO attachments VALUES('LEGACYZZ','NEWPAPER','index.html.zip','application/zip','files/legacy')")
        js = """import {openLibrary} from './server/library.ts'; import {mergeItems} from './server/item-merge.ts';
            import {objectVersion} from './server/web-versions.ts'; const dir=process.argv[1], db=openLibrary(dir);
            await mergeItems(db,{items:['NEWPAPER','PAPERABC'].map(key=>({key,version:objectVersion(db,'items',key)}))},dir); db.close();"""
        subprocess.run(['node','--input-type=module','-e',js,str(self.nas)], cwd=Path(__file__).resolve().parents[1], check=True)
        out = self.root/'merged-snapshot'
        self.assertFalse(export_library(self.nas,out)[3])
        for key in ('LEGACYZZ', 'ARCHABCD'):
            self.assertEqual((out/'storage'/key/'index.html').read_bytes(), b'<img src="assets/fig.png">')
            self.assertEqual((out/'storage'/key/'assets/fig.png').read_bytes(), b'figure fixture')
        with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
            self.assertEqual(db.execute("""SELECT i.key, p.key, d.itemID IS NOT NULL
                FROM items i JOIN itemAttachments a ON a.itemID=i.itemID JOIN items p ON p.itemID=a.parentItemID
                LEFT JOIN deletedItems d ON d.itemID=i.itemID
                WHERE i.key IN ('LEGACYZZ','ARCHABCD') ORDER BY i.key""").fetchall(),
                [('ARCHABCD','NEWPAPER',1),('LEGACYZZ','NEWPAPER',0)])

    def test_marked_zip_and_legacy_annotation(self):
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

    def test_external_citation_survives_export_when_its_key_exists_locally(self):
        foreign = 'http://zotero.org/users/1/items/PAPERABC'
        own = 'http://zotero.org/users/42/items/PAPERABC'
        value = quote(json.dumps({'citationItems': [{'uris': [foreign, own]}]}), safe='')
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            db.execute("UPDATE items SET data=json_set(data,'$.note',?) WHERE id='NTEABCDE'", (f'<span data-citation="{value}">cite</span>',))
            db.execute('CREATE TABLE zotero_import_values(source TEXT,field TEXT,value TEXT,PRIMARY KEY(source,field,value))')
            db.executemany("INSERT INTO zotero_import_values VALUES('NTEABCDE','note-accounts',?)", [('1/PAPERABC',),('42/PAPERABC',)])
        out = self.root/'scoped'
        export_library(self.nas, out)
        with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
            note, = db.execute("SELECT note FROM itemNotes JOIN items USING(itemID) WHERE key='NTEABCDE'").fetchone()
            local, = db.execute("SELECT value FROM settings WHERE setting='account' AND key='localUserKey'").fetchone()
            citation = json.loads(unquote(re.search('data-citation="([^"]+)"', note)[1]))
            self.assertEqual(citation['citationItems'][0]['uris'], [foreign, f'http://zotero.org/users/local/{local}/items/PAPERABC'])

    def test_export_translates_only_local_http_item_anchors(self):
        own = 'https://zotero.org/users/42/items/PAPERABC'
        foreign = 'https://zotero.org/users/1/items/PAPERABC'
        note = f'<a href="{own}?page=2#section">Own</a> <a href="{foreign}">External</a>'
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            db.execute("UPDATE items SET data=json_set(data,'$.note',?) WHERE id='NTEABCDE'", (note,))
            db.execute('CREATE TABLE zotero_import_values(source TEXT,field TEXT,value TEXT,PRIMARY KEY(source,field,value))')
            db.executemany("INSERT INTO zotero_import_values VALUES('NTEABCDE','note-accounts',?)", [('1/PAPERABC',),('42/PAPERABC',)])
        out = self.root/'anchors'
        export_library(self.nas, out)
        with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
            stored, = db.execute("SELECT note FROM itemNotes JOIN items USING(itemID) WHERE key='NTEABCDE'").fetchone()
            local, = db.execute("SELECT value FROM settings WHERE key='localUserKey'").fetchone()
            self.assertIn(f'href="http://zotero.org/users/local/{local}/items/PAPERABC?page=2#section"', stored)
            self.assertIn(f'href="{foreign}">External', stored)

    def test_unsynced_foreign_anchor_without_receipts_remains_external(self):
        foreign = 'http://zotero.org/users/local/OTHERLIB/items/PAPERABC'
        note = f'<a href="{foreign}">Other library</a>'
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            db.execute("UPDATE items SET data=json_set(data,'$.note',?) WHERE id='NTEABCDE'", (note,))
        out = self.root/'foreign-local'
        export_library(self.nas, out)
        with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
            stored, = db.execute("SELECT note FROM itemNotes JOIN items USING(itemID) WHERE key='NTEABCDE'").fetchone()
            self.assertIn(note, stored)

    def test_unresolved_citations_to_an_absent_item_do_not_block_export(self):
        from import_duplicates import save_note_flags
        uri = 'http://zotero.org/users/1/items/GONEAAAA'
        value = quote(json.dumps({'citationItems':[{'uris':[uri]}]}), safe='')
        before = ''.join(f'<p><span data-citation="{value}">{label}</span></p>' for label in ['Local','Foreign'])
        after = before.replace('>Local<','>Changed local<').replace('>Foreign<','>Changed foreign<')
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            save_note_flags(db, 'NTEABCDE', before, [True, False])
            db.execute("UPDATE items SET data=json_set(data,'$.note',?) WHERE id='NTEABCDE'", (after,))
        out = self.root/'dangling'
        export_library(self.nas, out)
        with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
            note, = db.execute("SELECT note FROM itemNotes JOIN items USING(itemID) WHERE key='NTEABCDE'").fetchone()
            self.assertIn(after, note)

    def test_duplicated_paragraph_cannot_claim_both_citations_on_export(self):
        from import_duplicates import save_note_flags
        local = '<p><a href="http://zotero.org/users/1/items/PAPERABC">Local</a></p>'
        foreign = local.replace('>Local<', '>Foreign<')
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            save_note_flags(db, 'NTEABCDE', local + foreign, [True, False])
            db.execute("UPDATE items SET data=json_set(data,'$.note',?) WHERE id='NTEABCDE'", (local + local,))
        with self.assertRaisesRegex(ValueError, 'cannot identify edited citation to PAPERABC'):
            export_library(self.nas, self.root/'ambiguous')

    def test_export_distinguishes_identical_uri_occurrences(self):
        uri = 'http://zotero.org/users/1/items/PAPERABC'
        payload = quote(json.dumps({'citationItems': [{'uris':[uri,uri]}]}), safe='')
        note = uri + f'<span data-citation="{payload}">cite</span>'
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            db.execute("UPDATE items SET data=json_set(data,'$.note',?) WHERE id='NTEABCDE'", (note,))
            db.execute('CREATE TABLE zotero_import_values(source TEXT,field TEXT,value TEXT,PRIMARY KEY(source,field,value))')
            db.execute("INSERT INTO zotero_import_values VALUES('NTEABCDE','note-link-order',?)", (json.dumps({'1/PAPERABC':'010'}),))
        out = self.root/'ordered'
        export_library(self.nas, out)
        with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
            stored, = db.execute("SELECT note FROM itemNotes JOIN items USING(itemID) WHERE key='NTEABCDE'").fetchone()
            local, = db.execute("SELECT value FROM settings WHERE key='localUserKey'").fetchone()
            citation = json.loads(unquote(re.search('data-citation="([^"]+)"', stored)[1]))
            self.assertEqual(citation['citationItems'][0]['uris'], [f'http://zotero.org/users/local/{local}/items/PAPERABC', uri])

    def test_standalone_connector_pdf_and_note_links(self):
        citation = {'citationItems': [{'uris': ['http://zotero.org/users/1/items/BOOKABCD']}]}
        annotation = {'attachmentURI': 'http://zotero.org/users/1/items/PDFWRAPX', 'annotationKey': 'bad-key'}
        encode = lambda value: quote(json.dumps(value), safe='')
        note = (f'<div data-citation-items="{encode(citation["citationItems"])}"><span data-citation="{encode(citation)}">Cite</span>'
                f'<span data-annotation="{encode(annotation)}">Highlight</span>'
                '<a href="zotero://open-pdf/library/items/PDFWRAPX?page=2&amp;annotation=bad-key">Open</a></div>')
        literal = '<pre>href="zotero://select/library/items/BOOKABCD"</pre>'
        example = '<!-- data-attachment-key="BOOKABCD" -->'
        untouched = '''<i title='literal href="zotero://select/library/items/BOOKABCD"'>x</i>'''
        note += literal + example + untouched + '<a HREF = "zotero://select/library/items/BOOKABCD">Ref</a>'
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            for key, data in {
                'PDFWRAPX': {'itemType':'attachment','title':'Renamed paper','deleted':1,'url':'https://example.org/pdf','tags':['field'],
                             'notes':[{'key':'FLDNTABC','note':'Standalone capture note'}]},
                'bad-key': {'itemType':'annotation','parentItem':'PDFWRAPX','annotationType':'highlight',
                            'annotationSortIndex':'00000','annotationPosition':'{"pageIndex":0}'},
                'BOOKABCD': {'itemType':'book','title':'Reference'},
                'LINKNTE2': {'itemType':'note','note':note},
            }.items():
                db.execute("INSERT INTO items(id,data,updated) VALUES(?,?,'2024-03-19T12:00:00Z')",(key,json.dumps(data)))
            db.execute("INSERT INTO memberships VALUES('PDFWRAPX','FIELDABC')")
            (self.nas/'files/standalone').write_bytes(b'Standalone PDF')
            db.execute("INSERT INTO attachments VALUES('SAVEDPDF','PDFWRAPX','study.pdf','application/pdf','files/standalone')")
            db.execute("INSERT INTO web_file_data VALUES('SAVEDPDF',?)", (json.dumps({'title':'Original label'}),))
            db.executemany('INSERT INTO web_settings VALUES(?,?,?)', [
                ('lastPageIndex_u_SAVEDPDF','8',1), ('lastPageIndex_u_PDFWRAPX','29',2),
                ('lastPageIndex_u_bad-key','14',3)])
        out = self.root/'standalone'
        self.assertEqual(export_library(self.nas, out)[3], [])
        with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
            self.assertIsNone(db.execute("SELECT itemID FROM items WHERE key='PDFWRAPX'").fetchone())
            self.assertEqual(db.execute("""SELECT parentItemID,path FROM itemAttachments JOIN items USING(itemID)
                WHERE key='SAVEDPDF'""").fetchone(), (None,'storage:study.pdf'))
            self.assertEqual((out/'storage/SAVEDPDF/study.pdf').read_bytes(), b'Standalone PDF')
            self.assertEqual(db.execute("""SELECT c.key FROM collectionItems JOIN items USING(itemID)
                JOIN collections c USING(collectionID) WHERE items.key='SAVEDPDF'""").fetchone(),('FIELDABC',))
            self.assertEqual(db.execute("SELECT parentItemID FROM itemNotes JOIN items USING(itemID) WHERE key='FLDNTABC'").fetchone(), (None,))
            self.assertTrue(db.execute("SELECT object FROM itemRelations JOIN items USING(itemID) WHERE key='FLDNTABC'").fetchone()[0].endswith('/items/SAVEDPDF'))
            self.assertTrue(db.execute("SELECT object FROM itemRelations JOIN items USING(itemID) WHERE key='SAVEDPDF'").fetchone()[0].endswith('/items/FLDNTABC'))
            trashed = set(r[0] for r in db.execute('SELECT key FROM items JOIN deletedItems USING(itemID)'))
            self.assertTrue({'FLDNTABC', 'SAVEDPDF'} <= trashed)
            self.assertEqual(db.execute("""SELECT value FROM itemData JOIN itemDataValues USING(valueID)
                JOIN fieldsCombined USING(fieldID) JOIN items USING(itemID) WHERE key='SAVEDPDF' AND fieldName='title'""").fetchone()[0], 'Renamed paper')
            annotation_key = db.execute("""SELECT i.key FROM itemAnnotations a JOIN items i USING(itemID)
                JOIN items p ON p.itemID=a.parentItemID WHERE p.key='SAVEDPDF'""").fetchone()[0]
            positions = dict(db.execute("SELECT setting,value FROM syncedSettings WHERE setting LIKE 'lastPageIndex_%'"))
            self.assertEqual(positions, {'lastPageIndex_u_SAVEDPDF':'29', 'lastPageIndex_u_'+annotation_key:'14'})
            markup = db.execute("SELECT note FROM itemNotes JOIN items USING(itemID) WHERE key='LINKNTE2'").fetchone()[0]
            attrs = {key:json.loads(unquote(value)) for key,value in re.findall(r'data-(citation|citation-items|annotation)="([^"]+)"',markup)}
            uri = attrs['citation-items'][0]['uris'][0]
            self.assertEqual(attrs['citation']['citationItems'][0]['uris'],[uri])
            self.assertIsNotNone(db.execute('SELECT 1 FROM items WHERE key=?',(uri.rsplit('/',1)[1],)).fetchone())
            self.assertTrue(attrs['annotation']['attachmentURI'].endswith('/items/SAVEDPDF'))
            self.assertEqual(attrs['annotation']['annotationKey'],annotation_key)
            self.assertIn('items/SAVEDPDF?page=2&amp;annotation='+annotation_key,markup)
            for fragment in (literal, example, untouched):
                self.assertIn(fragment, markup)
            self.assertIn('HREF = "zotero://select/library/items/'+uri.rsplit('/',1)[1]+'"', markup)

    def test_nested_snapshot_retains_relative_assets(self):
        with zipfile.ZipFile(self.nas/'files/snapshot','w') as z:
            z.writestr('site/index.html','<img src="assets/fig.png">')
            z.writestr('site/assets/fig.png',b'figure')
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            record_zip_format(db,'ARCHABCD','site/index.html','text/html')
        out = self.root/'nested.zip'
        self.assertEqual(export_library(self.nas,out,zipped=True)[3],[])
        with zipfile.ZipFile(out) as z:
            self.assertEqual(z.read('Zotero/storage/ARCHABCD/index.html'),b'<img src="assets/fig.png">')
            self.assertEqual(z.read('Zotero/storage/ARCHABCD/assets/fig.png'),b'figure')
            z.extract('Zotero/zotero.sqlite',self.root)
        with contextlib.closing(sqlite3.connect(self.root/'Zotero/zotero.sqlite')) as db:
            self.assertEqual(db.execute("""SELECT path FROM itemAttachments JOIN items USING(itemID)
                WHERE key='ARCHABCD'""").fetchone(),('storage:index.html',))

    def test_snapshot_fallbacks_keep_exact_zip(self):
        archive = self.nas/'files/snapshot'
        for case in ('legacy','size','device','character','mixed','reentry'):
            with self.subTest(case=case):
                with zipfile.ZipFile(archive,'w') as z:
                    primary = 'site/index.html' if case in ('mixed','reentry') else 'index.html'
                    z.writestr(primary,'<img src="../site/asset.png">' if case == 'reentry' else '<p>snapshot</p>')
                    z.writestr({'device':'AUX.png','character':'bad|name.png','reentry':'site/asset.png'}.get(case,'image.png'),b'asset')
                with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
                    record_zip_format(db,'ARCHABCD', primary,'text/html')
                    if case == 'legacy':
                        db.execute('DROP TABLE zotero_zip_formats')
                out = self.root/(case+'.zip')
                with patch('export_zotero.MAX_BYTES', 3 if case == 'size' else 1024):
                    warnings = export_library(self.nas,out,zipped=True)[3]
                self.assertEqual(len(warnings),1)
                with zipfile.ZipFile(out) as z:
                    self.assertEqual(z.read('Zotero/storage/ARCHABCD/index.html.zip'),archive.read_bytes())
                    self.assertEqual(len([n for n in z.namelist() if '/ARCHABCD/' in n]),1)
                    self.assertIn(warnings[0],z.read('Zotero/export-report.txt').decode())

    def test_imported_type_specific_date_keeps_native_display_and_sort(self):
        stored = '2024-03-15 3/15/24'
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            db.execute("INSERT INTO items(id,data,updated) VALUES(?,?,'2024-06-01T00:00:00Z')",
                       ('PATENTAB',json.dumps({'key':'PATENTAB','itemType':'patent','title':'Patent','filingDate':stored})))
            db.execute("INSERT INTO zotero_imported VALUES('item','PATENTAB')")
        out = self.root/'patent'
        export_library(self.nas,out)
        with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
            self.assertEqual(db.execute("""SELECT value FROM itemDataValues JOIN itemData USING(valueID)
                JOIN fieldsCombined USING(fieldID) WHERE fieldName='filingDate'""").fetchone()[0], stored)

    def test_selected_donor_date_exports_with_a_single_native_prefix(self):
        dates = [('CASEKEEP', '2024-01-00 January 2024'), ('CASECOPY', '2025-02-00 February 2025')]
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            db.execute('CREATE TABLE zotero_source_dates(id TEXT PRIMARY KEY,fields TEXT NOT NULL)')
            for key, value in dates:
                data = {'itemType':'case', 'caseName':key, 'dateDecided':value}
                db.execute("INSERT INTO items(id,data,updated) VALUES(?,?,'2025-01-01T12:00:00Z')", (key,json.dumps(data)))
                db.execute('INSERT INTO zotero_source_dates VALUES(?,?)',(key,json.dumps({'dateDecided':value})))
        js = """import {openLibrary} from './server/library.ts'; import {mergeItems} from './server/item-merge.ts';
            import {objectVersion} from './server/web-versions.ts'; const dir=process.argv[1], db=openLibrary(dir);
            await mergeItems(db,{items:['CASEKEEP','CASECOPY'].map(key=>({key,version:objectVersion(db,'items',key)})),
                fields:{dateDecided:'CASECOPY'}},dir); db.close();"""
        subprocess.run(['node','--input-type=module','-e',js,str(self.nas)], cwd=Path(__file__).resolve().parents[1], check=True)
        out = self.root/'merged-date'
        export_library(self.nas, out)
        with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
            chosen, = db.execute("""SELECT value FROM items JOIN itemData USING(itemID) JOIN itemDataValues USING(valueID)
                JOIN fieldsCombined USING(fieldID) WHERE key='CASEKEEP' AND fieldName='dateDecided'""").fetchone()
            self.assertEqual(chosen, dates[1][1])

    def test_web_import_preserves_edits_to_individual_native_date_fields(self):
        source = self.root / 'source'
        source.mkdir()
        original = source / 'zotero.sqlite'
        original.write_bytes(gzip.decompress(TEMPLATE.read_bytes()))
        filing, issued = '2024-03-15 3/15/24', '2020-03-17 17 mars 2020'
        with contextlib.closing(sqlite3.connect(original)) as db, db:
            db.execute("""INSERT INTO items(itemID,itemTypeID,libraryID,key)
                SELECT 1,itemTypeID,1,'PATENTAB' FROM itemTypes WHERE typeName='patent'""")
            for field, value in [('filingDate', filing), ('issueDate', issued)]:
                value_id = db.execute('INSERT INTO itemDataValues(value) VALUES(?)', (value,)).lastrowid
                db.execute('INSERT INTO itemData SELECT 1,fieldID,? FROM fields WHERE fieldName=?', (value_id,field))
        nas = self.root/'browser'
        nas.mkdir()
        with contextlib.closing(sqlite3.connect(nas/'library.sqlite')) as db:
            db.executescript(TARGET)
        def import_source():
            return directory_import.execute('import', source, nas, {
                'files': [{'path':'zotero.sqlite','size':original.stat().st_size}], 'resolutions': {}})

        import_source()
        for i, text in enumerate(('2024-03-15 (online first)', '2024-03-15 March 15, 2024')):
            with contextlib.closing(sqlite3.connect(nas/'library.sqlite')) as db, db:
                db.execute("""UPDATE items SET data=json_set(data,'$.filingDate',?),version=version+1
                    WHERE id='PATENTAB'""", (text,))
                if i == 1:
                    db.execute('DROP TABLE zotero_source_dates')  # upgrade a previously edited library
            if i == 1:
                import_source()
            with contextlib.closing(sqlite3.connect(nas/'library.sqlite')) as db:
                baseline = db.execute("SELECT fields FROM zotero_source_dates WHERE id='PATENTAB'").fetchone()
                self.assertEqual(json.loads(baseline[0]), {'filingDate':filing, 'issueDate':issued})
            out = self.root/f'export-{i}'
            export_library(nas,out)
            with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
                dates = dict(db.execute("""SELECT fieldName,value FROM itemData JOIN itemDataValues USING(valueID)
                    JOIN fieldsCombined USING(fieldID) WHERE fieldName IN ('issueDate','filingDate')"""))
            self.assertEqual(dates, {'filingDate':'2024-03-15 '+text,'issueDate':issued})

    def test_edited_date_on_a_legacy_import_is_exported_as_entered(self):
        text = '2024-03-15 (online first)'
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            db.execute("INSERT INTO items VALUES(?,?,'2024-06-01T00:00:00Z',2)",
                       ('PATENTAB',json.dumps({'itemType':'patent','filingDate':text})))
            db.execute("INSERT INTO zotero_imported VALUES('item','PATENTAB')")
        out = self.root/'legacy-date'
        export_library(self.nas,out)
        with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
            self.assertEqual(db.execute("""SELECT value FROM itemDataValues JOIN itemData USING(valueID)
                JOIN fieldsCombined USING(fieldID) WHERE fieldName='filingDate'""").fetchone()[0], '2024-03-15 '+text)

    def test_nested_snapshot_decodes_html_references_across_read_boundaries(self):
        archive = self.nas/'files/snapshot'
        primary = 'site/index.html'
        with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
            record_zip_format(db,'ARCHABCD',primary,'text/html')
        for label, reference, keep in [('leave-and-return','..&sol;site/assets/fig.png',True),
                                       ('within-directory','assets&sol;fig.png',False)]:
            with self.subTest(label=label):
                start = '<img src="'+reference
                html = ' '*(65534-start.index('&'))+start+'">'
                with zipfile.ZipFile(archive,'w') as z:
                    z.writestr(primary,html)
                    z.writestr('site/assets/fig.png',b'figure')
                out = self.root/label
                warnings = export_library(self.nas,out)[3]
                storage = out/'storage/ARCHABCD'
                if keep:
                    self.assertEqual([p.name for p in storage.iterdir()], ['index.html.zip'])
                    self.assertEqual((storage/'index.html.zip').read_bytes(),archive.read_bytes())
                    self.assertIn('original directory',warnings[0])
                else:
                    self.assertFalse(warnings)
                    self.assertEqual((storage/'index.html').read_text(),html)
                    self.assertEqual((storage/'assets/fig.png').read_bytes(),b'figure')

    def test_numeric_publication_dates(self):
        for value, prefix in [('03/15/2024','2024-03-15'),('15.03.2024','2024-03-15'),
                              ('2024/3/15','2024-03-15'),('3/2024','2024-03-00'),
                              ('2024-03-15 (online first)','2024-03-15')]:
            self.assertEqual(multipart_date(value), prefix+' '+value)
        stored = '2024-03-15 March 15, 2024'
        self.assertEqual(multipart_date(stored, original=stored), stored)
        self.assertEqual(multipart_date(stored), '2024-03-15 ' + stored)

    def test_directory_created_during_export_is_preserved(self):
        out = self.root / 'Desktop'
        def concurrent_directory(source, destination):
            destination.mkdir()
            identity = destination.stat()
            try:
                rename_new(source, destination)
            finally:
                self.assertTrue(os.path.samestat(identity, destination.stat()))

        with patch('export_zotero.rename_new', side_effect=concurrent_directory):
            with self.assertRaises(FileExistsError):
                export_library(self.nas, out)
        self.assertEqual(list(out.iterdir()), [])

    def test_overlapping_exports_use_independent_snapshots(self):
        from export_zotero import Output
        add = Output.add
        pdf = self.nas / 'files/2024/forest.pdf'
        original = pdf.read_bytes()
        second = self.root / 'second'

        def overlap(output, relative, source):
            if relative.endswith('/forest.pdf'):
                with patch.object(Output, 'add', add):
                    export_library(self.nas, second)
                pdf.write_bytes(b'edited after both snapshots')
            add(output, relative, source)

        first = self.root / 'first.zip'
        with patch.object(Output, 'add', overlap), self.assertRaisesRegex(ValueError, 'FILEABCD: attachment changed'):
            export_library(self.nas, first, zipped=True)
        self.assertFalse(first.exists())
        self.assertEqual((second / 'storage/FILEABCD/forest.pdf').read_bytes(), original)

    def test_companion_added_during_stream_is_included_on_retry(self):
        from export_zotero import Output
        paths = self.stage_working_pdf({'support.txt': b'companion'})
        new = (self.nas / paths['support.txt']).with_name('added.txt')
        out = self.root / 'Desktop.zip'
        original = Output.add
        def add_companion(output, relative, source):
            original(output, relative, source)
            if not new.exists():
                new.write_bytes(b'new working file')
        with patch.object(Output, 'add', add_companion), self.assertRaisesRegex(ValueError, 'membership changed'):
            export_library(self.nas, out, zipped=True)
        self.assertFalse(out.exists())
        export_library(self.nas, out, zipped=True)
        with zipfile.ZipFile(out) as archive:
            self.assertEqual(archive.read('Zotero/storage/FILEABCD/added.txt'), b'new working file')

    def test_metadata_change_before_publication_prevents_export(self):
        from export_zotero import Output
        add = Output.add
        def edit_item(output, relative, source):
            add(output, relative, source)
            if relative.endswith('/forest.pdf'):
                with contextlib.closing(sqlite3.connect(self.nas/'library.sqlite')) as db, db:
                    db.execute("UPDATE items SET data=json_set(data,'$.title','Concurrent edit') WHERE id='PAPERABC'")
        out = self.root/'retry.zip'
        with patch.object(Output, 'add', edit_item), self.assertRaisesRegex(ValueError, 'Library records'):
            export_library(self.nas, out, zipped=True)
        self.assertFalse(out.exists())

    def test_in_place_edit_during_export_aborts_before_publication(self):
        import shutil
        original_copy = shutil.copyfileobj
        pdf = self.nas / 'files/2024/forest.pdf'

        def edit_while_copying(reader, writer, **kwargs):
            if os.path.samestat(os.fstat(reader.fileno()), pdf.stat()):
                before = pdf.stat()
                pdf.write_bytes(b'X' * before.st_size)
                os.utime(pdf, ns=(before.st_atime_ns, before.st_mtime_ns))
            original_copy(reader, writer, **kwargs)

        for zipped in (False, True):
            out = self.root / ('export.zip' if zipped else 'Desktop')
            with self.subTest(zipped=zipped), patch('export_zotero.shutil.copyfileobj', edit_while_copying):
                with self.assertRaisesRegex(ValueError, 'FILEABCD: attachment changed'):
                    export_library(self.nas, out, zipped=zipped)
                self.assertFalse(out.exists())
                self.assertFalse(list(self.nas.glob('.desktop-pins-*')))

    def test_zip_is_private_and_no_clobber_on_a_no_link_destination(self):
        out = self.root/'complete.zip'
        old = os.umask(0o022)
        try:
            export_library(self.nas,out,zipped=True)
        finally:
            os.umask(old)
        self.assertEqual(out.stat().st_mode & 0o777,0o600)
        other = self.root/'transfer.zip'
        def interrupted(source, destination):
            self.assertTrue(source.is_file())
            self.assertFalse(destination.exists())
            raise KeyboardInterrupt
        with patch('export_zotero.os.link',side_effect=OSError(errno.ENOTSUP,'No hard links')), \
                patch('export_zotero.rename_new',side_effect=interrupted):
            with self.assertRaises(KeyboardInterrupt):
                publish_zip(out,other)
        self.assertFalse(other.exists())

        with patch('export_zotero.os.link',side_effect=OSError(errno.ENOTSUP,'No hard links')):
            publish_zip(out,other)
            self.assertEqual(other.stat().st_mode & 0o777,0o600)
            with zipfile.ZipFile(other) as z:
                self.assertIsNone(z.testzip())
            with self.assertRaises(FileExistsError):
                publish_zip(self.nas/'files/image',other)
