"""Test the logical members in snapshots used for Zotero Storage transfers."""
import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile

from sync_snapshot import primary_digest, renamed_archive


class SyncSnapshotTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def archive(self, entries):
        path = self.root / 'source.zip'
        with ZipFile(path, 'w') as out:
            for name, data in entries.items():
                out.writestr(name, data)
        return path

    def test_pdf_primary_lookup_accepts_canonical_unicode_and_returns_original_path(self):
        name = 'nested/Cafe\u0301.pdf'
        data = b'%PDF-test'
        path = self.archive({name: data, 'nested/figure.png': b'figure'})
        self.assertEqual(primary_digest(path, 'Caf\u00e9.pdf', pdf=True),
                         {'primary': name, 'md5': hashlib.md5(data).hexdigest()})

    def test_pdf_primary_lookup_rejects_an_ambiguous_normalized_basename(self):
        path = self.archive({'first/Cafe\u0301.pdf': b'%PDF-first', 'second/Caf\u00e9.pdf': b'%PDF-second'})
        with self.assertRaisesRegex(ValueError, 'ambiguous'):
            primary_digest(path, 'Caf\u00e9.pdf', pdf=True)
        self.assertEqual(primary_digest(path, 'first/Caf\u00e9.pdf', pdf=True)['primary'], 'first/Cafe\u0301.pdf')

    def test_renaming_pdf_primary_preserves_every_regular_companion_name_and_content(self):
        companions = {'.zotero-reader-state': b'Zotero state', '.DS_Store': b'Finder metadata',
                      'figures/e\u0301.txt': b'original spelling', 'asset': b'file', 'asset/fig.png': b'figure'}
        source = self.archive({'nested/Cafe\u0301.pdf': b'%PDF-test', **companions})
        result = self.root / 'transport.zip'
        renamed_archive(source, 'nested/Caf\u00e9.pdf', 'paper.pdf', result, pdf=True)
        with ZipFile(result) as archive:
            self.assertEqual({name: archive.read(name) for name in archive.namelist()},
                             {'nested/paper.pdf': b'%PDF-test', **companions})

    def test_web_snapshot_keeps_existing_cache_filter_when_renamed(self):
        source = self.archive({'index.html': b'<html></html>', '.zotero-ft-cache': b'cache', 'image.png': b'figure'})
        result = self.root / 'transport.zip'
        renamed_archive(source, 'index.html', 'webpage.html', result)
        with ZipFile(result) as archive:
            self.assertEqual(set(archive.namelist()), {'webpage.html', 'image.png'})
