"""Materialize Zotero attachment packages as editable files and rebuild temporary transfer ZIPs."""
import argparse
import base64
import binascii
import contextlib
import copy
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import sqlite3
import stat
import sys
import unicodedata
import uuid
import zipfile
import zlib

import desktop_data as storage
import pdf_naming

MAX_BYTES = 1024**3
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
STAGE_PREFIX = '.pdf-stage-'


def _manifest_statements():
    # executescript would commit the caller's open import or migration.
    pending = ''
    path = Path(__file__).resolve().parents[1] / 'server' / 'managed-file-manifest.sql'
    for line in path.read_text().splitlines(keepends=True):
        pending += line
        if sqlite3.complete_statement(pending):
            yield pending
            pending = ''
    if pending.strip():
        raise ValueError('Incomplete managed file manifest schema.')


MANIFEST_SCHEMA = tuple(_manifest_statements())


def initialize(db):
    if db.execute("SELECT 1 FROM sqlite_temp_schema WHERE name='library_publish_bundle'").fetchone():
        return
    db.execute('SAVEPOINT initialize_file_manifest')
    try:
        for statement in MANIFEST_SCHEMA:
            db.execute(statement)
        if db.execute('SELECT version FROM zotpub_file_manifest_schema WHERE id=1').fetchone()[0] != 1:
            raise ValueError('Unsupported managed file manifest version.')
        db.execute('RELEASE initialize_file_manifest')
    except BaseException:
        db.execute('ROLLBACK TO initialize_file_manifest')
        db.execute('RELEASE initialize_file_manifest')
        raise


def path_claims(db):
    """Return the ownership view, including when inspecting a pre-upgrade catalog read-only."""
    if db.execute("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='managed_file_paths'").fetchone():
        return 'managed_file_paths'
    # Older databases may predate either of the package tables.
    claims = ["SELECT id,'primary' AS role,path,NULL AS member FROM attachments"]
    if pdf_naming.has_table(db, 'zotero_pdf_members'):
        claims.append("SELECT id,'companion',path,member FROM zotero_pdf_members")
    if pdf_naming.has_table(db, 'zotero_pdf_bundles'):
        claims.append("SELECT id,'archive',path,NULL FROM zotero_pdf_bundles")
    return '(' + ' UNION ALL '.join(claims) + ')'


class MissingPrimary(ValueError):
    pass


def nfc(name):
    return unicodedata.normalize('NFC', name)


def members(archive, primary=None, *, preserve_names=False, transfer_only=False):
    """Decode Zotero names once, keeping even dotfiles from an existing package."""
    files, directories, size = {}, set(), 0
    if len(archive.infolist()) > 100000:
        raise ValueError('Attachment package exceeds the import limit.')
    for info in archive.infolist():
        name = info.orig_filename
        is_dir = info.is_dir()
        if is_dir:
            name = name[:-1]
        if name.endswith('%ZB64'):
            try:
                name = base64.b64decode(name[:-5], validate=True).decode('utf8')
            except (ValueError, binascii.Error) as exc:
                raise ValueError('Invalid encoded attachment package filename.') from exc
        storage.safe_name(name)
        kind = stat.S_IFMT(info.external_attr >> 16)
        if kind not in (0, stat.S_IFDIR if is_dir else stat.S_IFREG):
            raise ValueError('Attachment package contains a nonregular member.')
        if name in files or name in directories:
            raise ValueError('Attachment package contains a duplicate member.')
        if is_dir:
            directories.add(name)
        else:
            size += info.file_size
            files[name] = info
    if size > MAX_BYTES:
        raise ValueError('Attachment package exceeds the import limit.')
    if transfer_only:
        if primary is not None and sum(nfc(name) == nfc(primary) for name in files) != 1:
            raise MissingPrimary('Missing or ambiguous primary attachment.')
        return files
    check_topology(files)
    # Explicit directory entries can also conflict with a file or spell a parent
    # differently. Use the same component rules without inventing dummy names.
    folder_names = {nfc(str(p)): str(p) for name in files for p in PurePosixPath(name).parents}
    file_names = {nfc(name) for name in files}
    for directory in directories:
        for part in (PurePosixPath(directory), *PurePosixPath(directory).parents):
            raw = str(part)
            if nfc(raw) in file_names or folder_names.setdefault(nfc(raw), raw) != raw:
                raise ValueError('Attachment package contains conflicting directory entries.')
    if primary is not None and nfc(primary) not in file_names:
        raise MissingPrimary('Attachment package is missing its primary document.')
    return files if preserve_names else {nfc(name): info for name, info in files.items()}


def check_topology(names, *, case_insensitive=False):
    if problem := storage.portable_path_error(names, case_insensitive=case_insensitive, windows_names=os.name == 'nt'):
        raise storage.ImportProblem('Attachment package ' + problem + '.')


def digest_pair(reader):
    sha, md5 = hashlib.sha256(), hashlib.md5()
    for chunk in iter(lambda: reader.read(1024 * 1024), b''):
        sha.update(chunk)
        md5.update(chunk)
    return {'sha256': sha.hexdigest(), 'md5': md5.hexdigest()}


def digests(path):
    with Path(path).open('rb') as reader:
        return digest_pair(reader)


def tree_digest(checks):
    digest = hashlib.sha256()
    for name, sha in sorted(checks.items()):
        digest.update(name.encode('utf8') + b'\0' + sha.encode('ascii') + b'\n')
    return digest.hexdigest()


@contextlib.contextmanager
def new_output(path):
    with path.open('xb') as handle:
        try:
            yield handle
            handle.flush()
            os.fsync(handle.fileno())
        except BaseException:
            with contextlib.suppress(FileNotFoundError):
                if os.path.samestat(os.fstat(handle.fileno()), path.lstat()):
                    path.unlink()
            raise


def split(source, primary, output):
    """Extract a primary for Desktop duplicate matching; validate all file CRCs."""
    with zipfile.ZipFile(source) as archive, new_output(output) as dest:
        checks = {}
        for name, entry in members(archive, primary).items():
            with archive.open(entry) as reader:
                if name == nfc(primary):
                    digest = hashlib.sha256()
                    storage.bounded_copy(reader, dest, MAX_BYTES, digest=digest)
                    checks[name] = digest.hexdigest()
                else:
                    checks[name] = storage.digest_stream(reader)
    return checks


