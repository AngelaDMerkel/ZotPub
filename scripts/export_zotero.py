"""Export the current NAS personal library to a new Zotero Desktop data directory or ZIP."""
import argparse
import contextlib
import errno
from dataclasses import dataclass
import gzip
from html import unescape
import json
import os
import re
from pathlib import Path, PurePosixPath
import shutil
import sqlite3
import stat
import sys
import tempfile
import unicodedata
import zipfile

import pdf_bundle

from desktop_export_data import DesktopLibrary, group_identity, read_records, reserve_desktop_keys
from directory_import import MAX_BYTES
from desktop_data import TYPE_DATES, bounded_copy, digest_stream, portable_path_error, safe_name, source_date_values
from pdf_naming import clean_filename, has_table, parent_fd

TEMPLATE = Path(__file__).with_name('desktop-template.sqlite.gz')


def file_revision(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


@dataclass(frozen=True)
class SourceFile:
    root: Path
    relative: str
    key: str
    revision: tuple | None

    @classmethod
    def capture(cls, data, relative, key):
        try:
            with parent_fd(data, relative) as (fd, name):
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode):
                raise ValueError(f'{key}: invalid managed file ({relative})')
            revision = file_revision(info)
        except FileNotFoundError:
            revision = None
        return cls(data, relative, key, revision)

    def changed(self):
        return ValueError(f'{self.key}: attachment changed during export ({self.relative}). Retry the export.')

    @contextlib.contextmanager
    def open(self):
        try:
            with parent_fd(self.root, self.relative) as (fd, name):
                handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        except FileNotFoundError as error:
            raise self.changed() from error
        with os.fdopen(handle, 'rb') as reader:
            if file_revision(os.fstat(handle)) != self.revision:
                raise self.changed()
            yield reader
            if file_revision(os.fstat(handle)) != self.revision:
                raise self.changed()


def capture_library(src, data):
    group = group_identity(src)
    records = read_records(src, group)
    files = records[1]
    source_dates = ({key: json.loads(fields) for key, fields in src.execute('SELECT id,fields FROM zotero_source_dates')}
                    if has_table(src, 'zotero_source_dates') else {})
    note_accounts = {}
    if has_table(src, 'zotero_import_values'):
        for key, field, value in src.execute("SELECT source,field,value FROM zotero_import_values WHERE field IN ('note-accounts','note-link-order')"):
            order, accounts = note_accounts.setdefault(key, ({}, set()))
            if field == 'note-link-order':
                order.update(json.loads(value))
            else:
                accounts.add(value)
    imported_files = set()
    if has_table(src, 'zotero_imported'):
        imported_files = {r[0] for r in src.execute("SELECT id FROM zotero_imported WHERE kind='attachment'")}
        # Untouched legacy rows still contain their imported values. For edited rows without a
        # baseline, preserve the NAS text literally until the original source is supplied again.
        imports = src.execute("SELECT id,version FROM items JOIN zotero_imported USING(id) WHERE kind='item'")
        for key, version in imports:
            item = records[0].get(key)
            if (key not in source_dates and version == 1 and item and item.get('key') == key
                    and item['itemType'] in TYPE_DATES):
                source_dates[key] = source_date_values(item)
    formats = ({key: (primary, mime) for key, primary, mime in src.execute('SELECT * FROM zotero_zip_formats')}
               if has_table(src, 'zotero_zip_formats') else {})
    bundles = ({key: (primary, path, sha) for key, primary, path, sha in
                src.execute('SELECT id,primary_path,path,sha256 FROM zotero_pdf_bundles')}
               if has_table(src, 'zotero_pdf_bundles') else {})
    working = (dict(src.execute('SELECT id,primary_path FROM zotero_pdf_working'))
               if has_table(src, 'zotero_pdf_working') else {})
    warnings = []
    inventory = {}
    def capture(key, path):
        file = SourceFile.capture(data, path, key)
        inventory[path] = file
        return file if file.revision is not None else None

    for key, file in files.items():
        target = capture(key, file['path'])
        file.update(source=target, imported=key in imported_files, zip_format=formats.get(key))
        if key in working:
            primary = working[key]
            members = {}
            for entry in pdf_bundle.discover_companions(src, data, key):
                name = entry['member']
                if name == primary:
                    raise ValueError(f'{key}: attachment manifest also lists the primary as a companion')
                member = capture(key, entry['path'])
                if member:
                    members[name] = member
                else:
                    warnings.append(f'{key}: attachment companion unavailable ({name})')
            if target:
                members[primary] = target
            else:
                warnings.append(f'{key}: primary attachment file unavailable ({primary})')
            file['working_pdf'] = primary, members
        elif key in bundles:
            primary, path, sha = bundles[key]
            package = capture(key, path)
            if not package:
                warnings.append(f'{key}: companion archive unavailable ({path})')
            elif target:
                file['legacy_pdf'] = primary, package, sha
    key_maps = reserve_desktop_keys(src, records[0], records[2], group)
    return (*records, key_maps, source_dates, note_accounts, group), inventory, warnings


