"""Keep the editable PDF and its verified Zotero storage archive under one attachment key."""
import argparse
import contextlib
import copy
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import sqlite3
import stat
import tempfile
import unicodedata
import zipfile

import desktop_data as storage
import pdf_naming

MAX_BYTES = 1024**3


def initialize(db):
    db.execute('''CREATE TABLE IF NOT EXISTS zotero_pdf_bundles(
        id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE, primary_path TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, primary_md5 TEXT NOT NULL)''')


def members(archive, primary, *, preserve_names=False):
    primary = unicodedata.normalize('NFC', primary)
    raw = storage.zip_members(archive)
    entries = {unicodedata.normalize('NFC', name): info for name, info in raw.items()}
    if len(entries) != len(raw) or primary not in entries:
        raise ValueError('PDF bundle contains duplicate names or is missing its primary document.')
    if len(entries) > 100000 or sum(i.file_size for i in entries.values()) > MAX_BYTES:
        raise ValueError('PDF bundle exceeds the import limit.')
    if problem := storage.portable_path_error(raw, case_insensitive=False, windows_names=False):
        raise storage.ImportProblem('PDF bundle ' + problem + '.')
    return raw if preserve_names else entries


def digests(path):
    with path.open('rb') as handle:
        md5, sha = hashlib.md5(), hashlib.sha256()
        while chunk := handle.read(1024 * 1024):
            md5.update(chunk)
            sha.update(chunk)
    return {'md5': md5.hexdigest(), 'sha256': sha.hexdigest()}


@contextlib.contextmanager
def new_output(path):
    with path.open('xb') as handle:
        try:
            yield handle
        except BaseException:
            path.unlink(missing_ok=True)
            raise


def split(source, primary, output):
    """Validate all member CRCs and extract the readable primary into a new file."""
    primary = unicodedata.normalize('NFC', primary)
    with zipfile.ZipFile(source) as archive, new_output(output) as dest:
        entries = members(archive, primary)
        checks = {}
        for name, entry in entries.items():
            with archive.open(entry) as reader:
                if name == primary:
                    digest = hashlib.sha256()
                    storage.bounded_copy(reader, dest, MAX_BYTES, digest=digest)
                    checks[name] = digest.hexdigest()
                else:
                    checks[name] = storage.digest_stream(reader)
    return checks


def render(source, primary, current, output):
    primary = unicodedata.normalize('NFC', primary)
    with zipfile.ZipFile(source) as archive, new_output(output) as dest:
        entries = members(archive, primary)
        if sum(i.file_size for name, i in entries.items() if name != primary) + current.stat().st_size > MAX_BYTES:
            raise ValueError('Updated PDF bundle exceeds the transfer limit.')
        with zipfile.ZipFile(dest, 'w', compression=zipfile.ZIP_DEFLATED) as result:
            result.comment = archive.comment
            size = 0
            for name, info in entries.items():
                source_file = current.open('rb') if name == primary else archive.open(info)
                with source_file as reader, result.open(copy.copy(info), 'w') as writer:
                    size += storage.bounded_copy(reader, writer, MAX_BYTES - size)


def archive_signature(primary, checks):
    # Desktop export may change the primary basename to the current managed name.
    return str(PurePosixPath(primary).parent), tuple(sorted((k, v) for k, v in checks.items() if k != primary))


def sibling_names(names, primary):
    primary = unicodedata.normalize('NFC', primary)
    parent = PurePosixPath(primary).parent
    siblings = set()
    for original in names:
        name = unicodedata.normalize('NFC', original)
        path = PurePosixPath(name)
        if name != primary and path != parent and path.is_relative_to(parent):
            siblings.add(path.relative_to(parent).parts[0].casefold())
    return siblings


def current_signature(db, root, key):
    row = db.execute('SELECT primary_path,path,sha256 FROM zotero_pdf_bundles WHERE id=?', (key,)).fetchone()
    if not row:
        return None
    primary, relative, expected = row
    primary = unicodedata.normalize('NFC', primary)
    with managed_reader(root, relative) as handle:
        if storage.digest_stream(handle) != expected:
            raise ValueError(f'{key}: stored PDF bundle checksum changed.')
        with zipfile.ZipFile(handle) as archive:
            entries = members(archive, primary)
            checks = storage.member_digests({k: v for k, v in entries.items() if k != primary}, archive.open)
    return archive_signature(primary, checks)


@contextlib.contextmanager
def managed_reader(root, relative):
    with pdf_naming.parent_fd(root, relative) as (fd, name):
        with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), 'rb') as reader:
            if not stat.S_ISREG(os.fstat(reader.fileno()).st_mode):
                raise ValueError('Invalid PDF bundle file.')
            yield reader


def has_legacy(db):
    return pdf_naming.has_table(db, 'zotero_zip_formats') and db.execute(
        "SELECT 1 FROM zotero_zip_formats WHERE lower(contentType)='application/pdf' AND primaryPath IS NOT NULL LIMIT 1"
    ).fetchone() is not None


