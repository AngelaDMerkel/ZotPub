"""Copy a stopped ZotPub data directory and publish the verified bind-mount directory."""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile

from desktop_data import safe_name
from export_zotero import rename_new
from pdf_bundle import path_claims, receipt_identity
from pdf_naming import has_table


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


def read_catalog(root):
    # immutable is safe only for a stopped database with no pending WAL.
    wal = root / 'library.sqlite-wal'
    immutable = '&immutable=1' if not wal.exists() or wal.stat().st_size == 0 else ''
    uri = (root / 'library.sqlite').as_uri() + '?mode=ro' + immutable
    return sqlite3.connect(uri, uri=True)


def verify_registered_groups(db, root):
    if not db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='zotpub_groups'").fetchone():
        return
    for group, account in db.execute('SELECT id,account FROM zotpub_groups'):
        if type(group) is not int or group < 1:
            raise ValueError('Invalid group ID in the personal catalog.')
        group_root = root / 'groups' / str(group)
        if not (group_root / 'library.sqlite').is_file():
            raise ValueError(f'Registered group {group} is missing its catalog. Check the mount or restore the group before migration.')
        with contextlib.closing(read_catalog(group_root)) as group_db:
            marked = group_db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='zotpub_group_account'").fetchone()
            if marked and group_db.execute('SELECT account FROM zotpub_group_account').fetchall() != [(account,)]:
                raise ValueError(f'Registered group {group} has a different account identity. Check the source library.')


def catalog_counts(root, expected_group, scope, files, missing):
    with contextlib.closing(read_catalog(root)) as db:
        if db.execute('PRAGMA integrity_check').fetchone() != ('ok',) or db.execute('PRAGMA foreign_key_check').fetchone():
            raise ValueError('The SQLite catalog failed its integrity check.')
        marked = db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='zotpub_library_scope'").fetchone()
        if marked:
            identities = db.execute('SELECT groupID FROM zotpub_library_scope').fetchall()
            if expected_group is None or identities != [(expected_group,)]:
                raise ValueError('Group catalog identity differs from its library directory.')
        elif expected_group is not None:
            raise ValueError('Group database has no verified group identity.')
        if expected_group is None:
            verify_registered_groups(db, root)
        counts = {table: db.execute(f'SELECT count(*) FROM {table}').fetchone()[0]
                  for table in ('items', 'attachments', 'collections', 'memberships')}
        if counts['attachments'] and not (root / 'files').is_dir():
            raise ValueError(f'The managed files directory is missing at {root}. Check the mount or restore it before migration.')
        # Include retained legacy packages as well as individually editable
        # companions. A file with the same path in another scope is unrelated.
        for key, relative in db.execute(f'SELECT id,path FROM {path_claims(db)} ORDER BY id,path'):
            if not isinstance(relative, str) or not relative.startswith('files/'):
                raise ValueError(f'Invalid registered path for {key} in {scope}: {relative!r}')
            path = scope / safe_name(relative)
            if path not in files:
                missing.append(f'{key}: {path}')
        return counts


def catalog_scopes(files):
    catalogs = {Path('.'): None}
    for path in files:
        if (len(path.parts) == 3 and path.parts[0] == 'groups' and path.parts[1].isdigit()
                and path.name == 'library.sqlite'):
            catalogs[path.parent] = int(path.parts[1])
    return catalogs


def verify_catalogs(root, files, *, allow_missing=False):
    missing = []
    counts = {scope: catalog_counts(root / scope, group, scope, files, missing)
              for scope, group in catalog_scopes(files).items()}
    if missing and not allow_missing:
        raise ValueError('Missing registered files. Restore these files before migration or a complete backup:\n' +
                         '\n'.join(missing))
    return counts, missing


