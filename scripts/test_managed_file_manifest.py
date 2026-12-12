"""Exercise the shared ownership and publication contract from both runtimes."""
import contextlib
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest

from desktop_test_fixture import TARGET
import pdf_bundle


class ManifestTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.catalog = Path(folder.name).resolve() / 'library.sqlite'
        with contextlib.closing(sqlite3.connect(self.catalog)) as db:
            db.executescript(TARGET + """
                INSERT INTO items(id,data,updated) VALUES('PARENT22','{"itemType":"book"}','2026-01-01');
                INSERT INTO attachments VALUES('BOOK2222','PARENT22','book.epub','application/epub+zip','files/book.epub');
                INSERT INTO attachments VALUES('PAGE2222','PARENT22','page.html','text/html','files/page.html');
                INSERT INTO attachments VALUES('FILE2222','PARENT22','old.pdf','application/pdf','files/old.pdf');
            """)

    def node(self, body):
        program = """
            import assert from 'node:assert/strict';
            import {DatabaseSync} from 'node:sqlite';
            import {initializeFileManifest, publishWorkingManifest} from './server/managed-file-manifest.ts';
            import {ensureWebVersions} from './server/web-versions.ts';
            const db = new DatabaseSync(process.argv[1]);
        """ + body + '\ndb.close();'
        return subprocess.check_output(['node','--input-type=module','-e',program,str(self.catalog)],
                                       cwd=Path(__file__).resolve().parents[1], text=True)

    def claims(self):
        with contextlib.closing(sqlite3.connect(self.catalog.as_uri()+'?mode=ro', uri=True)) as db:
            return db.execute(f'SELECT id,role,path,member FROM {pdf_bundle.path_claims(db)} ORDER BY id,role').fetchall()

    def test_legacy_paths_and_conflicting_owners_survive_initialization(self):
        self.assertEqual(len(self.claims()), 3)
        with contextlib.closing(sqlite3.connect(self.catalog)) as db:
            db.executescript("""
                CREATE TABLE zotero_pdf_bundles(id TEXT PRIMARY KEY,primary_path TEXT,path TEXT UNIQUE,sha256 TEXT,primary_md5 TEXT);
                CREATE TABLE zotero_pdf_working(id TEXT PRIMARY KEY,primary_path TEXT,source_sha256 TEXT,source_md5 TEXT,source_tree TEXT);
                CREATE TABLE zotero_pdf_members(id TEXT,member TEXT,path TEXT UNIQUE,sha256 TEXT,PRIMARY KEY(id,member));
                INSERT INTO zotero_pdf_bundles VALUES('FILE2222','old.pdf','files/archive.zip','a','b');
                INSERT INTO zotero_pdf_working VALUES('PAGE2222','page.html','c','d','e');
                INSERT INTO zotero_pdf_members VALUES('PAGE2222','companion.epub','files/book.epub','f');
            """)
        before = self.claims()
        self.node("""
            ensureWebVersions(db);
            assert.equal(db.prepare('SELECT count(*) n FROM managed_file_paths').get().n,5);
            assert.equal(db.prepare("SELECT count(*) n FROM managed_file_paths WHERE path='files/book.epub'").get().n,2);
            assert.throws(()=>db.prepare("INSERT INTO library_file_write VALUES(?,?,?,?,?,?)")
                .run('BOOK2222','PARENT22','book.epub','application/epub+zip','files/archive.zip',0), /already registered/);
        """)
        self.assertEqual(before, self.claims())
        with contextlib.closing(sqlite3.connect(self.catalog)) as db:
            pdf_bundle.initialize(db)
            self.assertEqual(pdf_bundle.path_claims(db), 'managed_file_paths')
            self.assertEqual(db.execute('SELECT version FROM zotpub_file_manifest_schema').fetchone(), (1,))
            self.assertTrue(pdf_bundle.referenced(db, 'files/archive.zip'))

    def test_python_initialization_does_not_commit_and_node_observes_identical_members(self):
        member = dict(member='figs/map.png', path='files/companions/PAGE2222/figs/map.png', sha256='member')
        package = dict(primary_path='page.html', source_sha256='package', source_md5='md5', source_tree='tree',
                       directory='files/companions/PAGE2222', members=[member])
        with contextlib.closing(sqlite3.connect(self.catalog)) as db:
            db.execute('BEGIN IMMEDIATE')
            pdf_bundle.initialize(db)
            pdf_bundle.record(db, 'PAGE2222', package)
            db.rollback()
            self.assertIsNone(db.execute("SELECT 1 FROM sqlite_schema WHERE name='managed_file_paths'").fetchone())
            self.assertEqual(len(self.claims()), 3)
            db.execute('BEGIN IMMEDIATE')
            pdf_bundle.initialize(db)
            pdf_bundle.record(db, 'PAGE2222', package)
            db.commit()
        result = self.node("""
            initializeFileManifest(db);
            console.log(JSON.stringify(db.prepare("SELECT member,path,sha256 FROM zotero_pdf_members WHERE id='PAGE2222'").all()));
            const data = {primary_path:'old.pdf',source_sha256:'a',source_md5:'b',source_tree:'c',
                directory:'files/companions/FILE2222',members:[{member:'a.png',path:'files/book.epub',sha256:'x'}]};
            assert.throws(()=>publishWorkingManifest(db,'FILE2222',data), /transaction/);
            db.exec('BEGIN IMMEDIATE');
            assert.throws(()=>publishWorkingManifest(db,'FILE2222',data), /conflicts/);
            assert.equal(db.prepare("SELECT * FROM zotero_pdf_directories WHERE id='FILE2222'").get(),undefined);
            data.members[0].path='files/companions/FILE2222/a.png';
            publishWorkingManifest(db,'FILE2222',data);
            db.exec('COMMIT');
        """)
        self.assertEqual(json.loads(result), [member])
        self.assertIn(('FILE2222','companion','files/companions/FILE2222/a.png','a.png'), self.claims())

    def test_future_version_is_never_downgraded(self):
        with contextlib.closing(sqlite3.connect(self.catalog)) as db:
            db.executescript("""CREATE TABLE zotpub_file_manifest_schema(id INTEGER PRIMARY KEY,version INTEGER);
                INSERT INTO zotpub_file_manifest_schema VALUES(1,2);""")
            with self.assertRaisesRegex(ValueError, 'Unsupported managed file manifest version'):
                pdf_bundle.initialize(db)
        self.node("assert.throws(()=>initializeFileManifest(db), /Unsupported managed file manifest version/);")
        with contextlib.closing(sqlite3.connect(self.catalog)) as db:
            self.assertEqual(db.execute('SELECT version FROM zotpub_file_manifest_schema').fetchall(), [(2,)])
            self.assertIsNone(db.execute("SELECT 1 FROM sqlite_schema WHERE name='managed_file_paths'").fetchone())
