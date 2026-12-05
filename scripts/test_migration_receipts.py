import contextlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest

from desktop_test_fixture import TARGET
from migrate_library_data import check_backup, migrate
import pdf_bundle
import pdf_naming


class MigrationReceipts(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.source = Path(tmp.name).resolve() / 'old'
        self.target = self.source.with_name('new')
        (self.source / 'files').mkdir(parents=True)
        with self.catalog(self.source) as db:
            db.executescript(TARGET)
            pdf_naming.initialize(db)
            db.execute("INSERT INTO items VALUES('PARENT01',?,'2026-01-01',1)",
                       (json.dumps({'itemType': 'book', 'title': 'Canopy survey', 'date': '2024'}),))
            db.execute("INSERT INTO attachments VALUES('PAPER001','PARENT01','article.pdf','application/pdf','files/paper.pdf')")
            (self.source / 'files/paper.pdf').write_bytes(b'original')
            db.commit()
            self.plan = pdf_naming.plan(db, self.source, 'PAPER001')

    @contextlib.contextmanager
    def catalog(self, root):
        with contextlib.closing(sqlite3.connect(root / 'library.sqlite')) as db, db:
            yield db

    def check_resume(self):
        migrate(self.source, self.target)
        with self.catalog(self.target) as db:
            status = pdf_naming.drain(db, self.target)
            self.assertEqual((status['errors'], status['pending']), ([], 0))
            self.assertEqual(db.execute("SELECT path FROM attachments WHERE id='PAPER001'").fetchone(), (self.plan[1],))
        self.assertEqual((self.target / self.plan[1]).read_bytes(), b'original')
        self.assertFalse((self.target / self.plan[0]).exists())
        self.assertTrue((self.source / self.plan[0]).is_file())

    def test_portable_backup_requires_settled_rename_receipts(self):
        with self.assertRaisesRegex(ValueError, 'pdf_naming_moves.*paper.pdf'):
            check_backup(self.source)
        with self.catalog(self.source) as db:
            self.assertEqual(pdf_naming.drain(db, self.source)['pending'], 0)
        check_backup(self.source)
        import shutil
        shutil.copytree(self.source, self.target)
        check_backup(self.target)
        with self.catalog(self.target) as db:
            self.assertEqual(pdf_naming.drain(db, self.target)['errors'], [])
        self.assertEqual((self.target / self.plan[1]).read_bytes(), b'original')

    def test_interrupted_rename_replays_with_new_inodes(self):
        self.check_resume()
        with self.catalog(self.source) as db:
            self.assertEqual(db.execute('SELECT dev,ino FROM pdf_naming_moves').fetchone(), self.plan[-2:])

    def test_rename_after_hardlink_publication_finishes_cleanup(self):
        target = self.source / self.plan[1]
        os.link(self.source / self.plan[0], target)
        self.check_resume()
        self.assertTrue(target.samefile(self.source / self.plan[0]))

    def test_committed_rename_retires_only_the_staged_old_hardlink(self):
        with self.catalog(self.source) as db:
            self.assertTrue(pdf_naming.apply_plan(db, self.source, 'PAPER001', self.plan))
        self.check_resume()
        self.assertTrue((self.source / self.plan[0]).samefile(self.source / self.plan[1]))

    def test_replaced_planned_source_refuses_publication(self):
        old = self.source / self.plan[0]
        old.rename(old.with_suffix('.original'))
        old.write_bytes(b'replacement')
        with self.assertRaisesRegex(ValueError, 'pending.*files/paper.pdf.*original library'):
            migrate(self.source, self.target)
        self.assertFalse(self.target.exists())
        self.assertEqual(old.read_bytes(), b'replacement')

    def test_verified_unlinks_remain_valid_for_the_copy(self):
        paths = ['files/python.zip', 'files/node-stamp', 'files/node-identity']
        for relative in paths:
            (self.source / relative).write_bytes(b'retired bytes')
        with self.catalog(self.source) as db:
            pdf_bundle.initialize(db)
            pdf_bundle.queue_archive(db, paths[0], (self.source / paths[0]).stat())
            for relative in paths[1:]:
                db.execute('INSERT INTO web_pending_unlinks VALUES(?)', (relative,))
                db.execute('INSERT INTO web_unlink_identities VALUES(?,?)', (relative, self.node_receipt(self.source, relative)))
        migrate(self.source, self.target)
        with self.catalog(self.target) as db:
            for relative in paths:
                expected = (pdf_bundle.receipt_identity((self.target / relative).stat()) if relative.endswith('.zip')
                            else self.node_receipt(self.target, relative))
                self.assertEqual(db.execute('SELECT identity FROM web_unlink_identities WHERE path=?',
                                            (relative,)).fetchone(), (expected,))
            pdf_bundle.clean_archives(db, self.target)
        subprocess.run(['node', '--input-type=module', '-e', """
            import {DatabaseSync} from 'node:sqlite';
            import {join} from 'node:path';
            import {cleanDeletedFiles} from './server/managed-files.ts';
            const root = process.argv[1];
            const db = new DatabaseSync(join(root, 'library.sqlite'));
            cleanDeletedFiles(db, root);
            db.close();
        """, str(self.target)], cwd=Path(__file__).resolve().parents[1], check=True)
        self.assertTrue(all(not (self.target / relative).exists() for relative in paths))
        self.assertTrue(all((self.source / relative).exists() for relative in paths))

    def test_replaced_unlink_fails_before_publication(self):
        retired = self.source / 'files/retired.zip'
        retired.write_bytes(b'old')
        with self.catalog(self.source) as db:
            pdf_bundle.queue_archive(db, 'files/retired.zip', retired.stat())
        retired.rename(retired.with_suffix('.original'))
        retired.write_bytes(b'unrelated file')
        with self.assertRaisesRegex(ValueError, 'pending.*files/retired.zip.*original library'):
            migrate(self.source, self.target)
        self.assertFalse(self.target.exists())
        self.assertEqual(retired.read_bytes(), b'unrelated file')

    @staticmethod
    def node_receipt(root, relative):
        result = subprocess.check_output(['node', '--input-type=module', '-e', """
            import {lstatSync} from 'node:fs';
            import {fileIdentity, fileStamp} from './server/managed-files.ts';
            const path = process.argv[1];
            console.log((path.endsWith('-stamp') ? fileStamp : fileIdentity)(lstatSync(path, {bigint:true})));
        """, str(root / relative)], cwd=Path(__file__).resolve().parents[1], text=True)
        return result.strip()