def migrate(db, root, *, only_keys=None, errors=None):
    if not pdf_naming.has_table(db, 'zotero_zip_formats'):
        return 0
    keys = db.execute("SELECT id FROM zotero_zip_formats WHERE lower(contentType)='application/pdf' AND primaryPath IS NOT NULL").fetchall()
    count = 0
    for (key,) in keys:
        if only_keys is not None and key not in only_keys:
            continue
        created = None
        with tempfile.TemporaryDirectory(dir=root / 'files', prefix='.bundle-') as work:
            staged = Path(work) / 'primary.pdf'
            db.execute('BEGIN IMMEDIATE')
            try:
                row = db.execute('''SELECT a.path,z.primaryPath FROM attachments a JOIN zotero_zip_formats z USING(id)
                    WHERE a.id=? AND lower(a.mime)='application/zip' AND lower(z.contentType)='application/pdf' ''', (key,)).fetchone()
                if not row:
                    db.rollback()
                    continue
                relative, primary = row
                primary = unicodedata.normalize('NFC', storage.safe_name(primary))
                with managed_reader(root, relative) as handle:
                    initial = os.fstat(handle.fileno())
                    archive_hash = storage.digest_stream(handle)
                    if pdf_naming.has_table(db, 'zotero_directory_files'):
                        receipt = db.execute('SELECT sha256 FROM zotero_directory_files WHERE id=? AND path=?', (key, relative)).fetchone()
                        if receipt and receipt[0] != archive_hash:
                            raise ValueError(f'{key}: archived PDF checksum changed.')
                    split(handle, primary, staged)
                    with managed_reader(root, relative) as current:
                        now = os.fstat(current.fileno())
                    if (not os.path.samestat(initial, now) or initial.st_ctime_ns != now.st_ctime_ns
                            or initial.st_size != now.st_size):
                        raise ValueError(f'{key}: archived PDF changed during migration.')
                hashes = digests(staged)
                if pdf_naming.has_table(db, 'zotero_sync_primary_hashes'):
                    receipt = db.execute('SELECT md5 FROM zotero_sync_primary_hashes WHERE key=? AND sha=? AND member=?',
                                         (key, archive_hash, primary)).fetchone()
                    if receipt and receipt[0] != hashes['md5']:
                        raise ValueError(f'{key}: archived primary PDF checksum changed.')
                dest = storage.publish_import_file(root / 'files', staged, 'PDF', hashes['sha256'])
                created = root / dest
                initialize(db)
                db.execute('INSERT INTO zotero_pdf_bundles VALUES(?,?,?,?,?)', (key, primary, relative, archive_hash, hashes['md5']))
                basename = PurePosixPath(primary).name
                if pdf_naming.has_table(db, 'zotero_sync_snapshot_names'):
                    logical = db.execute('SELECT filename FROM zotero_sync_snapshot_names WHERE id=?', (key,)).fetchone()
                    if logical and logical[0]:
                        basename = PurePosixPath(storage.safe_name(logical[0])).name
                db.execute("UPDATE attachments SET name=?,mime='application/pdf',path=? WHERE id=?", (basename, dest, key))
                # Only the storage fields change. All first-class children, labels, and other overlays survive.
                for table, column in [('items', 'id'), ('web_file_data', 'key')]:
                    if pdf_naming.has_table(db, table):
                        bump = ',version=version+1' if table == 'items' else ''
                        db.execute(f"UPDATE {table} SET data=json_set(data,'$.filename',?,'$.contentType','application/pdf'){bump} WHERE {column}=?", (basename, key))
                if pdf_naming.has_table(db, 'zotero_directory_files'):
                    db.execute('UPDATE zotero_directory_files SET path=?,sha256=? WHERE id=?', (dest, hashes['sha256'], key))
                if pdf_naming.has_table(db, 'web_file_hashes'):
                    db.execute('INSERT OR REPLACE INTO web_file_hashes VALUES(?,?,?)', (key, dest, hashes['md5']))
                db.execute('DELETE FROM zotero_zip_formats WHERE id=?', (key,))
                db.commit()
                count += 1
            except BaseException as exc:
                if created:
                    created.unlink(missing_ok=True)
                db.rollback()
                if errors is None or not isinstance(exc, (OSError, ValueError, RuntimeError, sqlite3.Error, zipfile.BadZipFile)):
                    raise
                errors.append(f'{key}: {exc}')
    return count


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument('--split', nargs=3, metavar=('ARCHIVE', 'PRIMARY_PATH', 'OUTPUT_PDF'))
    modes.add_argument('--render', nargs=4, metavar=('ARCHIVE', 'PRIMARY_PATH', 'CURRENT_PDF', 'OUTPUT'))
    modes.add_argument('--migrate', action='store_true')
    parser.add_argument('--data', type=Path)
    args = parser.parse_args()
    if args.migrate:
        if not args.data:
            parser.error('--migrate requires --data')
        root = args.data.resolve(strict=True)
        with contextlib.closing(sqlite3.connect((root / 'library.sqlite').as_uri() + '?mode=rw', uri=True, timeout=30)) as db:
            db.execute('PRAGMA foreign_keys=ON')
            pdf_naming.initialize(db)
            errors = []
            count = migrate(db, root, errors=errors)
            print(json.dumps({'migrated': count}))
            if errors:
                parser.exit(1, 'Some PDF archives could not be materialized: ' + ' / '.join(errors[:5]) + '\n')
    else:
        source, primary, *remaining = args.split or args.render
        primary = unicodedata.normalize('NFC', primary)
        output = Path(remaining[-1])
        if args.split:
            split(source, primary, output)
        else:
            render(source, primary, Path(remaining[0]), output)
        print(json.dumps(digests(output)))
