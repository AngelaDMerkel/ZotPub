"""Regression tests for PDF package conversion, recovery and temporary transport."""
import base64
import hashlib
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import zipfile

import pdf_bundle as bundle


class WorkingPDF(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.files = self.root / 'files'
        self.files.mkdir()
        self.db = sqlite3.connect(self.root / 'library.sqlite')
        self.addCleanup(self.db.close)
        self.db.execute('PRAGMA foreign_keys=ON')
        self.db.execute('CREATE TABLE attachments(id TEXT PRIMARY KEY,name TEXT,mime TEXT,path TEXT)')
        self.db.execute('CREATE TABLE zotero_zip_formats(id TEXT PRIMARY KEY,primaryPath TEXT,contentType TEXT)')
        bundle.initialize(self.db)
        self.db.commit()

    def seed(self, key, companions, *, edited=None):
        name = 'nested/paper.pdf'
        archive = self.files / (key + '.zip')
        with zipfile.ZipFile(archive, 'w') as writer:
            writer.writestr(name, b'%PDF-source')
            for member, data in companions.items():
                if member.endswith('%ZB64'):
                    member = base64.b64encode(member.encode()).decode() + '%ZB64'
                writer.writestr(member, data)
        with self.db:
            if edited is None:
                self.db.execute('INSERT INTO attachments VALUES(?,?,?,?)',
                                (key, 'paper.pdf.zip', 'application/zip', 'files/' + archive.name))
                self.db.execute('INSERT INTO zotero_zip_formats VALUES(?,?,?)', (key, name, 'application/pdf'))
            else:
                raw = self.files / (key + '.pdf')
                raw.write_bytes(edited)
                self.db.execute('INSERT INTO attachments VALUES(?,?,?,?)', (key, raw.name, 'application/pdf', 'files/' + raw.name))
                self.db.execute('INSERT INTO zotero_pdf_bundles VALUES(?,?,?,?,?)',
                                (key, name, 'files/' + archive.name, bundle.digests(archive)['sha256'],
                                 hashlib.md5(b'%PDF-source').hexdigest()))
        return archive

    def test_migration_preserves_edits_and_isolates_unrepresentable_archives(self):
        malformed = self.seed('A', {'observations': b'file', 'observations/data.txt': b'other'})
        too_long = self.seed('B', {'nested/' + 'x' * 300: b'data'})
        good = self.seed('C', {'.zotero-ft-cache': b'cache', 'images/e\u0301.png': b'supplement'}, edited=b'%PDF-edited')
        before = good.read_bytes()
        errors = []
        self.assertEqual(bundle.migrate(self.db, self.root, errors=errors), 1)
        self.assertEqual(len(errors), 2)
        self.assertTrue(malformed.is_file() and too_long.is_file())
        self.assertFalse(good.exists())
        self.assertEqual((self.files / 'C.pdf').read_bytes(), b'%PDF-edited')
        manifest = bundle.manifest(self.db, 'C')
        self.assertEqual(manifest['source_sha256'], hashlib.sha256(before).hexdigest())
        self.assertEqual({r['member']: (self.root / r['path']).read_bytes() for r in manifest['members']},
                         {'.zotero-ft-cache': b'cache', 'images/e\u0301.png': b'supplement'})
        self.assertEqual(self.db.execute('SELECT id FROM zotero_zip_formats ORDER BY id').fetchall(), [('A',), ('B',)])
        self.assertFalse(self.db.execute('SELECT 1 FROM zotero_pdf_bundles').fetchone())
        self.assertFalse(list(self.files.glob('.pdf-stage-*')))
        errors.clear()
        self.assertEqual(bundle.migrate(self.db, self.root, errors=errors), 0)
        self.assertEqual(len(errors), 2)

    def test_interrupted_publication_retries_without_deleting_replacement_files(self):
        archive = self.seed('PAPER', {'first.txt': b'first', 'nested/second.txt': b'second'})
        worker = """
import os, sys
from pathlib import Path
import pdf_bundle as bundle
root = Path(sys.argv[1])
with bundle.database(root) as db:
    db.execute('BEGIN IMMEDIATE')
    bundle.migrate_one(db, root, 'PAPER', bundle.stage_token('PAPER'))
    os._exit(29)
"""
        # A killed process leaves both a rolled-back database and already-fsynced files.
        script_dir = str(Path(bundle.__file__).resolve().parent)
        child = subprocess.run([sys.executable, '-c', worker, str(self.root)],
                               env=dict(os.environ, PYTHONPATH=os.pathsep.join([script_dir, *sys.path])))
        self.assertEqual(child.returncode, 29)
        self.assertIsNone(bundle.manifest(self.db, 'PAPER'))
        self.assertTrue(archive.is_file())
        first, = self.files.rglob('first.txt')
        first.unlink()
        first.write_bytes(b'a new unmanaged occupant')
        self.assertEqual(bundle.migrate(self.db, self.root), 1)
        self.assertEqual(first.read_bytes(), b'a new unmanaged occupant')
        self.assertEqual(len(list(self.files.rglob('first.txt'))), 2)
        self.assertEqual(len(list(self.files.rglob('second.txt'))), 1)
        self.assertEqual(len(list(self.files.glob('import-pdf-*.pdf'))), 1)
        self.assertFalse(archive.exists())
        self.assertFalse(list(self.files.glob('.pdf-stage-*')))

    def test_legacy_download_preserves_files_while_a_conflicting_tree_awaits_repair(self):
        archive = self.seed('LEGACY', {'a': b'file', 'a/other.txt': b'child', '.zotero-reader-state': b'state'},
                            edited=b'%PDF-current')
        errors = []
        self.assertEqual(bundle.migrate(self.db, self.root, errors=errors), 0)
        self.assertEqual(len(errors), 1)
        last = archive.read_bytes()
        rendered = self.root / 'download.zip'
        bundle.render(archive, 'nested/paper.pdf', self.files / 'LEGACY.pdf', rendered)
        with zipfile.ZipFile(rendered) as z:
            self.assertEqual({n: z.read(n) for n in z.namelist()},
                             {'nested/paper.pdf': b'%PDF-current', 'a': b'file', 'a/other.txt': b'child',
                              '.zotero-reader-state': b'state'})
        self.assertEqual(archive.read_bytes(), last)

    def test_committed_migration_recovery_preserves_a_reused_archive_path(self):
        archive = self.seed('PAPER', {'supplement.tbl': b'values'})
        with bundle.pdf_naming.locked(self.db):
            bundle.migrate_one(self.db, self.root, 'PAPER', bundle.stage_token('PAPER'))
        self.assertTrue(archive.exists())
        # The old ZIP path can be reused before the postcommit cleanup gets CPU.
        archive.unlink()
        archive.write_bytes(b'unrelated owner')
        self.assertEqual(bundle.migrate(self.db, self.root), 0)
        self.assertEqual(archive.read_bytes(), b'unrelated owner')
        self.assertFalse(self.db.execute('SELECT 1 FROM web_pending_unlinks').fetchone())
        manifest = bundle.manifest(self.db, 'PAPER')
        self.assertEqual((self.root / manifest['members'][0]['path']).read_bytes(), b'values')
        self.assertFalse(list(self.files.glob('.pdf-stage-*')))

    def test_pack_reads_edits_and_builds_deterministic_transfer_with_raw_names(self):
        original = self.seed('PAPER', {'nested/model%ZB64': b'initial', 'e\u0301.txt': b'Unicode'})
        baseline = bundle.inspect_archive(original, 'nested/paper.pdf')['tree']
        self.assertEqual(bundle.migrate(self.db, self.root), 1)
        package = bundle.manifest(self.db, 'PAPER')
        self.assertEqual(package['source_tree'], baseline)
        primary, = self.db.execute("SELECT path FROM attachments WHERE id='PAPER'").fetchone()
        (self.root / primary).write_bytes(b'%PDF-edit')
        member = self.root / next(r['path'] for r in package['members'] if r['member'].endswith('%ZB64'))
        member.write_bytes(b'changed')
        first, second = self.root / 'first.zip', self.root / 'second.zip'
        hashes = bundle.pack(self.db, self.root, 'PAPER', first, filename='renamed.pdf')
        self.assertNotEqual(hashes['tree'], baseline)
        self.assertEqual(hashes['primaryMd5'], hashlib.md5(b'%PDF-edit').hexdigest())
        self.assertEqual(hashes, bundle.pack(self.db, self.root, 'PAPER', second, filename='renamed.pdf'))
        self.assertEqual(first.read_bytes(), second.read_bytes())
        self.assertEqual(bundle.inspect_archive(first, 'nested/renamed.pdf', as_primary='nested/paper.pdf')['tree'], hashes['tree'])
        with zipfile.ZipFile(first) as z:
            entries = bundle.members(z, 'nested/renamed.pdf', preserve_names=True)
            self.assertEqual({n: z.read(f) for n, f in entries.items()},
                             {'nested/renamed.pdf': b'%PDF-edit', 'nested/model%ZB64': b'changed', 'e\u0301.txt': b'Unicode'})
        with self.assertRaises(FileExistsError):
            bundle.pack(self.db, self.root, 'PAPER', first)
        member.unlink()
        for replacement in (False, True):
            if replacement:
                member.symlink_to(first)
            with self.assertRaises(OSError):
                bundle.pack(self.db, self.root, 'PAPER', self.root / 'failed.zip')
            self.assertFalse((self.root / 'failed.zip').exists())


if __name__ == '__main__':
    unittest.main()
