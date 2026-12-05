"""Regression tests for PDF package conversion, recovery and temporary transport."""
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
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

    def test_marked_web_snapshots_convert_verified_files_and_keep_changed_archives(self):
        self.db.execute('CREATE TABLE zotero_directory_agreements(id TEXT PRIMARY KEY,contents TEXT)')
        self.db.execute('CREATE TABLE zotero_directory_files(id TEXT PRIMARY KEY,path TEXT,sha256 TEXT)')
        self.db.execute('CREATE TABLE web_file_hashes(item TEXT PRIMARY KEY,path TEXT,md5 TEXT)')
        self.db.execute('CREATE TABLE zotero_sync_primary_hashes(key TEXT PRIMARY KEY,sha TEXT,member TEXT,md5 TEXT)')
        self.db.execute('CREATE TABLE zotero_sync_files(key TEXT PRIMARY KEY,sha TEXT,md5 TEXT)')
        self.db.execute('CREATE TABLE zotero_sync_bindings(kind TEXT,local TEXT,remote TEXT)')
        folder = self.files / '2020'
        folder.mkdir()
        entries = {'site/pages/article.xhtml': b'<html>old</html>', 'site/css/style.css': b'style{}',
                   'site/assets/icon.png': bytes(range(128))}
        primary = next(iter(entries))
        checks = {name: hashlib.sha256(data).hexdigest() for name, data in entries.items()}
        agreement = 'snapshot:' + bundle.tree_digest(checks)
        primary_md5 = hashlib.md5(entries[primary]).hexdigest()
        def seed(key, mime, member=primary):
            path = folder / (key + '.zip')
            with zipfile.ZipFile(path, 'w') as z:
                for name, data in entries.items():
                    z.writestr(name, data)
            rel = path.relative_to(self.root).as_posix()
            self.db.execute('INSERT INTO attachments VALUES(?,?,?,?)', (key, path.name, 'application/zip', rel))
            self.db.execute('INSERT INTO zotero_zip_formats VALUES(?,?,?)', (key, member, mime))
            sha = bundle.digests(path)['sha256']
            self.db.execute('INSERT INTO zotero_directory_files VALUES(?,?,?)', (key, rel, sha))
            self.db.execute('INSERT INTO zotero_directory_agreements VALUES(?,?)', (key, agreement))
            return path, sha
        original, sha = seed('XHTML', 'application/xhtml+xml')
        self.db.execute('INSERT INTO zotero_sync_primary_hashes VALUES(?,?,?,?)', ('XHTML', sha, primary, primary_md5))
        self.db.execute("INSERT INTO zotero_sync_bindings VALUES('items','XHTML','REMOTE22')")
        self.db.execute('INSERT INTO zotero_sync_files VALUES(?,?,?)', ('REMOTE22', sha, primary_md5))
        html, _ = seed('HTML', 'text/html')
        changed, _ = seed('changed-archive', 'text/html')
        with zipfile.ZipFile(changed, 'a') as z:
            z.writestr('local.txt', b'added by NAS owner')
        edited, _ = seed('changed-agreement', 'text/html')
        self.db.execute("UPDATE zotero_directory_agreements SET contents=? WHERE id='changed-agreement'", ('snapshot:' + 'f'*64,))
        stale, _ = seed('changed-baseline', 'text/html')
        self.db.execute('INSERT INTO zotero_sync_files VALUES(?,?,?)', ('changed-baseline', 'e'*64, primary_md5))
        ambiguous, _ = seed('missing-primary', 'text/html', 'absent.html')
        ordinary, _ = seed('user-zip', 'application/zip', None)
        docx, _ = seed('user-docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
        self.db.commit()
        retained = {p: p.read_bytes() for p in (changed, edited, stale, ambiguous, ordinary, docx)}
        errors = []
        self.assertEqual(bundle.migrate(self.db, self.root, errors=errors), 2)
        self.assertEqual(len(errors), 4, errors)
        self.assertEqual(retained, {p: p.read_bytes() for p in retained})
        self.assertFalse(original.exists() or html.exists())
        mime, name, path = self.db.execute("SELECT mime,name,path FROM attachments WHERE id='XHTML'").fetchone()
        self.assertEqual((mime, name), ('application/xhtml+xml', 'article.xhtml'))
        self.assertEqual((self.root / path).read_bytes(), entries[primary])
        self.assertEqual(self.db.execute("SELECT path,md5 FROM web_file_hashes WHERE item='XHTML'").fetchone(), (path, primary_md5))
        self.assertEqual(self.db.execute("SELECT sha256 FROM zotero_directory_files WHERE id='XHTML'").fetchone(), (checks[primary],))
        self.assertEqual(self.db.execute("SELECT contents FROM zotero_directory_agreements WHERE id='XHTML'").fetchone(),
                         (bundle.file_contents(checks[primary], bundle.archive_signature(primary, checks)),))
        self.assertEqual(self.db.execute("SELECT sha FROM zotero_sync_files WHERE key='REMOTE22'").fetchone(), (sha,))
        manifest = bundle.manifest(self.db, 'XHTML')
        self.assertEqual(manifest['primary_path'], primary)
        self.assertEqual(manifest['source_sha256'], sha)
        self.assertEqual({m['member']: (self.root/m['path']).read_bytes() for m in manifest['members']},
                         {k:v for k,v in entries.items() if k != primary})
        self.assertEqual(bundle.migrate(self.db, self.root, errors=[]), 0)
        self.assertEqual(bundle.manifest(self.db, 'XHTML'), manifest)
        self.assertFalse(list(self.files.glob('.pdf-stage-*')))

    def test_empty_package_owns_a_directory_and_discovers_nested_files(self):
        self.seed('EMPTY', {})
        self.assertEqual(bundle.migrate(self.db, self.root), 1)
        folder, = self.db.execute("SELECT path FROM zotero_pdf_directories WHERE id='EMPTY'").fetchone()
        nested = self.root / folder / 'data'
        nested.mkdir()
        foreign = folder + '/other.txt'
        (self.root / foreign).write_text('belongs to another attachment')
        self.db.execute("INSERT INTO attachments VALUES('OTHER','other.txt','text/plain',?)", (foreign,))
        new = nested / 'résumé.csv'
        new.write_bytes(b'current')
        with self.db:
            rows = bundle.discover_companions(self.db, self.root, 'EMPTY')
        out = self.root / 'current.zip'
        bundle.pack(self.db, self.root, 'EMPTY', out)
        with zipfile.ZipFile(out) as z:
            self.assertEqual(z.read(rows[0]['member']), b'current')
            self.assertNotIn('other.txt', z.namelist())
        new.unlink()
        self.assertEqual(bundle.discover_companions(self.db, self.root, 'EMPTY'), rows)
        self.assertTrue((self.root / folder).is_dir())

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

    def stage_download(self, token):
        archive = self.seed(token, {'data/notes.txt': b'notes'})
        stage = self.root / bundle.stage_path(token)
        primary = 'files/import-pdf-' + token + '.pdf'
        with archive.open('rb') as source:
            result = bundle.install_members(self.root, 'REMOTE', source, 'nested/paper.pdf', token=token, primary_target=primary)
        return stage, self.root / primary, self.root / result['members'][0]['path']

    def test_failed_metadata_commit_preserves_independently_edited_bundle_files(self):
        archive = self.seed('PAPER', {'notes.txt': b'notes', 'image.png': b'original', 'clean.txt': b'scratch'})
        token = bundle.stage_token('PAPER')
        with self.assertRaisesRegex(RuntimeError, 'cancel commit'), self.db:
            self.db.execute('BEGIN IMMEDIATE')
            self.assertTrue(bundle.migrate_one(self.db, self.root, 'PAPER', token))
            primary = self.root / self.db.execute("SELECT path FROM attachments WHERE id='PAPER'").fetchone()[0]
            companion = self.files / 'companions' / token
            primary.write_bytes(b'%PDF-edited')
            (companion / 'notes.txt').write_bytes(b'edits')
            replacement = self.root / 'replacement'
            replacement.write_bytes(b'original')  # Identical bytes, a different file.
            replacement.replace(companion / 'image.png')
            raise RuntimeError('cancel commit')

        self.assertIsNone(bundle.manifest(self.db, 'PAPER'))
        bundle.recover_stages(self.db, self.root)
        self.assertEqual(primary.read_bytes(), b'%PDF-edited')
        self.assertEqual((companion / 'notes.txt').read_bytes(), b'edits')
        self.assertEqual((companion / 'image.png').read_bytes(), b'original')
        self.assertFalse((companion / 'clean.txt').exists())
        self.assertTrue(archive.is_file())
        self.assertFalse((self.root / bundle.stage_path(token)).exists())
        self.assertEqual(bundle.migrate(self.db, self.root), 1)
        self.assertEqual(primary.read_bytes(), b'%PDF-edited')
        self.assertEqual((companion / 'notes.txt').read_bytes(), b'edits')

    def test_old_journal_retains_linked_files_without_content_evidence(self):
        token = 'old-receipt'
        stage, primary, member = self.stage_download(token)
        receipt = stage / 'receipt'
        plan = json.loads(receipt.read_text())
        plan['files'] = [target[:2] for target in plan['files']]
        receipt.write_text(json.dumps(plan))
        member.write_bytes(b'owner edit')
        bundle.finish_stage(self.db, self.root, token)
        self.assertEqual(member.read_bytes(), b'owner edit')
        self.assertEqual(primary.read_bytes(), b'%PDF-source')
        self.assertFalse(stage.exists())

    def test_atomic_replacement_while_rollback_hashes_keeps_the_new_file(self):
        token = 'replaced-during-check'
        stage, primary, member = self.stage_download(token)
        digest = bundle.storage.digest_stream
        def replace_publication(reader):
            value = digest(reader)
            if os.path.samestat(os.fstat(reader.fileno()), member.stat()):
                fresh = self.root / 'replacement'
                fresh.write_bytes(b'outside edit')
                fresh.replace(member)
            return value
        with patch.object(bundle.storage, 'digest_stream', side_effect=replace_publication):
            bundle.finish_stage(self.db, self.root, token)
        self.assertEqual(member.read_bytes(), b'outside edit')
        self.assertFalse(primary.exists() or stage.exists())

    def test_remounted_stage_uses_live_hardlinks_for_ownership(self):
        token = 'cloud-intake'
        stage, current, member = self.stage_download(token)
        # Copy the mount into a new inode namespace, retaining hardlinks as a bind mount does.
        mirror = self.root / 'remounted'
        seen = {}
        for source in (self.files, *self.files.rglob('*')):
            dest = mirror / source.relative_to(self.root)
            if source.is_dir():
                dest.mkdir(parents=True)
            else:
                info = source.stat()
                index = (info.st_dev, info.st_ino)
                if index in seen:
                    os.link(seen[index], dest)
                else:
                    shutil.copyfile(source, dest)
                    seen[index] = dest
        moved_stage = mirror / stage.relative_to(self.root)
        self.assertFalse(os.path.samefile(stage, moved_stage))
        moved_pdf = mirror / current.relative_to(self.root)
        moved_pdf.unlink()
        moved_pdf.write_bytes(b'unrelated replacement')
        bundle.finish_stage(self.db, mirror, token)
        self.assertEqual(moved_pdf.read_bytes(), b'unrelated replacement')
        self.assertFalse(moved_stage.exists())
        self.assertFalse((mirror / 'files/companions' / token).exists())
        self.assertTrue(member.exists())

    def test_legacy_marker_recovers_with_same_namespace_or_a_pinned_publication(self):
        for remount in (False, True):
            with self.subTest(remount=remount):
                token = 'old-stage-remounted' if remount else 'old-stage-local'
                stage, current, member = self.stage_download(token)
                (stage / ('owner-' + token)).unlink()
                info = stage.stat()
                old_dev, old_ino = (0, 0) if remount else (info.st_dev, info.st_ino)
                (stage / 'owner').write_text(f'zotpub-pdf-stage/1 {old_dev} {old_ino}')
                plan = json.loads((stage / 'receipt').read_text())
                if remount:
                    plan['directory'] = [0, 0]
                    (stage / 'receipt').write_text(json.dumps(plan))
                current.unlink()
                current.write_bytes(b'a replacement')
                bundle.finish_stage(self.db, self.root, token)
                self.assertEqual(current.read_bytes(), b'a replacement')
                self.assertFalse(member.exists())
                self.assertFalse(stage.exists())
                self.assertFalse((self.files / 'companions' / token).exists())

    def test_unverified_stage_keeps_the_journal_and_other_migrations_can_finish(self):
        token = bundle.stage_token('old-source')
        stage, current, member = self.stage_download(token)
        witness = stage / ('owner-' + token)
        witness.unlink()
        witness.write_bytes((stage / 'owner').read_bytes())  # Same marker text, different inode.
        current.unlink()
        current.write_bytes(b'external PDF')
        command = [sys.executable, bundle.__file__, '--discard-stage', str(self.root), 'files/companions/' + token]
        rejected = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(rejected.returncode, 3, rejected.stderr)
        self.assertIn('ownership markers are not linked', rejected.stderr)
        self.assertNotIn('Traceback', rejected.stderr)
        self.assertTrue(stage.exists())
        self.assertEqual(current.read_bytes(), b'external PDF')
        self.assertEqual(member.read_bytes(), b'notes')
        (stage / 'owner').write_bytes(b'zotpub-pdf-stage/2 wrong-operation')
        errors = []
        self.assertEqual(bundle.migrate(self.db, self.root, errors=errors), 1)
        self.assertEqual(len(errors), 1)
        self.assertIn('ownership marker does not match', errors[0])
        self.assertEqual(current.read_bytes(), b'external PDF')
        self.assertEqual(member.read_bytes(), b'notes')
        witness.unlink()
        (stage / 'owner').write_bytes(b'zotpub-pdf-stage/1 0 0')
        member.unlink()
        member.write_bytes(b'external notes')
        rejected = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(rejected.returncode, 3, rejected.stderr)
        self.assertIn('no published hardlink verifies', rejected.stderr)
        self.assertEqual(member.read_bytes(), b'external notes')
        self.assertTrue((stage / 'receipt').is_file())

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
