"""Inspect the primary document in a Zotero Storage snapshot without extracting it."""
import base64
import copy
import contextlib
import hashlib
import shutil
import json
import os
import sys
import zipfile
import unicodedata
from pathlib import Path, PurePosixPath

from desktop_data import safe_name, zip_members
from pdf_bundle import members, new_output, nfc, primary_name, sibling_names


def primary_digest(path, filename, *, pdf=False, single_output=None):
    with zipfile.ZipFile(path) as archive:
        entries = members(archive, preserve_names=True, transfer_only=True) if pdf or single_output else zip_members(archive)
        if pdf or single_output:
            filename = nfc(filename)
            matches = [key for key in entries if nfc(key) == filename]
            if not matches:
                matches = [key for key in entries if nfc(PurePosixPath(key).name) == filename]
        else:
            matches = [key for key in entries if key == filename]
            if not matches:
                matches = [key for key in entries if PurePosixPath(key).name == filename]
        if len(matches) != 1 or entries[matches[0]].file_size > 1024**3:
            raise ValueError('Snapshot primary file is missing, ambiguous or too large.')
        digest = hashlib.md5()
        single = single_output is not None and len(entries) == 1
        with (archive.open(entries[matches[0]]) as primary,
              new_output(Path(single_output)) if single else contextlib.nullcontext() as output):
            for chunk in iter(lambda: primary.read(256 * 1024), b''):
                digest.update(chunk)
                if output:
                    output.write(chunk)
        result = {'primary': matches[0], 'md5': digest.hexdigest()}
        if single_output is not None:
            result['single'] = single
        return result


def renamed_archive(source, primary, filename, destination, *, pdf=False):
    if PurePosixPath(safe_name(filename)).name != filename:
        raise ValueError('Invalid snapshot filename.')
    with zipfile.ZipFile(source) as archive:
        if pdf:
            entries = members(archive, primary, preserve_names=True, transfer_only=True)
            primary = primary_name(entries, primary)
        else:
            entries = zip_members(archive)
        renamed = str(PurePosixPath(primary).with_name(filename))
        if (primary not in entries or unicodedata.normalize('NFC', filename).casefold() in sibling_names(entries, primary)
                or sum(i.file_size for i in entries.values()) > 1024**3):
            raise ValueError('The snapshot cannot be packaged with this filename.')
        with new_output(Path(destination)) as writer, zipfile.ZipFile(writer, 'w', compression=zipfile.ZIP_DEFLATED) as out:
            for name, info in entries.items():
                entry = copy.copy(info)
                if name == primary:
                    entry.filename = base64.b64encode(renamed.encode()).decode() + '%ZB64' if renamed.endswith('%ZB64') else renamed
                with archive.open(info) as reader, out.open(entry, 'w') as writer:
                    shutil.copyfileobj(reader, writer, length=256 * 1024)
    def digest(algorithm):
        with open(destination, 'rb') as file:
            return hashlib.file_digest(file, algorithm).hexdigest()
    return {'md5': digest('md5'), 'sha': digest('sha256')}


if __name__ == '__main__':
    args = sys.argv[1:]
    pdf = args[:1] == ['--pdf']
    if pdf:
        args = args[1:]
    if len(args) == 2 and args[0] == '--read-member':
        # Both descriptors are pinned by the HTTP server. No archive member is
        # used as a destination path.
        with os.fdopen(3, 'rb') as source, os.fdopen(4, 'wb') as output, zipfile.ZipFile(source) as archive:
            member = args[1]
            entries = members(archive, member, preserve_names=True, transfer_only=True)
            with archive.open(entries[primary_name(entries, member)]) as reader:
                shutil.copyfileobj(reader, output, length=256 * 1024)
    elif len(args) == 4 and args[0] == '--single':
        print(json.dumps(primary_digest(args[1], args[2], single_output=args[3])))
    elif len(args) == 4:
        print(json.dumps(renamed_archive(*args, pdf=pdf)))
    else:
        print(json.dumps(primary_digest(*args, pdf=pdf)))