def render(source, primary, current, output):
    """Serve an edited primary even when a legacy package awaits conversion."""
    with zipfile.ZipFile(source) as archive, new_output(output) as dest:
        entries = members(archive, primary, preserve_names=True, transfer_only=True)
        primary = primary_name(entries, primary)
        with zipfile.ZipFile(dest, 'w', compression=zipfile.ZIP_DEFLATED) as result:
            result.comment = archive.comment
            size = 0
            for name, info in entries.items():
                source_file = current.open('rb') if name == primary else archive.open(info)
                with source_file as reader, result.open(copy.copy(info), 'w') as writer:
                    size += storage.bounded_copy(reader, writer, MAX_BYTES - size)


def archive_signature(primary, checks):
    primary = nfc(primary)
    return str(PurePosixPath(primary).parent), tuple(sorted((nfc(k), v) for k, v in checks.items() if nfc(k) != primary))


def sibling_names(names, primary):
    primary = nfc(primary)
    parent = PurePosixPath(primary).parent
    siblings = set()
    for name in names:
        path = PurePosixPath(nfc(name))
        if str(path) != primary and path != parent and path.is_relative_to(parent):
            siblings.add(path.relative_to(parent).parts[0].casefold())
    return siblings


@contextlib.contextmanager
def managed_reader(root, relative):
    storage.safe_name(relative)
    with pdf_naming.parent_fd(root, relative) as (fd, name):
        with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), 'rb') as reader:
            if not stat.S_ISREG(os.fstat(reader.fileno()).st_mode):
                raise ValueError('Invalid attachment package file.')
            yield reader


