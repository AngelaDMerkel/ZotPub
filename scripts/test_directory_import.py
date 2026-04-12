"""Regression tests for strict, all-or-nothing browser folder imports."""

import contextlib
import json
import shutil
import sqlite3
import unittest
import zipfile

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

    def test_group_journal_and_bad_archive_leave_library_empty(self):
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