def portable_name(name, fallback):
    name = clean_filename(name) or fallback
    if len(name.encode()) > 240:
        suffix = Path(name).suffix
        if len(suffix.encode()) > 32:
            suffix = ''
        name = name.encode()[:240-len(suffix.encode())].decode('utf8', 'ignore') + suffix
    return name


class Output:
    def __init__(self, directory, archive):
        self.directory, self.archive = directory, archive

    def add(self, relative, source):
        with source.open() as reader, self.member(relative) as dest:
            shutil.copyfileobj(reader, dest, length=1024 * 1024)

    @contextlib.contextmanager
    def member(self, relative):
        if self.archive:
            with self.archive.open('Zotero/' + relative, 'w', force_zip64=True) as handle:
                yield handle
        else:
            dest = self.directory / relative
            dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with dest.open('xb') as handle:
                yield handle


def needs_original_layout(archive, entries):
    """Keep nested snapshots with parent paths, escaped URLs, or executable content intact."""
    opaque = {'.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.woff', '.woff2', '.ttf', '.otf'}
    uncertain = re.compile(rb'&#|&(?:Tab|NewLine);|\\|\x00|<script|\bon[a-z]+\s*=', re.I)
    parent_path = re.compile(r"""(?<![.\w])\.\.(?:[/\\?#\s"'()<>]|%2f|%5c|$)|%2e|javascript:""", re.I | re.ASCII)
    for info in entries:
        ext = PurePosixPath(info.filename).suffix.lower()
        if ext in opaque:
            continue
        if ext not in {'.html', '.htm', '.xhtml', '.svg', '.css', '.txt'}:
            return True
        with archive.open(info) as member:
            tail = path_tail = b''
            while chunk := member.read(65536):
                block = tail + chunk
                if uncertain.search(block):
                    return True
                # Browser URLs discard literal tabs and line breaks, and markup decodes character references.
                paths = path_tail + chunk.translate(None, b'\t\r\n')
                if b'&#' in paths:
                    return True
                decoded = unescape(paths.decode('latin-1'))
                if parent_path.search(decoded):
                    return True
                # Keep enough raw URL bytes for a complete HTML5 named reference across a read boundary.
                tail, path_tail = block[-64:], paths[-128:]
    return False


def case_insensitive_folder(directory):
    with tempfile.TemporaryDirectory(prefix='.path-probe-', dir=directory) as probe:
        (Path(probe) / 'Case').touch(exist_ok=False)
        return (Path(probe) / 'case').exists()


def restore_members(output, prefix, primary, entries, opener, filename, warnings, case_insensitive, mime):
    for name in entries:
        safe_name(name)
    if problem := portable_path_error(entries, case_insensitive=False, windows_names=False):
        raise ValueError(f'{prefix}: attachment bundle {problem}.')
    logical = PurePosixPath(primary).with_name(portable_name(filename, PurePosixPath(primary).name))
    # A user rename can match a companion file or directory, even only by case.
    occupied = {unicodedata.normalize('NFC', str(p)).casefold() for name in entries if name != primary
                for p in (PurePosixPath(name), *PurePosixPath(name).parents)}
    if unicodedata.normalize('NFC', str(logical)).casefold() in occupied:
        logical = PurePosixPath(primary)
    names = [logical if name == primary else name for name in entries]
    if not output.archive:
        problem = portable_path_error(names, case_insensitive=case_insensitive, windows_names=os.name == 'nt')
        if problem:
            raise ValueError(f'{prefix}: attachment bundle {problem} for this destination.')
    if problem := portable_path_error(names):
        warnings.append(f'{prefix}: attachment bundle {problem}. Original companion paths preserved.')
    remaining = MAX_BYTES
    for name in entries:
        relative = str(logical) if name == primary else name
        with opener(name) as reader, output.member(prefix + relative) as dest:
            remaining -= bounded_copy(reader, dest, remaining)
    return str(logical), mime


def restore_archived_pdf(output, prefix, package, primary, current, filename, warnings, case_insensitive):
    with package.open() as handle, zipfile.ZipFile(handle) as archive:
        entries = pdf_bundle.members(archive, primary, preserve_names=True)
        canonical = unicodedata.normalize('NFC', primary)
        primary = next(name for name in entries if unicodedata.normalize('NFC', name) == canonical)

        def opener(name):
            return current.open() if current and name == primary else archive.open(entries[name])

        return restore_members(output, prefix, primary, entries, opener, filename, warnings, case_insensitive, 'application/pdf')