def stamp(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def current_stamp(root, relative):
    with pdf_naming.parent_fd(root, relative) as (fd, name):
        return stamp(os.stat(name, dir_fd=fd, follow_symlinks=False))


def primary_name(entries, primary):
    return next(name for name in entries if nfc(name) == nfc(primary))


def inspect_archive(source, primary, *, as_primary=None):
    with zipfile.ZipFile(source) as archive:
        entries = members(archive, primary, preserve_names=True)
        checks = storage.member_digests(entries, archive.open)
        original = primary_name(entries, primary)
        if as_primary and as_primary != original:
            storage.safe_name(as_primary)
            if as_primary in checks:
                raise ValueError('Primary name conflicts with a companion.')
            checks[as_primary] = checks.pop(original)
            check_topology(checks)
        return {'tree': tree_digest(checks), 'hashes': checks, 'companions': [name for name in entries if name != original]}


def place_companions(db, root, key):
    """Publish a committed replacement into its existing owner directory.

    The database always names a readable copy. An interrupted hard-link publication
    resumes from the same inode, and an unrelated filesystem occupant is preserved.
    """
    with pdf_naming.locked(db):
        package = manifest(db, key)
        if not package:
            return
        folder = companion_directory(db, root, key, package['members'], persist=True)
        if not folder:
            return
        for member in package['members']:
            source = member['path']
            if source.startswith(folder + '/'):
                continue
            parts = source.split('/', 3)
            if (len(parts) != 4 or parts[:2] != ['files', 'companions']
                    or parts[3] not in (member['member'], physical_alias(member['member']))):
                raise ValueError(f'{key}: invalid incoming companion path')
            target = folder + '/' + parts[3]
            with pdf_naming.parent_fd(root, source) as (old, src), pdf_naming.parent_fd(root, target, create=True) as (new, dst):
                original = pdf_naming.entry(old, src)
                pdf_naming.identity(original)
                try:
                    os.link(src, dst, src_dir_fd=old, dst_dir_fd=new, follow_symlinks=False)
                    os.fsync(new)
                except FileExistsError:
                    pass
                if not os.path.samestat(original, os.stat(dst, dir_fd=new, follow_symlinks=False)):
                    raise ValueError(f'{key}: restore or move the conflicting companion at {target}')
                db.execute('UPDATE zotero_pdf_members SET path=? WHERE id=? AND path=?', (target, key, source))
                queue_archive(db, source, os.stat(src, dir_fd=old, follow_symlinks=False))
    clean_archives(db, root)


def manifest(db, key):
    row = db.execute('SELECT primary_path,source_sha256,source_md5,source_tree FROM zotero_pdf_working WHERE id=?',
                     (key,)).fetchone()
    if not row:
        return None
    result = dict(zip(('primary_path', 'source_sha256', 'source_md5', 'source_tree'), row))
    result['members'] = [dict(zip(('member', 'path', 'sha256'), item)) for item in
                         db.execute('SELECT member,path,sha256 FROM zotero_pdf_members WHERE id=? ORDER BY member', (key,))]
    return result


def physical_alias(member):
    # On a case-insensitive NAS, logical asset directories (e.g. assets/ and
    # ASSETS/) may collide. Isolate every file in this package, retaining its basename.
    return '.members/' + hashlib.sha256(member.encode()).hexdigest() + '/' + PurePosixPath(member).name


def companion_directory(db, root, key, entries, *, persist):
    if persist and not pdf_naming.has_table(db, 'zotero_pdf_directories'):
        initialize(db)
    if pdf_naming.has_table(db, 'zotero_pdf_directories'):
        owned = db.execute('SELECT path FROM zotero_pdf_directories WHERE id=?', (key,)).fetchone()
        if owned:
            checked_token(owned[0])
            return owned[0]
    roots = {entry['path'].split('/', 3)[2] for entry in entries
             if re.fullmatch(r'files/companions/[a-zA-Z0-9_-]{1,128}/.+', entry['path'])}
    if len(roots) == 1:
        folder = 'files/companions/' + roots.pop()
        if (any(not entry['path'].startswith(folder + '/') for entry in entries)
                or db.execute('SELECT 1 FROM zotero_pdf_members WHERE id<>? AND path GLOB ? LIMIT 1',
                              (key, folder + '/*')).fetchone()):
            return None
    elif not entries and persist:
        folder = 'files/companions/' + stage_token(key)
        with pdf_naming.parent_fd(root, folder, create=True) as (fd, name):
            os.mkdir(name, 0o700, dir_fd=fd)
            os.fsync(fd)
    else:
        return None
    if persist:
        db.execute('INSERT INTO zotero_pdf_directories VALUES(?,?)', (key, folder))
    return folder


def discover_companions(db, root, key, *, persist=True):
    """Keep absent entries so an incomplete mount never authorizes an online deletion.

    A blank source SHA identifies a file that did not come from the original archive.
    """
    package = manifest(db, key)
    if not package:
        return []
    registered = package['members']
    folder = companion_directory(db, root, key, registered, persist=persist)
    if not folder:
        return registered
    known = {entry['path'] for entry in registered}
    known.update(path for path, in db.execute(f"""SELECT path FROM {path_claims(db)}
        WHERE path GLOB ? AND (role!='companion' OR id<>?)""", (folder + '/*', key)))
    # Directory enumeration on macOS can return a different canonical spelling.
    physical = {nfc(path) for path in known}
    names = {nfc(entry['member']) for entry in registered} | {nfc(package['primary_path'])}
    added = []
    def visit(fd, prefix):
        for entry in os.scandir(fd):
            name = prefix + entry.name
            path = folder + '/' + name
            if nfc(path) in physical:
                continue
            if entry.is_dir(follow_symlinks=False):
                child = os.open(entry.name, DIRECTORY, dir_fd=fd)
                try:
                    visit(child, name + '/')
                finally:
                    os.close(child)
            elif entry.is_file(follow_symlinks=False):
                storage.safe_name(name)
                if nfc(name) in names:
                    raise ValueError(f'{key}: companion name conflicts with an existing member ({name})')
                names.add(nfc(name))
                added.append(dict(member=name, path=path, sha256=''))
                if len(names) > 100000:
                    raise ValueError(f'{key}: too many attachment companions')
    try:
        with pdf_naming.parent_fd(root, folder + '/probe') as (fd, _):
            visit(fd, '')
    except FileNotFoundError:
        return registered
    if added:
        check_topology([package['primary_path'], *(r['member'] for r in registered + added)])
        if persist:
            db.executemany('INSERT INTO zotero_pdf_members VALUES(?,?,?,?)',
                           ((key, r['member'], r['path'], '') for r in added))
    return sorted(registered + added, key=lambda r: r['member'])


def working_paths(db, key, package):
    path, = db.execute('SELECT path FROM attachments WHERE id=?', (key,)).fetchone()
    paths = {storage.safe_name(package['primary_path']): path}
    for entry in package['members']:
        name, relative = storage.safe_name(entry['member']), storage.safe_name(entry['path'])
        parts = relative.split('/', 3)
        if (name in paths or len(parts) != 4 or parts[:2] != ['files', 'companions']
                or parts[3] not in (name, physical_alias(name))):
            raise ValueError('Invalid managed attachment companion manifest.')
        paths[name] = relative
    check_topology(paths)
    return paths


def current_signature(db, root, key):
    if pdf_naming.has_table(db, 'zotero_pdf_working') and (package := manifest(db, key)):
        package['members'] = discover_companions(db, root, key, persist=False)
        paths = working_paths(db, key, package)
        del paths[package['primary_path']]
        checks, stamps = {}, {}
        for name, path in paths.items():
            with managed_reader(root, path) as reader:
                stamps[path] = stamp(os.fstat(reader.fileno()))
                checks[name] = storage.digest_stream(reader)
        if any(current_stamp(root, path) != expected for path, expected in stamps.items()):
            raise ValueError('Attachment companion changed during comparison.')
        return archive_signature(package['primary_path'], checks)
    if pdf_naming.has_table(db, 'zotero_pdf_bundles'):
        old = db.execute('SELECT primary_path,path,sha256 FROM zotero_pdf_bundles WHERE id=?', (key,)).fetchone()
        if old:
            primary, relative, expected = old
            with managed_reader(root, relative) as reader:
                if storage.digest_stream(reader) != expected:
                    raise ValueError(f'{key}: stored attachment package checksum changed.')
                with zipfile.ZipFile(reader) as archive:
                    entries = members(archive, primary, preserve_names=True)
                    return archive_signature(primary, storage.member_digests(entries, archive.open))
    return None


def pack(db, root, key, output, *, filename=None):
    package = manifest(db, key)
    if package is None:
        raise ValueError('Missing working attachment manifest.')
    primary = package['primary_path']
    package['members'] = discover_companions(db, root, key, persist=False)
    paths = working_paths(db, key, package)
    renamed = primary
    if filename is not None:
        if PurePosixPath(storage.safe_name(filename)).name != filename or nfc(filename).casefold() in sibling_names(paths, primary):
            raise ValueError('Invalid or conflicting attachment filename for transfer.')
        renamed = str(PurePosixPath(primary).with_name(filename))
    checks, stamps, size = {}, {}, 0
    with new_output(Path(output)) as dest:
        with zipfile.ZipFile(dest, 'w', compression=zipfile.ZIP_DEFLATED) as result:
            for name, relative in sorted(paths.items()):
                member = renamed if name == primary else name
                if member.endswith('%ZB64'):
                    member = base64.b64encode(member.encode()).decode() + '%ZB64'
                info = zipfile.ZipInfo(member)  # Stable epoch, permissions, encoding and compression.
                info.create_system = 3
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = (stat.S_IFREG | 0o600) << 16
                sha = hashlib.sha256()
                with managed_reader(root, relative) as reader, result.open(info, 'w') as writer:
                    stamps[relative] = stamp(os.fstat(reader.fileno()))
                    if name == primary:
                        primary_md5 = hashlib.md5()
                    for chunk in iter(lambda: reader.read(1024 * 1024), b''):
                        size += len(chunk)
                        if size > MAX_BYTES:
                            raise ValueError('Updated attachment package exceeds the transfer limit.')
                        writer.write(chunk)
                        sha.update(chunk)
                        if name == primary:
                            primary_md5.update(chunk)
                    checks[name] = sha.hexdigest()
        if any(current_stamp(root, relative) != expected for relative, expected in stamps.items()):
            raise ValueError('Attachment files changed during packaging.')
    return dict(digests(output), primaryMd5=primary_md5.hexdigest(), tree=tree_digest(checks))


def stage_token(key):
    safe_key = re.sub('[^a-zA-Z0-9_-]', '_', key)[:64]
    return 'local-' + safe_key + '-' + uuid.uuid4().hex


def checked_token(relative):
    match = re.fullmatch(r'files/companions/([a-zA-Z0-9_-]{1,128})', relative)
    if not match:
        raise ValueError('Invalid attachment companion staging directory.')
    return match[1]


def stage_path(token):
    return 'files/' + STAGE_PREFIX + token


@contextlib.contextmanager
def stage_folder(root, token, *, create=False):
    with pdf_naming.parent_fd(root, stage_path(token)) as (parent, name):
        if create:
            os.mkdir(name, 0o700, dir_fd=parent)
            os.fsync(parent)
        fd = os.open(name, DIRECTORY, dir_fd=parent)
        try:
            yield fd
        finally:
            os.close(fd)


def open_new(fd, name):
    return os.fdopen(os.open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=fd), 'wb')


