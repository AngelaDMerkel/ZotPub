"""Copy a stopped ZotPub data directory and publish the verified bind-mount directory."""
import argparse
import contextlib
import hashlib
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import tempfile

from export_zotero import rename_new


def inventory(root):
    files, directories = {}, []
    for parent, dirs, names in os.walk(root, onerror=raise_error):
        parent = Path(parent)
        for name in dirs:
            path = parent / name
            if path.is_symlink():
                raise ValueError(f'Cannot verify a symbolic link: {path.relative_to(root)}')
            directories.append(path.relative_to(root))
        for name in names:
            path = parent / name
            relative = path.relative_to(root)
            if relative == Path('library.sqlite-shm') or (
                len(relative.parts) == 3 and relative.parts[0] == 'groups' and relative.parts[1].isdigit()
                and relative.name == 'library.sqlite-shm'
            ):
                continue  # SQLite rebuilds its shared-memory index from the WAL.
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode):
                raise ValueError(f'Cannot verify a nonregular file: {relative}')
            files[relative] = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    return files, sorted(directories)


def raise_error(error):
    raise error


def checksum(path):
    digest = hashlib.sha256()
    with path.open('rb') as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.digest()


def catalog_counts(root, expected_group=None):
    # immutable is safe only for a stopped database with no pending WAL.
    wal = root / 'library.sqlite-wal'
    immutable = '&immutable=1' if not wal.exists() or wal.stat().st_size == 0 else ''
    uri = (root / 'library.sqlite').as_uri() + '?mode=ro' + immutable
    with contextlib.closing(sqlite3.connect(uri, uri=True)) as db:
        if db.execute('PRAGMA integrity_check').fetchone() != ('ok',) or db.execute('PRAGMA foreign_key_check').fetchone():
            raise ValueError('The SQLite catalog failed its integrity check.')
        marked = db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='zotpub_library_scope'").fetchone()
        if marked:
            identities = db.execute('SELECT groupID FROM zotpub_library_scope').fetchall()
            if expected_group is None or identities != [(expected_group,)]:
                raise ValueError('Group catalog identity differs from its library directory.')
        elif expected_group is not None:
            raise ValueError('Group database has no verified group identity.')
        return {table: db.execute(f'SELECT count(*) FROM {table}').fetchone()[0]
                for table in ('items', 'attachments', 'collections', 'memberships')}


def migrate(source, destination):
    source = Path(source).resolve(strict=True)
    destination = Path(destination).absolute()
    parent = destination.parent.resolve(strict=True)
    destination = parent / destination.name
    if destination.is_relative_to(source) or os.path.lexists(destination):
        raise ValueError('Choose a new directory outside the source library.')
    if not (source / 'library.sqlite').is_file() or (source / 'library.sqlite').is_symlink():
        raise ValueError('The source must contain a regular ZotPub library.sqlite file.')
    files, directories = inventory(source)
    catalogs = {Path('.'): None}
    for relative in files:
        if len(relative.parts) == 3 and relative.parts[0] == 'groups' and relative.name == 'library.sqlite':
            if not relative.parts[1].isdigit():
                continue
            catalogs[relative.parent] = int(relative.parts[1])
    expected = {path: catalog_counts(source / path, group) for path, group in catalogs.items()}
    with tempfile.TemporaryDirectory(prefix='.zotpub-migration-', dir=parent) as temp:
        target = Path(temp) / 'verified'
        target.mkdir(mode=0o700)
        for relative in directories:
            (target / relative).mkdir(mode=0o700)
        originals = {}
        for path, stamp in files.items():
            src, dst = source / path, target / path
            prior = originals.get(stamp[:2])
            if prior is not None:
                os.link(prior, dst)
            else:
                shutil.copy2(src, dst, follow_symlinks=False)
                if checksum(src) != checksum(dst):
                    raise ValueError(f'File checksum mismatch: {path}')
                with dst.open('rb') as copied:
                    os.fsync(copied.fileno())
                originals[stamp[:2]] = dst
        copied_counts = {path: catalog_counts(target / path, group) for path, group in catalogs.items()}
        if copied_counts != expected or inventory(source) != (files, directories):
            raise ValueError('The source changed or catalog counts differ. Stop the library before migrating.')
        for directory in [*(target / entry for entry in reversed(directories)), target]:
            fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        rename_new(target, destination)
        fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    totals = {table: sum(rows[table] for rows in expected.values()) for table in expected[Path('.')]}
    return totals, len(files)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source')
    parser.add_argument('destination')
    args = parser.parse_args()
    try:
        counts, total = migrate(args.source, args.destination)
    except (OSError, ValueError, sqlite3.Error) as exc:
        parser.exit(1, f'Migration failed: {exc}\n')
    print(f"Verified {total} files, {counts['items']} items, {counts['attachments']} attachments, "
          f"{counts['collections']} collections and {counts['memberships']} memberships. Ready at {args.destination}.")
