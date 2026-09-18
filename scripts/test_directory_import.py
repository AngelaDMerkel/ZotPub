"""Regression tests for verified browser folder imports."""

import contextlib
import json
import shutil
import sqlite3
import unittest
import zipfile
from unittest.mock import patch

import directory_import as engine
import test_import_zotero as legacy


class DirectoryImport(unittest.TestCase):
    def setUp(self):
        fixture = legacy.LibraryImport()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        self.fixture = fixture
        self.source, self.data = fixture.options.source, fixture.options.data
        self.dst = fixture.dst
        with contextlib.closing(sqlite3.connect(fixture.input)) as db, db:
            db.execute('DELETE FROM items WHERE libraryID=2')
            db.execute('DELETE FROM libraries WHERE libraryID=2')
            for i, typeid, key in [
                (10, 3, 'SOLE0001'),
                (11, 2, 'IMG00001'),
                (12, 2, 'HIDDEN01'),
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
            db.execute(
                "INSERT INTO itemAttachments(itemID,parentItemID,path,linkMode,contentType) VALUES(12,13,'storage:missing.pdf',0,'application/pdf')"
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

    def resolve(self):
        folder = self.source / 'resolutions'
        folder.mkdir(exist_ok=True)
        for key in ('ATTACH02', 'ATTACH03', 'LINKED01'):
            kind = 'linked' if key == 'LINKED01' else 'webdav'
            p = folder / (key + ('.file' if kind == 'linked' else '.zip'))
            if kind == 'webdav':
                shutil.copyfile(self.fixture.options.webdav_dir / (key + '.zip'), p)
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
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as db, db:
            db.execute("INSERT INTO fields(fieldID,fieldName) VALUES(8,'DOI')")
            db.execute('INSERT INTO itemDataValues(valueID,value) VALUES(20,?)', (value,))
            db.execute('INSERT INTO itemData(itemID,fieldID,valueID) VALUES(1,8,20)')
        for entry in self.manifest['files']:
            if entry['path'] == 'zotero.sqlite':
                entry['size'] = self.fixture.input.stat().st_size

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

    def test_attachment_baseline_preserves_removals_on_enable_and_upgrade(self):
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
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

    def test_mounted_replay_remembers_an_already_matching_license(self):
        self.manifest['allowMissing'] = True
        self.run_job('import')
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.rights','License') WHERE id='ATTACH01'")
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute("INSERT INTO fields(fieldID,fieldName) VALUES(11,'rights')")
            src.execute("INSERT INTO itemDataValues(valueID,value) VALUES(21,'License')")
            src.execute("INSERT INTO itemData(itemID,fieldID,valueID) VALUES(2,11,21)")
        self.fixture.run_import()
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_remove(data,'$.rights') WHERE id='ATTACH01'")
        self.fixture.run_import()
        self.assertIsNone(self.dst.execute("SELECT json_extract(data,'$.rights') FROM items WHERE id='ATTACH01'").fetchone()[0])

    def test_same_key_attachment_accepts_new_metadata_once(self):
        self.manifest['allowMissing'] = True
        self.run_job('import')
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(2,NULL,'New PDF note','')")
            src.execute('INSERT INTO itemTags(itemID,tagID,type) VALUES(2,1,0)')
        self.fixture.run_import()
        def attachment():
            return json.loads(self.dst.execute("SELECT data FROM items WHERE id='ATTACH01'").fetchone()[0])
        modified = attachment()['dateModified']
        self.assertGreater(modified, '2024-07-02T14:00:00Z')
        self.assertEqual(self.dst.execute("SELECT updated FROM items WHERE id='ATTACH01'").fetchone(), (modified,))
        self.fixture.run_import()
        self.assertEqual(attachment()['dateModified'], modified)
        self.assertEqual(attachment()['note'], 'New PDF note')
        self.assertEqual(attachment()['tags'][0]['tag'], 'Research')
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_remove(data,'$.note','$.tags') WHERE id='ATTACH01'")
        self.run_job('import')
        self.assertNotIn('note', attachment())
        self.assertNotIn('tags', attachment())
        self.assertNotIn('dc:replaces', attachment().get('relations', {}))

    def test_same_key_different_pdf_holds_annotations_in_both_importers(self):
        self.local_reference('PAPER001')
        path = self.data / 'files' / 'nas.pdf'
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(b'different PDF')
        with self.dst:
            self.dst.execute("INSERT INTO attachments VALUES('ATTACH01','PAPER001','nas.pdf','application/pdf','files/nas.pdf')")
        self.manifest['allowMissing'] = True
        self.assertEqual(self.run_job('import')['preserved']['annotations'], 1)
        self.assertEqual(self.fixture.run_import()['attachment_errors'], 1)
        self.assertFalse(self.dst.execute("SELECT 1 FROM items WHERE id='ANNOT001'").fetchone())

    def test_import_respects_note_receipt_after_a_merge_rewrites_its_links(self):
        self.consolidate_imported_file()
        note = 'zotero://open-pdf/library/items/ATTACH01'
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(2,NULL,?,'')", (note,))
        with self.dst:
            engine.duplicates.remember(self.dst, 'ATTACH01', 'attachment-note', [engine.duplicates.scalar_receipt('note', note)])
            self.dst.execute("UPDATE items SET data=json_set(data,'$.note','Local edit') WHERE id='KEEPFILE'")
        self.run_job('import')
        self.fixture.run_import()
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.note') FROM items WHERE id='KEEPFILE'").fetchone()[0], 'Local edit')

    def test_repacked_merged_snapshot_verifies_by_member_contents(self):
        self.resolve()
        self.manifest['resolutions'].pop('LINKED01')
        self.manifest['allowMissing'] = True
        self.run_job('import')
        with self.dst:
            path, = self.dst.execute("SELECT path FROM attachments WHERE id='ATTACH03'").fetchone()
            self.dst.execute("UPDATE attachments SET id='KEEPHTML',path='files/legacy.zip' WHERE id='ATTACH03'")
            self.dst.execute("UPDATE items SET id='KEEPHTML',data=json_set(data,'$.relations',json(?)) WHERE id='ATTACH03'",
                             (json.dumps({'dc:replaces': 'http://zotero.org/users/1/items/ATTACH03'}),))
        with zipfile.ZipFile(self.data / path) as src, zipfile.ZipFile(self.data / 'files/legacy.zip', 'w') as dst:
            for name in reversed(src.namelist()):
                dst.writestr(name, src.read(name))
        self.assertEqual(self.run_job('import')['verified']['files'], 4)
        self.assertEqual(self.fixture.run_import()['attachment_errors'], 0)

    def test_missing_survivor_holds_only_its_file_family(self):
        self.consolidate_imported_file()
        path, = self.dst.execute("SELECT path FROM attachments WHERE id='KEEPFILE'").fetchone()
        (self.data / path).unlink()
        report = self.run_job('import')
        self.assertTrue(report['verified']['notes'])
        self.assertEqual(report['preserved']['annotations'], 1)
        self.assertFalse(self.dst.execute("SELECT 1 FROM items WHERE id='ANNOT001'").fetchone())

    def test_mounted_verification_rechecks_file_identity_after_hashing(self):
        self.consolidate_imported_file()
        original = engine.shared.verify_source_files
        def replace_after_check(options, src, dst, library, plan):
            self.assertFalse(dst.in_transaction)
            checked = original(options, src, dst, library, plan)
            _, path, _ = checked['ATTACH01']
            (self.data / path).write_bytes(b'changed after comparison')
            return checked
        with patch.object(engine.shared, 'verify_source_files', replace_after_check):
            self.assertEqual(self.fixture.run_import()['attachment_errors'], 1)
        self.assertFalse(self.dst.execute("SELECT 1 FROM items WHERE id='ANNOT001'").fetchone())

    def test_mounted_import_retries_if_verified_alias_disappears(self):
        self.consolidate_imported_file()
        verify = engine.shared.verify_source_files
        def remove_alias(options, src, dst, library, plan):
            checked = verify(options, src, dst, library, plan)
            with self.dst:
                self.dst.execute("UPDATE items SET data=json_remove(data,'$.relations') WHERE id='KEEPFILE'")
            return checked
        with patch.object(engine.shared, 'verify_source_files', remove_alias):
            with self.assertRaisesRegex(engine.shared.ImportProblem, 'Retry the import'):
                self.fixture.run_import()
        self.assertFalse(self.dst.execute("SELECT 1 FROM items WHERE id='ANNOT001'").fetchone())

    def test_new_mounted_reference_points_highlights_at_verified_file(self):
        self.consolidate_imported_file()
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(80,1,1,'NEWPAPER','2025-01-01','2025-01-01')")
            src.execute('UPDATE itemAttachments SET parentItemID=80 WHERE itemID=2')
        self.fixture.run_import()
        data = json.loads(self.dst.execute("SELECT data FROM items WHERE id='NEWPAPER'").fetchone()[0])
        self.assertEqual(data['annotations'][0]['parentItem'], 'KEEPFILE')

    def test_mounted_import_ignores_metadata_from_trashed_source_parent(self):
        self.consolidate_imported_file()
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute('INSERT INTO deletedItems(itemID) VALUES(1)')
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(2,NULL,'Discarded','')")
        self.fixture.run_import()
        data = json.loads(self.dst.execute("SELECT data FROM items WHERE id='KEEPFILE'").fetchone()[0])
        self.assertFalse(data.get('note'))

    def test_mounted_highlight_waits_for_the_correct_placeholder_owner(self):
        self.local_reference('PAPER001')
        self.local_reference('OTHER001')
        self.local_reference('ATTACH01', itemType='attachment', parentItem='OTHER001')
        self.fixture.run_import()
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='ANNOT001'").fetchone())
        self.assertIsNone(self.dst.execute("SELECT 1 FROM attachments WHERE id='ATTACH01'").fetchone())
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.parentItem','PAPER001') WHERE id='ATTACH01'")
        self.fixture.run_import()
        self.assertEqual(self.dst.execute("SELECT json_extract(data,'$.parentItem') FROM items WHERE id='ANNOT001'").fetchone(), ('ATTACH01',))

    def test_mounted_highlights_cannot_attach_to_a_book_with_a_retired_pdf_key(self):
        self.consolidate_imported_file()
        self.local_reference('ATTACH01', itemType='book')
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(81,4,1,'FRESHANN','2025-01-01','2025-01-01')")
            src.execute("UPDATE items SET key='OLDANNOT' WHERE itemID=9")
            src.execute("UPDATE itemAnnotations SET itemID=81 WHERE itemID=9")
        self.fixture.run_import()
        self.assertFalse(self.dst.execute("SELECT 1 FROM items WHERE id='FRESHANN'").fetchone())

    def test_changed_retired_file_holds_annotations_in_both_importers(self):
        self.consolidate_imported_file()
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(80,3,1,'NEWNOTE1','2025-01-01','2025-01-01')")
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(80,1,'zotero://open-pdf/library/items/ATTACH01','New')")
        pdf = self.source / 'storage' / 'ATTACH01' / 'paper.pdf'
        relative = pdf.relative_to(self.source).as_posix()
        entry = next(f for f in self.manifest['files'] if f['path'] == relative)
        self.manifest['files'].remove(entry)
        pdf.unlink()
        partial = self.run_job('import')
        self.assertEqual(partial['preserved']['annotations'], 1)
        self.assertEqual(partial['verified']['files'] + partial['preserved']['files'] + len(partial['missing']),
                         partial['counts']['documents'] + partial['counts']['embeddedImages'])
        self.manifest['files'].append(entry)
        pdf.write_bytes(b'%PDF-other')
        report = self.run_job('import')
        self.assertEqual(report['preserved']['annotations'], 1)
        self.assertEqual(self.fixture.run_import()['attachment_errors'], 1)
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='ANNOT001'").fetchone())
        pdf.write_bytes(b'%PDF-local')
        self.assertEqual(self.fixture.run_import()['attachment_errors'], 0)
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

    def test_known_alias_routes_children_after_type_change(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy')
        self.manifest['allowMissing'] = True
        self.run_job('import')
        with self.dst:
            self.dst.execute("UPDATE items SET data=json_set(data,'$.itemType','book') WHERE id='DEST0001'")
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(72,3,1,'NEWNOTE2','2025-04-01','2025-04-01')")
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(72,1,'New note','New note')")
        for f in self.manifest['files']:
            if f['path']=='zotero.sqlite': f['size']=self.fixture.input.stat().st_size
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

    def test_new_mounted_pdf_note_uses_surviving_reference_key(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy')
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(2,NULL,'zotero://select/library/items/PAPER001','')")
        for _ in range(2):
            self.fixture.run_import()
            note, = self.dst.execute("SELECT json_extract(data,'$.note') FROM web_file_data WHERE key='ATTACH01'").fetchone()
            self.assertEqual(note, 'zotero://select/library/items/DEST0001')

    def test_remapped_note_links_and_encoded_citations(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy')
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as db, db:
            db.execute("UPDATE itemNotes SET note=? WHERE itemID=5",
                       ('<a href="zotero://select/library/items/PAPER001">Ref</a> http%3A%2F%2Fzotero.org%2Fusers%2F1%2Fitems%2FPAPER001 https://zotero.org/groups/1/items/PAPER001',))
        self.manifest['allowMissing'] = True
        self.run_job('import')
        text = self.dst.execute("SELECT json_extract(data,'$.note') FROM items WHERE id='CHILD001'").fetchone()[0]
        self.assertIn('/items/DEST0001', text)
        self.assertIn('%2Fitems%2FDEST0001',text)
        self.assertIn('/groups/1/items/PAPER001',text)

    def test_mounted_duplicate_reuses_content_and_routes_annotation(self):
        self.set_source_doi()
        self.local_reference('DEST0001', DOI='10.1234/canopy')
        stored = self.data/'files'/'kept.pdf'
        stored.parent.mkdir(exist_ok=True)
        stored.write_bytes((self.source/'storage'/'ATTACH01'/'paper.pdf').read_bytes())
        with self.dst:
            self.dst.execute("INSERT INTO attachments VALUES('KEEPFILE','DEST0001','kept.pdf','application/pdf','files/kept.pdf')")
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute('INSERT INTO itemTags(itemID,tagID,type) VALUES(2,1,0)')
            src.execute('CREATE TABLE IF NOT EXISTS settings(setting TEXT,key TEXT,value)')
            src.execute("INSERT INTO settings(setting,key,value) VALUES('account','userID','42')")
            src.execute("UPDATE itemNotes SET note='http://zotero.org/users/42/items/ATTACH01 https://zotero.org/users/1/items/ATTACH01' WHERE itemID=5")
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) SELECT 2,NULL,note,'PDF note' FROM itemNotes WHERE itemID=5")
        self.fixture.options.duplicates = 'fill-missing'
        find = engine.duplicates.FileCopies.find
        def check_lock(copies, *args):
            self.assertFalse(copies.db.in_transaction)
            return find(copies, *args)
        with patch.object(engine.duplicates.FileCopies, 'find', check_lock):
            self.fixture.run_import()
        def saved():
            return json.loads(self.dst.execute("SELECT data FROM web_file_data WHERE key='KEEPFILE'").fetchone()[0])
        def check_links():
            note, = self.dst.execute("SELECT json_extract(data,'$.note') FROM items WHERE id='CHILD001'").fetchone()
            expected = 'http://zotero.org/users/1/items/KEEPFILE https://zotero.org/users/1/items/ATTACH01'
            self.assertEqual(note, expected)
            self.assertEqual(saved()['note'], expected)
        check_links()
        self.assertEqual(saved()['tags'], [{'tag': 'Research', 'type': 0}])
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute("INSERT INTO fields(fieldID,fieldName) VALUES(11,'rights')")
            src.execute("INSERT INTO itemDataValues(valueID,value) VALUES(21,'Source license')")
            src.execute('INSERT INTO itemData(itemID,fieldID,valueID) VALUES(2,11,21)')
        self.fixture.run_import()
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
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute("UPDATE itemDataValues SET value=? WHERE valueID=3", ('水' * 200000,))
        self.manifest['allowMissing'] = True
        next(f for f in self.manifest['files'] if f['path'] == 'zotero.sqlite')['size'] = self.fixture.input.stat().st_size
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
        self.assertEqual([r['fields'] for r in report['records'] if r['kind']=='reference'], [['creators']])
        self.assertEqual(self.dst.execute("SELECT count(*) FROM items WHERE json_extract(data,'$.itemType')='journalArticle'").fetchone()[0],1)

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

    def test_ambiguous_mounted_parent_holds_even_a_verified_pdf(self):
        self.set_source_doi()
        for key in ['DEST0001', 'DEST0002']:
            self.local_reference(key, DOI='10.1234/canopy')
        dest = self.data / 'files' / 'kept.pdf'
        dest.parent.mkdir(exist_ok=True)
        shutil.copyfile(self.source / 'storage' / 'ATTACH01' / 'paper.pdf', dest)
        with self.dst:
            self.dst.execute("INSERT INTO attachments VALUES('ATTACH01','DEST0001','kept.pdf','application/pdf','files/kept.pdf')")
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(2,NULL,'Ambiguous','')")
        with patch.object(engine.shared, 'file_bytes', wraps=engine.shared.file_bytes) as read_file:
            self.assertEqual(self.fixture.run_import()['ambiguous_duplicates'], 1)
        self.assertNotIn('ATTACH01', [call.args[1] for call in read_file.call_args_list])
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
        self.assertEqual(self.dst.execute("SELECT collection_id FROM memberships WHERE item_id='DEST0001'").fetchall(),[('COLLECT2',)])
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
        self.assertEqual(self.dst.execute("SELECT count(*) FROM items WHERE json_extract(data,'$.itemType')='journalArticle'").fetchone()[0],2)

    def add_desktop_merge(self):
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute('CREATE TABLE IF NOT EXISTS relationPredicates(predicateID INTEGER PRIMARY KEY,predicate TEXT)')
            src.execute('CREATE TABLE IF NOT EXISTS itemRelations(itemID INT,predicateID INT,object TEXT)')
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(83,1,1,'DESKKEEP','2025-11-01','2025-11-01')")
            src.execute("INSERT INTO relationPredicates VALUES(1,'dc:replaces')")
            src.execute("INSERT INTO itemRelations VALUES(83,1,'http://zotero.org/users/1/items/PAPER001')")
            src.execute('INSERT INTO deletedItems(itemID) VALUES(1)')
        next(f for f in self.manifest['files'] if f['path']=='zotero.sqlite')['size'] = self.fixture.input.stat().st_size

    def check_first_desktop_note_links(self, mounted, keeper='DESKKEEP', unsynced=False):
        if keeper == 'PAPER001':
            self.local_reference(keeper)
        self.add_desktop_merge()
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute('CREATE TABLE IF NOT EXISTS settings(setting TEXT,key TEXT,value)')
            setting, value, owner = ('localUserKey', 'LOCALKEY', 'local/LOCALKEY') if unsynced else ('userID', '42', '42')
            src.execute("INSERT INTO settings(setting,key,value) VALUES('account',?,?)", (setting,value))
            src.execute('UPDATE itemRelations SET object=?', (f'http://zotero.org/users/{owner}/items/PAPER001',))
            note = 'zotero://select/library/items/PAPER001 http%3A%2F%2Fzotero.org%2Fusers%2F42%2Fitems%2FPAPER001 https://zotero.org/users/1/items/PAPER001 https://zotero.org/users/99/items/PAPER001'
            note = note.replace('%2F42%2F', '%2F' + owner.replace('/', '%2F') + '%2F')
            src.execute("UPDATE itemNotes SET parentItemID=83,note=? WHERE itemID=5", (note,))
        if mounted:
            self.fixture.run_import()
        else:
            self.manifest['allowMissing'] = True
            next(f for f in self.manifest['files'] if f['path']=='zotero.sqlite')['size'] = self.fixture.input.stat().st_size
            self.run_job('import')
        row = self.dst.execute("SELECT json_extract(data,'$.note') FROM items WHERE id='CHILD001'").fetchone()
        if row:
            actual, = row
        else:
            raw, = self.dst.execute('SELECT data FROM items WHERE id=?', (keeper,)).fetchone()
            actual = json.loads(raw)['notes'][0]['note']
        self.assertEqual(actual, f'zotero://select/library/items/{keeper} http%3A%2F%2Fzotero.org%2Fusers%2F1%2Fitems%2F{keeper} https://zotero.org/users/1/items/PAPER001 https://zotero.org/users/99/items/PAPER001')
        if keeper == 'PAPER001':
            self.assertEqual(engine.duplicates.stored_order(self.dst, 'CHILD001')['1/PAPER001']['bits'], '10')
            with self.dst:
                engine.duplicates.route_stored_file_links(self.dst, {keeper:'FINALKEY'})
            repaired, = self.dst.execute("SELECT json_extract(data,'$.note') FROM items WHERE id='CHILD001'").fetchone()
            self.assertIn('%2Fitems%2FFINALKEY', repaired)
            self.assertIn('https://zotero.org/users/1/items/PAPER001', repaired)

    def test_first_folder_import_repairs_desktop_note_links(self):
        self.check_first_desktop_note_links(False)

    def test_first_mounted_import_repairs_desktop_note_links(self):
        self.check_first_desktop_note_links(True)

    def test_unsynced_folder_import_preserves_external_account_one(self):
        self.check_first_desktop_note_links(False, unsynced=True)

    def test_unsynced_mounted_import_preserves_external_account_one(self):
        self.check_first_desktop_note_links(True, unsynced=True)

    def check_legacy_note_replay(self, mounted):
        self.manifest['allowMissing'] = True
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute('CREATE TABLE IF NOT EXISTS settings(setting TEXT,key TEXT,value)')
            src.execute("INSERT INTO settings VALUES('account','userID','42')")
            src.execute("UPDATE itemNotes SET note='http://zotero.org/users/42/items/PAPER001 http://zotero.org/users/1/items/PAPER001' WHERE itemID=5")
        next(f for f in self.manifest['files'] if f['path']=='zotero.sqlite')['size'] = self.fixture.input.stat().st_size
        self.run_job('import')
        with self.dst:
            self.dst.execute("DELETE FROM zotero_import_values WHERE field IN ('note-accounts','note-link-order')")
        if mounted:
            self.fixture.run_import()
        else:
            self.run_job('import')
        self.assertEqual(engine.duplicates.stored_order(self.dst, 'CHILD001'), {'42/PAPER001':'1', '1/PAPER001':'0'})

    def test_folder_replay_backfills_legacy_note_ownership(self):
        self.check_legacy_note_replay(False)

    def test_mounted_replay_backfills_legacy_note_ownership(self):
        self.check_legacy_note_replay(True)

    def test_folder_import_translates_account_when_retaining_predecessor_key(self):
        self.check_first_desktop_note_links(False, 'PAPER001')

    def test_mounted_import_translates_account_when_retaining_predecessor_key(self):
        self.check_first_desktop_note_links(True, 'PAPER001')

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
            self.assertEqual(self.fixture.run_import()['preserved_deletions'], 1)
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
        self.assertEqual(self.fixture.run_import()['preserved_deletions'], 1)
        self.assertFalse(self.dst.execute("SELECT 1 FROM items WHERE id='DESKKEEP'").fetchone())

    def test_incoming_desktop_merge_reuses_the_previously_imported_record(self):
        self.manifest['allowMissing'] = True
        self.run_job('import')
        self.add_desktop_merge()
        match, = self.review_duplicates()
        self.assertEqual((match['key'], match['target']), ('DESKKEEP', 'PAPER001'))
        self.fixture.run_import()
        self.run_job('import')
        self.assertIsNone(self.dst.execute("SELECT id FROM items WHERE id='DESKKEEP'").fetchone())

    def test_deduplicate_matches_two_references_in_first_snapshot(self):
        self.set_source_doi()
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(45,1,1,'INCOMING','2025-01-01','2025-01-02')")
            src.execute("INSERT INTO itemData(itemID,fieldID,valueID) VALUES(45,8,20)")
        for f in self.manifest['files']:
            if f['path']=='zotero.sqlite': f['size']=self.fixture.input.stat().st_size
        self.manifest.update(allowMissing=True,deduplicateImports=True)
        match, = self.review_duplicates()
        self.assertEqual((match['key'],match['target']),('INCOMING','PAPER001'))
        self.run_job('import')
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='INCOMING'").fetchone())

    def test_inventory_and_complete_import(self):
        scan = self.run_job('scan')
        self.assertEqual(
            scan['counts'],
            dict(collections=2, references=1, notes=2, documents=4, embeddedImages=1, annotations=1),
        )
        self.assertEqual({f['key'] for f in scan['missing']}, {'ATTACH02', 'ATTACH03', 'LINKED01'})
        self.assertEqual(
            {f['path'] for f in scan['needed']}, {'storage/ATTACH01/paper.pdf', 'storage/IMG00001/tree.png'}
        )
        self.assertEqual(self.dst.execute('SELECT count(*) FROM items').fetchone()[0], 0)
        with self.assertRaisesRegex(engine.Problem, 'Locate all'):
            self.run_job('import')
        self.resolve()
        before = engine.digest_file(self.fixture.input)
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
        self.assertEqual(engine.digest_file(self.fixture.input), before)
        target = (
            self.data / self.dst.execute("SELECT path FROM attachments WHERE id='IMG00001'").fetchone()[0]
        )
        target.write_bytes(b'tampered')
        with self.assertRaisesRegex(engine.Problem, 'checksum changed'):
            self.run_job('import')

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
        with zipfile.ZipFile(self.data / rel) as archive:
            self.assertEqual({name: archive.read(name) for name in archive.namelist()}, expected)
        # Apply the same member filter to a Zotero WebDAV archive when scanning or verifying.
        archive_path = self.fixture.options.webdav_dir / 'ATTACH03.zip'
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
        self.assertTrue(renamed.startswith('files/2024/Smith'))
        self.assertTrue(renamed.endswith(' - 2024 - Research paper.pdf'))
        receipt = self.dst.execute(
            "SELECT path,sha256 FROM zotero_directory_files WHERE id='ATTACH01'"
        ).fetchone()
        self.assertEqual(receipt, (renamed, engine.digest_file(self.data / renamed)))
        self.assertEqual(self.run_job('import')['verified']['files'], 5)

    def test_batch_can_enable_naming_without_changing_library_default(self):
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
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as db, db:
            db.execute("INSERT INTO libraries(libraryID,type,editable,filesEditable) VALUES(4,'group',1,1)")
        with self.assertRaisesRegex(engine.Problem, 'Group librar'):
            self.run_job('scan')
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as db, db:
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

    def test_new_mounted_note_keeps_its_tags_and_dates(self):
        self.manifest['allowMissing'] = True
        self.run_job('import')
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(81,3,1,'NEWNOTE1','2026-09-01 12:00:00','2026-09-02 12:00:00')")
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(81,1,'body','Note')")
            src.execute('INSERT INTO itemTags(itemID,tagID,type) VALUES(81,1,0)')
        self.fixture.run_import()
        raw, updated = self.dst.execute("SELECT data,updated FROM items WHERE id='NEWNOTE1'").fetchone()
        data = json.loads(raw)
        self.assertEqual(data['tags'], [{'tag': 'Research', 'type': 0}])
        self.assertEqual(data['dateAdded'], '2026-09-01T12:00:00Z')
        self.assertEqual(updated, '2026-09-02T12:00:00Z')

    def test_new_note_after_a_mounted_import_is_merged_once(self):
        self.fixture.run_import()
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(62,3,1,'NEWNOTE1','2025-03-01','2025-03-01')")
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(62,1,'<p>New field note</p>','New field note')")
        for entry in self.manifest['files']:
            if entry['path'] == 'zotero.sqlite':
                entry['size'] = self.fixture.input.stat().st_size
        self.manifest.update(deduplicateImports=True, allowMissing=True)
        self.review_duplicates()
        self.run_job('import')
        self.review_duplicates()
        self.run_job('import')
        result = self.dst.execute("SELECT json_extract(data,'$.parentItem'),json_extract(data,'$.note') FROM items WHERE id='NEWNOTE1'").fetchall()
        self.assertEqual(result,[('PAPER001','<p>New field note</p>')])

    def test_legacy_notes_promoted_without_losing_edits(self):
        self.fixture.run_import()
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
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as db, db:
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
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as db, db:
            db.execute(
                "INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(22,3,1,'LATER001','2026-01-01','2026-01-01')"
            )
            db.execute(
                "INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(22,1,'<p>Later addition</p>','Later addition')"
            )
        self.manifest['files'][0:] = [
            dict(path=e['path'], size=self.fixture.input.stat().st_size)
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
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as db, db:
            db.execute('UPDATE itemAnnotations SET parentItemID=3 WHERE itemID=9')
            db.execute(
                "INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(21,3,1,'PDFNOTE1','2026-01-02','2026-01-02')"
            )
            db.execute(
                "INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(21,3,'<p>PDF note</p>','PDF note')"
            )
        self.manifest['files'][0:] = [
            dict(path=e['path'], size=self.fixture.input.stat().st_size)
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
        self.assertEqual(item('ATTACH03')['contentType'], 'application/zip')
        self.assertEqual(item('ATTACH03')['filename'], 'index.html.zip')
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
        with contextlib.closing(sqlite3.connect(self.fixture.input)) as src, src:
            src.execute("INSERT INTO itemNotes(itemID,parentItemID,note,title) VALUES(2,NULL,'Unverified','')")
        self.manifest.update(allowMissing=True,files=[f for f in self.manifest['files'] if 'ATTACH01' not in f['path']])
        self.run_job('import')
        self.assertIsNone(self.dst.execute("SELECT 1 FROM items WHERE id='ATTACH01'").fetchone())
        self.assertEqual(path.read_bytes(), b'Another paper')

    def test_partial_checks_existing_bytes_even_when_source_is_missing(self):
        self.resolve()
        self.run_job('import')
        file = self.data / self.dst.execute("SELECT path FROM attachments WHERE id='ATTACH02'").fetchone()[0]
        self.manifest['resolutions'].pop('ATTACH02')
        self.manifest['allowMissing'] = True
        report = self.run_job('import')
        row = next(r for r in report['records'] if r['key'] == 'ATTACH02')
        self.assertEqual(row['status'], 'missing')
        self.assertIn('destinationSHA256', row)
        self.assertEqual(report['verified']['files'], 4)
        file.write_bytes(b'corrupt')
        with self.assertRaisesRegex(engine.Problem, 'Managed file checksum changed'):
            self.run_job('import')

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

    def test_partial_after_legacy_cli(self):
        self.fixture.run_import()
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