def prune_companions(root, relative, db=None):
    parts = relative.split('/')
    if parts[:2] != ['files', 'companions']:
        return
    for end in range(len(parts) - 1, 2, -1):
        if db is not None and end == 3 and pdf_naming.has_table(db, 'zotero_pdf_directories') and db.execute(
                'SELECT 1 FROM zotero_pdf_directories WHERE path=?', ('/'.join(parts[:end]),)).fetchone():
            break
        try:
            with pdf_naming.parent_fd(root, '/'.join(parts[:end])) as (fd, name):
                os.rmdir(name, dir_fd=fd)
                os.fsync(fd)
        except FileNotFoundError:
            continue
        except OSError:
            break


def referenced(db, path):
    return db.execute(f'SELECT 1 FROM {path_claims(db)} WHERE path=? LIMIT 1', (path,)).fetchone() is not None


class UnverifiedStage(ValueError):
    def __init__(self, token, reason):
        super().__init__(f'Unverified attachment staging directory {stage_path(token)}: {reason}. Files retained for recovery.')


def owner_bytes(token):
    return f'zotpub-pdf-stage/2 {token}'.encode('ascii')


def read_stage_file(fd, filename):
    handle = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    return os.fdopen(handle, 'rb')


def read_plan(fd, token, items):
    if 'receipt' not in items:
        return None, []
    with read_stage_file(fd, 'receipt') as receipt:
        plan = json.load(receipt)
    targets = []
    for entry in plan['files']:
        if len(entry) == 2:  # Old journals have no evidence of the originally published bytes.
            slot, path = entry
            checksum = None
        else:
            slot, path, checksum = entry
            if not re.fullmatch(r'[0-9a-f]{64}', checksum):
                raise ValueError('Invalid publication checksum')
        if (not re.fullmatch(r'[0-9]+', slot) or not (path in ('files/import-pdf-' + token + '.pdf', 'files/import-attachment-' + token)
                or path.startswith(('files/companions/' + token + '/', 'files/companions/.incoming-' + token + '/')))):
            raise ValueError('Invalid publication path')
        storage.safe_name(path)
        targets.append((slot, path, checksum))
    return plan['directory'], targets


def pinned_publication(root, fd, slot, path, *, unlink=False, checksum=None):
    """Compare live hardlinks in the current mount's identity namespace."""
    try:
        with pdf_naming.parent_fd(root, path) as (parent, basename):
            pinned = os.stat(slot, dir_fd=fd, follow_symlinks=False)
            current = os.stat(basename, dir_fd=parent, follow_symlinks=False)
            if not stat.S_ISREG(pinned.st_mode) or not os.path.samestat(pinned, current):
                return False
            if unlink:
                if checksum is None:
                    print(f'Preserving {path}: the old publication journal has no checksum.', file=sys.stderr)
                    return False
                # The staging slot and public file share an inode. An editor can
                # change both through the public path before SQLite rolls back.
                before = stamp(pinned)
                with read_stage_file(fd, slot) as reader:
                    if (stamp(os.fstat(reader.fileno())) != before or pinned.st_size > MAX_BYTES
                            or storage.digest_stream(reader) != checksum
                            or stamp(os.stat(basename, dir_fd=parent, follow_symlinks=False)) != before):
                        print(f'Preserving {path}: the file changed after publication.', file=sys.stderr)
                        return False
                    os.unlink(basename, dir_fd=parent)
                    os.fsync(parent)
            return True
    except OSError as exc:
        if exc.errno not in (errno.ENOENT, errno.ELOOP, errno.ENOTDIR, errno.ENAMETOOLONG):
            raise
        return False


