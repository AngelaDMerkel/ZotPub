import contextlib
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from migrate_library_data import check_backup, migrate, checksum
import pdf_bundle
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

    def register_group(self):
        with contextlib.closing(sqlite3.connect(self.old / 'library.sqlite')) as db, db:
            db.execute('CREATE TABLE zotpub_groups(id INTEGER PRIMARY KEY, name TEXT, account INTEGER)')
            db.execute("INSERT INTO zotpub_groups VALUES(71,'Example group',25)")

    def test_registered_group_must_have_its_own_catalog(self):
        self.register_group()
        with self.assertRaisesRegex(ValueError, 'Registered group 71 is missing'):
            migrate(self.old, self.new)
        self.assertFalse(self.new.exists())

    def test_group_account_mismatch_fails_before_publish_and_legacy_scope_is_supported(self):
        self.register_group()
        group = self.old / 'groups/71'
        group.mkdir(parents=True)
        with contextlib.closing(sqlite3.connect(group / 'library.sqlite')) as db, db:
            db.executescript(TARGET)
            db.executescript("CREATE TABLE zotpub_library_scope(groupID INTEGER PRIMARY KEY, name TEXT);"
                             "INSERT INTO zotpub_library_scope VALUES(71,'Example group');"
                             "CREATE TABLE zotpub_group_account(account INTEGER PRIMARY KEY);"
                             "INSERT INTO zotpub_group_account VALUES(99);")
        with self.assertRaisesRegex(ValueError, 'different account identity'):
            migrate(self.old, self.new)
        self.assertFalse(self.new.exists())
        # Older verified group catalogs rely on the personal registry's account.
        with contextlib.closing(sqlite3.connect(group / 'library.sqlite')) as db, db:
            db.execute('DROP TABLE zotpub_group_account')
        migrate(self.old, self.new)
        self.assertTrue((self.new/'groups/71/library.sqlite').is_file())

    def test_missing_entire_managed_file_directory_is_not_a_verified_migration(self):
        with contextlib.closing(sqlite3.connect(self.old / 'library.sqlite')) as db, db:
            db.execute("INSERT INTO attachments VALUES('FILE2222','SAMPLE01','paper.pdf','application/pdf','files/paper.pdf')")
        (self.old/'files').rename(self.old/'unmounted-test')
        with self.assertRaisesRegex(ValueError, 'managed files directory is missing'):
            migrate(self.old, self.new)
        self.assertFalse(self.new.exists())

    def test_missing_primary_requires_explicit_partial_backup_and_never_migrates(self):
        with contextlib.closing(sqlite3.connect(self.old / 'library.sqlite')) as db, db:
            db.execute("INSERT INTO attachments VALUES('FILE2222','SAMPLE01','absent.pdf','application/pdf','files/absent.pdf')")
        for check in (lambda: check_backup(self.old), lambda: migrate(self.old, self.new)):
            with self.assertRaisesRegex(ValueError, 'FILE2222: files/absent.pdf'):
                check()
        tool = [sys.executable, '-B', str(Path(__file__).with_name('migrate_library_data.py'))]
        partial = subprocess.run(tool + ['--check-backup', '--allow-missing', str(self.old)],
                                 text=True, capture_output=True, check=True)
        self.assertIn('Partial backup only', partial.stderr)
        self.assertIn('FILE2222: files/absent.pdf', partial.stderr)
        self.assertNotIn('ready', partial.stdout)
        denied = subprocess.run(tool + ['--allow-missing', str(self.old), str(self.new)], capture_output=True)
        self.assertNotEqual(denied.returncode, 0)
        self.assertFalse(self.new.exists())

    def test_group_companions_and_legacy_bundles_require_files_in_their_own_scope(self):
        self.register_group()
        group = self.old / 'groups/71'
        (group / 'files').mkdir(parents=True)
        (group / 'files/primary.html').write_bytes(b'page')
        with contextlib.closing(sqlite3.connect(group / 'library.sqlite')) as db, db:
            db.executescript(TARGET)
            pdf_bundle.initialize(db)
            db.executescript("""
                CREATE TABLE zotpub_library_scope(groupID INTEGER PRIMARY KEY, name TEXT);
                INSERT INTO zotpub_library_scope VALUES(71,'Example group');
                INSERT INTO items(id,data,updated) VALUES('PARENT01','{}','2026-01-01');
                INSERT INTO attachments VALUES('FILE3333','PARENT01','primary.html','text/html','files/primary.html');
                INSERT INTO zotero_pdf_working VALUES('FILE3333','primary.html','','','');
                INSERT INTO zotero_pdf_members VALUES('FILE3333','paper.pdf','files/paper.pdf','');
                INSERT INTO attachments VALUES('FILE4444','PARENT01','old.pdf','application/pdf','files/old.pdf');
                INSERT INTO zotero_pdf_bundles VALUES('FILE4444','old.pdf','files/old.zip','','');
            """)
        (group / 'files/old.pdf').write_bytes(b'old')
        self.assertEqual(check_backup(self.old, allow_missing=True),
                         ['FILE3333: groups/71/files/paper.pdf', 'FILE4444: groups/71/files/old.zip'])
        with self.assertRaisesRegex(ValueError, 'FILE3333: groups/71/files/paper.pdf'):
            migrate(self.old, self.new)
        self.assertFalse(self.new.exists())
        (group / 'files/paper.pdf').write_bytes(b'group bytes')
        (group / 'files/old.zip').write_bytes(b'legacy bundle')
        self.assertEqual(check_backup(self.old), [])
        migrate(self.old, self.new)
        self.assertEqual((self.new / 'groups/71/files/paper.pdf').read_bytes(), b'group bytes')
        self.assertEqual((self.new / 'groups/71/files/old.zip').read_bytes(), b'legacy bundle')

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

    def test_preflight_checks_group_upload_and_sync_staging_before_copying(self):
        self.register_group()
        group = self.old / 'groups/71'
        (group/'files').mkdir(parents=True)
        with contextlib.closing(sqlite3.connect(group/'library.sqlite')) as db:
            db.executescript(TARGET)
            db.executescript("""CREATE TABLE zotpub_library_scope(groupID INTEGER PRIMARY KEY, name TEXT);
                INSERT INTO zotpub_library_scope VALUES(71,'Example group');
                CREATE TABLE web_uploads(path TEXT,phase TEXT,previous_bundle TEXT);
                INSERT INTO web_uploads VALUES('files/pending','pending','old-bundle-stamp');""")
            for table in ['web_uploads', 'web_upload_parts', 'web_upload_bundle_stages',
                          'zotero_sync_parts', 'zotero_sync_bundle_stages','web_pending_unlinks']:
                if table != 'web_uploads':
                    db.executescript(f"CREATE TABLE {table}(path TEXT); INSERT INTO {table} VALUES('files/pending');")
                for check in (lambda: check_backup(self.old), lambda: migrate(self.old, self.new)):
                    with self.assertRaisesRegex(ValueError, table + ': groups/71/files/pending'):
                        check()
                self.assertFalse(self.new.exists())
                db.executescript(f'DROP TABLE {table};')
        migrate(self.old, self.new)
        self.assertTrue((self.new/'groups/71/library.sqlite').exists())

    def test_unsettled_filesystem_journals_prevent_publication(self):
        for relative in ['.connector-staging/key', 'files/.pdf-stage-interrupted/plan',
                         'groups/.group-import-staged/catalog', 'directory-imports/job/temp/worker/publications/receipt']:
            path = self.old / relative
            path.parent.mkdir(parents=True)
            path.write_bytes(b'pending')
            with self.assertRaisesRegex(ValueError, 'Pending file work prevents migration'):
                migrate(self.old, self.new)
            self.assertFalse(self.new.exists())
            self.assertEqual(path.read_bytes(), b'pending')
            path.unlink()
            path.parent.rmdir()

    def test_snapshot_paths_resembling_staging_directories_are_ordinary_files(self):
        relative = Path('files/companions/entry/.connector-staging/.pdf-stage-example/notes.txt')
        (self.old / relative).parent.mkdir(parents=True)
        (self.old / relative).write_bytes(b'companion')
        self.assertEqual(check_backup(self.old), [])
        migrate(self.old, self.new)
        self.assertEqual((self.new / relative).read_bytes(), b'companion')