def restore_snapshot(output, prefix, file, primary, mime, warnings):
    """Preflight the whole snapshot before emitting any member to a ZIP stream."""
    def keep(reason):
        warnings.append(f'{file["id"]}: original ZIP retained, {reason} ({file["name"]})')

    with file['source'].open() as handle, zipfile.ZipFile(handle) as archive:
        entries = [i for i in archive.infolist() if not i.is_dir()]
        if len(entries) > 100000 or sum(i.file_size for i in entries) > MAX_BYTES:
            return keep('snapshot exceeds the safe expansion limit')

        primary = PurePosixPath(safe_name(primary))
        paths = {info.filename: PurePosixPath(safe_name(info.filename)) for info in entries}
        if primary.as_posix() not in paths:
            return keep('entry page unavailable')
        if any(stat.S_ISLNK(i.external_attr >> 16) for i in entries):
            raise ValueError(f'{prefix}: symbolic-link snapshot member')
        if not all(path != primary.parent and path.is_relative_to(primary.parent) for path in paths.values()):
            return keep('moving the nested entry page would break relative links')

        if primary.parent != PurePosixPath('.') and needs_original_layout(archive, entries):
            return keep('nested snapshot links may depend on the original directory')

        if problem := portable_path_error(paths[info.filename].relative_to(primary.parent) for info in entries):
            return keep('snapshot ' + problem)

        for info in entries:
            rel = paths[info.filename].relative_to(primary.parent)
            with archive.open(info) as reader, output.member(prefix + rel.as_posix()) as dest:
                bounded_copy(reader, dest, MAX_BYTES)
        return primary.name, mime or 'text/html'


def private_file(path):
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    return os.fdopen(fd, 'wb')


def publish_zip(archive, destination):
    try:
        os.link(archive, destination)
        return
    except OSError as exc:
        if exc.errno not in (errno.EPERM, errno.EACCES, errno.ENOTSUP, errno.ENOSYS, errno.EXDEV, errno.EOPNOTSUPP):
            raise
    with archive.open('r+b') as saved:
        os.fsync(saved.fileno())
    rename_new(archive, destination)


def rename_new(archive, destination):
    # Transfer drives may lack hard links. Publish in one no-replace rename, with no visible placeholder.
    if os.name == 'nt':
        os.rename(archive, destination)  # Windows rename refuses an existing destination.
        return
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    src, dst = os.fsencode(archive), os.fsencode(destination)
    if sys.platform == 'darwin' and hasattr(libc, 'renamex_np'):
        result = libc.renamex_np(src, dst, 4)  # RENAME_EXCL
    elif sys.platform.startswith('linux') and hasattr(libc, 'renameat2'):
        result = libc.renameat2(-100, src, -100, dst, 1)  # AT_FDCWD, RENAME_NOREPLACE
    else:
        raise OSError(errno.ENOTSUP, 'Destination requires an atomic no-replace rename', destination)
    if result != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), destination)


