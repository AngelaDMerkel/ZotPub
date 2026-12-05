import contextlib
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from migrate_library_data import migrate, checksum
from desktop_test_fixture import TARGET


class MigrationTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.old, self.new = self.root / 'volume', self.root / 'nas'
        self.old.mkdir()
        with contextlib.closing(sqlite3.connect(self.old / 'library.sqlite')) as db, db:
            db.executescript(TARGET)
            db.execute("INSERT INTO items(id,data,updated) VALUES('SAMPLE01','{}','2026-01-01')")
        (self.old / 'files').mkdir()
        self.file = self.old / 'files/paper.pdf'
        self.file.write_bytes(b'original edit')
        os.link(self.file, self.old / 'files/proof')

    def test_counts_bytes_and_hardlinks_survive_and_existing_destinations_are_preserved(self):
        counts, files = migrate(self.old, self.new)
        self.assertEqual(counts['items'], 1)
        self.assertEqual(files, 3)
        copied = self.new / 'files/paper.pdf'
        self.assertEqual(copied.read_bytes(), self.file.read_bytes())
        self.assertTrue(copied.samefile(self.new / 'files/proof'))
        self.assertFalse(copied.samefile(self.file))
        with self.assertRaisesRegex(ValueError, 'new directory'):
            migrate(self.old, self.new)

    def test_changed_source_never_publishes_partial_migration(self):
        def change_after_copy(path):
            digest = checksum(path)
            if path.parent == self.file.parent:
                self.file.write_bytes(b'edited while migrating')
            return digest
        with patch('migrate_library_data.checksum', side_effect=change_after_copy):
            with self.assertRaisesRegex(ValueError, 'source changed'):
                migrate(self.old, self.new)
        self.assertFalse(self.new.exists())
        self.assertFalse(list(self.root.glob('.zotpub-migration-*')))