def check_pending_work(root, catalogs, files, directories, *, migration=False):
    """Allow migration to carry only work that rebase_file_receipts can verify."""
    pending = []
    for scope in catalogs:
        with contextlib.closing(read_catalog(root / scope)) as db:
            # A ready body and a pending replacement of a working package
            # depend on stamps that cannot survive copying onto a new inode.
            upload = "phase='ready'"
            if 'previous_bundle' in {r[1] for r in db.execute('PRAGMA table_info(web_uploads)')}:
                upload += " OR (phase='pending' AND previous_bundle IS NOT NULL)"
            operations = [
                ('web_upload_parts', 'path', '1'), ('web_upload_bundle_stages', 'path', '1'),
                ('web_uploads', 'path', upload), ('zotero_sync_parts', 'path', '1'),
                ('zotero_sync_bundle_stages', 'path', '1'),
            ]
            if not migration:
                operations.extend([('pdf_naming_moves', 'source', '1'), ('pdf_naming_cleanup', 'path', '1')])
            unlink = ('NOT EXISTS (SELECT 1 FROM web_unlink_identities u WHERE u.path=web_pending_unlinks.path)'
                      if migration and has_table(db, 'web_unlink_identities') else '1')
            operations.append(('web_pending_unlinks', 'path', unlink))
            for table, column, condition in operations:
                if has_table(db, table):
                    row = db.execute(f'SELECT {column} FROM {table} WHERE {condition} LIMIT 1').fetchone()
                    if row:
                        pending.append(f'{table}: {scope / row[0]}')
    # Match worker-owned locations, since a snapshot can contain an arbitrary
    # directory tree including names resembling a temporary transfer folder.
    def in_library(path):
        parts = path.parts
        return parts[2:] if len(parts) > 2 and parts[0] == 'groups' and parts[1].isdigit() else parts

    for path in files:
        parts = in_library(path)
        if parts[0] == '.connector-staging' or (len(parts) >= 6 and parts[0] == 'directory-imports'
                and parts[2:4] == ('temp','worker') and parts[4] in ('publications','external')):
            pending.append(str(path))
    for path in directories:
        parts = in_library(path)
        if len(parts) == 2 and ((parts[0] == 'files' and parts[1].startswith('.pdf-stage-'))
                                or (parts[0] == 'groups' and parts[1].startswith('.group-import-'))):
            pending.append(str(path))
    if pending:
        operation = 'migration' if migration else 'a portable backup'
        raise ValueError(f'Pending file work prevents {operation}: ' + ', '.join(pending[:8]) +
                         '. Resume or resolve these operations on the original library, stop it, and check again.')


def check_backup(source, *, allow_missing=False):
    """Check a stopped library before making a file-copy backup on another filesystem."""
    root = Path(source).resolve(strict=True)
    files, directories = inventory(root)
    catalogs, missing = verify_catalogs(root, files, allow_missing=allow_missing)
    check_pending_work(root, catalogs, files, directories)
    return missing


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
    expected, _ = verify_catalogs(source, files)
    check_pending_work(source, expected, files, directories, migration=True)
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
        for scope in expected:
            rebase_file_receipts(target, scope, source, files)
        copied_counts, _ = verify_catalogs(target, inventory(target)[0])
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


