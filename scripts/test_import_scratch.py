"""Exercise import scratch cleanup after the catalog commits and the worker terminates."""
import contextlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import unittest
from uuid import uuid4

import test_directory_import_groups
import directory_import
import directory_import_groups


class InterruptedImport(unittest.TestCase):
    def check_restart(self, group, separate, replace=False, before_commit=False, edit=None):
        fixture = test_directory_import_groups.GroupImport()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        data, source = fixture.data.resolve(), fixture.source.resolve()
        scripts = Path(directory_import.__file__).resolve().parent
        service = (scripts.parent / 'server/directory-import.ts').as_uri()
        def restart():
            return subprocess.run(['node', '--input-type=module', '-e',
                            f'import {{createDirectoryImports}} from "{service}"; createDirectoryImports(process.argv[1]).close()',
                            str(data)], check=True, capture_output=True, text=True)
        restart()
        id_ = str(uuid4())
        jobs = data / 'directory-imports'
        with contextlib.closing(sqlite3.connect(jobs / 'jobs.sqlite')) as catalog, catalog:
            catalog.execute("INSERT INTO jobs(id, folder, phase) VALUES (?, 'Desktop', 'importing')", (id_,))
        scratch = jobs / id_ / 'temp/worker'
        scratch.mkdir(parents=True)
        output = data / ('groups' if group else 'files')
        output.mkdir(exist_ok=True)
        if group and before_commit:
            # An existing verified group publishes into its permanent catalog.
            directory_import_groups.initialize_group(fixture.group, 8001, 'Field team', fixture.access['account'])
            output = fixture.group.resolve() / 'files'
        unrelated = output / ('.group-import-unregistered' if group else '.import-unregistered')
        unrelated.mkdir()
        (unrelated / 'notes').write_bytes(b'independent NAS file')

        worker = """
from pathlib import Path
import directory_import as imp, import_scratch, json, os, sys
data, source, scratch = map(Path, sys.argv[1:4])
manifest, rights, group, separate, before_commit = map(json.loads, sys.argv[4:])
same = import_scratch.same_filesystem
if separate:
    import_scratch.same_filesystem = lambda dest, temp: temp != scratch and same(dest, temp)
recover = imp.pdf_bundle.recover_stages
def stop_after_commit(db, root, *args, **kwargs):
    if (not db.in_transaction and (root != data) == group and db.execute('SELECT count(*) FROM attachments').fetchone()[0]):
        os._exit(31)
    recover(db, root, *args, **kwargs)
if before_commit:
    single = imp.execute_single
    def interrupt(command, source, root, manifest, library, **opts):
        if (root != data) == group:
            opts['before_commit'] = lambda: os._exit(31)
        return single(command, source, root, manifest, library, **opts)
    imp.execute_single = interrupt
else:
    imp.pdf_bundle.recover_stages = stop_after_commit
imp.execute('import', source, data, manifest, group_access=lambda:rights, scratch=scratch)
"""
        child = subprocess.run([sys.executable, '-c', worker, str(data), str(source), str(scratch),
                                *map(json.dumps, [fixture.manifest, fixture.access, group, separate, before_commit])],
                               env={**os.environ, 'PYTHONPATH':str(scripts)})
        self.assertEqual(child.returncode, 31)
        if separate:
            receipt, = (scratch / 'external').iterdir()
            stranded = Path(json.loads(receipt.read_text())[0])
            self.assertEqual(stranded.parent, output)
        else:
            stranded, = scratch.glob('.group-import-*' if group and not before_commit else '.import-*')
        self.assertTrue(any(f.is_file() for f in stranded.rglob('*')))
        published = None
        if before_commit or not group:
            key = 'DATA8888' if group else 'ATTACH01'
            published, = output.glob('import-' + key + '-*')
            original = published.read_bytes()
            inode = published.stat().st_ino
            if edit == 'replace':
                occupant = output / 'nas-copy'
                occupant.write_bytes(original)
                occupant.replace(published)
            elif edit == 'in-place':
                stamp = published.stat()
                changed = bytes([original[0] ^ 1]) + original[1:]
                published.write_bytes(changed)
                # An editor can restore mtime and size; prove the actual digest.
                os.utime(published, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
        if replace:
            stranded.rename(output / 'original-scratch')
            stranded.mkdir()
            (stranded / 'operator-file').write_text('keep')
            # Another job has ordinary scratch which must still be retired.
            other = str(uuid4())
            with contextlib.closing(sqlite3.connect(jobs / 'jobs.sqlite')) as catalog, catalog:
                catalog.execute("INSERT INTO jobs(id,folder,phase) VALUES (?,'Other','source')", (other,))
            other_temp = jobs / other / 'temp/worker'
            other_temp.mkdir(parents=True)
        log = restart().stderr
        if published and before_commit:
            if edit:
                self.assertIn(published.name, log)
                self.assertEqual(published.read_bytes(), changed if edit == 'in-place' else original)
            else:
                self.assertFalse(published.exists())
            with contextlib.closing(sqlite3.connect(output.parent / 'library.sqlite')) as db:
                self.assertIsNone(db.execute('SELECT path FROM attachments WHERE id=?', (key,)).fetchone())
        elif published:
            self.assertEqual((published.stat().st_ino, published.read_bytes()), (inode, original))
        if replace:
            self.assertIn(str(stranded), log)
            self.assertTrue(receipt.is_file())
            self.assertEqual((stranded / 'operator-file').read_text(), 'keep')
            self.assertFalse(other_temp.exists())
        else:
            self.assertFalse(stranded.exists())
            self.assertFalse(scratch.exists())
        self.assertEqual((unrelated / 'notes').read_bytes(), b'independent NAS file')
        with contextlib.closing(sqlite3.connect(jobs / 'jobs.sqlite')) as catalog:
            self.assertEqual(catalog.execute('SELECT phase FROM jobs WHERE id=?', (id_,)).fetchone(), ('error',))
        scratch.mkdir(parents=True, exist_ok=True)
        directory_import.execute('import', source, data, fixture.manifest, group_access=lambda:fixture.access, scratch=scratch)
        for root, key, expected in [(data, 'ATTACH01', b'%PDF-local'), (data / 'groups/8001', 'DATA8888', b'group bytes')]:
            with contextlib.closing(sqlite3.connect(root / 'library.sqlite')) as db:
                relative, = db.execute('SELECT path FROM attachments WHERE id=?', (key,)).fetchone()
            self.assertEqual((root / relative).read_bytes(), expected)

    def test_precommit_exit_retires_only_the_uncommitted_plain_publication(self):
        for group, separate, edit in [(False, False, None), (False, True, 'replace'),
                                      (True, False, 'in-place'), (True, True, None)]:
            with self.subTest(group=group, separate=separate, edit=edit):
                self.check_restart(group, separate, before_commit=True, edit=edit)

    def test_replaced_scratch_keeps_its_receipt_while_other_jobs_clean_up(self):
        self.check_restart(group=False, separate=True, replace=True)

    def test_restart_retires_only_the_interrupted_job_scratch(self):
        for group in (False, True):
            for separate in (False, True):
                with self.subTest(group=group, separate=separate):
                    self.check_restart(group, separate)
