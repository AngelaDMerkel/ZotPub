"""Regression tests for verified browser folder imports."""

import contextlib
import json
import shutil
import sqlite3
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import directory_import as engine
from desktop_test_fixture import DesktopLibraryFixture


class DirectoryImport(DesktopLibraryFixture):
    def setUp(self):
        super().setUp()
        self.dst.executescript(engine.WRITER_SCHEMA)
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute('DELETE FROM items WHERE libraryID=2')
            db.execute('DELETE FROM libraries WHERE libraryID=2')
            for i, typeid, key in [
                (10, 3, 'SOLE0001'),
                (11, 2, 'IMG00001'),
                (13, 1, 'TRASH002'),
            ]:
                db.execute(
                    "INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(?,?,1,?,'2025-01-01','2025-01-02')",
                    (i, typeid, key),
                )
            db.execute(
                "INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(10,NULL,'<p>Independent</p>','Independent')"
            )
            db.execute(
                "INSERT INTO itemAttachments(itemID,parentItemID,path,linkMode,contentType) VALUES(11,5,'storage:tree.png',4,'image/png')"
            )
            db.execute(
                'UPDATE itemNotes SET note=? WHERE itemID=5',
                ('<p>Child</p><img data-attachment-key="IMG00001">',),
            )
            db.execute('INSERT INTO deletedItems(itemID) VALUES(13)')
        image = self.source / 'storage' / 'IMG00001' / 'tree.png'
        image.parent.mkdir()
        image.write_bytes(b'picture bytes')
        self.manifest = {
            'files': [
                {'path': p.relative_to(self.source).as_posix(), 'size': p.stat().st_size}
                for p in self.source.rglob('*')
                if p.is_file()
            ],
            'resolutions': {},
        }

    def test_worker_rejects_replacement_of_the_service_files_directory(self):
        files = self.data / 'files'
        files.mkdir(exist_ok=True)
        self.manifest['libraryMount'] = [
            f'{p.stat().st_dev}:{p.stat().st_ino}' for p in (self.data, files, self.data / 'library.sqlite')]
        files.rename(self.data / 'offline')
        files.mkdir()
        with self.assertRaisesRegex(engine.import_scratch.MountChanged, 'storage changed'):
            self.run_job('import')
        self.assertEqual(list(files.iterdir()), [])
        self.assertEqual(self.dst.execute('SELECT count(*) FROM items').fetchone()[0], 0)

    def test_epub_with_nested_data_is_one_editable_attachment_on_replay(self):
        folder = self.source / 'storage' / 'BOOKFILE'
        (folder / 'dataset').mkdir(parents=True)
        (folder / 'paper.epub').write_bytes(b'original EPUB')
        (folder / 'dataset/results.csv').write_bytes(b'1,2')
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(61,2,1,'BOOKFILE','2025-01-01','2025-01-02')")
            db.execute("INSERT INTO itemAttachments(itemID,parentItemID,path,linkMode,contentType) VALUES(61,1,'storage:paper.epub',0,'application/epub+zip')")
        self.manifest.update(allowMissing=True, renameSourceFiles=False, files=[
            {'path': p.relative_to(self.source).as_posix(), 'size': p.stat().st_size}
            for p in self.source.rglob('*') if p.is_file()])
        self.run_job('import')
        current = self.dst.execute("SELECT mime,path FROM attachments WHERE id='BOOKFILE'").fetchone()
        self.assertEqual(current[0], 'application/epub+zip')
        self.assertEqual((self.data / current[1]).read_bytes(), b'original EPUB')
        members = self.working_members(self.dst, 'BOOKFILE')
        self.assertEqual(set(members), {'dataset/results.csv'})
        (self.data / members['dataset/results.csv']).write_bytes(b'changed locally')
        self.run_job('import')
        self.assertEqual(self.working_members(self.dst, 'BOOKFILE'), members)
        out = self.data / 'transport.zip'
        engine.pdf_bundle.pack(self.dst, self.data, 'BOOKFILE', out)
        with zipfile.ZipFile(out) as archive:
            self.assertEqual(archive.read('dataset/results.csv'), b'changed locally')
            self.assertEqual(archive.read('paper.epub'), b'original EPUB')

    def seed_legacy_library(self):
        # Historic import state: child metadata on the paper, managed snapshot with no item row.
        data = {'itemType': 'journalArticle', 'title': 'Research paper',
                'notes': [{'key': 'CHILD001', 'note': '<p>Child</p><img data-attachment-key="IMG00001">'}],
                'annotations': [{'key': 'ANNOT001', 'parentItem': 'ATTACH01', 'annotationText': 'Selected phrase'}]}
        with self.dst:
            engine.ensure_tracking(self.dst)
            self.dst.execute('INSERT INTO items(id,data,updated) VALUES(?,?,?)', ('PAPER001', json.dumps(data), '2024-07-02'))
            self.dst.executemany('INSERT INTO zotero_imported VALUES(?,?)',
                                 [('item', 'PAPER001'), ('attachment', 'ATTACH01'), ('attachment', 'ATTACH03')])
            engine.duplicates.remember(self.dst, 'PAPER001', 'notes-keys', ['', 'CHILD001'])
            self.dst.execute("INSERT INTO attachments VALUES('ATTACH01','PAPER001','paper.pdf','application/pdf','files/paper.pdf')")
            self.dst.execute("INSERT INTO attachments VALUES('ATTACH03','PAPER001','index.html.zip','application/zip','files/old.zip')")
            engine.shared.record_zip_format(self.dst, 'ATTACH03', 'index.html', 'text/html')
        (self.data / 'files').mkdir(exist_ok=True)
        shutil.copyfile(self.source / 'storage/ATTACH01/paper.pdf', self.data / 'files/paper.pdf')
        shutil.copyfile(self.webdav_dir / 'ATTACH03.zip', self.data / 'files/old.zip')

    def resolve(self):
        folder = self.source / 'resolutions'
        folder.mkdir(exist_ok=True)
        for key in ('ATTACH02', 'ATTACH03', 'LINKED01'):
            kind = 'linked' if key == 'LINKED01' else 'webdav'
            p = folder / (key + ('.file' if kind == 'linked' else '.zip'))
            if kind == 'webdav':
                shutil.copyfile(self.webdav_dir / (key + '.zip'), p)
            else:
                p.write_bytes(b'linked file')
            self.manifest['resolutions'][key] = {
                'kind': kind,
                'path': 'resolutions/' + p.name,
                'size': p.stat().st_size,
            }

    def run_job(self, mode):
        return engine.execute(mode, self.source, self.data, self.manifest)

    def set_source_doi(self, value='https://doi.org/10.1234/Canopy'):
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute("INSERT INTO fields(fieldID,fieldName) VALUES(8,'DOI')")
            db.execute('INSERT INTO itemDataValues(valueID,value) VALUES(20,?)', (value,))
            db.execute('INSERT INTO itemData(itemID,fieldID,valueID) VALUES(1,8,20)')
        for entry in self.manifest['files']:
            if entry['path'] == 'zotero.sqlite':
                entry['size'] = self.input.stat().st_size

    def local_reference(self, key, **fields):
        data = {'itemType':'journalArticle', 'title':'Local title', **fields}
        with self.dst:
            self.dst.execute('INSERT INTO items(id,data,updated) VALUES(?,?,?)', (key,json.dumps(data),'2025'))

    def review_duplicates(self):
        result = self.run_job('scan')['duplicates']
        self.manifest['duplicateReview'] = {d['key']: {'target':d['target'], 'fields': list(d['fields'])} for d in result}
        return result

    def consolidate_imported_file(self):
        self.manifest['allowMissing'] = True
        self.run_job('import')
        with self.dst:
            self.dst.execute("UPDATE attachments SET id='KEEPFILE' WHERE id='ATTACH01'")
            self.dst.execute("UPDATE items SET id='KEEPFILE',data=json_set(data,'$.relations',json(?)) WHERE id='ATTACH01'",
                             (json.dumps({'dc:replaces':'http://zotero.org/users/1/items/ATTACH01'}),))
            self.dst.execute("DELETE FROM items WHERE id='ANNOT001'")
            # Older import workers marked this incoming annotation as deleted.

    def test_new_annotation_routes_to_manually_consolidated_file(self):
        self.consolidate_imported_file()
        self.run_job('import')
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.parentItem') FROM items WHERE id='ANNOT001'").fetchone()[0],'KEEPFILE')
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='ATTACH01'").fetchone())

    def test_retired_file_key_reused_by_a_book_is_preserved(self):
        self.consolidate_imported_file()
        self.local_reference('ATTACH01', itemType='book', title='Independent')
        with self.assertRaisesRegex(engine.Problem, 'ATTACH01'):
            self.run_job('import')
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.title') FROM items WHERE id='ATTACH01'").fetchone()[0], 'Independent')

    def test_consolidating_placeholder_redirects_both_related_links(self):
        uri = 'http://zotero.org/users/1/items/'
        self.local_reference('PAPER001')
        self.local_reference('ATTACH01', itemType='attachment', parentItem='PAPER001', relations={'dc:relation': [uri + 'OTHER001', uri + 'KEEPFILE']})
        self.local_reference('OTHER001', relations={'dc:relation': uri + 'ATTACH01'})
        path = self.data / 'files' / 'kept.pdf'
        path.parent.mkdir(exist_ok=True)
        shutil.copyfile(self.source / 'storage' / 'ATTACH01' / 'paper.pdf', path)
        with self.dst:
            self.dst.execute("INSERT INTO attachments VALUES('KEEPFILE','PAPER001','kept.pdf','application/pdf','files/kept.pdf')")
        self.manifest['allowMissing'] = True
        self.run_job('import')
        for query, other in [("SELECT data FROM items WHERE id='OTHER001'", 'KEEPFILE'),
                             ("SELECT data FROM web_file_data WHERE key='KEEPFILE'", 'OTHER001')]:
            self.assertEqual(json.loads(self.dst.execute(query).fetchone()[0])['relations']['dc:relation'], uri + other)
        row, = self.dst.execute("SELECT data FROM web_file_data WHERE key='KEEPFILE'").fetchone()
        self.assertEqual(json.loads(row)['title'], 'Local title')

    def test_attachment_baseline_preserves_removals_on_enable_and_upgrade(self):
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(2,NULL,'Original','')")
            src.execute('INSERT INTO itemTags(itemID,tagID,type) VALUES(2,1,0)')
        self.manifest.update(allowMissing=True, deduplicateImports=False)
        self.run_job('import')
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_remove(data,'$.note','$.tags') WHERE id='ATTACH01'")
        self.manifest['deduplicateImports'] = True
        for legacy in [False, True]:
            if legacy:
                with self.dst:
                    self.dst.execute("DELETE FROM zotero_import_values WHERE source='ATTACH01'")
            self.run_job('import')
            data = json.loads(self.dst.execute("SELECT data FROM items WHERE id='ATTACH01'").fetchone()[0])
            self.assertFalse(data.get('note') or data.get('tags'))

    def test_replay_remembers_an_already_matching_license(self):
        self.manifest['allowMissing'] = True
        self.run_job('import')
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.rights','License') WHERE id='ATTACH01'")
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO fields(fieldID,fieldName) VALUES(11,'rights')")
            src.execute("INSERT INTO itemDataValues(valueID,value) VALUES(21,'License')")
            src.execute("INSERT INTO itemData(itemID,fieldID,valueID) VALUES(2,11,21)")
        self.run_job('import')
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_remove(data,'$.rights') WHERE id='ATTACH01'")
        self.run_job('import')
        self.assertIsNone(self.dst.execute("SELECT json_extract(data,'$.rights') FROM items WHERE id='ATTACH01'").fetchone()[0])

    def standalone_pdf(self):
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('UPDATE itemAttachments SET parentItemID=NULL WHERE itemID=2')
            src.execute('INSERT INTO collectionItems(collectionID,itemID) VALUES(2,2)')
        self.manifest['allowMissing'] = True
        self.local_reference('ATTACH01', itemType='attachment', title='My NAS title', filename='paper.pdf',
                             linkMode='imported_file', contentType='application/pdf', dateAdded='2024-07-01T12:00:00Z')

    def test_existing_standalone_placeholder_receives_its_file_and_highlight(self):
        self.standalone_pdf()
        self.review_duplicates()
        for _ in range(2):
            report = self.run_job('import')
            self.assertEqual(next(r for r in report['records'] if r['kind']=='files' and r['key']=='ATTACH01')['status'], 'verified')
            owner, relative = self.dst.execute("SELECT item_id,path FROM attachments WHERE id='ATTACH01'").fetchone()
            self.assertEqual(owner, 'ATTACH01')
            self.assertEqual((self.data/relative).read_bytes(), b'%PDF-local')
            self.assertEqual(self.dst.execute("SELECT data->>'$.title' FROM items WHERE id='ATTACH01'").fetchone()[0], 'My NAS title')
            self.assertEqual(self.dst.execute("SELECT data->>'$.parentItem' FROM items WHERE id='ANNOT001'").fetchone()[0], 'ATTACH01')
            self.assertTrue(self.dst.execute("SELECT 1 FROM memberships WHERE item_id='ATTACH01' AND collection_id='COLLECT2'").fetchone())
            self.assertEqual(self.dst.execute("SELECT count(*) FROM attachments WHERE id='ATTACH01'").fetchone()[0], 1)

    def test_existing_verified_standalone_file_keeps_its_path_and_title(self):
        self.standalone_pdf()
        location = self.data/'files'/'nas.pdf'
        location.parent.mkdir(exist_ok=True)
        location.write_bytes(b'%PDF-local')
        with self.dst:
            self.dst.execute("INSERT INTO attachments VALUES('ATTACH01','ATTACH01','nas.pdf','application/pdf','files/nas.pdf')")
            self.dst.execute("UPDATE items SET data=json_set(data,'$.filename','nas.pdf') WHERE id='ATTACH01'")
        self.manifest['renameSourceFiles'] = False
        report = self.run_job('import')
        self.assertEqual(next(r['status'] for r in report['records'] if r['kind']=='files' and r['key']=='ATTACH01'), 'verified')
        self.assertEqual(self.dst.execute("SELECT item_id,path FROM attachments WHERE id='ATTACH01'").fetchone(), ('ATTACH01','files/nas.pdf'))
        self.assertEqual(location.read_bytes(), b'%PDF-local')

    def test_unverified_standalone_placeholder_cannot_claim_the_desktop_file(self):
        self.standalone_pdf()
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.dateAdded','2020-01-01T00:00:00Z') WHERE id='ATTACH01'")
        with self.assertRaisesRegex(engine.Problem, 'A NAS item already uses source key ATTACH01'):
            self.run_job('import')
        self.assertIsNone(self.dst.execute("SELECT 1 FROM attachments WHERE id='ATTACH01'").fetchone())
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='ANNOT001'").fetchone())

    def test_standalone_placeholder_rejects_another_binding_or_declared_checksum(self):
        self.standalone_pdf()
        with self.dst:
            self.dst.execute("CREATE TABLE zotero_desktop_keys(kind TEXT,source TEXT,desktop TEXT)")
            self.dst.execute("INSERT INTO zotero_desktop_keys VALUES('items','OTHER001','ATTACH01')")
        with self.assertRaisesRegex(engine.Problem, 'A NAS item already uses source key ATTACH01'):
            self.run_job('import')
        with self.dst:
            self.dst.execute("DELETE FROM zotero_desktop_keys")
            self.dst.execute("UPDATE items SET data=json_set(data,'$.md5',?) WHERE id='ATTACH01'", ('0'*32,))
        with self.assertRaisesRegex(engine.Problem, 'A NAS item already uses source key ATTACH01'):
            self.run_job('import')
        self.assertIsNone(self.dst.execute("SELECT 1 FROM attachments WHERE id='ATTACH01'").fetchone())

    def test_standalone_placeholder_cannot_adopt_a_foreign_account_key(self):
        self.standalone_pdf()
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('CREATE TABLE IF NOT EXISTS settings(setting TEXT,key TEXT,value)')
            src.execute("INSERT OR REPLACE INTO settings VALUES('account','userID','42')")
        next(f for f in self.manifest['files'] if f['path']=='zotero.sqlite')['size'] = self.input.stat().st_size
        with self.dst:
            self.dst.execute('CREATE TABLE zotero_sync_state(id INTEGER PRIMARY KEY, account INTEGER, approved INTEGER)')
            self.dst.execute('INSERT INTO zotero_sync_state VALUES(1,99,1)')
        with self.assertRaisesRegex(engine.Problem, 'A NAS item already uses source key ATTACH01'):
            self.run_job('import')
        self.assertIsNone(self.dst.execute("SELECT 1 FROM attachments WHERE id='ATTACH01'").fetchone())

    def test_untracked_desktop_trash_preserves_the_active_nas_reference(self):
        self.manifest['allowMissing'] = True
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('INSERT INTO deletedItems(itemID) VALUES(1)')
        self.local_reference('PAPER001', dateAdded='2024-07-01T12:00:00.000Z')
        report = self.run_job('import')
        self.assertEqual(report['skipped']['annotations'], 1)
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='ANNOT001'").fetchone())
        self.assertIsNone(self.dst.execute("SELECT data->>'$.deleted' FROM items WHERE id='PAPER001'").fetchone()[0])
        self.assertTrue(any(r.get('reason') == 'Desktop item is in Trash; kept the existing live NAS item' for r in report['records']))

    def test_same_key_attachment_accepts_new_metadata_once(self):
        self.manifest['allowMissing'] = True
        self.run_job('import')
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(2,NULL,'New PDF note','')")
            src.execute('INSERT INTO itemTags(itemID,tagID,type) VALUES(2,1,0)')
        self.run_job('import')
        def attachment():
            return json.loads(self.dst.execute("SELECT data FROM items WHERE id='ATTACH01'").fetchone()[0])
        modified = attachment()['dateModified']
        self.assertGreater(modified, '2024-07-02T14:00:00Z')
        self.assertEqual(self.dst.execute("SELECT updated FROM items WHERE id='ATTACH01'").fetchone(), (modified,))
        self.run_job('import')
        self.assertEqual(attachment()['dateModified'], modified)
        self.assertEqual(attachment()['note'], 'New PDF note')
        self.assertEqual(attachment()['tags'][0]['tag'], 'Research')
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_remove(data,'$.note','$.tags') WHERE id='ATTACH01'")
        self.run_job('import')
        self.assertNotIn('note', attachment())
        self.assertNotIn('tags', attachment())
        self.assertNotIn('dc:replaces', attachment().get('relations', {}))

    def test_same_key_different_pdf_holds_annotations(self):
        self.local_reference('PAPER001')
        path = self.data / 'files' / 'nas.pdf'
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(b'different PDF')
        with self.dst:
            self.dst.execute("INSERT INTO attachments VALUES('ATTACH01','PAPER001','nas.pdf','application/pdf','files/nas.pdf')")
        self.manifest['allowMissing'] = True
        self.assertEqual(self.run_job('import')['skipped']['annotations'], 1)
        self.assertFalse(self.dst.execute("SELECT 1 FROM items WHERE id='ANNOT001'").fetchone())

    def test_import_respects_note_receipt_after_a_merge_rewrites_its_links(self):
        self.consolidate_imported_file()
        note = 'zotero://open-pdf/library/items/ATTACH01'
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(2,NULL,?,'')", (note,))
        with self.dst:
            engine.duplicates.remember(self.dst, 'ATTACH01', 'attachment-note', [engine.duplicates.scalar_receipt('note', note)])
            self.dst.execute("UPDATE items SET data=json_set(data,'$.note','Local edit') WHERE id='KEEPFILE'")
        self.run_job('import')
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.note') FROM items WHERE id='KEEPFILE'").fetchone()[0], 'Local edit')

    def test_repacked_merged_snapshot_verifies_by_member_contents(self):
        self.resolve()
        self.manifest['resolutions'].pop('LINKED01')
        self.manifest['allowMissing'] = True
        self.run_job('import')
        # Historical merged snapshots could retain their ZIP after losing its
        # format marker. Re-create that format from the original WebDAV package.
        with self.dst:
            self.dst.execute("DELETE FROM zotero_pdf_working WHERE id='ATTACH03'")
            self.dst.execute("UPDATE attachments SET id='KEEPHTML',path='files/legacy.zip',mime='application/zip',name='index.html.zip' WHERE id='ATTACH03'")
            self.dst.execute("UPDATE items SET id='KEEPHTML',data=json_set(data,'$.relations',json(?)) WHERE id='ATTACH03'",
                             (json.dumps({'dc:replaces': 'http://zotero.org/users/1/items/ATTACH03'}),))
        with zipfile.ZipFile(self.webdav_dir / 'ATTACH03.zip') as src, zipfile.ZipFile(self.data / 'files/legacy.zip', 'w') as dst:
            for name in reversed(src.namelist()):
                dst.writestr(name, src.read(name))
        self.assertEqual(self.run_job('import')['verified']['files'], 4)

    def test_missing_survivor_holds_only_its_file_family(self):
        self.consolidate_imported_file()
        path, = self.dst.execute("SELECT path FROM attachments WHERE id='KEEPFILE'").fetchone()
        (self.data / path).unlink()
        report = self.run_job('import')
        self.assertTrue(report['verified']['notes'])
        self.assertEqual(report['skipped']['annotations'], 1)
        self.assertFalse(self.dst.execute("SELECT 1 FROM items WHERE id='ANNOT001'").fetchone())

    def test_new_reference_points_highlights_at_verified_file(self):
        self.consolidate_imported_file()
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(80,1,1,'NEWPAPER','2025-01-01','2025-01-01')")
            src.execute('UPDATE itemAttachments SET parentItemID=80 WHERE itemID=2')
        self.run_job('import')
        data = json.loads(self.dst.execute("SELECT data FROM items WHERE id='NEWPAPER'").fetchone()[0])
        self.assertNotIn('annotations', data)
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.parentItem') FROM items WHERE id='ANNOT001'").fetchone(), ('KEEPFILE',))

    def test_import_ignores_metadata_from_trashed_source_parent(self):
        self.consolidate_imported_file()
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('INSERT INTO deletedItems(itemID) VALUES(1)')
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(2,NULL,'Discarded','')")
        self.run_job('import')
        data = json.loads(self.dst.execute("SELECT data FROM items WHERE id='KEEPFILE'").fetchone()[0])
        self.assertFalse(data.get('note'))

    def test_highlight_waits_for_the_correct_placeholder_owner(self):
        self.manifest['allowMissing'] = True
        self.local_reference('PAPER001')
        self.local_reference('OTHER001')
        self.local_reference('ATTACH01', itemType='attachment', parentItem='OTHER001')
        with self.assertRaisesRegex(engine.Problem, 'A NAS item already uses source key ATTACH01'):
            self.run_job('import')
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='ANNOT001'").fetchone())
        self.assertIsNone(self.dst.execute("SELECT 1 FROM attachments WHERE id='ATTACH01'").fetchone())
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.parentItem','PAPER001') WHERE id='ATTACH01'")
        self.run_job('import')
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.parentItem') FROM items WHERE id='ANNOT001'").fetchone(), ('ATTACH01',))

    def test_highlights_cannot_attach_to_a_book_with_a_retired_pdf_key(self):
        self.consolidate_imported_file()
        self.local_reference('ATTACH01', itemType='book')
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("UPDATE items SET key='FRESHANN' WHERE itemID=9")
        with self.assertRaisesRegex(engine.Problem, 'A NAS item already uses source key ATTACH01'):
            self.run_job('import')
        self.assertFalse(self.dst.execute("SELECT 1 FROM items WHERE id='FRESHANN'").fetchone())
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.itemType') FROM items WHERE id='ATTACH01'").fetchone(), ('book',))

    def test_changed_retired_file_holds_annotations(self):
        self.consolidate_imported_file()
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(80,3,1,'NEWNOTE1','2025-01-01','2025-01-01')")
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(80,1,'zotero://open-pdf/library/items/ATTACH01','New')")
        pdf = self.source / 'storage' / 'ATTACH01' / 'paper.pdf'
        relative = pdf.relative_to(self.source).as_posix()
        entry = next(f for f in self.manifest['files'] if f['path'] == relative)
        self.manifest['files'].remove(entry)
        pdf.unlink()
        partial = self.run_job('import')
        self.assertEqual(partial['skipped']['annotations'], 1)
        self.assertEqual(partial['verified']['files'] + partial['preserved']['files'] + partial['skipped']['files'] + len(partial['missing']),
                         partial['counts']['documents'] + partial['counts']['embeddedImages'])
        self.manifest['files'].append(entry)
        pdf.write_bytes(b'%PDF-other')
        report = self.run_job('import')
        self.assertEqual(report['skipped']['annotations'], 1)
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='ANNOT001'").fetchone())
        pdf.write_bytes(b'%PDF-local')
        self.run_job('import')
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.note') FROM items WHERE id='NEWNOTE1'").fetchone()[0], 'zotero://open-pdf/library/items/KEEPFILE')
        self.run_job('import')
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.parentItem') FROM items WHERE id='ANNOT001'").fetchone()[0], 'KEEPFILE')

    def test_nested_existing_children_are_adopted_only_under_their_matching_parent(self):
        self.manifest['allowMissing'] = True
        self.run_job('import')
        with self.dst:
            self.dst.execute("DELETE FROM zotero_imported WHERE kind='item' AND id IN ('PAPER001','CHILD001','IMG00001','ATTACH01','ANNOT001')")
            self.dst.execute("UPDATE items SET data=json_set(data,'$.parentItem','OTHER') WHERE id='IMG00001'")
        with self.assertRaisesRegex(engine.Problem, 'IMG00001'):
            self.run_job('import')
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.parentItem','CHILD001') WHERE id='IMG00001'")
        self.run_job('import')
        for key in ['CHILD001', 'IMG00001', 'ATTACH01', 'ANNOT001']:
            self.assertTrue(self.dst.execute("SELECT 1 FROM zotero_imported WHERE kind='item' AND id=?", (key,)).fetchone())

    def test_identical_pdf_note_text_can_contribute_distinct_citations(self):
        self.consolidate_imported_file()
        uri = 'http://zotero.org/users/1/items/PAPER001'
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.note',?) WHERE id='KEEPFILE'", (uri,))
            for _ in range(2):
                engine.duplicates.remember_file(self.dst, 'ATTACH01', 'KEEPFILE', {'note':uri}, owners={'42'})
            engine.duplicates.route_stored_file_links(self.dst, {'PAPER001':'NEWPAPER'})
        note, = self.dst.execute("SELECT json_extract(data,'$.note') FROM items WHERE id='KEEPFILE'").fetchone()
        self.assertEqual(note, uri.replace('PAPER001','NEWPAPER') + '\n' + uri)

    def test_consolidated_attachment_contributions_respect_subsequent_edits(self):
        self.consolidate_imported_file()
        incoming = {'note': 'Copy note', 'tags': [{'tag': 'Source'}], 'rights': 'License'}
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.note',?) WHERE id='KEEPFILE'", ('Main note\nCopy note',))
            engine.duplicates.remember_file(self.dst, 'ATTACH01', 'KEEPFILE', incoming)
            self.dst.execute("UPDATE items SET data=json_remove(data,'$.tags','$.rights') WHERE id='KEEPFILE'")
            engine.duplicates.remember_file(self.dst, 'ATTACH01', 'KEEPFILE', incoming)
        data = json.loads(self.dst.execute("SELECT data FROM items WHERE id='KEEPFILE'").fetchone()[0])
        self.assertEqual(data['note'], 'Main note\nCopy note')
        self.assertNotIn('tags', data)
        self.assertNotIn('rights', data)

    def replay_updated_catalog(self):
        for entry in self.manifest['files']:
            if entry['path'] == 'zotero.sqlite':
                entry['size'] = self.input.stat().st_size
        return self.run_job('import')

    def import_and_merge_links(self):
        self.manifest['allowMissing'] = True
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.executescript("""
                INSERT INTO fields(fieldID,fieldName) VALUES(17,'url');
                INSERT INTO itemDataValues(valueID,value) VALUES(80,'https://example.org/entry');
                INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified)
                    VALUES(51,2,1,'LINK0001','2024-01-01 00:00:00','2024-01-01 00:00:00'),
                          (52,2,1,'LINK0002','2024-01-01 00:00:00','2024-01-01 00:00:00');
                INSERT INTO itemAttachments(itemID,parentItemID,linkMode,contentType) VALUES(51,1,3,'text/html'),(52,1,3,'text/html');
                INSERT INTO itemData(itemID,fieldID,valueID) VALUES(51,17,80),(52,17,80);
            """)
        self.replay_updated_catalog()
        with self.dst:
            self.dst.execute("DELETE FROM items WHERE id='LINK0002'")
            self.dst.execute("UPDATE items SET data=json_set(data,'$.relations',json(?)) WHERE id='LINK0001'",
                             (json.dumps({'dc:replaces':'http://zotero.org/users/1/items/LINK0002'}),))
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.executescript("""
                INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified)
                    VALUES(53,3,1,'NEWNOTE2','2025-01-01 00:00:00','2025-01-01 00:00:00');
                INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(53,52,'Later child','Later child'),(52,NULL,'Later attachment note','');
            """)

    def test_merged_link_replay_keeps_new_notes_with_the_matching_destination(self):
        self.import_and_merge_links()
        for _ in range(2):
            self.replay_updated_catalog()
            self.assertEqual(self.dst.execute("SELECT data->>'$.parentItem' FROM items WHERE id='NEWNOTE2'").fetchone(), ('LINK0001',))
            self.assertEqual(self.dst.execute("SELECT data->>'$.note' FROM items WHERE id='LINK0001'").fetchone(), ('Later attachment note',))
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.executescript("""
                INSERT INTO itemDataValues(valueID,value) VALUES(81,'https://example.org/other');
                UPDATE itemData SET valueID=81 WHERE itemID=52 AND fieldID=17;
                INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified)
                    VALUES(54,3,1,'NEWNOTE3','2025-01-01 00:00:00','2025-01-01 00:00:00');
                INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(54,52,'Different link','Different link');
            """)
        report = self.replay_updated_catalog()
        self.assertFalse(self.dst.execute("SELECT id FROM items WHERE id='NEWNOTE3'").fetchone())
        self.assertTrue(any(r['key']=='NEWNOTE3' and 'different URL' in r.get('reason','') for r in report['records']))

    def test_replay_routes_link_notes_to_a_verified_pdf_conversion(self):
        self.import_and_merge_links()
        url = 'https://example.org/entry'
        with self.dst:
            self.dst.executescript("""
                INSERT INTO items SELECT 'PDF00001',json_set(data,'$.key','PDF00001','$.linkMode','imported_url',
                    '$.contentType','application/pdf','$.filename','article.pdf'),updated,version FROM items WHERE id='LINK0001';
                UPDATE items SET data=json_set(data,'$.deleted',1) WHERE id='LINK0001';
                INSERT INTO attachments VALUES('PDF00001','PAPER001','article.pdf','application/pdf','files/article.pdf');
                CREATE TABLE linked_pdf_replacements(item TEXT PRIMARY KEY,url TEXT,parent TEXT,stored TEXT);
            """)
        payload = b'%PDF-1.4 local copy'
        (self.data / 'files/article.pdf').write_bytes(payload)
        def assert_held(reason):
            report = self.replay_updated_catalog()
            self.assertTrue(any(r.get('key') == 'NEWNOTE2' and reason in r.get('reason', '') for r in report['records']))
            self.assertIsNone(self.dst.execute("SELECT id FROM items WHERE id='NEWNOTE2'").fetchone())
            self.assertIsNone(self.dst.execute("SELECT data->>'$.note' FROM items WHERE id='PDF00001'").fetchone()[0])
        assert_held('Could not verify')
        with self.dst:
            self.dst.execute("INSERT INTO linked_pdf_replacements VALUES('LINK0001',?,'PAPER001','PDF00001')", (url,))
            self.dst.execute("INSERT INTO web_file_data VALUES('PDF00001',?)", (json.dumps({'url':url + '?other'}),))
        assert_held('different URL')
        with self.dst:
            self.dst.execute("DELETE FROM web_file_data WHERE key='PDF00001'")
        for _ in range(2):
            self.replay_updated_catalog()
            self.assertEqual(self.dst.execute("SELECT data->>'$.parentItem' FROM items WHERE id='NEWNOTE2'").fetchone(), ('PDF00001',))
            self.assertEqual(self.dst.execute("SELECT data->>'$.note' FROM items WHERE id='PDF00001'").fetchone(), ('Later attachment note',))
            path, = self.dst.execute("SELECT path FROM attachments WHERE id='PDF00001'").fetchone()
            self.assertEqual((self.data / path).read_bytes(), payload)

    def test_known_alias_routes_children_after_type_change(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy')
        self.manifest['allowMissing'] = True
        self.run_job('import')
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.itemType','book') WHERE id='DEST0001'")
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(72,3,1,'NEWNOTE2','2025-04-01','2025-04-01')")
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(72,1,'New note','New note')")
        for f in self.manifest['files']:
            if f['path']=='zotero.sqlite': f['size']=self.input.stat().st_size
        match, = self.review_duplicates()
        self.assertEqual((match['target'], match['fields']), ('DEST0001', {}))
        self.run_job('import')
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.parentItem') FROM items WHERE id='NEWNOTE2'").fetchone()[0],'DEST0001')

    def test_pre_receipt_upgrade_preserves_local_removals(self):
        self.manifest['allowMissing'] = True
        self.run_job('import')
        with self.dst:
            self.dst.execute('DROP TABLE zotero_import_values')
            self.dst.execute("UPDATE items SET data=json_remove(data,'$.tags','$.abstractNote') WHERE id='PAPER001'")
            self.dst.execute("DELETE FROM memberships WHERE item_id='PAPER001'")
        for _ in range(2):
            match, = self.review_duplicates()
            self.assertEqual(match['fields'],{})
            self.run_job('import')
            data = json.loads(self.dst.execute("SELECT data FROM items WHERE id='PAPER001'").fetchone()[0])
            self.assertNotIn('abstractNote',data)
            self.assertNotIn('tags',data)
            self.assertFalse(self.dst.execute("SELECT 1 FROM memberships WHERE item_id='PAPER001'").fetchone())

    def test_unreviewed_same_key_arrival_can_be_enriched_on_next_import(self):
        self.manifest['allowMissing'] = True
        self.assertEqual(self.review_duplicates(), [])
        self.local_reference('PAPER001')
        self.run_job('import')
        self.assertFalse(self.dst.execute("SELECT 1 FROM memberships WHERE item_id='PAPER001'").fetchone())
        match, = self.review_duplicates()
        self.assertIn('abstractNote', match['fields'])
        self.assertIn('tags', match['fields'])
        self.run_job('import')
        self.assertTrue(self.dst.execute("SELECT 1 FROM memberships WHERE item_id='PAPER001' AND collection_id='COLLECT2'").fetchone())
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.dateAdded') FROM items WHERE id='PAPER001'").fetchone()[0], '2025')
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.abstractNote') FROM items WHERE id='PAPER001'").fetchone()[0],'Abstract text')

    def test_import_repairs_the_live_connector_note_receipt(self):
        self.local_reference('CAPTURE1', notes=[{'note': 'zotero://open-pdf/library/items/OLDPDF01'}])
        engine.pdf_naming.initialize(self.dst)
        old = 'zotero://open-pdf/library/items/OLDPDF01'
        new = 'zotero://open-pdf/library/items/KEEPFILE'
        with self.dst:
            self.dst.execute('CREATE TABLE connector_items(session_id TEXT,source TEXT,item_id TEXT,added_note TEXT)')
            self.dst.execute('CREATE TABLE connector_sessions(id TEXT,note TEXT)')
            self.dst.execute("INSERT INTO connector_items VALUES('s','1','CAPTURE1',?)", (old,))
            self.dst.execute("INSERT INTO connector_sessions VALUES('s',?)", (old,))
            engine.duplicates.route_stored_file_links(self.dst, {'OLDPDF01': 'KEEPFILE'})
        self.assertEqual(self.dst.execute('SELECT added_note FROM connector_items').fetchone()[0], new)
        self.assertEqual(self.dst.execute('SELECT note FROM connector_sessions').fetchone()[0], new)

    def test_import_repairs_a_keyed_connector_note_without_changing_the_browser_draft(self):
        engine.pdf_naming.initialize(self.dst)
        previous = 'zotero://open-pdf/library/items/OLDPDF01'
        repaired = 'zotero://open-pdf/library/items/KEEPFILE'
        self.local_reference('CAPTURE1')
        self.local_reference('NOTE0001', itemType='note', parentItem='CAPTURE1', note=previous)
        with self.dst:
            self.dst.execute('CREATE TABLE connector_items(session_id TEXT,source TEXT,item_id TEXT,added_note TEXT,added_note_key TEXT)')
            self.dst.execute('CREATE TABLE connector_promoted_notes(session_id TEXT,source TEXT,note_key TEXT)')
            self.dst.execute('CREATE TABLE connector_sessions(id TEXT,note TEXT)')
            self.dst.execute("INSERT INTO connector_items VALUES('s','1','CAPTURE1',?,'NOTE0001')", (previous,))
            self.dst.execute("INSERT INTO connector_promoted_notes VALUES('s','1','NOTE0001')")
            self.dst.execute("INSERT INTO connector_sessions VALUES('s',?)", (previous,))
            engine.duplicates.route_stored_file_links(self.dst, {'OLDPDF01': 'KEEPFILE'})
        self.assertEqual(self.dst.execute('SELECT added_note FROM connector_items').fetchone()[0], repaired)
        self.assertEqual(self.dst.execute('SELECT note FROM connector_sessions').fetchone()[0], previous)

    def test_new_pdf_note_uses_surviving_reference_key(self):
        self.manifest['allowMissing'] = True
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy')
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(2,NULL,'zotero://select/library/items/PAPER001','')")
        for _ in range(2):
            self.review_duplicates()
            self.run_job('import')
            note, = self.dst.execute("SELECT json_extract(data,'$.note') FROM items WHERE id='ATTACH01'").fetchone()
            self.assertEqual(note, 'zotero://select/library/items/DEST0001')

    def test_remapped_note_links_and_encoded_citations(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy')
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute("UPDATE itemNotes SET note=? WHERE itemID=5",
                       ('<a href="zotero://select/library/items/PAPER001">Ref</a> http%3A%2F%2Fzotero.org%2Fusers%2F1%2Fitems%2FPAPER001 https://zotero.org/groups/1/items/PAPER001',))
        self.manifest['allowMissing'] = True
        self.run_job('import')
        text = self.dst.execute("SELECT json_extract(data,'$.note') FROM items WHERE id='CHILD001'").fetchone()[0]
        self.assertIn('/items/DEST0001', text)
        self.assertIn('%2Fitems%2FDEST0001',text)
        self.assertIn('/groups/1/items/PAPER001',text)

    def test_doi_alone_does_not_merge_a_desktop_reference_into_a_protected_sync_edition(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy')
        with self.dst:
            self.dst.execute("INSERT INTO zotero_sync_preserved_items VALUES('DEST0001')")
        self.manifest['allowMissing'] = True
        self.assertEqual(self.review_duplicates(), [])
        self.run_job('import')
        self.assertEqual(self.dst.execute("SELECT item_id FROM attachments WHERE id='ATTACH01'").fetchone(), ('PAPER001',))
        self.assertTrue(self.dst.execute("SELECT 1 FROM items WHERE id='DEST0001'").fetchone())

    def test_explicitly_related_references_keep_both_source_keys_despite_a_shared_doi(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy', relations={'dc:relation':'http://zotero.org/users/1/items/PAPER001'})
        self.manifest['allowMissing'] = True
        self.assertEqual(self.review_duplicates(), [])
        self.run_job('import')
        self.assertTrue(self.dst.execute("SELECT 1 FROM items WHERE id='PAPER001'").fetchone())
        self.assertEqual(self.dst.execute("SELECT item_id FROM attachments WHERE id='ATTACH01'").fetchone(), ('PAPER001',))

    def test_new_file_keeps_its_key_alongside_protected_pending_and_differently_licensed_copies(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy')
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO fields(fieldID,fieldName) VALUES(11,'rights')")
            src.execute("INSERT INTO itemDataValues(valueID,value) VALUES(21,'Desktop license')")
            src.execute('INSERT INTO itemData(itemID,fieldID,valueID) VALUES(2,11,21)')
        files = self.data / 'files'
        files.mkdir(exist_ok=True)
        metadata = [('KEEPCOPY','Desktop license'), ('INUPLOAD','Desktop license'), ('LICENSE1','Other license')]
        with self.dst:
            self.dst.execute('CREATE TABLE web_uploads(item TEXT,phase TEXT,expires INTEGER,previous TEXT,path TEXT,version INTEGER)')
            self.dst.execute("INSERT INTO web_uploads(item,phase,expires) VALUES('INUPLOAD','ready',unixepoch()+600)")
            self.dst.execute("INSERT INTO zotero_sync_preserved_items VALUES('KEEPCOPY')")
            for key, rights in metadata:
                data = dict(itemType='attachment', parentItem='DEST0001', rights=rights)
                self.dst.execute('INSERT INTO items(id,data,updated) VALUES(?,?,?)',(key,json.dumps(data),'2025'))
                self.dst.execute("INSERT INTO attachments VALUES(?,'DEST0001','paper.pdf','application/pdf',?)",(key,'files/'+key))
                (files / key).write_bytes(b'%PDF-local')
        self.manifest['allowMissing'] = True
        self.review_duplicates()
        self.run_job('import')
        for key, rights in metadata + [('ATTACH01','Desktop license')]:
            row = self.dst.execute("SELECT data->>'$.rights',path FROM items JOIN attachments USING(id) WHERE id=?", (key,)).fetchone()
            self.assertIsNotNone(row, key)
            self.assertEqual(row[0], rights)
            self.assertEqual((self.data / row[1]).read_bytes(), b'%PDF-local')
        self.assertEqual(self.dst.execute("SELECT data->>'$.parentItem' FROM items WHERE id='ANNOT001'").fetchone(), ('ATTACH01',))

    def test_related_desktop_attachments_remain_separate_when_their_reference_matches(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy')
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('CREATE TABLE IF NOT EXISTS relationPredicates(predicateID INTEGER PRIMARY KEY,predicate TEXT)')
            src.execute('CREATE TABLE IF NOT EXISTS itemRelations(itemID INT,predicateID INT,object TEXT)')
            src.execute("INSERT OR IGNORE INTO relationPredicates(predicate) VALUES('dc:relation')")
            src.execute("""INSERT INTO itemRelations(itemID,predicateID,object) SELECT 2,predicateID,
                'http://zotero.org/users/1/items/ATTACH02' FROM relationPredicates WHERE predicate='dc:relation'""")
        directory = self.source/'storage'/'ATTACH02'
        directory.mkdir()
        (directory/'remote.pdf').write_bytes(b'%PDF-local')
        self.manifest.update(allowMissing=True, files=[dict(path=p.relative_to(self.source).as_posix(),size=p.stat().st_size)
            for p in self.source.rglob('*') if p.is_file()])
        self.review_duplicates()
        self.run_job('import')
        copies = self.dst.execute("""SELECT id,path FROM attachments WHERE item_id='DEST0001' AND mime='application/pdf'""").fetchall()
        self.assertEqual({key for key,_ in copies}, {'ATTACH01','ATTACH02'})
        for _, path in copies:
            self.assertEqual((self.data / path).read_bytes(), b'%PDF-local')
        data, = self.dst.execute("SELECT data FROM items WHERE id='ATTACH01'").fetchone()
        self.assertEqual(json.loads(data)['relations']['dc:relation'], ['http://zotero.org/users/1/items/ATTACH02'])

    def test_staged_equal_files_keep_conflicting_source_licenses(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy')
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO fields(fieldID,fieldName) VALUES(11,'rights')")
            for id_, key, license_ in [(41,'LICENSEA','A'), (42,'LICENSEB','B')]:
                src.execute("""INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified)
                    VALUES(?,2,1,?,'2025-01-01','2025-01-01')""", (id_, key))
                src.execute("""INSERT INTO itemAttachments(itemID,parentItemID,path,linkMode,contentType)
                    VALUES(?,1,'storage:paper.pdf',0,'application/pdf')""", (id_,))
                src.execute('INSERT INTO itemDataValues(valueID,value) VALUES(?,?)',(id_, license_))
                src.execute('INSERT INTO itemData(itemID,fieldID,valueID) VALUES(?,11,?)',(id_,id_))
                (self.source / 'storage' / key).mkdir()
                (self.source / 'storage' / key / 'paper.pdf').write_bytes(b'%PDF-local')
        self.manifest.update(allowMissing=True, files=[dict(path=p.relative_to(self.source).as_posix(),size=p.stat().st_size)
            for p in self.source.rglob('*') if p.is_file()])
        for _ in range(2):
            self.review_duplicates()
            self.run_job('import')
            copies = self.dst.execute("""SELECT data->>'$.rights',path FROM items JOIN attachments USING(id)
                WHERE attachments.item_id='DEST0001' AND mime='application/pdf'""").fetchall()
            self.assertEqual({license_ for license_,_ in copies}, {'A','B'})
            self.assertEqual(len(copies), 2)
            for _, path in copies:
                self.assertEqual((self.data / path).read_bytes(), b'%PDF-local')

    def test_duplicate_reuses_content_and_routes_annotation(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy')
        stored = self.data/'files'/'kept.pdf'
        stored.parent.mkdir(exist_ok=True)
        stored.write_bytes((self.source/'storage'/'ATTACH01'/'paper.pdf').read_bytes())
        with self.dst:
            self.dst.execute("INSERT INTO attachments VALUES('KEEPFILE','DEST0001','kept.pdf','application/pdf','files/kept.pdf')")
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('INSERT INTO itemTags(itemID,tagID,type) VALUES(2,1,0)')
            src.execute('CREATE TABLE IF NOT EXISTS settings(setting TEXT,key TEXT,value)')
            src.execute("INSERT INTO settings(setting,key,value) VALUES('account','userID','42')")
            src.execute("UPDATE itemNotes SET note='http://zotero.org/users/42/items/ATTACH01 https://zotero.org/users/1/items/ATTACH01' WHERE itemID=5")
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) SELECT 2,NULL,note,'PDF note' FROM itemNotes WHERE itemID=5")
        self.manifest['allowMissing'] = True
        next(f for f in self.manifest['files'] if f['path'] == 'zotero.sqlite')['size'] = self.input.stat().st_size
        self.review_duplicates()
        self.run_job('import')
        def saved():
            return json.loads(self.dst.execute("SELECT data FROM web_file_data WHERE key='KEEPFILE'").fetchone()[0])
        def check_links():
            note, = self.dst.execute("SELECT json_extract(data,'$.note') FROM items WHERE id='CHILD001'").fetchone()
            expected = 'http://zotero.org/users/1/items/KEEPFILE https://zotero.org/users/1/items/ATTACH01'
            self.assertEqual(note, expected)
            self.assertEqual(saved()['note'], expected)
        check_links()
        self.assertEqual(saved()['tags'], [{'tag': 'Research', 'type': 0}])
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO fields(fieldID,fieldName) VALUES(11,'rights')")
            src.execute("INSERT INTO itemDataValues(valueID,value) VALUES(21,'Source license')")
            src.execute('INSERT INTO itemData(itemID,fieldID,valueID) VALUES(2,11,21)')
        self.run_job('import')
        self.assertEqual(saved()['rights'], 'Source license')
        check_links()
        self.assertFalse(self.dst.execute("SELECT 1 FROM attachments WHERE id='ATTACH01'").fetchone())
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.parentItem') FROM items WHERE id='ANNOT001'").fetchone()[0],'KEEPFILE')

    def test_duplicate_import_reuses_managed_file_and_routes_highlight(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy')
        original = self.source/'storage'/'ATTACH01'/'paper.pdf'
        stored = self.data/'files'/'kept.pdf'
        stored.parent.mkdir(exist_ok=True)
        stored.write_bytes(original.read_bytes())
        with self.dst:
            self.dst.execute("INSERT INTO attachments VALUES('KEEPFILE','DEST0001','kept.pdf','application/pdf','files/kept.pdf')")
        self.manifest.update(allowMissing=True,renameSourceFiles=False)
        for _ in range(2):
            self.review_duplicates()
            self.run_job('import')
            self.assertEqual(self.dst.execute("SELECT id FROM attachments WHERE item_id='DEST0001'").fetchall(), [('KEEPFILE',)])
            self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.parentItem') FROM items WHERE id='ANNOT001'").fetchone()[0],'KEEPFILE')

    def test_oversized_reference_enrichment_rolls_back(self):
        self.local_reference('PAPER001', extra='€' * 200000)
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("UPDATE itemDataValues SET value=? WHERE valueID=3", ('水' * 200000,))
        self.manifest['allowMissing'] = True
        next(f for f in self.manifest['files'] if f['path'] == 'zotero.sqlite')['size'] = self.input.stat().st_size
        with self.assertRaisesRegex(ValueError, 'reference metadata is too large'):
            self.run_job('import')
        self.assertFalse(self.dst.execute("SELECT json_extract(data,'$.abstractNote') FROM items WHERE id='PAPER001'").fetchone()[0])
        self.assertEqual(self.dst.execute('SELECT count(*) FROM attachments').fetchone()[0], 0)

    def test_new_snapshot_skip_then_fill_empty_fields(self):
        self.manifest.update(allowMissing=True, duplicateMode='skip')
        self.local_reference('PAPER001', abstractNote='Local abstract')
        match, = self.review_duplicates()
        self.assertEqual((match['reason'], match['target']), ('key','PAPER001'))
        self.assertEqual(set(match['fields']), {'date','creators'})
        skipped = self.run_job('import')
        self.assertEqual(skipped['duplicateResults'], {'filled':0,'skipped':1})
        get = lambda: json.loads(self.dst.execute("SELECT data FROM items WHERE id='PAPER001'").fetchone()[0])
        self.assertNotIn('date',get())
        self.review_duplicates()
        self.manifest['duplicateMode'] = 'fill-missing'
        # A NAS edit made between review and commit wins.
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.date','Local date') WHERE id='PAPER001'")
        report = self.run_job('import')
        self.assertEqual(report['duplicateResults'], {'filled':1,'skipped':0})
        self.assertEqual([get()[f] for f in ('date','abstractNote','title')], ['Local date','Local abstract','Local title'])
        self.assertEqual(len(get()['creators']),2)
        self.assertEqual([r['fields'] for r in report['records'] if r['kind']=='reference' and r['key']=='PAPER001'], [['creators']])
        self.assertEqual(self.dst.execute("SELECT count(*) FROM items WHERE json_extract(data,'$.itemType')='journalArticle' AND NOT coalesce(json_extract(data,'$.deleted'),0)").fetchone()[0],1)

    def test_doi_match_remaps_children_and_survives_edit_and_deletion(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='doi:10.1234/canopy')
        self.local_reference('BOOK0001', itemType='book', DOI='10.1234/canopy')
        self.manifest.update(allowMissing=True,duplicateMode='fill-missing')
        match, = self.review_duplicates()
        self.assertEqual((match['reason'],match['target'],match['identifier']),('doi','DEST0001','10.1234/canopy'))
        self.run_job('import')
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='PAPER001'").fetchone())
        for key,parent in [('CHILD001','DEST0001'),('ATTACH01','DEST0001'),('ANNOT001','ATTACH01'),('IMG00001','CHILD001')]:
            self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.parentItem') FROM items WHERE id=?",(key,)).fetchone()[0],parent)
        self.assertEqual(self.dst.execute("SELECT item_id FROM attachments WHERE id='ATTACH01'").fetchone()[0],'DEST0001')
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.DOI','10.1234/changed') WHERE id='DEST0001'")
        self.assertEqual(self.review_duplicates()[0]['reason'],'previous')
        self.run_job('import')
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.deleted',1) WHERE id='DEST0001'")
        self.assertEqual(self.review_duplicates(),[])
        self.run_job('import')
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='PAPER001'").fetchone())

    def test_ambiguous_parent_holds_even_a_verified_pdf(self):
        self.set_source_doi()
        for key in ['DEST0001', 'DEST0002']:
            self.local_reference(key, DOI='10.1234/canopy')
        dest = self.data / 'files' / 'kept.pdf'
        dest.parent.mkdir(exist_ok=True)
        shutil.copyfile(self.source / 'storage' / 'ATTACH01' / 'paper.pdf', dest)
        with self.dst:
            self.dst.execute("INSERT INTO attachments VALUES('ATTACH01','DEST0001','kept.pdf','application/pdf','files/kept.pdf')")
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(2,NULL,'Ambiguous','')")
        self.manifest['allowMissing'] = True
        self.assertEqual(self.review_duplicates()[0]['reason'], 'ambiguous')
        self.assertEqual(self.run_job('import')['duplicateResults']['skipped'], 1)
        self.assertIsNone(self.dst.execute("SELECT 1 FROM web_file_data WHERE key='ATTACH01' AND json_extract(data,'$.note') IS NOT NULL").fetchone())

    def test_prior_merge_and_ambiguous_doi(self):
        self.set_source_doi()
        self.local_reference('DEST0001',DOI='10.1234/canopy')
        self.local_reference('DEST0002',DOI='10.1234/CANOPY')
        match, = self.review_duplicates()
        self.assertEqual(match['reason'], 'ambiguous')
        self.assertEqual(self.run_job('scan')['missing'], [])
        self.assertEqual(self.run_job('scan')['needed'], [])
        self.manifest['allowMissing'] = True
        held = self.run_job('import')
        self.assertEqual(held['duplicateResults']['skipped'], 1)
        self.assertEqual(held['skipped'], dict(notes=1, files=5, annotations=1))
        self.assertEqual(held['preserved'], dict(notes=0, files=0, annotations=0))
        self.assertFalse(self.dst.execute('SELECT 1 FROM attachments').fetchone())
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id IN ('PAPER001','CHILD001','ATTACH01')").fetchone())
        self.assertFalse(self.dst.execute("SELECT 1 FROM zotero_imported WHERE id='PAPER001'").fetchone())
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.relations',json(?)) WHERE id='DEST0001'",
                (json.dumps({'dc:replaces':'http://zotero.org/users/1/items/PAPER001'}),))
        match, = self.review_duplicates()
        self.assertEqual((match['reason'],match['target']),('merge','DEST0001'))
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_remove(data,'$.relations') WHERE id='DEST0001'")
        self.manifest['allowMissing']=True
        with self.assertRaisesRegex(engine.Problem,'matches changed'):
            self.run_job('import')
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='PAPER001'").fetchone())

    def test_deduplicate_merges_new_metadata_notes_and_collections(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy', tags=[{'tag':'Local'}],
                             creators=[{'name':'Local Institute','creatorType':'author'}])
        self.manifest.update(allowMissing=True, deduplicateImports=True)
        self.review_duplicates()
        report = self.run_job('import')
        self.assertEqual(report['duplicateResults'], {'filled':1,'skipped':0})
        read = lambda: json.loads(self.dst.execute("SELECT data FROM items WHERE id='DEST0001'").fetchone()[0])
        data = read()
        self.assertEqual(data['title'],'Local title')
        self.assertEqual([t['tag'] for t in data['tags']],['Local','Research'])
        self.assertEqual(len(data['creators']),3)
        self.assertEqual(self.dst.execute("SELECT collection_id FROM memberships WHERE item_id='DEST0001' ORDER BY collection_id").fetchall(),[('COLLECT2',), ('COLLECT3',)])
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.parentItem') FROM items WHERE id='CHILD001'").fetchone()[0],'DEST0001')
        # Removing an already-imported tag or membership on the NAS is respected on replay.
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_remove(data,'$.tags[1]','$.abstractNote') WHERE id='DEST0001'")
            self.dst.execute("DELETE FROM memberships WHERE item_id='DEST0001'")
        self.review_duplicates()
        self.run_job('import')
        self.assertNotIn('abstractNote',read())
        self.assertEqual([t['tag'] for t in read()['tags']],['Local'])
        self.assertFalse(self.dst.execute("SELECT 1 FROM memberships WHERE item_id='DEST0001'").fetchone())

    def test_deduplicate_off_allows_distinct_keys(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy')
        self.manifest.update(allowMissing=True, deduplicateImports=False)
        self.assertEqual(self.review_duplicates(),[])
        self.run_job('import')
        self.assertEqual(self.review_duplicates()[0]['reason'],'key')
        self.run_job('import')
        self.assertEqual(self.dst.execute("SELECT count(*) FROM items WHERE json_extract(data,'$.itemType')='journalArticle' AND NOT coalesce(json_extract(data,'$.deleted'),0)").fetchone()[0],2)

    def add_desktop_merge(self):
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('CREATE TABLE IF NOT EXISTS relationPredicates(predicateID INTEGER PRIMARY KEY,predicate TEXT)')
            src.execute('CREATE TABLE IF NOT EXISTS itemRelations(itemID INT,predicateID INT,object TEXT)')
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(83,1,1,'DESKKEEP','2025-11-01','2025-11-01')")
            src.execute("INSERT INTO relationPredicates VALUES(1,'dc:replaces')")
            src.execute("INSERT INTO itemRelations VALUES(83,1,'http://zotero.org/users/1/items/PAPER001')")
            src.execute('INSERT INTO deletedItems(itemID) VALUES(1)')
        next(f for f in self.manifest['files'] if f['path']=='zotero.sqlite')['size'] = self.input.stat().st_size

    def check_first_desktop_note_links(self, keeper='DESKKEEP', unsynced=False):
        if keeper == 'PAPER001':
            self.local_reference(keeper)
        self.add_desktop_merge()
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('CREATE TABLE IF NOT EXISTS settings(setting TEXT,key TEXT,value)')
            setting, value, owner = ('localUserKey', 'LOCALKEY', 'local/LOCALKEY') if unsynced else ('userID', '42', '42')
            src.execute("INSERT INTO settings(setting,key,value) VALUES('account',?,?)", (setting,value))
            src.execute('UPDATE itemRelations SET object=?', (f'http://zotero.org/users/{owner}/items/PAPER001',))
            note = 'zotero://select/library/items/PAPER001 http%3A%2F%2Fzotero.org%2Fusers%2F42%2Fitems%2FPAPER001 https://zotero.org/users/1/items/PAPER001 https://zotero.org/users/99/items/PAPER001'
            note = note.replace('%2F42%2F', '%2F' + owner.replace('/', '%2F') + '%2F')
            src.execute("UPDATE itemNotes SET parentItemID=83,note=? WHERE itemID=5", (note,))
        self.manifest['allowMissing'] = True
        next(f for f in self.manifest['files'] if f['path']=='zotero.sqlite')['size'] = self.input.stat().st_size
        self.run_job('import')
        actual, = self.dst.execute("SELECT json_extract(data,'$.note') FROM items WHERE id='CHILD001'").fetchone()
        self.assertEqual(actual, f'zotero://select/library/items/{keeper} http%3A%2F%2Fzotero.org%2Fusers%2F1%2Fitems%2F{keeper} https://zotero.org/users/1/items/PAPER001 https://zotero.org/users/99/items/PAPER001')
        if keeper == 'PAPER001':
            self.assertEqual(engine.duplicates.stored_order(self.dst, 'CHILD001')['1/PAPER001']['bits'], '10')
            with self.dst:
                engine.duplicates.route_stored_file_links(self.dst, {keeper:'FINALKEY'})
            repaired, = self.dst.execute("SELECT json_extract(data,'$.note') FROM items WHERE id='CHILD001'").fetchone()
            self.assertIn('%2Fitems%2FFINALKEY', repaired)
            self.assertIn('https://zotero.org/users/1/items/PAPER001', repaired)

    def test_first_folder_import_repairs_desktop_note_links(self):
        self.check_first_desktop_note_links()

    def test_unsynced_folder_import_preserves_external_account_one(self):
        self.check_first_desktop_note_links(unsynced=True)

    def test_folder_replay_backfills_legacy_note_ownership(self):
        self.manifest['allowMissing'] = True
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('CREATE TABLE IF NOT EXISTS settings(setting TEXT,key TEXT,value)')
            src.execute("INSERT INTO settings VALUES('account','userID','42')")
            src.execute("UPDATE itemNotes SET note='http://zotero.org/users/42/items/PAPER001 http://zotero.org/users/1/items/PAPER001' WHERE itemID=5")
        next(f for f in self.manifest['files'] if f['path']=='zotero.sqlite')['size'] = self.input.stat().st_size
        self.run_job('import')
        with self.dst:
            self.dst.execute("DELETE FROM zotero_import_values WHERE field IN ('note-accounts','note-link-order')")
        self.run_job('import')
        self.assertEqual(engine.duplicates.stored_order(self.dst, 'CHILD001'), {'42/PAPER001':'1', '1/PAPER001':'0'})

    def test_folder_import_translates_account_when_retaining_predecessor_key(self):
        self.check_first_desktop_note_links('PAPER001')

    def test_desktop_merge_preserves_a_removed_predecessor(self):
        self.manifest['allowMissing'] = True
        self.run_job('import')
        self.add_desktop_merge()
        self.run_job('import')  # The survivor may already be an alias when its local record goes to Trash.
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.deleted',1) WHERE id='PAPER001'")
        for hard_delete in [False, True]:
            if hard_delete:
                with self.dst:
                    self.dst.execute("DELETE FROM items WHERE id='PAPER001'")
            match, = self.review_duplicates()
            self.assertEqual(match['reason'], 'deleted')
            self.assertEqual(self.run_job('import')['duplicateResults']['skipped'], 1)
            self.assertFalse(self.dst.execute("SELECT 1 FROM items WHERE id='DESKKEEP'").fetchone())

    def test_desktop_merge_respects_a_type_edit_and_trash_before_first_replay(self):
        self.manifest['allowMissing'] = True
        self.run_job('import')
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.itemType','book','$.deleted',1) WHERE id='PAPER001'")
        self.add_desktop_merge()
        self.assertEqual(self.review_duplicates()[0]['reason'], 'deleted')
        self.assertEqual(self.run_job('import')['duplicateResults']['skipped'], 1)
        self.assertFalse(self.dst.execute("SELECT 1 FROM items WHERE id='DESKKEEP'").fetchone())

    def test_incoming_desktop_merge_reuses_the_previously_imported_record(self):
        self.manifest['allowMissing'] = True
        self.run_job('import')
        self.add_desktop_merge()
        match, = self.review_duplicates()
        self.assertEqual((match['key'], match['target']), ('DESKKEEP', 'PAPER001'))
        self.run_job('import')
        self.assertIsNone(self.dst.execute("SELECT id FROM items WHERE id='DESKKEEP'").fetchone())

    def test_deduplicate_matches_two_references_in_first_snapshot(self):
        self.set_source_doi()
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(45,1,1,'INCOMING','2025-01-01','2025-01-02')")
            src.execute("INSERT INTO itemData(itemID,fieldID,valueID) VALUES(45,8,20)")
        for f in self.manifest['files']:
            if f['path']=='zotero.sqlite': f['size']=self.input.stat().st_size
        self.manifest.update(allowMissing=True,deduplicateImports=True)
        match, = self.review_duplicates()
        self.assertEqual((match['key'],match['target']),('INCOMING','PAPER001'))
        self.run_job('import')
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='INCOMING'").fetchone())

    def test_inventory_and_complete_import(self):
        scan = self.run_job('scan')
        self.assertEqual(
            scan['counts'],
            dict(collections=4, references=3, notes=2, documents=4, embeddedImages=1, annotations=1),
        )
        self.assertEqual({f['key'] for f in scan['missing']}, {'ATTACH02', 'ATTACH03', 'LINKED01'})
        self.assertEqual(
            {f['path'] for f in scan['needed']}, {'storage/ATTACH01/paper.pdf', 'storage/IMG00001/tree.png'}
        )
        self.assertEqual(self.dst.execute('SELECT count(*) FROM items').fetchone()[0], 0)
        with self.assertRaisesRegex(engine.Problem, 'Locate all'):
            self.run_job('import')
        self.resolve()
        before = engine.digest_file(self.input)
        first = self.run_job('import')
        self.assertEqual(first['verified'], {'files': 5, 'notes': 2, 'annotations': 1})
        img = self.dst.execute("SELECT data FROM items WHERE id='IMG00001'").fetchone()
        self.assertEqual(json.loads(img[0])['linkMode'], 'embedded_image')
        self.assertEqual(
            self.dst.execute("SELECT item_id FROM attachments WHERE id='IMG00001'").fetchone()[0], 'CHILD001'
        )
        self.assertEqual(
            json.loads(self.dst.execute("SELECT data FROM items WHERE id='CHILD001'").fetchone()[0])[
                'parentItem'
            ],
            'PAPER001',
        )
        paper = json.loads(self.dst.execute("SELECT data FROM items WHERE id='PAPER001'").fetchone()[0])
        self.assertNotIn('notes', paper)
        self.assertNotIn('annotations', paper)
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.parentItem') FROM items WHERE id='ANNOT001'").fetchone(), ('ATTACH01',))
        for record in first['records']:
            if record['kind'] == 'files':
                self.assertEqual(record['sourceSHA256'], record['destinationSHA256'])
        repeated = self.run_job('import')
        self.assertTrue(repeated['previouslyImported'])
        self.assertEqual(repeated['verified'], first['verified'])
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.note','edited') WHERE id='CHILD001'")
        edited = self.run_job('import')
        self.assertEqual(edited['verified']['notes'], 1)
        self.assertEqual(edited['preserved']['notes'], 1)
        self.assertEqual(engine.digest_file(self.input), before)
        target = (
            self.data / self.dst.execute("SELECT path FROM attachments WHERE id='IMG00001'").fetchone()[0]
        )
        target.write_bytes(b'edited on the NAS')
        row = next(r for r in self.run_job('import')['records'] if r['key'] == 'IMG00001')
        self.assertEqual(row['reason'], 'Kept file edited on NAS')
        self.assertEqual(target.read_bytes(), b'edited on the NAS')

    def test_partial_reimport_loads_only_unregistered_working_manifests_during_migration(self):
        with zipfile.ZipFile(self.webdav_dir / 'ATTACH02.zip', 'a') as archive:
            archive.writestr('data/table.csv', b'1,2')
        self.resolve()
        self.run_job('import')
        directories = dict(self.dst.execute('SELECT id,path FROM zotero_pdf_directories'))
        with self.dst:
            self.dst.execute("DELETE FROM zotero_pdf_directories WHERE id='ATTACH02'")

        # Only local source files are available on replay. Repair the older PDF registration
        # even though neither it nor the already registered HTML snapshot is in this batch.
        self.manifest.update(resolutions={}, allowMissing=True)
        queries = []
        migrate = engine.pdf_bundle.migrate

        def trace_migration(db, *args, **kwargs):
            db.set_trace_callback(queries.append)
            try:
                return migrate(db, *args, **kwargs)
            finally:
                db.set_trace_callback(None)

        with patch.object(engine.pdf_bundle, 'migrate', trace_migration):
            report = self.run_job('import')
        self.assertTrue(report['previouslyImported'])
        self.assertEqual(dict(self.dst.execute('SELECT id,path FROM zotero_pdf_directories')), directories)
        self.assertEqual((self.data / directories['ATTACH02'] / 'data/table.csv').read_bytes(), b'1,2')
        self.assertEqual(sum('FROM zotero_pdf_members WHERE id=' in sql for sql in queries), 1)
        self.assertFalse(any("'ATTACH03'" in sql for sql in queries))

    def test_snapshot_preserves_dot_prefixed_assets_but_skips_os_and_index_caches(self):
        members = {
            'index.html': b'<img src=".assets/chart.png">',
            '.assets/chart.png': b'chart',
            'style.css': b'body{}',
            '.DS_Store': b'Finder',
            '._chart.png': b'fork',
            '.zotero-ft-cache': b'index',
        }
        expected = {k: members[k] for k in ('index.html', '.assets/chart.png', 'style.css')}
        folder = self.source / 'storage' / 'ATTACH03'
        for name, contents in members.items():
            entry = folder / name
            entry.parent.mkdir(exist_ok=True, parents=True)
            entry.write_bytes(contents)
            self.manifest['files'].append({'path': entry.relative_to(self.source).as_posix(), 'size': len(contents)})
        self.manifest['allowMissing'] = True
        report = self.run_job('import')
        self.assertEqual(next(r['status'] for r in report['records'] if r['key'] == 'ATTACH03'), 'verified')
        rel = self.dst.execute("SELECT path FROM attachments WHERE id='ATTACH03'").fetchone()[0]
        members_on_disk = {'index.html': (self.data / rel).read_bytes()}
        members_on_disk.update({name: (self.data / path).read_bytes()
                                for name, path in self.working_members(self.dst, 'ATTACH03').items()})
        self.assertEqual(members_on_disk, expected)
        # Apply the same member filter to a Zotero WebDAV archive when scanning or verifying.
        archive_path = self.webdav_dir / 'ATTACH03.zip'
        with zipfile.ZipFile(archive_path, 'w') as archive:
            for name, contents in members.items():
                archive.writestr(name, contents)
        with zipfile.ZipFile(archive_path) as archive:
            self.assertEqual(set(engine.shared.zip_members(archive)), set(expected))

    def test_placement_failure_on_a_matched_records_existing_file_is_reported(self):
        self.local_reference('PAPER001', title='Paper')
        engine.pdf_naming.initialize(self.dst)
        with self.dst:
            self.dst.execute("INSERT INTO attachments VALUES('PRIORPDF','PAPER001','prior.pdf','application/pdf','files/unavailable.pdf')")
        self.manifest['allowMissing'] = True
        with self.assertRaisesRegex(engine.shared.ImportProblem, 'Import saved.*PRIORPDF'):
            self.run_job('import')

    def test_filling_citation_metadata_renames_an_existing_file(self):
        self.local_reference('PAPER001', title='Paper')
        engine.pdf_naming.initialize(self.dst)
        stored = self.data / 'files' / 'before.pdf'
        stored.parent.mkdir(exist_ok=True)
        stored.write_bytes(b'previously saved bytes')
        with self.dst:
            self.dst.execute("INSERT INTO attachments VALUES('PRIORPDF','PAPER001','old.pdf','application/pdf','files/before.pdf')")
        engine.pdf_naming.drain(self.dst, self.data)
        self.manifest['allowMissing'] = True
        self.run_job('import')
        name = self.dst.execute("SELECT path FROM attachments WHERE id='PRIORPDF'").fetchone()[0]
        self.assertTrue(name.startswith('files/2024/Smith'), name)
        self.assertEqual((self.data / name).read_bytes(), b'previously saved bytes')

    def test_pdf_naming_override_uses_real_paths_and_survives_reimport(self):
        self.resolve()
        self.manifest['renameSourceFiles'] = False
        report = self.run_job('import')
        self.assertEqual(report['verified']['files'], 5)

        def path_of(key):
            return self.dst.execute('SELECT path FROM attachments WHERE id=?', (key,)).fetchone()[0]

        self.assertEqual(path_of('ATTACH01'), 'files/2024/paper.pdf')
        self.assertEqual(path_of('ATTACH02'), 'files/2024/remote.pdf')
        self.assertEqual((self.data / path_of('ATTACH01')).read_bytes(), b'%PDF-local')
        self.assertEqual(self.dst.execute('SELECT enabled FROM pdf_naming_settings').fetchone()[0], 1)
        self.manifest['renameSourceFiles'] = True
        self.assertTrue(self.run_job('import')['previouslyImported'])
        self.assertEqual(path_of('ATTACH01'), 'files/2024/paper.pdf')

        # Explicitly enabling the global setting later includes previously exempt files.
        engine.pdf_naming.set_setting(self.dst, False)
        engine.pdf_naming.set_setting(self.dst, True)
        self.assertFalse(engine.pdf_naming.drain(self.dst, self.data)['errors'])
        renamed = path_of('ATTACH01')
        # Each same-kind edition uses its original stem.
        self.assertEqual(renamed, 'files/2024/Smith and Institute - 2024 - Research paper [paper].pdf')
        receipt = self.dst.execute(
            "SELECT path,sha256 FROM zotero_directory_files WHERE id='ATTACH01'"
        ).fetchone()
        self.assertEqual(receipt, (renamed, engine.digest_file(self.data / renamed)))
        self.assertEqual(self.run_job('import')['verified']['files'], 5)

    def test_batch_can_enable_naming_without_changing_library_default(self):
        # The cited work has one eligible PDF. The other two attachments are standalone.
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute('UPDATE itemAttachments SET parentItemID=NULL WHERE itemID IN (3,6)')
        engine.pdf_naming.initialize(self.dst)
        engine.pdf_naming.set_setting(self.dst, False)
        self.manifest.update(renameSourceFiles=True, allowMissing=True)
        report = self.run_job('import')
        self.assertEqual(len(report['missing']), 3)
        row = self.dst.execute("SELECT path,name FROM attachments WHERE id='ATTACH01'").fetchone()
        self.assertTrue(row[0].endswith(' - 2024 - Research paper.pdf'), row)
        self.assertEqual((self.data / row[0]).name, row[1])
        self.assertEqual(self.dst.execute('SELECT enabled FROM pdf_naming_settings').fetchone()[0], 0)

    def test_uses_library_default_and_preserves_preexisting_staging_name(self):
        self.manifest['allowMissing'] = True
        engine.pdf_naming.initialize(self.dst)
        engine.pdf_naming.set_setting(self.dst, False)
        output = self.data / 'files'
        output.mkdir(exist_ok=True)
        digest = engine.digest_file(self.source / 'storage/ATTACH01/paper.pdf')
        unmanaged = output / ('import-ATTACH01-' + digest)
        unmanaged.write_bytes(b'unrelated user data')
        self.assertEqual(self.run_job('import')['verified']['files'], 2)
        self.assertEqual(unmanaged.read_bytes(), b'unrelated user data')
        self.assertEqual((output / '2024/paper.pdf').read_bytes(), b'%PDF-local')
        self.manifest['renameSourceFiles'] = 0
        with self.assertRaisesRegex(engine.Problem, 'must be a boolean'):
            self.run_job('import')

    def test_group_journal_and_bad_archive_leave_library_empty(self):
        self.manifest['allowMissing'] = True
        self.manifest['files'].append({'path': 'zotero.sqlite-wal', 'size': 24})
        with self.assertRaisesRegex(engine.Problem, 'Quit Zotero'):
            self.run_job('scan')
        self.manifest['files'].pop()
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute("INSERT INTO libraries(libraryID,type,editable,filesEditable) VALUES(4,'group',1,1)")
        self.assertEqual(self.run_job('scan')['excludedLibraries'][0]['status'], 'excluded')
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute('DELETE FROM libraries WHERE libraryID=4')
        self.resolve()
        archive = self.source / 'resolutions' / 'ATTACH02.zip'
        with zipfile.ZipFile(archive, 'w') as z:
            z.writestr('unrelated.pdf', b'wrong replacement')
        self.manifest['resolutions']['ATTACH02']['size'] = archive.stat().st_size
        with self.assertRaisesRegex(engine.Problem, 'does not contain'):
            self.run_job('import')
        self.assertEqual(self.dst.execute('SELECT count(*) FROM items').fetchone()[0], 0)
        self.assertFalse(list((self.data / 'files').iterdir()))

    def test_new_note_keeps_its_tags_and_dates(self):
        self.manifest['allowMissing'] = True
        self.run_job('import')
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(81,3,1,'NEWNOTE1','2026-09-01 12:00:00','2026-09-02 12:00:00')")
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(81,1,'body','Note')")
            src.execute('INSERT INTO itemTags(itemID,tagID,type) VALUES(81,1,0)')
        self.run_job('import')
        raw, updated = self.dst.execute("SELECT data,updated FROM items WHERE id='NEWNOTE1'").fetchone()
        data = json.loads(raw)
        self.assertEqual(data['tags'], [{'tag': 'Research', 'type': 0}])
        self.assertEqual(data['dateAdded'], '2026-09-01T12:00:00Z')
        self.assertEqual(updated, '2026-09-02T12:00:00Z')

    def test_new_note_in_a_legacy_library_is_merged_once(self):
        self.seed_legacy_library()
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(62,3,1,'NEWNOTE1','2025-03-01','2025-03-01')")
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(62,1,'<p>New field note</p>','New field note')")
        for entry in self.manifest['files']:
            if entry['path'] == 'zotero.sqlite':
                entry['size'] = self.input.stat().st_size
        self.manifest.update(deduplicateImports=True, allowMissing=True)
        self.review_duplicates()
        self.run_job('import')
        self.review_duplicates()
        self.run_job('import')
        result = self.dst.execute("SELECT json_extract(data,'$.parentItem'),json_extract(data,'$.note') FROM items WHERE id='NEWNOTE1'").fetchall()
        self.assertEqual(result,[('PAPER001','<p>New field note</p>')])

    def test_legacy_notes_promoted_without_losing_edits(self):
        self.seed_legacy_library()
        with self.dst:
            self.dst.execute(
                "UPDATE items SET data=json_set(data,'$.notes[0].note','legacy change') WHERE id='PAPER001'"
            )
        self.resolve()
        report = self.run_job('import')
        self.assertEqual(report['preserved']['notes'], 1)
        book = json.loads(self.dst.execute("SELECT data FROM items WHERE id='PAPER001'").fetchone()[0])
        self.assertEqual(book['notes'], [])
        note = json.loads(self.dst.execute("SELECT data FROM items WHERE id='CHILD001'").fetchone()[0])
        self.assertEqual(note['note'], 'legacy change')
        self.assertEqual(
            self.dst.execute("SELECT item_id FROM attachments WHERE id='IMG00001'").fetchone()[0], 'CHILD001'
        )

    def test_reserved_desktop_collection_key_routes_members_children_and_relations(self):
        from desktop_export_data import reserve_desktop_keys
        with self.dst:
            self.dst.execute("INSERT INTO collections VALUES('custom-papers','Papers',NULL)")
            exported = reserve_desktop_keys(self.dst, {}, {'custom-papers': {}})['collections']['custom-papers']
            self.dst.execute("INSERT INTO collections VALUES(?,'Papers',NULL)", (exported,))
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('UPDATE collections SET key=? WHERE collectionID=1', (exported,))
            src.execute('INSERT INTO collectionItems(collectionID,itemID) VALUES(1,1)')
            src.execute('CREATE TABLE IF NOT EXISTS relationPredicates(predicateID INTEGER PRIMARY KEY,predicate TEXT)')
            src.execute('CREATE TABLE IF NOT EXISTS itemRelations(itemID INT,predicateID INT,object TEXT)')
            src.execute("INSERT OR IGNORE INTO relationPredicates(predicate) VALUES('dc:relation')")
            src.execute("""INSERT INTO itemRelations(itemID,predicateID,object)
                SELECT 1,predicateID,? FROM relationPredicates WHERE predicate='dc:relation'""",
                ('http://zotero.org/users/1/collections/' + exported,))
        next(f for f in self.manifest['files'] if f['path'] == 'zotero.sqlite')['size'] = self.input.stat().st_size
        self.manifest['allowMissing'] = True
        for _ in range(2):
            self.review_duplicates()
            report = self.run_job('import')
            entry = next(r for r in report['records'] if r['kind'] == 'collection' and r['key'] == exported)
            self.assertEqual(entry['targetKey'], 'custom-papers')
            self.assertEqual(self.dst.execute("SELECT parent_id FROM collections WHERE id='COLLECT2'").fetchone(), ('custom-papers',))
            filed = set(self.dst.execute("SELECT collection_id FROM memberships WHERE item_id='PAPER001'"))
            self.assertIn(('custom-papers',), filed)
            self.assertNotIn((exported,), filed)
            data, = self.dst.execute("SELECT data FROM items WHERE id='PAPER001'").fetchone()
            self.assertEqual(json.loads(data)['relations']['dc:relation'], ['http://zotero.org/users/1/collections/custom-papers'])

    def test_collection_match_is_private_to_the_source_account(self):
        with self.dst:
            self.dst.execute("INSERT INTO collections VALUES('COLLECT1','Papers',NULL)")
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('CREATE TABLE IF NOT EXISTS settings(setting TEXT,key TEXT,value)')
            src.execute("INSERT INTO settings VALUES('account','userID','111')")
        self.manifest['allowMissing'] = True
        next(f for f in self.manifest['files'] if f['path'] == 'zotero.sqlite')['size'] = self.input.stat().st_size
        self.run_job('import')
        with self.dst:
            self.dst.execute("UPDATE collections SET name='Local name' WHERE id='COLLECT1'")
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("UPDATE settings SET value='222' WHERE key='userID'")
            src.execute("UPDATE collections SET collectionName='Local name' WHERE collectionID=1")
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(61,1,1,'NEWREF22','2025-01-01','2025-01-02')")
            src.execute('INSERT INTO collectionItems(collectionID,itemID) VALUES(1,61)')
        self.review_duplicates()
        report = self.run_job('import')
        row = next(r for r in report['records'] if r['kind'] == 'collection' and r['key'] == 'COLLECT1')
        self.assertEqual(row['status'], 'skipped')
        self.assertFalse(self.dst.execute("SELECT 1 FROM memberships WHERE item_id='NEWREF22'").fetchone())

    def imported_account_file(self):
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('CREATE TABLE IF NOT EXISTS settings(setting TEXT,key TEXT,value)')
            src.execute("INSERT INTO settings VALUES('account','userID','111')")
        self.manifest.update(allowMissing=True, renameSourceFiles=False)
        next(f for f in self.manifest['files'] if f['path']=='zotero.sqlite')['size'] = self.input.stat().st_size
        self.run_job('import')
        source = self.source / 'storage/ATTACH01/paper.pdf'
        source.write_bytes(b'%PDF-other')
        return self.data / self.dst.execute("SELECT path FROM attachments WHERE id='ATTACH01'").fetchone()[0]

    def test_desktop_file_receipts_do_not_cross_personal_accounts(self):
        path = self.imported_account_file()
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("UPDATE settings SET value='222' WHERE key='userID'")
            src.execute("INSERT INTO deletedItems(itemID) VALUES(1)")
        for paired in (False, True):
            if paired:
                with self.dst:
                    self.dst.execute('CREATE TABLE zotero_sync_state(id INTEGER PRIMARY KEY, account INTEGER, approved INTEGER)')
                    self.dst.execute('INSERT INTO zotero_sync_state VALUES(1,111,1)')
            self.review_duplicates()
            report = self.run_job('import')
            entry = next(r for r in report['records'] if r['key']=='ATTACH01')
            self.assertIn('another Desktop library', entry['reason'])
            self.assertEqual(path.read_bytes(), b'%PDF-local')
            self.assertIsNone(self.dst.execute("SELECT data->>'$.deleted' FROM items WHERE id='PAPER001'").fetchone()[0])
            self.assertEqual(self.dst.execute("SELECT scope FROM zotero_directory_sources WHERE id='ATTACH01'").fetchone(), ('users/111',))
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("UPDATE settings SET value='111' WHERE key='userID'")
            src.execute('DELETE FROM deletedItems WHERE itemID=1')
        self.review_duplicates()
        self.run_job('import')
        self.assertEqual(path.read_bytes(), b'%PDF-other')

    def test_legacy_attachment_requires_matching_bytes_before_claiming_account(self):
        path = self.imported_account_file()
        with self.dst:
            self.dst.execute("DROP TABLE zotero_directory_sources")
        report = self.run_job('import')
        entry = next(r for r in report['records'] if r['key']=='ATTACH01')
        self.assertIn('no verified Desktop library', entry['reason'])
        self.assertEqual(path.read_bytes(), b'%PDF-local')
        source = self.source / 'storage/ATTACH01/paper.pdf'
        source.write_bytes(b'%PDF-local')
        self.run_job('import')
        source.write_bytes(b'%PDF-other')
        self.run_job('import')
        self.assertEqual(path.read_bytes(), b'%PDF-other')

    def test_retry_files_standalone_items_once_when_their_collection_becomes_available(self):
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('UPDATE itemAttachments SET parentItemID=NULL WHERE itemID=6')
            src.executemany('INSERT INTO collectionItems(collectionID,itemID) VALUES(2,?)', [(10,), (6,)])
        with self.dst:
            self.dst.execute("INSERT INTO collections VALUES('COLLECT1','Other',NULL)")
        self.resolve()
        self.review_duplicates()
        self.run_job('import')
        expected = {('SOLE0001',), ('LINKED01',), ('PAPER001',)}
        self.assertEqual(set(self.dst.execute('SELECT item FROM zotero_directory_pending_memberships')), expected)
        with self.dst:
            self.dst.execute("UPDATE collections SET name='Papers' WHERE id='COLLECT1'")
            self.dst.execute("UPDATE items SET data=json_set(data,'$.deleted',1) WHERE id='SOLE0001'")
        self.review_duplicates()
        self.run_job('import')
        self.assertEqual(set(self.dst.execute("SELECT item_id FROM memberships WHERE collection_id='COLLECT2'")),
                         expected - {('SOLE0001',)})
        self.assertEqual(self.dst.execute('SELECT item FROM zotero_directory_pending_memberships').fetchall(), [('SOLE0001',)])
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_remove(data,'$.deleted') WHERE id='SOLE0001'")
        self.review_duplicates()
        self.run_job('import')
        self.assertEqual(set(self.dst.execute("SELECT item_id FROM memberships WHERE collection_id='COLLECT2'")), expected)
        stored, = self.dst.execute("SELECT path FROM attachments WHERE id=item_id AND id='LINKED01'").fetchone()
        self.assertEqual((self.data / stored).read_bytes(), b'linked file')
        self.assertFalse(self.dst.execute('SELECT 1 FROM zotero_directory_pending_memberships').fetchone())
        with self.dst:
            self.dst.execute("DELETE FROM memberships WHERE item_id='SOLE0001'")
        self.review_duplicates()
        self.run_job('import')
        self.assertFalse(self.dst.execute("SELECT 1 FROM memberships WHERE item_id='SOLE0001'").fetchone())

    def test_upgrade_recognizes_unchanged_legacy_collection_receipts(self):
        self.resolve()
        self.run_job('import')
        with self.dst:
            self.dst.execute("INSERT INTO zotero_imported SELECT 'collection',source FROM zotero_directory_collections")
            self.dst.execute('DROP TABLE zotero_directory_collections')
        self.assertTrue(self.run_job('scan')['previouslyImported'])
        self.run_job('import')
        self.assertEqual(self.dst.execute('SELECT count(*) FROM zotero_directory_collections WHERE managed=1').fetchone(), (4,))

    def test_partial_import_reuses_duplicate_collection_without_taking_ownership(self):
        self.resolve()
        self.manifest.update(allowMissing=True, resolutions={'ATTACH02': self.manifest['resolutions']['ATTACH02']})
        with self.dst:
            self.dst.executemany('INSERT INTO collections VALUES(?,?,?)', [
                ('COLLECT1', 'Papers', None), ('COLLECT2', 'Subfolder', 'COLLECT1'), ('COLLECT3', 'Trash', None)])
        for renamed in (False, True):
            if renamed:
                with self.dst:
                    self.dst.execute("UPDATE collections SET name='My folder',parent_id=NULL WHERE id='COLLECT2'")
            self.assertEqual({r['key'] for r in self.run_job('scan')['missing']}, {'ATTACH03', 'LINKED01'})
            report = self.run_job('import')
            self.assertEqual(report['verified']['files'], 3)
            self.assertEqual({r['key'] for r in report['missing']}, {'ATTACH03', 'LINKED01'})
            collections = {r['key']: r['status'] for r in report['records'] if r['kind'] == 'collection'}
            self.assertEqual(collections['COLLECT2'], 'already present')
            self.assertEqual(self.dst.execute("SELECT name,parent_id FROM collections WHERE id='COLLECT2'").fetchone(),
                             ('My folder', None) if renamed else ('Subfolder', 'COLLECT1'))
            # Source collection COLLECT3 is trashed. Its NAS counterpart is active.
            self.assertIsNone(self.dst.execute("SELECT data FROM web_collection_data WHERE key='COLLECT3'").fetchone())
            self.assertEqual(set(self.dst.execute("SELECT collection_id FROM memberships WHERE item_id='PAPER001'")),
                             {('COLLECT2',), ('COLLECT3',)})
            for key, contents in [('ATTACH01', b'%PDF-local'), ('ATTACH02', b'%PDF-remote')]:
                parent, path = self.dst.execute('SELECT item_id,path FROM attachments WHERE id=?', (key,)).fetchone()
                self.assertEqual(parent, 'PAPER001')
                self.assertEqual((self.data / path).read_bytes(), contents)

    def test_collection_key_collision_skips_only_uncertain_filing(self):
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('CREATE TABLE IF NOT EXISTS relationPredicates(predicateID INTEGER PRIMARY KEY,predicate TEXT)')
            src.execute('CREATE TABLE IF NOT EXISTS itemRelations(itemID INT,predicateID INT,object TEXT)')
            src.execute("INSERT OR IGNORE INTO relationPredicates(predicate) VALUES('dc:relation')")
            src.execute("""INSERT INTO itemRelations(itemID,predicateID,object)
                SELECT 1,predicateID,'http://zotero.org/users/1/collections/COLLECT1'
                FROM relationPredicates WHERE predicate='dc:relation'""")
        next(f for f in self.manifest['files'] if f['path'] == 'zotero.sqlite')['size'] = self.input.stat().st_size
        with self.dst:
            self.dst.executemany('INSERT INTO collections VALUES(?,?,?)', [
                ('COLLECT1', 'Independent', None), ('COLLECT3', 'Trash', 'COLLECT1')])
        self.manifest['allowMissing'] = True
        for _ in range(2):
            report = self.run_job('import')
            self.assertEqual({r['key']: r['status'] for r in report['records'] if r['kind'] == 'collection'},
                             dict.fromkeys(['COLLECT1', 'COLLECT2', 'COLLECT3', 'COLLECT4'], 'skipped'))
            self.assertEqual(self.dst.execute('SELECT id,name,parent_id FROM collections ORDER BY id').fetchall(),
                             [('COLLECT1', 'Independent', None), ('COLLECT3', 'Trash', 'COLLECT1')])
            self.assertEqual(self.dst.execute('SELECT * FROM memberships').fetchall(), [])
            self.assertEqual(self.dst.execute('SELECT * FROM web_collection_data').fetchall(), [])
            paper, = self.dst.execute("SELECT data FROM items WHERE id='PAPER001'").fetchone()
            self.assertFalse(json.loads(paper).get('relations'))
            self.assertEqual(self.dst.execute("SELECT item_id FROM attachments WHERE id='ATTACH01'").fetchone(), ('PAPER001',))
            self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.parentItem') FROM items WHERE id='ANNOT001'").fetchone(),
                             ('ATTACH01',))

    def test_rollback_keeps_existing_library_on_conflict(self):
        with self.dst:
            self.dst.execute("INSERT INTO items(id,data,updated) VALUES('SOLE0001','{}','prior')")
        self.resolve()
        with self.assertRaisesRegex(engine.Problem, 'already uses'):
            self.run_job('import')
        self.assertEqual(self.dst.execute('SELECT id FROM items').fetchall(), [('SOLE0001',)])
        self.assertEqual(self.dst.execute('SELECT count(*) FROM collections').fetchone()[0], 0)
        self.assertFalse(any((self.data / 'files').iterdir()))

    def test_mac_normalization_and_new_child_after_reimport(self):
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute('UPDATE itemAttachments SET path=? WHERE itemID=2', ('storage:cafe\u0301.pdf',))
        local = self.source / 'storage/ATTACH01'
        (local / 'paper.pdf').rename(local / 'café.pdf')
        self.manifest['files'] = [
            dict(path='storage/ATTACH01/café.pdf', size=e['size'])
            if e['path'] == 'storage/ATTACH01/paper.pdf'
            else e
            for e in self.manifest['files']
        ]
        self.resolve()
        self.run_job('import')
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute(
                "INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(22,3,1,'LATER001','2026-01-01','2026-01-01')"
            )
            db.execute(
                "INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(22,1,'<p>Later addition</p>','Later addition')"
            )
        self.manifest['files'][0:] = [
            dict(path=e['path'], size=self.input.stat().st_size)
            if e['path'] == 'zotero.sqlite'
            else e
            for e in self.manifest['files']
        ]
        latest = self.run_job('import')
        self.assertEqual(latest['verified']['notes'], 3)
        self.assertEqual(latest['preserved']['notes'], 0)
        self.assertIsNotNone(self.dst.execute("SELECT id FROM items WHERE id='LATER001'").fetchone())

    def test_partial_import_preserves_pending_file_graph_and_restores_it(self):
        # The missing PDF has both a child note and a highlight; the missing image is embedded in a note.
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute('UPDATE itemAnnotations SET parentItemID=3 WHERE itemID=9')
            db.execute(
                "INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(21,3,1,'PDFNOTE1','2026-01-02','2026-01-02')"
            )
            db.execute(
                "INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(21,3,'<p>PDF note</p>','PDF note')"
            )
        self.manifest['files'][0:] = [
            dict(path=e['path'], size=self.input.stat().st_size)
            if e['path'] == 'zotero.sqlite'
            else e
            for e in self.manifest['files']
        ]
        image_entry = next(e for e in self.manifest['files'] if e['path'].endswith('/tree.png'))
        self.manifest['files'].remove(image_entry)
        self.manifest['allowMissing'] = True
        report = self.run_job('import')
        self.assertEqual(report['verified'], {'files': 1, 'notes': 3, 'annotations': 1})
        self.assertEqual(report['preserved']['files'], 0)
        expected_missing = {
            'ATTACH02': 'PAPER001',
            'ATTACH03': 'PAPER001',
            'LINKED01': 'PAPER001',
            'IMG00001': 'CHILD001',
        }
        self.assertEqual({r['key']: r['parent'] for r in report['missing']}, expected_missing)
        missing_rows = [r for r in report['records'] if r['status'] == 'missing']
        self.assertEqual({r['key']: r['parent'] for r in missing_rows}, expected_missing)
        self.assertTrue(all(r['name'] and 'sourceSHA256' not in r for r in missing_rows))
        self.assertEqual(self.dst.execute('SELECT id FROM attachments').fetchall(), [('ATTACH01',)])

        def item(key):
            return json.loads(self.dst.execute('SELECT data FROM items WHERE id=?', (key,)).fetchone()[0])

        self.assertEqual(item('IMG00001')['linkMode'], 'embedded_image')
        self.assertEqual(item('PDFNOTE1')['parentItem'], 'ATTACH02')
        self.assertEqual(item('ANNOT001')['parentItem'], 'ATTACH02')
        self.assertEqual(item('CHILD001')['note'], '<p>Child</p><img data-attachment-key="IMG00001">')
        num_items = self.dst.execute('SELECT count(*) FROM items').fetchone()[0]
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.title','NAS title') WHERE id='ATTACH02'")
            self.dst.execute("UPDATE items SET data=json_set(data,'$.note','NAS note') WHERE id='CHILD001'")
        self.assertFalse(self.run_job('scan')['previouslyImported'])
        again = self.run_job('import')
        self.assertEqual(again['preserved']['notes'], 1)
        self.assertEqual(len(again['missing']), 4)
        self.assertEqual(again['verified']['files'], 1)
        self.resolve()
        self.manifest['files'].append(image_entry)
        self.manifest.pop('allowMissing')
        full = self.run_job('import')
        self.assertEqual(full['missing'], [])
        self.assertEqual(full['verified']['files'], 5)
        self.assertEqual(full['preserved']['notes'], 1)
        self.assertEqual(item('ATTACH02')['title'], 'NAS title')
        self.assertEqual(item('CHILD001')['note'], 'NAS note')
        self.assertEqual(item('ATTACH03')['contentType'], 'text/html')
        html_path, = self.dst.execute("SELECT path FROM attachments WHERE id='ATTACH03'").fetchone()
        self.assertEqual(item('ATTACH03')['filename'], Path(html_path).name)
        self.assertTrue(html_path.lower().endswith('.html'))
        self.assertEqual(self.dst.execute('SELECT count(*) FROM items').fetchone()[0], num_items)
        self.assertTrue(self.run_job('scan')['previouslyImported'])
        self.assertEqual(self.run_job('import')['verified'], full['verified'])

    def test_database_only_partial_import_keeps_all_missing_attachment_records(self):
        self.manifest['files'] = [f for f in self.manifest['files'] if f['path'] == 'zotero.sqlite']
        self.manifest['allowMissing'] = True
        report = self.run_job('import')
        self.assertEqual(report['verified'], {'notes': 2, 'files': 0, 'annotations': 1})
        missing = {f['key'] for f in report['missing']}
        self.assertEqual(len(missing), report['counts']['documents'] + report['counts']['embeddedImages'])
        self.assertEqual(self.dst.execute('SELECT count(*) FROM attachments').fetchone()[0], 0)
        for key in missing:
            row = self.dst.execute('SELECT data FROM items WHERE id=?', (key,)).fetchone()
            self.assertEqual(json.loads(row[0])['itemType'], 'attachment')

    def test_partial_requires_explicit_boolean_and_complete_transfer(self):
        for setting in (False, 1, 'true', None):
            self.manifest['allowMissing'] = setting
            with self.assertRaisesRegex(engine.Problem, 'Locate all'):
                self.run_job('import')
        self.manifest['allowMissing'] = True
        (self.source / 'storage' / 'ATTACH01' / 'paper.pdf').unlink()
        with self.assertRaisesRegex(engine.Problem, 'Transfer incomplete'):
            self.run_job('import')
        self.assertEqual(self.dst.execute('SELECT count(*) FROM items').fetchone()[0], 0)

    def test_missing_source_does_not_adopt_file_only_metadata(self):
        self.local_reference('PAPER001')
        path = self.data / 'files' / 'other.pdf'
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(b'Another paper')
        with self.dst:
            self.dst.execute("INSERT INTO attachments VALUES('ATTACH01','PAPER001','other.pdf','application/pdf','files/other.pdf')")
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(2,NULL,'Unverified','')")
        self.manifest.update(allowMissing=True,files=[f for f in self.manifest['files'] if 'ATTACH01' not in f['path']])
        self.run_job('import')
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='ATTACH01'").fetchone())
        self.assertEqual(path.read_bytes(), b'Another paper')

    def test_partial_checks_existing_bytes_even_when_source_is_missing(self):
        self.resolve()
        self.run_job('import')
        key = 'ATTACH01'
        file = self.data / self.dst.execute('SELECT path FROM attachments WHERE id=?', (key,)).fetchone()[0]
        self.manifest['files'] = [entry for entry in self.manifest['files'] if key not in entry['path']]
        self.manifest['allowMissing'] = True
        report = self.run_job('import')
        row = next(r for r in report['records'] if r['key'] == key)
        self.assertEqual(row['status'], 'missing')
        self.assertIn('destinationSHA256', row)
        self.assertEqual(report['verified']['files'], 4)
        file.write_bytes(b'edited on the NAS')
        row = next(r for r in self.run_job('import')['records'] if r['key'] == key)
        self.assertEqual((row['status'], row['destinationSHA256']), ('missing', engine.digest_file(file)))

    def test_partial_keeps_local_file_and_moved_placeholder(self):
        self.manifest['allowMissing'] = True
        self.run_job('import')
        local = self.data / 'files' / 'nas-upload.pdf'
        local.write_bytes(b'local user upload')
        with self.dst:
            self.dst.execute(
                "INSERT INTO attachments(id,item_id,name,mime,path) VALUES('ATTACH02','PAPER001','local.pdf','application/pdf','files/nas-upload.pdf')"
            )
            self.dst.execute(
                'INSERT INTO items(id,data,updated) VALUES(\'OTHER001\',\'{"itemType":"document","title":"Local parent"}\',\'now\')'
            )
            self.dst.execute(
                "UPDATE items SET data=json_set(data,'$.parentItem','OTHER001') WHERE id='LINKED01'"
            )
        self.resolve()
        full = self.run_job('import')
        self.assertEqual(full['verified']['files'], 3)
        self.assertEqual(full['preserved']['files'], 2)
        readable = self.dst.execute("SELECT path FROM attachments WHERE id='ATTACH02'").fetchone()[0]
        self.assertEqual((self.data / readable).read_bytes(), b'local user upload')
        self.assertEqual(
            self.dst.execute("SELECT item_id FROM attachments WHERE id='LINKED01'").fetchone()[0], 'OTHER001'
        )
        self.assertEqual(self.run_job('import')['preserved']['files'], 2)

    def use_local_profile(self):
        # These scenarios edit both the catalog and attachments in one profile.
        # An anonymous catalog's hash would change with each metadata edit.
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute('CREATE TABLE IF NOT EXISTS settings(setting TEXT,key TEXT,value)')
            db.execute("INSERT OR REPLACE INTO settings VALUES('account','localUserKey','LOCAL222')")
        next(f for f in self.manifest['files'] if f['path']=='zotero.sqlite')['size'] = self.input.stat().st_size

    def test_three_way_file_reimport_continues_past_conflicts_and_retains_common_baseline(self):
        self.use_local_profile()
        self.manifest['allowMissing'] = True
        primary = self.source / 'storage/ATTACH01/paper.pdf'
        image = self.source / 'storage/IMG00001/tree.png'
        book = self.source / 'storage/ENTRY001' / 'book.epub'
        book.parent.mkdir()
        book.write_bytes(b'original book')
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(33,2,1,'ENTRY001','2024-01-01','2024-01-01')")
            db.execute("INSERT INTO itemAttachments(itemID,parentItemID,path,linkMode,contentType) VALUES(33,1,'storage:book.epub',0,'application/epub+zip')")
        self.manifest['files'].append(dict(path=book.relative_to(self.source).as_posix(),size=book.stat().st_size))
        def refresh():
            for entry in self.manifest['files']:
                entry['size'] = (self.source / entry['path']).stat().st_size
        def stored(key):
            return self.data / self.dst.execute('SELECT path FROM attachments WHERE id=?', (key,)).fetchone()[0]
        refresh()
        self.run_job('import')
        original = stored('ATTACH01')
        original.write_bytes(b'local paper')
        primary.write_bytes(b'desktop paper')
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(40,3,1,'FILENOTE','2024-01-01','2024-01-02')")
            db.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(40,2,'Attachment note','Attachment note')")
            db.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(41,3,1,'BOOKNOTE','2024-01-01','2024-01-02')")
            db.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(41,33,'EPUB note','EPUB note')")
        image.write_bytes(b'new picture')
        stored('ENTRY001').write_bytes(b'local book')
        refresh()
        rows = {r['key']: r for r in self.run_job('import')['records']}
        self.assertIn('Review required', rows['ATTACH01']['reason'])
        self.assertEqual(rows['FILENOTE']['status'], 'verified')
        self.assertEqual(rows['BOOKNOTE']['status'], 'verified')
        self.assertIn('different contents', rows['ANNOT001']['reason'])
        self.assertEqual(rows['ENTRY001']['reason'], 'Kept file edited on NAS')
        self.assertEqual(rows['IMG00001']['status'], 'verified')
        self.assertEqual(stored('IMG00001').read_bytes(), b'new picture')
        self.assertEqual(stored('ATTACH01').read_bytes(), b'local paper')
        self.assertEqual(stored('ENTRY001').read_bytes(), b'local book')
        # A new worker invocation sees the original common version, until the two agree again.
        self.assertIn('Review required', next(r['reason'] for r in self.run_job('import')['records'] if r['key']=='ATTACH01'))
        primary.write_bytes(b'local paper')
        refresh()
        self.assertEqual(next(r['status'] for r in self.run_job('import')['records'] if r['key']=='ATTACH01'), 'verified')
        primary.write_bytes(b'next paper')
        refresh()
        self.run_job('import')
        self.assertEqual(stored('ATTACH01').read_bytes(), b'next paper')
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.parentItem') FROM items WHERE id='ANNOT001'").fetchone(), ('ATTACH01',))
        self.assert_working_files_only()

    def test_desktop_format_change_keeps_primary_annotation_and_export_consistent(self):
        from export_zotero import export_library
        self.use_local_profile()
        self.manifest.update(allowMissing=True, renameSourceFiles=False)
        self.run_job('import')
        primary = self.source / 'storage/ATTACH01/paper.pdf'
        with zipfile.ZipFile(primary, 'w') as archive:
            archive.writestr('mimetype', 'application/epub+zip')
        for filename, mime in [('paper.pdf', 'application/epub+zip'), ('paper.epub', 'application/pdf'),
                               ('paper.epub', 'application/epub+zip')]:
            with self.subTest(filename=filename, mime=mime):
                primary = primary.rename(primary.with_name(filename))
                with contextlib.closing(sqlite3.connect(self.input)) as db, db:
                    db.execute("UPDATE itemAttachments SET path=?,contentType=? WHERE itemID=2", ('storage:'+filename, mime))
                self.manifest['files'] = [dict(path=p.relative_to(self.source).as_posix(), size=p.stat().st_size)
                                          for p in self.source.rglob('*') if p.is_file()]
                self.review_duplicates()
                report = self.run_job('import')
                row = next(r for r in report['records'] if r['key']=='ATTACH01')
                self.assertEqual(row['status'], 'preserved')
                self.assertIn('attachment format', row['reason'])
                self.assertEqual(self.dst.execute("SELECT data->>'$.parentItem' FROM items WHERE id='ANNOT001'").fetchone(),
                                 ('ATTACH01',))
                name, media, path = self.dst.execute("SELECT name,mime,path FROM attachments WHERE id='ATTACH01'").fetchone()
                self.assertEqual((name, media, (self.data/path).read_bytes()), ('paper.pdf', 'application/pdf', b'%PDF-local'))
        out = self.data.parent/'Desktop'
        export_library(self.data, out)
        with contextlib.closing(sqlite3.connect(out/'zotero.sqlite')) as db:
            key, path, mime = db.execute("""SELECT i.key,a.path,a.contentType FROM items i JOIN itemAttachments a USING(itemID)
                JOIN itemAnnotations n ON n.parentItemID=a.itemID""").fetchone()
            self.assertEqual((path, mime), ('storage:paper.pdf', 'application/pdf'))
            self.assertEqual((out/'storage'/key/'paper.pdf').read_bytes(), b'%PDF-local')

    def test_bundle_reimport_compares_companion_contents_and_verifies_published_bytes(self):
        folder = self.source / 'storage/ATTACH01'
        companion = folder / 'data.csv'
        companion.write_bytes(b'one')
        (folder / 'supplement.epub').write_bytes(b'book')
        self.manifest['files'].extend([dict(path='storage/ATTACH01/data.csv',size=3),
                                       dict(path='storage/ATTACH01/supplement.epub',size=4)])
        self.manifest['allowMissing'] = True
        self.run_job('import')
        def working():
            return self.data / self.working_members(self.dst, 'ATTACH01')['data.csv']
        original = working()
        companion.write_bytes(b'two')
        self.run_job('import')
        self.assertEqual(working(), original)
        self.assertEqual(working().read_bytes(), b'two')
        ebook = self.manifest['files'].pop()
        row = next(r for r in self.run_job('import')['records'] if r['key'] == 'ATTACH01')
        self.assertIn('omits existing companions', row['reason'])
        self.assertIn('supplement.epub', self.working_members(self.dst, 'ATTACH01'))
        self.manifest['files'].append(ebook)
        working().write_bytes(b'nas')
        companion.write_bytes(b'new')
        row = next(r for r in self.run_job('import')['records'] if r['key'] == 'ATTACH01')
        self.assertIn('Review required', row['reason'])
        self.assertNotEqual(row['local'], row['incoming'])
        self.assertEqual(working().read_bytes(), b'nas')
        self.assert_working_files_only()

    def test_partial_after_legacy_cli(self):
        self.seed_legacy_library()
        self.manifest['allowMissing'] = True
        partial = self.run_job('import')
        self.assertEqual(partial['verified']['files'], 2)
        self.assertEqual({r['key'] for r in partial['missing']}, {'ATTACH02', 'ATTACH03', 'LINKED01'})
        self.assertEqual(partial['verified']['notes'], 2)
        self.assertEqual(self.dst.execute("SELECT name,mime FROM attachments WHERE id='ATTACH03'").fetchone(),
                         ('index.html.zip', 'application/zip'))
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='ATTACH03'").fetchone())
        self.resolve()
        full = self.run_job('import')
        self.assertEqual(full['verified'], {'files': 5, 'notes': 2, 'annotations': 1})

    def test_plain_pdf_upgrade_retains_companions_and_round_trips_nested_layout(self):
        from export_zotero import export_library
        from desktop_test_fixture import TARGET

        self.use_local_profile()
        key = 'ATTACHAB'
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute('UPDATE itemAttachments SET parentItemID=NULL WHERE itemID IN (3,6)')
            db.executemany('UPDATE items SET key=? WHERE key=?',
                           [(key, 'ATTACH01'), ('PAPERABC', 'PAPER001'), ('ANNOTABC', 'ANNOT001')])
        (self.source / 'storage/ATTACH01').rename(self.source / 'storage' / key)

        def manifest(folder):
            return [{'path': f.relative_to(folder).as_posix(), 'size': f.stat().st_size}
                    for f in folder.rglob('*') if f.is_file()]

        self.manifest.update(allowMissing=True, files=manifest(self.source))
        self.run_job('import')
        mime, current = self.dst.execute('SELECT mime,path FROM attachments WHERE id=?', (key,)).fetchone()
        self.assertEqual(mime, 'application/pdf')
        self.assertTrue(current.startswith('files/2024/Smith'))
        primary = self.data / current
        root = self.source / 'storage' / key
        (root / 'article').mkdir()
        (root / 'paper.pdf').rename(root / 'article/paper.pdf')
        companions = {'article/' + primary.name: b'different PDF using the assigned name',
                      'article/' + primary.stem.upper() + ' [ATTACHAB].PDF/note.txt': b'directory collision',
                      'data/tables/results.csv': b'1,2,3\n', '.assets/graph.png': b'figure', 'literal%ZB64': b'bytes'}
        for name, contents in companions.items():
            member = root / name
            member.parent.mkdir(parents=True, exist_ok=True)
            member.write_bytes(contents)
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute("UPDATE itemAttachments SET path='storage:article/paper.pdf' WHERE itemID=2")
        self.manifest['files'] = manifest(self.source)
        needed = {entry['path'] for entry in self.run_job('scan')['needed']}
        self.assertTrue({'storage/' + key + '/' + name for name in companions} <= needed)
        imported = self.run_job('import')
        self.assertEqual(imported['verified']['annotations'], 1)
        row = self.dst.execute('SELECT primary_path,source_sha256 FROM zotero_pdf_working WHERE id=?', (key,)).fetchone()
        self.assertEqual(row[0], 'article/paper.pdf')
        self.assertRegex(row[1], r'^[0-9a-f]{64}$')
        members = self.working_members(self.dst, key)
        self.assertEqual({name: (self.data / path).read_bytes() for name, path in members.items()}, companions)
        primary = self.data / self.dst.execute('SELECT path FROM attachments WHERE id=?', (key,)).fetchone()[0]
        self.assertTrue(primary.name.endswith(' [ATTACHAB-2].pdf'), primary.name)
        self.assertEqual(primary.read_bytes(), b'%PDF-local')
        self.assert_working_files_only()
        for _ in range(2):
            self.assertEqual(self.run_job('import')['verified'], imported['verified'])
            self.assertEqual(self.working_members(self.dst, key), members)
            self.assert_working_files_only()

        primary.write_bytes(b'%PDF-edited')
        edited_member = 'data/tables/results.csv'
        companions[edited_member] = b'4,5,6\n'
        (self.data / members[edited_member]).write_bytes(companions[edited_member])
        old_source = self.run_job('import')
        row = next(r for r in old_source['records'] if r['key'] == key and r['kind'] == 'files')
        self.assertEqual(row['status'], 'preserved')

        export = self.data.parent / 'Desktop'
        export_library(self.data, export)
        with contextlib.closing(sqlite3.connect(export / 'zotero.sqlite')) as db:
            external, path = db.execute("""SELECT p.key,a.path FROM itemAnnotations n
                JOIN itemAttachments a ON a.itemID=n.parentItemID JOIN items p ON p.itemID=a.itemID""").fetchone()
        self.assertEqual(external, key)
        self.assertEqual(path, 'storage:article/' + primary.name)
        expected = {**companions, 'article/' + primary.name: b'%PDF-edited'}
        files = export / 'storage' / external
        self.assertEqual({f.relative_to(files).as_posix(): f.read_bytes() for f in files.rglob('*') if f.is_file()}, expected)

        export_manifest = {'files': manifest(export), 'allowMissing': True}
        report = engine.execute('import', export, self.data, export_manifest)
        self.assertEqual(report['verified']['annotations'], 1)
        row = next(r for r in report['records'] if r['key'] == key and r['kind'] == 'files')
        self.assertEqual(row['status'], 'verified')
        self.assertEqual(engine.digest_file(primary), row['destinationSHA256'])
        self.assertEqual(self.dst.execute("SELECT id FROM zotero_pdf_working").fetchall(), [(key,)])
        self.assertEqual(self.working_members(self.dst, key), members)
        self.assert_working_files_only()
        fresh = self.data.parent / 'restored'
        fresh.mkdir()
        with contextlib.closing(sqlite3.connect(fresh / 'library.sqlite')) as db:
            db.executescript(TARGET)
            result = engine.execute('import', export, fresh, export_manifest)
            self.assertEqual(result['verified']['annotations'], 1)
            named, = db.execute('SELECT path FROM attachments WHERE id=?', (external,)).fetchone()
            self.assertEqual((fresh / named).read_bytes(), b'%PDF-edited')
            self.assertEqual({name: (fresh / path).read_bytes() for name, path in self.working_members(db, external).items()},
                             companions)

    def working_members(self, db, key):
        return dict(db.execute('SELECT member,path FROM zotero_pdf_members WHERE id=?', (key,)))

    def assert_working_files_only(self):
        registered = {self.data / path for path, in self.dst.execute(
            'SELECT path FROM attachments UNION ALL SELECT path FROM zotero_pdf_members')}
        self.assertEqual({path for path in (self.data / 'files').rglob('*') if path.is_file()}, registered)

    def test_import_rollback_removes_only_unchanged_publications(self):
        self.resolve()
        files = self.data / 'files'
        paths = {}
        independent = self.data / 'independent'

        def reject_publication():
            for key in ('ATTACH01', 'LINKED01', 'IMG00001', 'ATTACH02'):
                paths[key], = files.glob('import-' + key + '-*')
            # An editor's atomic save and an in-place write can both keep the original length.
            replacement = self.data / 'save.tmp'
            replacement.write_bytes(b'%PDF-other')
            replacement.replace(paths['ATTACH01'])
            paths['LINKED01'].write_bytes(b'local edit!')
            # A separately owned hardlink may even contain identical bytes.
            independent.write_bytes(paths['IMG00001'].read_bytes())
            saved_link = self.data / 'saved-link'
            saved_link.hardlink_to(independent)
            saved_link.replace(paths['IMG00001'])
            raise RuntimeError('publication declined')

        with self.assertRaisesRegex(RuntimeError, 'publication declined'):
            engine.execute_single('import', self.source, self.data, self.manifest, 1,
                                  before_commit=reject_publication)
        self.assertFalse(self.dst.execute('SELECT 1 FROM attachments').fetchone())
        self.assertEqual(paths['ATTACH01'].read_bytes(), b'%PDF-other')
        self.assertEqual(paths['LINKED01'].read_bytes(), b'local edit!')
        self.assertTrue(paths['IMG00001'].samefile(independent))
        self.assertEqual(independent.read_bytes(), b'picture bytes')
        self.assertFalse(paths['ATTACH02'].exists())

    def test_webdav_bundle_publishes_only_editable_files_and_rolls_back_failed_publication(self):
        package = self.webdav_dir / 'ATTACH02.zip'
        companions = {'supplements/v1.csv': b'experiment', 'supplements/e\u0301.txt': b'original Unicode spelling',
                      '.zotero-reader-state': b'existing package member'}
        with zipfile.ZipFile(package, 'a') as archive:
            for member, contents in companions.items():
                archive.writestr(member, contents)
        companions['.zotero-ft-cache'] = b'cache'
        self.resolve()
        with patch.object(engine, 'verify_note_rows', side_effect=RuntimeError('forced rollback')):
            with self.assertRaisesRegex(RuntimeError, 'forced rollback'):
                self.run_job('import')
        self.assertFalse(any(path.is_file() for path in (self.data / 'files').rglob('*')))
        self.assertFalse(self.dst.execute('SELECT 1 FROM attachments').fetchone())
        first = self.run_job('import')
        source, md5, current = self.dst.execute("""SELECT b.source_sha256,b.source_md5,a.path FROM zotero_pdf_working b
            JOIN attachments a USING(id) WHERE b.id='ATTACH02'""").fetchone()
        self.assertEqual(source, engine.digest_file(package))
        self.assertEqual(md5, engine.digest_file(package, 'md5'))
        self.assertEqual((self.data / current).read_bytes(), b'%PDF-remote')
        members = self.working_members(self.dst, 'ATTACH02')
        self.assertEqual({name: (self.data / path).read_bytes() for name, path in members.items()}, companions)
        self.assertEqual(self.run_job('import')['verified'], first['verified'])
        self.assert_working_files_only()

    def test_webdav_zip_with_only_a_primary_retains_its_relative_directory(self):
        from export_zotero import export_library

        package = self.webdav_dir / 'ATTACH02.zip'
        with zipfile.ZipFile(package, 'w') as archive:
            archive.writestr('nested/remote.pdf', b'%PDF-remote')
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute("UPDATE itemAttachments SET path='storage:nested/remote.pdf' WHERE itemID=(SELECT itemID FROM items WHERE key='ATTACH02')")
        self.resolve()
        self.run_job('import')
        self.assertEqual(self.dst.execute("SELECT primary_path FROM zotero_pdf_working WHERE id='ATTACH02'").fetchone(),
                         ('nested/remote.pdf',))
        self.assertEqual(self.working_members(self.dst, 'ATTACH02'), {})
        self.assertIsNone(self.dst.execute("SELECT 1 FROM zotero_pdf_working WHERE id='ATTACH01'").fetchone())
        self.assert_working_files_only()
        output = self.data.parent / 'Desktop'
        export_library(self.data, output)
        external, = self.dst.execute("SELECT desktop FROM zotero_desktop_keys WHERE kind='items' AND source='ATTACH02'").fetchone()
        directory = output / 'storage' / external / 'nested'
        self.assertEqual([file.read_bytes() for file in directory.iterdir()], [b'%PDF-remote'])

    def test_pdf_bundle_import_rejects_unrepresentable_companions_before_publication(self):
        package = self.webdav_dir / 'ATTACH02.zip'
        original = package.read_bytes()
        cases = [
            (('data', 'data/observations.csv'), 'paths collide between a file and a directory'),
            (('e\u0301/first.txt', 'é/second.txt'), 'paths collide after Unicode normalization'),
        ]
        for members, reason in cases:
            with self.subTest(members=members):
                package.write_bytes(original)
                with zipfile.ZipFile(package, 'a') as archive:
                    for name in members:
                        archive.writestr(name, 'fixture')
                expected = package.read_bytes()
                self.resolve()
                with self.assertRaisesRegex(engine.shared.ImportProblem, reason):
                    self.run_job('import')
                self.assertEqual(package.read_bytes(), expected)
                self.assertFalse(self.dst.execute('SELECT 1 FROM attachments').fetchone())
                self.assertFalse(any((self.data / 'files').iterdir()))

    def test_pdf_bundle_import_preserves_valid_names_on_a_case_sensitive_source(self):
        package = self.webdav_dir / 'ATTACH02.zip'
        with zipfile.ZipFile(package, 'a') as archive:
            archive.writestr('aux.txt', 'a valid Zotero companion')
            archive.writestr('assets/notes.txt', 'lowercase')
            archive.writestr('ASSETS/NOTES.txt', 'uppercase')
        self.resolve()
        self.run_job('import')
        primary, = self.dst.execute("SELECT path FROM attachments WHERE id='ATTACH02'").fetchone()
        self.assertEqual((self.data / primary).read_bytes(), b'%PDF-remote')
        self.assertEqual({name: (self.data / path).read_bytes() for name, path in self.working_members(self.dst, 'ATTACH02').items()},
                         {'.zotero-ft-cache': b'cache', 'aux.txt': b'a valid Zotero companion',
                          'assets/notes.txt': b'lowercase', 'ASSETS/NOTES.txt': b'uppercase'})
        self.assert_working_files_only()

    def test_archived_pdf_migration_keeps_keys_labels_and_ordinary_files(self):
        self.manifest['allowMissing'] = True
        self.run_job('import')
        old, = self.dst.execute("SELECT path FROM attachments WHERE id='ATTACH01'").fetchone()
        (self.data / old).unlink()
        archive = self.data / 'files' / 'legacy.zip'
        with zipfile.ZipFile(archive, 'w') as z:
            z.writestr('nested/paper.pdf', b'%PDF-local')
            z.writestr('metadata.json', b'{}')
        with self.dst:
            self.dst.execute("UPDATE attachments SET name='paper.pdf.zip',mime='application/zip',path='files/legacy.zip' WHERE id='ATTACH01'")
            self.dst.execute("UPDATE items SET data=json_set(data,'$.title','My label','$.contentType','application/zip','$.filename','paper.pdf.zip') WHERE id='ATTACH01'")
            self.dst.execute("UPDATE zotero_directory_files SET path='files/legacy.zip',sha256=? WHERE id='ATTACH01'", (engine.digest_file(archive),))
            engine.shared.record_zip_format(self.dst, 'ATTACH01', 'nested/paper.pdf', 'application/pdf')
        self.assertEqual(engine.pdf_bundle.migrate(self.dst, self.data), 1)
        self.assertEqual(engine.pdf_bundle.migrate(self.dst, self.data), 0)
        self.assertFalse(engine.pdf_naming.drain(self.dst, self.data)['errors'])
        path, mime, original = self.dst.execute(
            "SELECT a.path,a.mime,b.primary_path FROM attachments a JOIN zotero_pdf_working b USING(id) WHERE a.id='ATTACH01'").fetchone()
        self.assertEqual(path, 'files/2024/Smith and Institute - 2024 - Research paper [paper].pdf')
        self.assertEqual(mime, 'application/pdf')
        self.assertEqual((self.data / path).read_bytes(), b'%PDF-local')
        self.assertEqual(original, 'nested/paper.pdf')
        self.assertFalse(archive.exists())
        companion = self.working_members(self.dst, 'ATTACH01')['metadata.json']
        self.assertEqual((self.data / companion).read_bytes(), b'{}')
        self.assert_working_files_only()
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.title') FROM items WHERE id='ATTACH01'").fetchone(), ('My label',))
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.parentItem') FROM items WHERE id='ANNOT001'").fetchone(), ('ATTACH01',))

    def test_equal_primary_with_different_supplements_keeps_both_attachments(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy')
        files = self.data / 'files'
        files.mkdir()
        (files / 'existing.pdf').write_bytes(b'%PDF-local')
        with self.dst:
            self.dst.execute("INSERT INTO attachments VALUES('OLDPDF01','DEST0001','local.pdf','application/pdf','files/existing.pdf')")
        for key, name, caption in [('ATTACH01', 'paper.pdf', b'first'), ('ATTACH02', 'remote.pdf', b'second')]:
            folder = self.source / 'storage' / key
            folder.mkdir(exist_ok=True)
            (folder / name).write_bytes(b'%PDF-local')
            (folder / 'caption.txt').write_bytes(caption)
        self.manifest['files'] = [{'path': p.relative_to(self.source).as_posix(), 'size': p.stat().st_size}
                                  for p in self.source.rglob('*') if p.is_file()]
        self.manifest['allowMissing'] = True
        self.review_duplicates()
        self.run_job('import')
        rows = dict(self.dst.execute("SELECT a.id,b.path FROM attachments a JOIN zotero_pdf_members b USING(id) WHERE a.item_id='DEST0001'"))
        self.assertEqual(len(rows), 2)
        captions = {key: (self.data / path).read_bytes() for key, path in rows.items()}
        self.assertEqual(set(captions.values()), {b'first', b'second'})
        parent, = self.dst.execute("SELECT json_extract(data,'$.parentItem') FROM items WHERE id='ANNOT001'").fetchone()
        self.assertEqual(captions[parent], b'first')

        # A later import must skip the first same-primary candidate and reuse the group whose
        # live companion contents match, including changes made directly on the NAS.
        second, = (key for key in captions if key != parent)
        (self.data / rows[second]).write_bytes(b'edited')
        source = self.source / 'storage' / 'ATTACH04'
        source.mkdir()
        (source / 'duplicate.pdf').write_bytes(b'%PDF-local')
        (source / 'caption.txt').write_bytes(b'edited')
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute("""INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified)
                VALUES(70,2,1,'ATTACH04','2025-01-01','2025-01-02')""")
            db.execute("""INSERT INTO itemAttachments(itemID,parentItemID,path,linkMode,contentType)
                VALUES(70,1,'storage:duplicate.pdf',0,'application/pdf')""")
        self.manifest['files'] = [{'path': p.relative_to(self.source).as_posix(), 'size': p.stat().st_size}
                                  for p in self.source.rglob('*') if p.is_file() and not {'ATTACH01', 'ATTACH02'} & set(p.parts)]
        self.review_duplicates()
        merged = self.run_job('import')
        record = next(r for r in merged['records'] if r['kind'] == 'files' and r['key'] == 'ATTACH04')
        self.assertEqual(record['targetKey'], second)
        self.assertEqual((self.data / rows[second]).read_bytes(), b'edited')
        self.assert_working_files_only()