def rebase_file_receipts(staged, scope, source, files):
    """Only a receipt proved on the old mount can acquire a new file identity."""
    def captured(relative):
        parts = relative.split('/')
        if len(parts) < 2 or parts[0] != 'files' or any(p in ('', '.', '..') or '\\' in p for p in parts):
            raise ValueError(f'Invalid managed path in a pending file operation: {relative!r}')
        return files.get(scope / relative)

    def unverified(relative):
        return ValueError(f'Cannot verify a pending file operation for {scope / relative}. '
                          'Resolve the pending operation on the original library, stop it, then retry migration.')

    root = staged / scope
    with contextlib.closing(sqlite3.connect(root / 'library.sqlite')) as db, db:
        db.execute('PRAGMA synchronous=FULL')
        for table, column in [('pdf_naming_moves', 'source'), ('pdf_naming_cleanup', 'path')]:
            if not has_table(db, table):
                continue
            for old, target, dev, ino in db.execute(f'SELECT {column},target,dev,ino FROM {table}').fetchall():
                old_stamp, target_stamp = captured(old), captured(target)
                # Cleanup can be interrupted just after the old hard link is removed.
                proof = target if table == 'pdf_naming_cleanup' and old_stamp is None else old
                stamp = target_stamp if proof == target else old_stamp
                if not stamp or stamp[:2] != (dev, ino):
                    raise unverified(proof)
                if table == 'pdf_naming_cleanup' and db.execute(
                    'SELECT 1 FROM attachments WHERE path=?', (target,)
                ).fetchone() and (not target_stamp or target_stamp[:2] != (dev, ino)):
                    raise unverified(target)
                copied = (root / proof).stat()
                db.execute(f'UPDATE {table} SET dev=?,ino=? WHERE {column}=?', (copied.st_dev, copied.st_ino, old))

        if not has_table(db, 'web_unlink_identities'):
            return
        node_receipts = []
        for relative, receipt in db.execute('SELECT path,identity FROM web_unlink_identities').fetchall():
            stamp = captured(relative)
            if stamp is None:
                # The retired file is gone. A future occupant must never inherit this unlink.
                db.execute('DELETE FROM web_unlink_identities WHERE path=?', (relative,))
                db.execute('DELETE FROM web_pending_unlinks WHERE path=?', (relative,))
            elif receipt.startswith('stat1:'):
                if receipt != 'stat1:' + ':'.join(map(str, stamp)):
                    raise unverified(relative)
                db.execute('UPDATE web_unlink_identities SET identity=? WHERE path=?',
                           (receipt_identity((root / relative).stat()), relative))
            else:
                node_receipts.append([relative, receipt])
        if node_receipts:
            # Node records nanosecond birth times, which Linux Python's stat cannot read.
            # Use the same receipt functions as the unlink worker, preserving its exact format.
            worker = """
                import { lstatSync, readFileSync } from 'node:fs';
                import { join } from 'node:path';
                import { fileStamp, fileIdentity } from './server/managed-files.ts';
                const [source, target] = process.argv.slice(1);
                const updates = JSON.parse(readFileSync(0, 'utf8')).map(([path, receipt]) => {
                    const old = lstatSync(join(source, path), {bigint: true});
                    const format = [fileIdentity, fileStamp].find(make => make(old) === receipt);
                    return format ? format(lstatSync(join(target, path), {bigint: true})) : null;
                });
                process.stdout.write(JSON.stringify(updates));
            """
            result = subprocess.run(['node', '--input-type=module', '-e', worker, str(source / scope), str(root)],
                                    cwd=Path(__file__).resolve().parents[1], text=True, input=json.dumps(node_receipts),
                                    capture_output=True)
            if result.returncode:
                raise ValueError('Unable to verify pending file removals. Run migration using the release library image.')
            for (relative, _), receipt in zip(node_receipts, json.loads(result.stdout), strict=True):
                if receipt is None:
                    raise unverified(relative)
                db.execute('UPDATE web_unlink_identities SET identity=? WHERE path=?', (receipt, relative))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source')
    parser.add_argument('destination', nargs='?')
    parser.add_argument('--check-backup', action='store_true', help='inspect a stopped library before a portable file-copy backup')
    parser.add_argument('--allow-missing', action='store_true',
                        help='with --check-backup only, report missing files and permit a partial backup')
    args = parser.parse_args()
    try:
        if args.check_backup:
            if args.destination:
                parser.error('--check-backup takes only the stopped source directory')
            missing = check_backup(args.source, allow_missing=args.allow_missing)
            if missing:
                print('Partial backup only. Missing registered files:', *missing, sep='\n', file=sys.stderr)
            else:
                print('Stopped library is ready for a file-copy backup.')
            raise SystemExit(0)
        if args.allow_missing:
            parser.error('--allow-missing requires --check-backup')
        if not args.destination:
            parser.error('a new destination directory is required for migration')
        counts, total = migrate(args.source, args.destination)
    except (OSError, ValueError, sqlite3.Error) as exc:
        parser.exit(1, f'{exc}\n')
    print(f"Verified {total} files, {counts['items']} items, {counts['attachments']} attachments, "
          f"{counts['collections']} collections and {counts['memberships']} memberships. Ready at {args.destination}.")