def verify_stage(root, fd, token, items):
    witness = 'owner-' + token
    for name in items:
        if (name not in ('owner', witness, 'receipt', 'pending', 'Case') and not re.fullmatch(r'[0-9]+', name)
                or not stat.S_ISREG(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode)):
            raise UnverifiedStage(token, 'unexpected staging entry')
    if not items:
        return None, []
    marker = 'owner' if 'owner' in items else witness
    if marker not in items:
        raise UnverifiedStage(token, 'ownership marker is missing')
    with read_stage_file(fd, marker) as owner:
        identity = owner.read(256)
        portable = identity == owner_bytes(token)
        legacy = re.fullmatch(rb'zotpub-pdf-stage/1 ([0-9]+) ([0-9]+)', identity)
        if not portable and not legacy:
            raise UnverifiedStage(token, 'ownership marker does not match this operation')
        if items == {witness} or (portable and items == {'owner'}):
            # A crash while creating or removing the marker pair. No data files remain.
            return None, []
        folder, targets = read_plan(fd, token, items)
        if witness in items:
            peer = os.stat(witness, dir_fd=fd, follow_symlinks=False)
            if marker != 'owner' or not os.path.samestat(os.fstat(owner.fileno()), peer):
                raise UnverifiedStage(token, 'ownership markers are not linked')
        elif legacy:
            here = os.fstat(fd)
            if ((here.st_dev, here.st_ino) != tuple(map(int, legacy.groups()))
                    and not any(pinned_publication(root, fd, slot, path) for slot, path, _ in targets)):
                raise UnverifiedStage(token, 'legacy mount identity changed and no published hardlink verifies the stage')
            # Verification must survive a second crash after the last published link is removed.
            os.link('owner', witness, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
            os.fsync(fd)
            items.add(witness)
        else:
            raise UnverifiedStage(token, 'ownership hardlink is missing')
    return folder, targets


def owns_companion_directory(root, fd, relative, folder, targets):
    if not folder:
        return False
    try:
        with pdf_naming.parent_fd(root, relative) as (parent, basename):
            info = pdf_naming.entry(parent, basename)
            if info is None or not stat.S_ISDIR(info.st_mode):
                return False
            if folder == [info.st_dev, info.st_ino]:
                return True
    except OSError as exc:
        if exc.errno not in (errno.ENOENT, errno.ELOOP, errno.ENOTDIR):
            raise
        return False
    return any(path.startswith(relative + '/') and pinned_publication(root, fd, slot, path) for slot, path, _ in targets)


def finish_stage(db, root, token):
    """Retire a verified publication journal, preserving registered and replaced files."""
    with contextlib.ExitStack() as stack:
        try:
            fd = stack.enter_context(stage_folder(root, token))
        except FileNotFoundError:
            return
        except OSError as exc:
            raise UnverifiedStage(token, 'the staging directory could not be opened safely') from exc
        try:
            items = set(os.listdir(fd))
            folder, targets = verify_stage(root, fd, token, items)
            private = 'files/companions/.incoming-' + token
            directory = private if any(p.startswith(private + '/') for _, p, _ in targets) else 'files/companions/' + token
            owned_folder = owns_companion_directory(root, fd, directory, folder, targets)
        except UnverifiedStage:
            raise
        except (OSError, TypeError, KeyError, ValueError) as exc:
            raise UnverifiedStage(token, 'ownership or publication receipt could not be verified') from exc
        for slot, path, checksum in targets:
            if referenced(db, path):
                continue
            pinned_publication(root, fd, slot, path, unlink=True, checksum=checksum)
            if owned_folder:
                prune_companions(root, path, db)
        if owned_folder:
            prune_companions(root, directory + '/probe', db)
        witness = 'owner-' + token
        for name in items - {'owner', witness}:
            os.unlink(name, dir_fd=fd)
        os.fsync(fd)
        for marker in ('owner', witness):
            if marker in items:
                os.unlink(marker, dir_fd=fd)
        os.fsync(fd)
        with pdf_naming.parent_fd(root, stage_path(token)) as (parent, name):
            if not os.path.samestat(os.fstat(fd), os.stat(name, dir_fd=parent, follow_symlinks=False)):
                raise UnverifiedStage(token, 'the staging directory was replaced during cleanup')
            os.rmdir(name, dir_fd=parent)
            os.fsync(parent)


def recover_stages(db, root, *, errors=None, repairs_only=False, verify_mount=None):
    # Local writers always hold the same SQLite write lock while creating a stage.
    # Cloud operations journal their individual tokens in zotero_sync_bundle_stages.
    if not (root / 'files').exists():
        return
    with pdf_naming.locked(db):
        with pdf_naming.parent_fd(root, 'files/probe') as (fd, _):
            for name in os.listdir(fd):
                repair = re.fullmatch(r'\.pdf-stage-repair-[0-9a-f]{32}', name)
                if repair or (not repairs_only and re.fullmatch(r'\.pdf-stage-local-[a-zA-Z0-9_-]*-[0-9a-f]{32}', name)):
                    try:
                        if verify_mount:
                            verify_mount()
                        token = name[len(STAGE_PREFIX):]
                        with contextlib.ExitStack() as active:
                            if repair:
                                stage = active.enter_context(stage_folder(root, token))
                                try:
                                    fcntl.flock(stage, fcntl.LOCK_EX | fcntl.LOCK_NB)
                                except BlockingIOError:
                                    continue  # A live restorer is verifying the incoming bytes.
                            finish_stage(db, root, token)
                    except UnverifiedStage as exc:
                        if errors is None:
                            print(exc, file=sys.stderr)
                        else:
                            errors.append(str(exc))


def mark_stage(fd, token):
    with open_new(fd, 'owner') as owner:
        owner.write(owner_bytes(token))
        owner.flush()
        os.fsync(owner.fileno())
    os.link('owner', 'owner-' + token, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
    os.fsync(fd)


def install_members(root, key, source, primary, *, token=None, primary_target=None, owned=None):
    """Prepare, verify, then link files without replacing any existing path.

    Persist the complete publication plan before the first link. The caller
    owns the SQL transaction or has already journaled the sync stage token.
    """
    token = token or stage_token(key)
    checked_token('files/companions/' + token)
    if owned:
        checked_token(owned)
    parent = 'files/companions/' + ('.incoming-' if owned else '') + token
    with stage_folder(root, token, create=True) as fd:
        mark_stage(fd, token)
        with open_new(fd, 'Case'):
            pass
        insensitive = pdf_naming.entry(fd, 'case') is not None
        before = stamp(os.fstat(source.fileno()))
        source.seek(0)
        original_hashes = digest_pair(source)
        with zipfile.ZipFile(source) as archive:
            entries = members(archive, primary, preserve_names=True)
            primary = primary_name(entries, primary)
            isolate = insensitive and storage.portable_path_error(entries, case_insensitive=True, windows_names=False)
            checks, targets, companions = {}, [], []
            for index, (name, info) in enumerate(entries.items()):
                slot = str(index)
                sha, md5 = hashlib.sha256(), hashlib.md5()
                path = primary_target if name == primary else parent + '/' + (physical_alias(name) if isolate else name)
                dest = open_new(fd, slot) if path else contextlib.nullcontext()
                with archive.open(info) as reader, dest as writer:
                    for chunk in iter(lambda: reader.read(1024 * 1024), b''):
                        sha.update(chunk)
                        if name == primary:
                            md5.update(chunk)
                        if writer:
                            writer.write(chunk)
                    if writer:
                        writer.flush()
                        os.fsync(writer.fileno())
                checks[name] = sha.hexdigest()
                if path:
                    targets.append((slot, path, checks[name]))
                if name == primary:
                    primary_md5 = md5.hexdigest()
                else:
                    companions.append({'member': name, 'path': path, 'sha256': checks[name]})
        if before != stamp(os.fstat(source.fileno())):
            raise ValueError('Attachment archive changed during extraction.')
        result = dict(primary_path=primary, md5=primary_md5, sha256=checks[primary],
                      source_sha256=original_hashes['sha256'], source_md5=original_hashes['md5'],
                      source_tree=tree_digest(checks), members=companions, directory=owned or parent, pendingPlacement=bool(owned))
        folder_id = None
        if companions or not owned:
            with pdf_naming.parent_fd(root, parent, create=True) as (directory, name):
                os.mkdir(name, 0o700, dir_fd=directory)
                info = os.stat(name, dir_fd=directory, follow_symlinks=False)
                folder_id = [info.st_dev, info.st_ino]
                os.fsync(directory)
        with open_new(fd, 'pending') as receipt:
            receipt.write(json.dumps({'directory': folder_id, 'files': targets}, ensure_ascii=True).encode('ascii'))
            receipt.flush()
            os.fsync(receipt.fileno())
        os.rename('pending', 'receipt', src_dir_fd=fd, dst_dir_fd=fd)
        os.fsync(fd)
        stamps = {}
        for slot, path, checksum in targets:
            with pdf_naming.parent_fd(root, path, create=True) as (directory, name):
                os.link(slot, name, src_dir_fd=fd, dst_dir_fd=directory, follow_symlinks=False)
                os.fsync(directory)
            with managed_reader(root, path) as reader:
                info = os.fstat(reader.fileno())
                if (not os.path.samestat(info, os.stat(slot, dir_fd=fd, follow_symlinks=False))
                        or storage.digest_stream(reader) != checksum):
                    raise ValueError('Stored attachment member failed checksum verification.')
                stamps[path] = stamp(info)
        if any(current_stamp(root, path) != expected for path, expected in stamps.items()):
            raise ValueError('Attachment files changed during publication.')
        return result


def record(db, key, result):
    if not db.in_transaction:
        raise ValueError('Working file publication requires a transaction.')
    initialize(db)
    db.execute('INSERT INTO library_bundle_write VALUES(?,?,?,?,?,?,?)',
               (key, result['primary_path'], result['source_sha256'], result['source_md5'], result['source_tree'],
                result['directory'], json.dumps(result['members'], ensure_ascii=False)))


def materialize(db, root, key, source, primary):
    if not db.in_transaction:
        raise ValueError('Working file publication requires a transaction.')
    with Path(source).open('rb') as handle:
        owned = db.execute('SELECT path FROM zotero_pdf_directories WHERE id=?', (key,)).fetchone()
        result = install_members(root, key, handle, primary, owned=owned[0] if owned else None)
    record(db, key, result)
    return result


# Only an explicit storage-format receipt identifies a transport package.
MARKED_ARCHIVES = """FROM attachments a JOIN zotero_zip_formats z USING(id)
    WHERE lower(a.mime)='application/zip' AND z.primaryPath IS NOT NULL
      AND trim(lower(substr(z.contentType,1,instr(z.contentType || ';',';')-1)))
          IN ('application/pdf','text/html','application/xhtml+xml')"""


def legacy_keys(db):
    keys = set()
    if pdf_naming.has_table(db, 'zotero_zip_formats'):
        keys.update(row[0] for row in db.execute('SELECT a.id ' + MARKED_ARCHIVES))
    if pdf_naming.has_table(db, 'zotero_pdf_bundles'):
        keys.update(row[0] for row in db.execute('SELECT id FROM zotero_pdf_bundles'))
    return keys


def has_legacy(db):
    return bool(legacy_keys(db))


def receipt_identity(info):
    return 'stat1:' + ':'.join(map(str, stamp(info)))


def queue_archive(db, relative, info):
    initialize(db)
    db.execute('INSERT OR IGNORE INTO web_pending_unlinks(path) VALUES(?)', (relative,))
    db.execute('INSERT OR REPLACE INTO web_unlink_identities VALUES(?,?)', (relative, receipt_identity(info)))


def clean_archives(db, root):
    if not pdf_naming.has_table(db, 'web_unlink_identities'):
        return
    with pdf_naming.locked(db):
        rows = db.execute("SELECT path,identity FROM web_unlink_identities WHERE identity LIKE 'stat1:%'").fetchall()
        for relative, identity in rows:
            if not referenced(db, relative):
                try:
                    with pdf_naming.parent_fd(root, relative) as (fd, basename):
                        entry = pdf_naming.entry(fd, basename)
                        if entry and stat.S_ISREG(entry.st_mode) and receipt_identity(entry) == identity:
                            os.unlink(basename, dir_fd=fd)
                            os.fsync(fd)
                            prune_companions(root, relative, db)
                except FileNotFoundError:
                    pass
                except OSError:
                    continue
            db.execute('DELETE FROM web_unlink_identities WHERE path=?', (relative,))
            db.execute('DELETE FROM web_pending_unlinks WHERE path=?', (relative,))


def file_contents(sha, signature):
    """Desktop compares a logical package independently of the primary's displayed basename."""
    if not signature or not signature[1]:
        return sha
    directory, members = signature
    checks = dict(members)
    checks['\0' + directory] = sha
    return 'bundle:' + tree_digest(checks)


def verify_snapshot_receipts(db, key, archive, result):
    """Retire a marked legacy ZIP only if its available Desktop and cloud proofs still agree."""
    source, primary = result['source_sha256'], result['md5']
    named = re.fullmatch(r'files/import-' + re.escape(key) + r'-([0-9a-f]{64})(?:-[0-9a-f]{32})?', archive)
    if named and named[1] != source:
        raise ValueError('Managed snapshot archive checksum changed.')
    if pdf_naming.has_table(db, 'zotero_sync_primary_hashes'):
        receipt = db.execute('SELECT sha,member,md5 FROM zotero_sync_primary_hashes WHERE key=?', (key,)).fetchone()
        if receipt and (receipt[0] != source or nfc(receipt[1]) != nfc(result['primary_path']) or receipt[2] != primary):
            raise ValueError('Snapshot differs from the stored archive or primary checksum.')
    if pdf_naming.has_table(db, 'zotero_sync_files'):
        # Sync receipts use online keys even when a legacy attachment has a different local ID.
        remote = key
        for table, local, online in [('zotero_sync_bindings','local','remote'), ('zotero_desktop_keys','source','desktop')]:
            if pdf_naming.has_table(db, table):
                row = db.execute(f"SELECT {online} FROM {table} WHERE kind='items' AND {local}=?", (key,)).fetchone()
                if row:
                    remote = row[0]
                    break
                if db.execute(f"SELECT 1 FROM {table} WHERE kind='items' AND {online}=?", (key,)).fetchone():
                    remote = None
        receipt = db.execute('SELECT sha,md5 FROM zotero_sync_files WHERE key=?', (remote,)).fetchone()
        if receipt and (receipt[0] != source or receipt[1] != primary):
            raise ValueError('Snapshot differs from the last synced archive.')
    if pdf_naming.has_table(db, 'web_file_hashes'):
        receipt = db.execute('SELECT md5 FROM web_file_hashes WHERE item=? AND path=?', (key, archive)).fetchone()
        if receipt and receipt[0] not in (primary, result['source_md5']):
            raise ValueError('Snapshot differs from the stored file hash.')
    if pdf_naming.has_table(db, 'zotero_directory_agreements'):
        receipt = db.execute('SELECT contents FROM zotero_directory_agreements WHERE id=?', (key,)).fetchone()
        if receipt and receipt[0].startswith('snapshot:'):
            if receipt[0] != 'snapshot:' + result['source_tree']:
                raise ValueError('Snapshot files differ from the last Desktop import.')
            signature = archive_signature(result['primary_path'], {m['member']: m['sha256'] for m in result['members']})
            db.execute('UPDATE zotero_directory_agreements SET contents=? WHERE id=?',
                       (file_contents(result['sha256'], signature), key))


def migrate_primary(db, key, dest, result, mime, old_name, snapshot):
    basename = PurePosixPath(result['primary_path']).name
    logical = None
    if pdf_naming.has_table(db, 'zotero_sync_snapshot_names'):
        logical = db.execute('SELECT filename FROM zotero_sync_snapshot_names WHERE id=?', (key,)).fetchone()
    for table, column in [('web_file_data','key'), ('items','id')]:
        if not snapshot or logical and logical[0]:
            break
        if pdf_naming.has_table(db, table):
            # Earlier versions could expose either the container name or a user-specified logical name.
            logical = db.execute(f"""SELECT data->>'$.filename' FROM {table}
                WHERE {column}=? AND json_type(data,'$.filename')='text'
                AND data->>'$.filename' IS NOT ?""", (key, old_name)).fetchone()
    if logical and logical[0]:
        basename = PurePosixPath(storage.safe_name(logical[0])).name
    db.execute('UPDATE attachments SET name=?,mime=?,path=? WHERE id=?', (basename, mime, dest, key))
    if snapshot and pdf_naming.has_table(db, 'web_file_data') and not (
            pdf_naming.has_table(db, 'items') and db.execute('SELECT 1 FROM items WHERE id=?', (key,)).fetchone()):
        # A file-only legacy row displayed the container label as its fallback title.
        db.execute("""INSERT INTO web_file_data(key,data) VALUES(?,json_object('title',?))
            ON CONFLICT(key) DO UPDATE SET data=json_insert(data,'$.title',?)""", (key, old_name, old_name))
    for table, column in [('items', 'id'), ('web_file_data', 'key')]:
        if pdf_naming.has_table(db, table):
            bump = ',version=version+1' if table == 'items' else ''
            db.execute(f"""UPDATE {table} SET data=json_set(data,'$.filename',?,'$.contentType',?,'$.md5',?){bump}
                WHERE {column}=?""", (basename, mime, result['md5'], key))
    if pdf_naming.has_table(db, 'zotero_directory_files'):
        db.execute('UPDATE zotero_directory_files SET path=?,sha256=? WHERE id=?', (dest, result['sha256'], key))
    if pdf_naming.has_table(db, 'web_file_hashes'):
        db.execute('INSERT OR REPLACE INTO web_file_hashes VALUES(?,?,?)', (key, dest, result['md5']))


def migrate_one(db, root, key, token):
    if pdf_naming.pending_file_writes(db, key):
        # Let the pending file registration finish against its captured path and checksum.
        return False
    old = db.execute('SELECT primary_path,path,sha256,primary_md5 FROM zotero_pdf_bundles WHERE id=?', (key,)).fetchone()
    if old:
        primary, archive, archive_sha, primary_md5 = old
        raw = db.execute('SELECT path,mime FROM attachments WHERE id=?', (key,)).fetchone()
        if not raw or raw[1].lower() != 'application/pdf' or raw[0] == archive:
            raise ValueError('Invalid archived PDF attachment.')
        # Never replace the editable primary. Ensure it is readable before retiring its archive.
        with managed_reader(root, raw[0]) as handle:
            raw_stamp = stamp(os.fstat(handle.fileno()))
    else:
        if not pdf_naming.has_table(db, 'zotero_zip_formats'):
            return False
        row = db.execute('SELECT a.path,z.primaryPath,z.contentType,a.name ' + MARKED_ARCHIVES + ' AND a.id=?',
                         (key,)).fetchone()
        if not row:
            return False
        archive, primary, mime, old_name = row
        archive_sha = primary_md5 = None
        if pdf_naming.has_table(db, 'zotero_directory_files'):
            receipt = db.execute('SELECT sha256 FROM zotero_directory_files WHERE id=?', (key,)).fetchone()
            if receipt:
                archive_sha = receipt[0]

    snapshot = not old and mime.partition(';')[0].strip().lower() != 'application/pdf'
    target = None if old else ('files/import-attachment-' + token if snapshot else 'files/import-pdf-' + token + '.pdf')
    with managed_reader(root, archive) as handle:
        initial = os.fstat(handle.fileno())
        result = install_members(root, key, handle, primary, token=token, primary_target=target)
        if archive_sha and result['source_sha256'] != archive_sha:
            raise ValueError('Stored attachment archive checksum changed.')
        if snapshot:
            verify_snapshot_receipts(db, key, archive, result)
        elif pdf_naming.has_table(db, 'zotero_sync_primary_hashes'):
            receipt = db.execute('SELECT md5 FROM zotero_sync_primary_hashes WHERE key=? AND sha=? AND member=?',
                                 (key, result['source_sha256'], primary)).fetchone()
            if receipt and receipt[0] != result['md5']:
                raise ValueError('Archived primary PDF checksum changed.')
        if primary_md5 and result['md5'] != primary_md5:
            raise ValueError('Archived primary PDF checksum changed.')
        if current_stamp(root, archive) != stamp(initial) or (old and current_stamp(root, raw[0]) != raw_stamp):
            raise ValueError('Attachment files changed during migration.')
        record(db, key, result)
        if target:
            migrate_primary(db, key, target, result, mime, old_name, snapshot)
        db.execute('DELETE FROM zotero_pdf_bundles WHERE id=?', (key,))
        if pdf_naming.has_table(db, 'zotero_zip_formats'):
            db.execute('DELETE FROM zotero_zip_formats WHERE id=?', (key,))
        queue_archive(db, archive, initial)
    return True


def migrate(db, root, *, only_keys=None, errors=None):
    root = Path(root)
    with pdf_naming.locked(db):
        initialize(db)
        missing_directories = []
        for key, directory in db.execute('SELECT w.id,d.path FROM zotero_pdf_working w '
                                         'LEFT JOIN zotero_pdf_directories d USING(id)'):
            if directory is None:
                missing_directories.append(key)
            else:
                checked_token(directory)
        for key in missing_directories:
            companion_directory(db, root, key, manifest(db, key)['members'], persist=True)
    failures = []
    recover_stages(db, root, errors=failures)
    clean_archives(db, root)
    for key, in db.execute('SELECT DISTINCT m.id FROM zotero_pdf_members m JOIN zotero_pdf_directories d USING(id) '
                            "WHERE m.path NOT GLOB d.path || '/*'").fetchall():
        try:
            place_companions(db, root, key)
        except (OSError, ValueError, sqlite3.Error) as exc:
            failures.append(f'{key}: {exc}')
    keys = legacy_keys(db)
    count = 0
    for key in sorted(keys if only_keys is None else keys.intersection(only_keys)):
        token = stage_token(key)
        try:
            with pdf_naming.locked(db):
                converted = migrate_one(db, root, key, token)
            count += int(converted)
        except (OSError, EOFError, ValueError, RuntimeError, sqlite3.Error, zipfile.BadZipFile, zlib.error) as exc:
            failures.append(f'{key}: {exc}')
        finally:
            try:
                with pdf_naming.locked(db):
                    finish_stage(db, root, token)
            except UnverifiedStage as exc:
                failures.append(str(exc))
            clean_archives(db, root)
    if errors is not None:
        errors.extend(failures)
    elif failures:
        raise ValueError('Some attachment archives could not be materialized: ' + ' / '.join(failures[:5]))
    return count


@contextlib.contextmanager
def database(root, *, readonly=False):
    uri = (root / 'library.sqlite').as_uri() + ('?mode=ro' if readonly else '?mode=rw')
    with contextlib.closing(sqlite3.connect(uri, uri=True, timeout=30)) as db:
        db.execute('PRAGMA foreign_keys=ON')
        yield db


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument('--split', nargs=3, metavar=('ARCHIVE', 'PRIMARY_PATH', 'OUTPUT_PDF'))
    modes.add_argument('--render', nargs=4, metavar=('ARCHIVE', 'PRIMARY_PATH', 'CURRENT_PDF', 'OUTPUT'))
    modes.add_argument('--extract', nargs=5, metavar=('ARCHIVE', 'PRIMARY_PATH', 'OUTPUT_PDF', 'DATA_ROOT', 'KEY'))
    modes.add_argument('--web-upload', nargs=4, metavar=('DATA_ROOT', 'KEY', 'MANAGED_ARCHIVE', 'PRIMARY_NAME'))
    parser.add_argument('--validate-pdf', action='store_true')
    modes.add_argument('--place', nargs=2, metavar=('DATA_ROOT', 'KEY'))
    modes.add_argument('--pack', nargs=3, metavar=('DATA_ROOT', 'KEY', 'OUTPUT'))
    modes.add_argument('--inspect', nargs=2, metavar=('ARCHIVE', 'PRIMARY_PATH'))
    modes.add_argument('--discard-stage', nargs=2, metavar=('DATA_ROOT', 'STAGE_DIR'))
    modes.add_argument('--migrate', action='store_true')
    parser.add_argument('--filename')
    parser.add_argument('--as-primary')
    parser.add_argument('--stage-dir')
    parser.add_argument('--data', type=Path)
    args = parser.parse_args()
    if args.migrate:
        if not args.data:
            parser.error('--migrate requires --data')
        root = args.data.resolve(strict=True)
        with database(root) as db:
            pdf_naming.initialize(db)
            errors = []
            result = {'migrated': migrate(db, root, errors=errors)}
        if errors:
            print(json.dumps(result))
            parser.exit(1, 'Some attachment archives could not be materialized: ' + ' / '.join(errors[:5]) + '\n')
    elif args.web_upload:
        data, key, relative, filename = args.web_upload
        root = Path(data).resolve(strict=True)
        with managed_reader(root, relative) as source:
            before = stamp(os.fstat(source.fileno()))
            with zipfile.ZipFile(source) as archive:
                entries = members(archive, preserve_names=True)
                matches = [name for name in entries if nfc(name) == nfc(filename)]
                if not matches:
                    matches = [name for name in entries if nfc(PurePosixPath(name).name) == nfc(filename)]
                if len(matches) != 1:
                    raise MissingPrimary('Missing or ambiguous attachment primary.')
                primary = matches[0]
                if args.validate_pdf:
                    with archive.open(entries[primary]) as reader:
                        if reader.read(5) != b'%PDF-':
                            raise ValueError('Invalid PDF signature.')
                if args.stage_dir and sum(entry.file_size for entry in entries.values()) > 128 * 1024**2:
                    raise ValueError('Expanded upload exceeds 128 MiB.')
                if not args.stage_dir:
                    with archive.open(entries[primary]) as reader:
                        result = dict(primary=primary, size=entries[primary].file_size, **digest_pair(reader),
                                      companions=[name for name in entries if name != primary])
            source.seek(0)
            if args.stage_dir:
                token = checked_token(args.stage_dir)
                target = 'files/import-pdf-' + token + '.pdf' if args.validate_pdf else 'files/import-attachment-' + token
                with database(root, readonly=True) as db:
                    owned = db.execute('SELECT path FROM zotero_pdf_directories WHERE id=?', (key,)).fetchone()
                result = install_members(root, key, source, primary, token=token, primary_target=target,
                                         owned=owned[0] if owned else None)
            else:
                result['archive_sha256'] = storage.digest_stream(source)
            if before != stamp(os.fstat(source.fileno())):
                raise ValueError('Attachment archive changed during inspection.')
    elif args.place:
        data, key = args.place
        root = Path(data).resolve(strict=True)
        with database(root) as db:
            place_companions(db, root, key)
        result = {}
    elif args.pack:
        data, key, output = args.pack
        root = Path(data).resolve(strict=True)
        with database(root, readonly=True) as db:
            db.execute('BEGIN')
            result = pack(db, root, key, output, filename=args.filename)
    elif args.inspect:
        result = inspect_archive(*args.inspect, as_primary=args.as_primary)
    elif args.discard_stage:
        data, relative = args.discard_stage
        root = Path(data).resolve(strict=True)
        try:
            with database(root) as db, pdf_naming.locked(db):
                finish_stage(db, root, checked_token(relative))
        except UnverifiedStage as exc:
            parser.exit(3, str(exc) + '\n')
        result = {}
    elif args.extract:
        source, primary, dest, data, key = args.extract
        root = Path(data).resolve(strict=True)
        if not args.stage_dir:
            parser.error('--extract requires --stage-dir to support interruption recovery')
        token = checked_token(args.stage_dir)
        target = 'files/' + Path(dest).name
        if target not in ('files/import-pdf-' + token + '.pdf', 'files/import-attachment-' + token):
            parser.error('--extract output must match its registered stage')
        if Path(dest).parent.resolve(strict=True) / Path(dest).name != root / target:
            parser.error('--extract output must match its registered PDF stage')
        with database(root, readonly=True) as db:
            owned = (db.execute('SELECT path FROM zotero_pdf_directories WHERE id=?', (key,)).fetchone()
                     if pdf_naming.has_table(db, 'zotero_pdf_directories') else None)
        with Path(source).open('rb') as handle:
            result = install_members(root, key, handle, primary, token=token, primary_target=target,
                                     owned=owned[0] if owned else None)
    elif args.render:
        source, primary, current, output = args.render
        render(source, primary, Path(current), Path(output))
        result = digests(output)
    else:
        source, primary, output = args.split
        split(source, primary, Path(output))
        result = digests(output)
    print(json.dumps(result))


if __name__ == '__main__':
    main()
