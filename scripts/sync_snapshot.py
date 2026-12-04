"""Inspect the primary document in a Zotero Storage snapshot without extracting it."""
import copy
import hashlib
import shutil
import json
import os
import sys
import zipfile
from pathlib import PurePosixPath

from import_zotero import safe_name, zip_members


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


def renamed_archive(source, primary, filename, destination):
    if PurePosixPath(safe_name(filename)).name != filename:
        raise ValueError('Invalid snapshot filename.')
    with zipfile.ZipFile(source) as archive:
        entries = zip_members(archive)
        renamed = str(PurePosixPath(primary).with_name(filename))
        if primary not in entries or renamed in entries or sum(i.file_size for i in entries.values()) > 1024**3:
            raise ValueError('The snapshot cannot be packaged with this filename.')
        with zipfile.ZipFile(destination, 'x', compression=zipfile.ZIP_DEFLATED) as out:
            for name, info in entries.items():
                entry = copy.copy(info)
                entry.filename = renamed if name == primary else name
                with archive.open(info) as reader, out.open(entry, 'w') as writer:
                    shutil.copyfileobj(reader, writer, length=256 * 1024)
    def digest(algorithm):
        with open(destination, 'rb') as file:
            return hashlib.file_digest(file, algorithm).hexdigest()
    return {'md5': digest('md5'), 'sha': digest('sha256')}


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--read-pdf':
        # Both descriptors are pinned by the HTTP server. No archive member is
        # used as a destination path.
        with os.fdopen(3, 'rb') as source, os.fdopen(4, 'wb') as output, zipfile.ZipFile(source) as archive:
            entry = zip_members(archive)[sys.argv[2]]
            if entry.file_size > 1024**3:
                raise ValueError('PDF exceeds the 1 GiB reader limit.')
            with archive.open(entry) as reader:
                shutil.copyfileobj(reader, output, length=256 * 1024)
    elif len(sys.argv) == 5:
        print(json.dumps(renamed_archive(*sys.argv[1:])))
    else:
        print(json.dumps(primary_digest(sys.argv[1], sys.argv[2])))