def export_library(data, output_path, *, zipped=False):
    data, output_path = Path(data).resolve(), Path(output_path).absolute()
    if output_path.exists() or output_path.is_symlink():
        raise ValueError('Choose a new output path; an export already exists there.')
    with contextlib.closing(sqlite3.connect((data / 'library.sqlite').as_uri() + '?mode=rw', uri=True, timeout=30)) as src, \
            tempfile.TemporaryDirectory(prefix='.zotero-output-', dir=output_path.parent) as partial:
        src.row_factory = sqlite3.Row
        src.execute('BEGIN IMMEDIATE')
        catalog, inventory, initial_warnings = capture_library(src, data)
        revision = src.execute('PRAGMA data_version').fetchone()[0]
        src.commit()
        items, files, collections, memberships, settings, aliases, key_maps, source_dates, note_accounts, group = catalog
        staging = Path(partial)
        root = staging / 'Zotero'
        root.mkdir(mode=0o700)
        (root / 'storage').mkdir(mode=0o700)
        db_path = root / 'zotero.sqlite'
        with gzip.open(TEMPLATE, 'rb') as template, db_path.open('xb') as dst:
            shutil.copyfileobj(template, dst)
        warnings = initial_warnings.copy()
        archive_path = staging / 'archive.zip'
        contains_pdf_bundles = any(file.get('working_pdf') or file.get('legacy_pdf')
                                   or (file['zip_format'] and (file['zip_format'][1] or '').lower() == 'application/pdf')
                                   for file in files.values())
        case_insensitive = not zipped and contains_pdf_bundles and case_insensitive_folder(root)
        with contextlib.ExitStack() as stack:
            archive = None
            if zipped:
                handle = stack.enter_context(private_file(archive_path))
                archive = stack.enter_context(zipfile.ZipFile(handle, 'w', allowZip64=True))
                archive.writestr('Zotero/storage/', b'')
            output = Output(root, archive)
            with contextlib.closing(sqlite3.connect(db_path)) as db, db:
                db.execute('PRAGMA foreign_keys=ON')
                native = DesktopLibrary(db, items, collections, warnings, aliases, key_maps, source_dates, note_accounts, group)
                stored = {}
                for key, file in files.items():
                    if not file['source'] and not file.get('working_pdf'):
                        continue
                    prefix = 'storage/' + native.item_keys[key] + '/'
                    name = file['name']
                    snapshot = None
                    retained = False
                    if file.get('working_pdf'):
                        primary, members = file['working_pdf']
                        stored[key] = restore_members(output, prefix, primary, members,
                                                  lambda member: members[member].open(), name, warnings, case_insensitive, file['mime'])
                        continue
                    if file.get('legacy_pdf'):
                        primary, package, expected = file['legacy_pdf']
                        with package.open() as handle:
                            if digest_stream(handle) != expected:
                                raise ValueError(f'{key}: stored PDF bundle checksum changed.')
                        stored[key] = restore_archived_pdf(output, prefix, package, primary, file['source'], name,
                                                           warnings, case_insensitive)
                        continue
                    if file['zip_format']:
                        primary, mime = file['zip_format']
                        if primary and (mime or '').lower() == 'application/pdf':
                            stored[key] = restore_archived_pdf(output, prefix, file['source'], primary, None,
                                                               PurePosixPath(primary).name, warnings, case_insensitive)
                            continue
                        if primary:
                            snapshot = restore_snapshot(output, prefix, file, primary, mime, warnings)
                            retained = snapshot is None
                    elif (file['imported'] and file['mime'] == 'application/zip'
                          and name.lower().endswith(('.html.zip', '.htm.zip', '.xhtml.zip'))):
                        retained = True
                        warnings.append(f'{key}: original ZIP retained, legacy snapshot format is unknown ({name})')
                    if snapshot:
                        stored[key] = snapshot
                    else:
                        filename = portable_name(name if retained else items[key].get('filename') or name, native.item_keys[key])
                        output.add(prefix + filename, file['source'])
                        stored[key] = filename, file['mime'] if retained else (items[key].get('contentType') or file['mime'])
                native.populate(memberships, settings, stored)
                if db.execute('PRAGMA foreign_key_check').fetchone() or db.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                    raise ValueError('Desktop database failed integrity verification')
            if archive:
                with db_path.open('rb') as database, output.member('zotero.sqlite') as target:
                    shutil.copyfileobj(database, target, length=1024 * 1024)
            if warnings:
                with output.member('export-report.txt') as report:
                    report.write(('Attachments requiring attention\n' + '\n'.join(warnings) + '\n').encode())
        # Publish only an internally consistent catalog and inventory. A concurrent
        # sync heartbeat alone need not invalidate a large export.
        src.execute('BEGIN IMMEDIATE')
        if src.execute('PRAGMA data_version').fetchone()[0] != revision or any(f.get('working_pdf') for f in files.values()):
            current, current_files, current_warnings = capture_library(src, data)
            for path, file in inventory.items():
                if current_files.get(path) != file:
                    raise file.changed()
            if current != catalog or current_warnings != initial_warnings:
                raise ValueError('Library records or attachment membership changed during export. Retry the export.')
        else:
            for path, file in inventory.items():
                if SourceFile.capture(data, path, file.key) != file:
                    raise file.changed()
        # A new Desktop profile has its own user key. Remember the originating
        # library so a later folder import can distinguish it from a foreign copy.
        src.execute('CREATE TABLE IF NOT EXISTS zotero_desktop_exports(localUserKey TEXT PRIMARY KEY)')
        src.execute('INSERT INTO zotero_desktop_exports VALUES(?)', (native.local,))
        if zipped:
            publish_zip(archive_path, output_path)
        else:
            rename_new(root, output_path)
        src.commit()
        return len(items), len(collections), len(stored), warnings


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data', type=Path, default=Path('data'), help='NAS directory containing library.sqlite and files/')
    parser.add_argument('--output', type=Path, required=True, help='new directory (or a new .zip file with --zip)')
    parser.add_argument('--zip', action='store_true', help='package a single Zotero/ data directory in a ZIP')
    parser.add_argument('--json', action='store_true', help=argparse.SUPPRESS)
    args = parser.parse_args()
    try:
        items, collections, files, warnings = export_library(args.data, args.output, zipped=args.zip)
    except (ValueError, OSError, RuntimeError, sqlite3.Error, zipfile.BadZipFile) as exc:
        parser.exit(1, f'Export failed: {exc}\n')
    if args.json:
        print(json.dumps(dict(items=items, collections=collections, files=files, missing=len(warnings))))
        return
    print(f'Exported {items} items, {collections} collections and {files} stored attachments.')
    if warnings:
        print(f'{len(warnings)} attachments require attention. See export-report.txt inside the export.')


if __name__ == '__main__':
    main()
