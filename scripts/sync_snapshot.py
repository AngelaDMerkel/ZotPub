"""Inspect the primary document in a Zotero Storage snapshot without extracting it."""
import hashlib
import json
import sys
import zipfile
from pathlib import PurePosixPath

from import_zotero import zip_members


def primary_digest(path, filename):
    with zipfile.ZipFile(path) as archive:
        entries = zip_members(archive)
        matches = [key for key in entries if key == filename]
        if not matches:
            matches = [key for key in entries if PurePosixPath(key).name == filename]
        if len(matches) != 1 or entries[matches[0]].file_size > 1024**3:
            raise ValueError('Snapshot primary file is missing, ambiguous or too large.')
        digest = hashlib.md5()
        with archive.open(entries[matches[0]]) as primary:
            for chunk in iter(lambda: primary.read(256 * 1024), b''):
                digest.update(chunk)
        return {'primary': matches[0], 'md5': digest.hexdigest()}


if __name__ == '__main__':
    print(json.dumps(primary_digest(sys.argv[1], sys.argv[2])))
