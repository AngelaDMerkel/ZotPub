import hashlib
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest

import pdf_naming as naming


class PDFNaming(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        (self.root / 'files').mkdir()
        self.db = sqlite3.connect(self.root / 'library.sqlite', timeout=10)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            PRAGMA foreign_keys=ON;
            PRAGMA journal_mode=WAL;
            CREATE TABLE items(id TEXT PRIMARY KEY,data TEXT NOT NULL,updated TEXT,version INTEGER DEFAULT 1);
            CREATE TABLE attachments(id TEXT PRIMARY KEY,item_id TEXT NOT NULL REFERENCES items(id),name TEXT,mime TEXT,path TEXT UNIQUE);
            CREATE TABLE web_uploads(item TEXT,path TEXT,previous TEXT,phase TEXT,version INTEGER);
            CREATE TABLE web_file_hashes(item TEXT PRIMARY KEY,path TEXT,md5 TEXT);
        """)
        self.parent('PARENT01')

    def parent(self, key, title='Mapping the urban forest', year='2024', who='Chen'):
        data = dict(
            itemType='journalArticle',
            title=title,
            date=year,
            creators=[dict(creatorType='author', lastName=who)],
        )
        self.db.execute('INSERT INTO items VALUES(?,?,?,1)', (key, json.dumps(data), '2026-01-01'))
        self.db.commit()

    def add(
        self,
        key,
        owner='PARENT01',
        name='article-0193.pdf',
        mime='application/pdf',
        path=None,
        override=None,
        item=True,
    ):
        path = path or 'files/' + key.lower() + ('.pdf' if mime == 'application/pdf' else '.jpg')
        if item:
            data = dict(
                itemType='attachment', title='Descriptive attachment', filename=name, parentItem=owner
            )
            self.db.execute('INSERT INTO items VALUES(?,?,?,1)', (key, json.dumps(data), '2026-01-01'))
        (self.root / path).write_bytes(('Bytes ' + key).encode())
        self.db.execute('INSERT INTO attachments VALUES(?,?,?,?,?)', (key, owner, name, mime, path))
        if override is not None:
            naming.queue_import(self.db, key, override)
        self.db.commit()
        return path

    def path(self, key):
        return self.db.execute('SELECT path FROM attachments WHERE id=?', (key,)).fetchone()[0]

    def drain(self):
        report = naming.drain(self.db, self.root)
        self.assertEqual(report['errors'], [])
        self.assertEqual(report['pending'], 0)
        return report

    def test_upgrade_and_edits_use_native_citation_dates(self):
        naming.initialize(self.db)
        self.add('PDF00001')
        self.drain()
        with self.db:
            self.db.execute('DROP TRIGGER source_native_citation_changed')
            self.db.execute("UPDATE items SET data=? WHERE id='PARENT01'",
                            (json.dumps(dict(itemType='case',caseName='Coastal ruling',dateDecided='2016-05-01')),))
            self.db.execute('DELETE FROM pdf_naming_queue')  # Previously settled placement.
        naming.initialize(self.db)
        self.drain()
        self.assertEqual(self.path('PDF00001'), 'files/2016/2016 - Coastal ruling.pdf')
        with self.db:
            self.db.execute("UPDATE items SET data=json_set(data,'$.dateDecided','2018') WHERE id='PARENT01'")
        self.drain()
        self.assertEqual(self.path('PDF00001'), 'files/2018/2018 - Coastal ruling.pdf')
        self.assertEqual((self.root / self.path('PDF00001')).read_bytes(), b'Bytes PDF00001')
        self.assertEqual(naming.citation_parts({'itemType':'patent','title':'Device','issueDate':'2021','filingDate':'2019'})[0], '2021')

    def test_working_manifest_reserves_companion_file_and_directory_names(self):
        import pdf_bundle

        naming.initialize(self.db)
        self.add('PDF00001')
        pdf_bundle.initialize(self.db)
        name = 'Chen - 2024 - Mapping the urban forest'
        companions = {
            'nested/' + name.upper() + '.PDF': b'companion PDF',
            'nested/' + name + ' [PDF00001].pdf/figure.txt': b'companion directory',
        }
        with self.db:
            self.db.execute('INSERT INTO zotero_pdf_working VALUES(?,?,?,?,?)',
                            ('PDF00001', 'nested/original.pdf', 'a' * 64, 'b' * 32, 'c' * 64))
            for member, data in companions.items():
                path = 'files/companions/group/' + member
                working = self.root / path
                working.parent.mkdir(parents=True, exist_ok=True)
                working.write_bytes(data)
                self.db.execute('INSERT INTO zotero_pdf_members VALUES(?,?,?,?)',
                                ('PDF00001', member, path, hashlib.sha256(data).hexdigest()))
        self.drain()
        self.assertEqual(self.path('PDF00001'), 'files/2024/' + name + ' [PDF00001-2].pdf')
        for member, data in companions.items():
            self.assertEqual((self.root / 'files/companions/group' / member).read_bytes(), data)

    def test_global_batch_and_physical_bytes(self):
        naming.initialize(self.db)
        self.assertEqual(self.drain()['renameSourceFiles'], True)
        self.parent('PARENT02', title='Shade survey', who='Patel')
        old = self.add('PDF00001')
        override = self.add('PDF00002', owner='PARENT02', name='publisher.pdf', override=False)
        supp = self.add('PDF00003', name='Supplementary data.pdf')
        image = self.add('IMAGE001', name='map.jpg', mime='image/jpeg')
        self.assertEqual(self.drain()['renamed'], 4)
        self.assertEqual(self.path('PDF00001'), 'files/2024/Chen - 2024 - Mapping the urban forest [article-0193].pdf')
        self.assertEqual(self.path('PDF00002'), 'files/2024/publisher.pdf')
        self.assertEqual(self.path('PDF00003'), 'files/2024/Chen - 2024 - Mapping the urban forest [Supplementary data].pdf')
        self.assertEqual(self.path('IMAGE001'), 'files/2024/map.jpg')
        for key, rel in [('PDF00001', old), ('PDF00002', override), ('PDF00003', supp)]:
            self.assertFalse((self.root / rel).exists())
            self.assertEqual((self.root / self.path(key)).read_bytes(), ('Bytes ' + key).encode())
            value = json.loads(self.db.execute('SELECT data FROM items WHERE id=?', (key,)).fetchone()[0])
            self.assertEqual(value['title'], 'Descriptive attachment')
            self.assertEqual(value['filename'], Path(self.path(key)).name)
        naming.set_setting(self.db, True)
        self.assertEqual(self.drain()['renamed'], 0)
        naming.set_setting(self.db, False)
        self.assertEqual(self.drain()['renamed'], 0)
        self.parent('PARENT03', title='Other paper')
        self.add('PDF00004', owner='PARENT03', name='from-new-batch.pdf', override=True)
        self.drain()
        self.assertEqual(self.path('PDF00004'), 'files/2024/Chen - 2024 - Other paper.pdf')
        naming.set_setting(self.db, True)
        self.assertEqual(self.drain()['renamed'], 1)
        self.assertEqual(self.path('PDF00002'), 'files/2024/Patel - 2024 - Shade survey.pdf')

    def test_extensionless_connector_label_keeps_the_managed_extension(self):
        naming.initialize(self.db)
        self.add('EPUB0001', name='Full Text', mime='application/epub+zip', path='files/abc.epub', item=False)
        with self.db:
            naming.queue_owner_files(self.db, 'PARENT01')
        self.assertFalse(self.drain()['errors'])
        self.assertTrue(self.path('EPUB0001').endswith('.epub'))
        self.add('EPUB0002', name='Full Text v2.0', mime='application/epub+zip', path='files/other.epub', item=False)
        with self.db:
            naming.queue_owner_files(self.db, 'PARENT01')
        self.drain()
        self.assertTrue(self.path('EPUB0002').endswith(' [Full Text v2.0].epub'))
        self.assertEqual(naming.file_extension('files/import-by-hash', 'Full Text v2.0', 'application/epub+zip'), '.epub')

    def test_multiple_sources_receive_citation_names_within_each_document_kind(self):
        naming.initialize(self.db)
        snapshot = self.add('SNAP0001', name='Snapshot', mime='text/html', path='files/site.html')
        epub = self.add('EPUB0001', name='Full Text', mime='application/epub+zip', path='files/book.epub')
        second = self.add('EPUB0002', name='Publisher.epub', mime='application/epub+zip', path='files/extra.epub')
        supplement = self.add('SNAP0002', name='data.html', mime='Text/HTML; charset=utf-8', path='files/other.html')
        self.db.execute(
            "UPDATE items SET data=json_set(data,'$.title','Supporting Information') WHERE id='SNAP0002'"
        )
        self.db.execute("INSERT INTO items(id,data) VALUES('NOTE0001',?)", (
            json.dumps(dict(itemType='note', parentItem='PARENT01', note='<p>Note</p>')),
        ))
        self.db.commit()
        image = self.add('IMAGE001', owner='NOTE0001', name='photo.jpg', mime='image/jpeg')
        self.db.execute("UPDATE items SET data=json_set(data,'$.linkMode','embedded_image') WHERE id='IMAGE001'")
        self.db.commit()
        self.add('PAPER001')
        self.assertEqual(self.drain()['renamed'], 5)
        for key, stage, destination in (
            ('SNAP0001', snapshot, 'Chen - 2024 - Mapping the urban forest [Snapshot].html'),
            ('EPUB0001', epub, 'Chen - 2024 - Mapping the urban forest [Full Text].epub'),
            ('EPUB0002', second, 'Chen - 2024 - Mapping the urban forest [Publisher].epub'),
            ('SNAP0002', supplement, 'Chen - 2024 - Mapping the urban forest [data].html'),
        ):
            with self.subTest(key=key):
                relative = 'files/2024/' + destination
                self.assertEqual(self.path(key), relative)
                self.assertEqual((self.root / relative).read_bytes(), ('Bytes ' + key).encode())
                self.assertFalse((self.root / stage).exists())
                data = json.loads(self.db.execute('SELECT data FROM items WHERE id=?', (key,)).fetchone()[0])
                self.assertEqual(data['filename'], destination)
                self.assertEqual(data['parentItem'], 'PARENT01')
        self.assertEqual(self.path('IMAGE001'), image)

    def test_generic_source_documents_keep_extensions_and_exclude_embedded_assets_and_archives(self):
        naming.initialize(self.db)
        names = {
            'WORD0001': ('draft.docx', 'application/octet-stream', 'files/id1'),
            'WORD0002': ('Supplement B.docx', 'application/zip', 'files/id2'),
            'BIB00001': ('citations.bib', 'text/plain', 'files/id3'),
            'TABLE001': ('table.csv', 'text/csv', 'files/id4'),
            'ASSET001': ('note.txt', 'text/plain', 'files/embedded'),
            'OPAQUE01': ('report.html.zip', 'application/zip', 'files/packed'),
            'BINARY01': ('file.bin', 'application/octet-stream', 'files/blob'),
        }
        for key, (name, mime, path) in names.items():
            self.add(key, name=name, mime=mime, path=path)
        with self.db:
            self.db.execute("UPDATE items SET data=json_set(data,'$.linkMode','embedded_image') WHERE id='ASSET001'")
        self.assertEqual(self.drain()['renamed'], 6)
        self.assertEqual(self.path('WORD0001'), 'files/2024/Chen - 2024 - Mapping the urban forest [draft].docx')
        for key, suffix in [ ('BIB00001','.bib'), ('TABLE001','.csv')]:
            self.assertEqual(self.path(key), 'files/2024/Chen - 2024 - Mapping the urban forest' + suffix)
        self.assertEqual(self.path('WORD0002'), 'files/2024/Chen - 2024 - Mapping the urban forest [Supplement B].docx')
        self.assertEqual(self.path('ASSET001'), names['ASSET001'][2])
        for key in ('OPAQUE01','BINARY01'):
            self.assertEqual(self.path(key), 'files/2024/' + names[key][0])
        naming.set_setting(self.db, False)
        original = self.add('TABLE002', name='Table 2.csv', mime='text/csv', path='files/id5')
        self.drain()
        self.assertEqual(self.path('TABLE002'), 'files/2024/Table 2.csv')

    def test_source_files_replace_in_place_and_use_current_policy(self):
        naming.initialize(self.db)
        self.add('SNAP0001', name='Snapshot.html', mime='text/html', path='files/site.html')
        self.drain()
        organized = self.path('SNAP0001')
        staged = 'files/new-site.html'
        (self.root / staged).write_bytes(b'Updated page')
        # The uploader retires the original file before the worker publishes the replacement.
        (self.root / organized).unlink()
        self.db.execute('UPDATE attachments SET path=?,name=? WHERE id=?', (staged, 'new-site.html', 'SNAP0001'))
        self.db.commit()
        self.assertEqual(self.drain()['renamed'], 1)
        self.assertEqual(self.path('SNAP0001'), organized)
        self.assertEqual((self.root / organized).read_bytes(), b'Updated page')

        naming.set_setting(self.db, False)
        disabled = 'files/revised-site.html'
        (self.root / disabled).write_bytes(b'Updated again')
        (self.root / organized).unlink()
        self.db.execute('UPDATE attachments SET path=?,name=? WHERE id=?', (disabled, 'revised-site.html', 'SNAP0001'))
        self.db.commit()
        self.assertEqual(self.drain()['renamed'], 1)
        self.assertEqual(self.path('SNAP0001'), 'files/2024/revised-site.html')
        self.assertEqual((self.root / self.path('SNAP0001')).read_bytes(), b'Updated again')
        self.assertEqual(self.db.execute("SELECT name FROM pdf_naming_originals WHERE id='SNAP0001'").fetchone(),
                         ('revised-site.html',))

    def test_source_file_import_overrides_survive_setting_changes(self):
        naming.initialize(self.db)
        naming.set_setting(self.db, False)
        self.add('EPUB0001', name='Named.epub', mime='application/epub+zip', path='files/first.epub', override=True)
        unchanged = self.add('SNAP0001', name='Original.html', mime='text/html', path='files/second.html', override=False)
        naming.set_setting(self.db, True)
        self.assertEqual(self.drain()['renamed'], 2)
        self.assertEqual(self.path('EPUB0001'), 'files/2024/Chen - 2024 - Mapping the urban forest.epub')
        self.assertEqual(self.path('SNAP0001'), 'files/2024/Original.html')
        self.assertEqual((self.root / self.path('SNAP0001')).read_bytes(), b'Bytes SNAP0001')

    def test_document_migration_backfills_flat_files_once_and_handles_collisions(self):
        # A PDF-only release indexed originals and left other formats in staging.
        with self.db:
            naming.initialize_pdf_schema(self.db)
        self.parent('PARENT02')
        self.add('EPUB0001', name='journal.epub', mime='application/epub+zip', path='files/book1.epub')
        self.add('EPUB0002', owner='PARENT02', name='journal.epub', mime='application/epub+zip', path='files/book2.epub')
        (self.root / 'files/2024').mkdir()
        self.add('SNAP0001', name='Preserve.html', mime='text/html', path='files/2024/Preserve.html')
        naming.initialize(self.db)
        self.assertEqual(self.drain()['renamed'], 3)
        self.assertEqual(self.path('EPUB0001'), 'files/2024/Chen - 2024 - Mapping the urban forest.epub')
        self.assertEqual(self.path('EPUB0002'), 'files/2024/Chen - 2024 - Mapping the urban forest [EPUB0002].epub')
        self.assertEqual(self.path('SNAP0001'), 'files/2024/Chen - 2024 - Mapping the urban forest.html')
        naming.initialize(self.db)
        self.assertEqual(self.drain()['renamed'], 0)

    def test_private_sync_staging_suffix_is_not_used_as_a_document_extension(self):
        staged = 'files/12345678-1234-1234-1234-123456789abc.sync'
        self.assertEqual(naming.file_extension(staged, 'refs.bib', 'text/plain'), '.bib')
        self.assertEqual(naming.file_extension(staged, 'results.tsv', 'application/octet-stream'), '.tsv')
        self.assertEqual(naming.file_extension(staged, 'document.sync', 'application/octet-stream'), '.sync')
        self.assertEqual(naming.file_extension('files/document.sync', 'Full text', 'text/plain'), '.sync')

    def test_fallback_preserves_the_original_extension_spelling_from_each_transport(self):
        naming.initialize(self.db)
        self.add('PHOTO001', name='Photo.JPEG', mime='image/jpeg', path='files/upload.jpg')
        self.add('PDF00001', name='Original.PDF', override=False)
        self.add('DATA0001', name='Experiment.TAR.GZ', mime='application/gzip', path='files/archive.gz')
        self.drain()
        for key, expected in [('PHOTO001','Photo.JPEG'), ('PDF00001','Original.PDF'), ('DATA0001','Experiment.TAR.GZ')]:
            self.assertEqual(self.path(key), 'files/2024/' + expected)

    def test_plain_text_bibliography_keeps_its_filename_extension(self):
        naming.initialize(self.db)
        self.add('BIB00001', name='references.bib', mime='text/plain', path='files/source.bib', item=False)
        with self.db:
            naming.queue_owner_files(self.db, 'PARENT01')
        self.drain()
        self.assertTrue(self.path('BIB00001').endswith('.bib'))
        digest = hashlib.sha256(b'Bytes BIB00002').hexdigest()
        self.add('BIB00002', name='references.bib', mime='text/plain', path='files/import-BIB00002-' + digest, item=False)
        with self.db:
            naming.queue_owner_files(self.db, 'PARENT01')
        self.drain()
        self.assertTrue(self.path('BIB00002').endswith('.bib'))

    def test_pending_import_keeps_its_override_when_library_setting_changes(self):
        naming.initialize(self.db)
        naming.set_setting(self.db, False)
        self.add('PDF00001', name='batch-original.pdf', override=False)
        # The import has committed the validated bytes, but its naming worker has not finished.
        naming.set_setting(self.db, True)
        self.drain()
        self.assertEqual(self.path('PDF00001'), 'files/2024/batch-original.pdf')

    def test_separate_captures_and_citation_edits_rename_all_editions(self):
        naming.initialize(self.db)
        self.add('FIRST', name='published.pdf', item=False)
        self.drain()
        self.assertEqual(self.path('FIRST'), 'files/2024/Chen - 2024 - Mapping the urban forest.pdf')
        self.add('SECOND', name='accepted.pdf', item=False)
        self.drain()
        for key, label in [('FIRST', 'published'), ('SECOND', 'accepted')]:
            self.assertEqual(self.path(key), 'files/2024/Chen - 2024 - Mapping the urban forest [' + label + '].pdf')
            self.assertEqual((self.root / self.path(key)).read_bytes(), ('Bytes ' + key).encode())
        with self.db:
            self.db.execute("UPDATE items SET data=json_set(data,'$.title','Edited citation') WHERE id='PARENT01'")
        self.drain()
        self.assertEqual(self.path('FIRST'), 'files/2024/Chen - 2024 - Edited citation [published].pdf')
        self.assertEqual(self.path('SECOND'), 'files/2024/Chen - 2024 - Edited citation [accepted].pdf')

    def test_keys_disambiguate_every_colliding_stem_and_survive_content_replacement(self):
        naming.initialize(self.db)
        self.add('KEYONE', name='résumé.pdf')
        self.drain()
        self.add('KEYTWO', name='RÉSUMÉ.PDF')
        self.add('KEYTHREE', name='keyone.pdf')
        self.drain()
        citation = 'files/2024/Chen - 2024 - Mapping the urban forest'
        for key in ('KEYONE', 'KEYTWO', 'KEYTHREE'):
            ext = '.PDF' if key == 'KEYTWO' else '.pdf'
            self.assertEqual(self.path(key), citation + ' [' + key + ']' + ext)
        old = self.path('KEYONE')
        (self.root / old).unlink()
        (self.root / 'files/new.pdf').write_bytes(b'updated manuscript')
        with self.db:
            self.db.execute("UPDATE attachments SET path='files/new.pdf' WHERE id='KEYONE'")
        self.drain()
        self.assertEqual(self.path('KEYONE'), old)
        self.assertEqual((self.root / old).read_bytes(), b'updated manuscript')
        self.assertEqual(self.db.execute("SELECT name FROM pdf_naming_originals WHERE id='KEYONE'").fetchone(), ('résumé.pdf',))

    def test_metadata_only_trash_and_move_recompute_both_parents(self):
        naming.initialize(self.db)
        self.add('FIRST', name='published.pdf')
        self.parent('PARENT02', title='Second')
        self.add('SECOND', owner='PARENT02', name='draft.pdf')
        self.drain()
        placeholder = dict(itemType='attachment', parentItem='PARENT01', filename='other.pdf',
                           contentType='application/pdf', linkMode='imported_file')
        first = 'files/2024/Chen - 2024 - Mapping the urban forest'
        with self.db:
            self.db.execute("INSERT INTO items(id,data) VALUES('PENDING',?)", (json.dumps(placeholder),))
        self.drain()
        self.assertEqual(self.path('FIRST'), first + ' [published].pdf')
        for changes, suffix in [({'deleted': 1}, ''), ({'deleted': 0}, ' [published]'),
                                ({'linkMode': 'linked_file'}, ''), ({'linkMode': 'imported_url'}, ' [published]')]:
            placeholder.update(changes)
            with self.db:
                self.db.execute("UPDATE items SET data=? WHERE id='PENDING'", (json.dumps(placeholder),))
            self.drain()
            self.assertEqual(self.path('FIRST'), first + suffix + '.pdf')
        placeholder['parentItem'] = 'PARENT02'
        with self.db:
            self.db.execute("UPDATE items SET data=? WHERE id='PENDING'", (json.dumps(placeholder),))
        self.drain()
        self.assertEqual(self.path('FIRST'), first + '.pdf')
        second = 'files/2024/Chen - 2024 - Second'
        self.assertEqual(self.path('SECOND'), second + ' [draft].pdf')
        with self.db:
            self.db.execute("DELETE FROM items WHERE id='PENDING'")
        self.drain()
        self.assertEqual(self.path('SECOND'), second + '.pdf')

    def test_collision_with_vacating_sibling_retries_after_cleanup(self):
        naming.initialize(self.db)
        first = self.add('A', name='accepted.pdf')
        self.add('B', name='published.pdf')
        self.drain()
        # A rename swaps the original stems while the previous names still
        # occupy each other's desired destination.
        with self.db:
            self.db.execute("UPDATE pdf_naming_originals SET name=CASE id WHEN 'A' THEN 'published.pdf' ELSE 'accepted.pdf' END")
        self.drain()
        citation = 'files/2024/Chen - 2024 - Mapping the urban forest'
        for key, label in [('A', 'published'), ('B', 'accepted')]:
            self.assertEqual(self.path(key), citation + ' [' + label + '].pdf')
            self.assertEqual((self.root / self.path(key)).read_bytes(), ('Bytes ' + key).encode())
        self.assertFalse((self.root / first).exists())
        self.assertFalse(self.db.execute('SELECT 1 FROM pdf_naming_waiters').fetchone())

    def test_exported_filenames_and_equal_bytes_keep_separate_editable_files(self):
        naming.initialize(self.db)
        citation = 'Chen - 2024 - Mapping the urban forest'
        for key, label in [('A', 'published'), ('B', 'accepted')]:
            staged = self.add(key, name=citation + ' [' + label + '].pdf')
            (self.root / staged).write_bytes(b'identical at import')
        self.drain()
        for key, label in [('A', 'published'), ('B', 'accepted')]:
            self.assertEqual(self.path(key), 'files/2024/' + citation + ' [' + label + '].pdf')
        (self.root / self.path('A')).write_bytes(b'edited edition')
        self.assertEqual((self.root / self.path('B')).read_bytes(), b'identical at import')

    def test_interrupted_sole_source_move_replans_when_a_sibling_arrives(self):
        naming.initialize(self.db)
        self.add('FIRST', name='published.pdf')
        move = naming.plan(self.db, self.root, 'FIRST')
        os.link(self.root / move[0], self.root / move[1])
        self.add('SECOND', name='accepted.pdf')
        self.assertFalse(naming.apply_plan(self.db, self.root, 'FIRST', move))
        naming.initialize(self.db)
        self.drain()
        self.assertFalse((self.root / move[1]).exists())
        self.assertEqual(self.path('FIRST'), move[1][:-4] + ' [published].pdf')
        self.assertEqual(self.path('SECOND'), move[1][:-4] + ' [accepted].pdf')
        versions = list(self.db.execute('SELECT id,version FROM items ORDER BY id'))
        naming.initialize(self.db)
        with self.db:
            naming.queue_owner_files(self.db, 'PARENT01')
        self.assertEqual(self.drain()['renamed'], 0)
        self.assertEqual(list(self.db.execute('SELECT id,version FROM items ORDER BY id')), versions)

    def test_legacy_init_receipts_and_inflight_upload(self):
        key = 'PDF00001'
        sha = hashlib.sha256(('Bytes ' + key).encode()).hexdigest()
        old = self.add(key, item=False, path=f'files/import-{key}-{sha}-' + 'a' * 32)
        self.db.execute(
            "INSERT INTO web_uploads(item,path,previous,phase) VALUES(?,?,?,'pending')",
            (key, 'files/upload.pdf', old),
        )
        self.db.execute('INSERT INTO web_file_hashes VALUES(?,?,?)', (key, old, 'md5'))
        self.db.commit()
        naming.initialize(self.db)
        self.assertFalse(self.drain()['renameSourceFiles'])
        self.assertEqual(self.path(key), old)
        naming.set_setting(self.db, True)
        self.drain()
        new = self.path(key)
        self.assertEqual(
            self.db.execute('SELECT path,sha256 FROM zotero_directory_files').fetchone(), (new, sha)
        )
        self.assertEqual(self.db.execute('SELECT previous FROM web_uploads').fetchone()[0], new)
        self.assertEqual(self.db.execute('SELECT path,md5 FROM web_file_hashes').fetchone(), (new, 'md5'))
        self.assertEqual(
            json.loads(self.db.execute('SELECT data FROM web_file_data').fetchone()[0]),
            dict(title='article-0193.pdf', filename=Path(new).name),
        )

    def test_commit_receipt_tracks_publication_only(self):
        naming.initialize(self.db)
        original = self.add('PDF00001')
        self.db.executescript("""
            CREATE TABLE web_versions(kind TEXT,key TEXT,version INTEGER,PRIMARY KEY(kind,key));
            INSERT INTO web_versions VALUES('items','PDF00001',10);
            CREATE TRIGGER named_version AFTER UPDATE ON attachments BEGIN
              UPDATE web_versions SET version=version+1 WHERE key=NEW.id;
            END;
        """)
        self.db.executemany(
            "INSERT INTO web_uploads VALUES('PDF00001',?,NULL,'committed',?)",
            [(original, 10), ('files/older.pdf', 4)],
        )
        self.db.commit()
        self.drain()
        self.assertEqual(
            dict(self.db.execute('SELECT path,version FROM web_uploads')),
            {original: 11, 'files/older.pdf': 4},
        )
        naming.set_setting(self.db, False)
        self.db.execute("UPDATE items SET data=json_set(data,'$.title','New edition') WHERE id='PARENT01'")
        self.db.commit()
        naming.set_setting(self.db, True)
        self.drain()
        self.assertEqual(
            self.db.execute('SELECT version FROM web_uploads WHERE path=?', (original,)).fetchone()[0], 11
        )
        self.assertEqual(self.db.execute('SELECT version FROM web_versions').fetchone()[0], 12)

    def test_casefold_collisions_and_portable_names(self):
        naming.initialize(self.db)
        self.parent('PARENT02', title='../../Mapping: the urban forest???', year='in press', who='A/B')
        self.add('PDF00001', owner='PARENT02')
        self.parent('PARENT03', title='Mapping the urban forest')
        self.add('PDF00002', owner='PARENT03')
        self.add('PDF00003')
        dest = self.root / 'files' / '2024'
        dest.mkdir()
        external = dest / 'chen - 2024 - mapping the URBAN FOREST.PDF'
        external.write_text('unmanaged')
        suffix = dest / 'Chen - 2024 - Mapping the urban forest [PDF00003].pdf'
        suffix.write_text('also unmanaged')
        self.drain()
        self.assertEqual(external.read_text(), 'unmanaged')
        self.assertEqual(suffix.read_text(), 'also unmanaged')
        self.assertEqual(
            self.path('PDF00002'), 'files/2024/Chen - 2024 - Mapping the urban forest [PDF00002].pdf'
        )
        self.assertEqual(
            self.path('PDF00003'), 'files/2024/Chen - 2024 - Mapping the urban forest [PDF00003-2].pdf'
        )
        a = Path(self.path('PDF00001'))
        self.assertEqual(a.parts[:-1], ('files', 'Undated'))
        self.assertNotIn(':', a.name)
        self.assertLessEqual(len(naming.managed_name('銀' * 300, ' [PDF00001]').encode()), 240)
        self.assertEqual(naming.clean_component('CON'), '_CON')

    def test_crash_recovery_and_external_interference(self):
        naming.initialize(self.db)
        self.add('PDF00001')
        move = naming.plan(self.db, self.root, 'PDF00001')
        old, new, *_ = move
        os.link(self.root / old, self.root / new)  # simulate process death after link but before DB COMMIT
        self.assertTrue(naming.apply_plan(self.db, self.root, 'PDF00001', move))
        self.assertTrue((self.root / old).is_file())  # simulate restart before unlinking old name
        self.drain()
        self.assertFalse((self.root / old).exists())
        self.parent('PARENT02', title='Later')
        self.add('PDF00002', owner='PARENT02')
        move = naming.plan(self.db, self.root, 'PDF00002')
        (self.root / move[1]).write_bytes(b'other writer')
        self.drain()
        self.assertNotEqual(self.path('PDF00002'), move[1])
        self.assertEqual((self.root / move[1]).read_bytes(), b'other writer')

    def test_missing_file_and_symlink_year_folder(self):
        naming.initialize(self.db)
        old = self.add('PDF00001')
        (self.root / old).unlink()
        self.assertEqual(naming.drain(self.db, self.root)['pending'], 1)
        (self.root / old).write_bytes(b'restored')
        outside = self.root / 'not-managed'
        outside.mkdir()
        (self.root / 'files' / '2024').symlink_to(outside, target_is_directory=True)
        self.assertTrue(naming.drain(self.db, self.root)['errors'])
        self.assertEqual(list(outside.iterdir()), [])
        self.assertEqual(self.path('PDF00001'), old)
        (self.root / 'files' / '2024').unlink()
        self.drain()

    def test_corrupt_legacy_content_keeps_original(self):
        old = self.add('PDF00001', path='files/import-PDF00001-' + '0' * 64, item=False)
        naming.initialize(self.db)
        naming.set_setting(self.db, True)
        self.assertIn('checksum', naming.drain(self.db, self.root)['errors'][0]['error'])
        self.assertEqual(self.path('PDF00001'), old)
        self.assertTrue((self.root / old).is_file())

    def test_two_workers_and_replacement(self):
        naming.initialize(self.db)
        self.add('PDF00001')
        self.parent('PARENT02')
        self.add('PDF00002', owner='PARENT02')
        barrier = threading.Barrier(2)
        out = []

        def work():
            con = sqlite3.connect(self.root / 'library.sqlite', timeout=10)
            try:
                con.execute('PRAGMA foreign_keys=ON')
                barrier.wait()
                out.append(naming.drain(con, self.root))
            finally:
                con.close()

        threads = [threading.Thread(target=work) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(len(out), 2)
        self.assertEqual([e for o in out for e in o['errors']], [])
        self.assertEqual(len({self.path('PDF00001'), self.path('PDF00002')}), 2)
        naming.set_setting(self.db, False)
        tmp = self.root / 'files' / 'new.pdf'
        tmp.write_bytes(b'new PDF')
        self.db.execute("UPDATE attachments SET path='files/new.pdf',name='Revised.pdf' WHERE id='PDF00001'")
        self.db.commit()
        self.drain()
        self.assertEqual(self.path('PDF00001'), 'files/2024/Revised.pdf')
        self.assertEqual((self.root / self.path('PDF00001')).read_bytes(), b'new PDF')


if __name__ == '__main__':
    unittest.main()
