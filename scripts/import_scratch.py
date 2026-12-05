"""Keep Desktop import scratch on the publication filesystem and within its job's cleanup lifecycle."""
import contextlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tempfile
from uuid import uuid4


def directory_sync(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def identity(path):
    info = path.lstat()
    return [info.st_dev, info.st_ino]


def library_identity(root):
    return [identity(root), identity(root / 'library.sqlite'), identity(root / 'files')]


class MountChanged(ValueError):
    pass


def service_mount(manifest):
    # The HTTP service records root, files, catalog. The import journal uses root, catalog, files.
    mount = manifest.get('libraryMount')
    return [[int(n) for n in mount[i].split(':')] for i in (0, 2, 1)] if mount else None


def check_mount(root, expected):
    if expected is None:
        return
    try:
        if library_identity(root) == expected:
            return
    except OSError:
        pass
    raise MountChanged('The library storage changed during import. Restore the configured mount and retry.')


class Publications(list):
    """In-memory receipts handle a normal rollback; a web job journals links before creating them."""
    def __init__(self, scratch, root, stage, group):
        super().__init__()
        self.scratch, self.root, self.stage, self.group = scratch, root, stage, group
        self.mount = library_identity(root)
        self.stream = None
        self.rolled_back = False

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        if self.stream:
            self.stream.close()
            if exc_type is None or self.rolled_back:
                try:
                    self.record.unlink()
                except OSError as error:
                    print(f'Import journal cleanup pending at {self.record}: {error}', file=sys.stderr)

    def line(self, value):
        self.stream.write(json.dumps(value) + '\n')
        self.stream.flush()
        os.fsync(self.stream.fileno())

    def plan(self, key, checksum, name, source):
        check_mount(self.root, self.mount)
        if self.scratch is None:
            return
        if self.stream is None:
            folder = self.scratch / 'publications'
            folder.mkdir(mode=0o700, exist_ok=True)
            self.record = folder / uuid4().hex
            self.stream = self.record.open('x')
            self.line([self.group, self.mount, str(self.stage), identity(self.stage)])
            directory_sync(folder)
            directory_sync(self.scratch)
        self.line([name, key, checksum, source.st_dev, source.st_ino, source.st_size, source.st_mtime_ns])

    def occupied(self, name):
        if self.stream:
            self.line([name])


def recover_publications(record, root, scratch):
    import pdf_bundle
    import pdf_naming

    with record.open('rb') as journal:
        # Only a complete, flushed intent can precede a hardlink.
        entries = [json.loads(line) for line in journal if line.endswith(b'\n')]
    if not entries:
        record.unlink()
        return
    group, catalog, raw_stage, stage_id = entries[0]
    if group is not None:
        if type(group) is not int or not 0 < group <= 2**53 - 1:
            raise ValueError('Invalid import journal group identity.')
        root = root / 'groups' / str(group)
    if root.resolve() != root or library_identity(root) != catalog:
        raise ValueError(f'Import catalog or mount changed at {root}; retaining the publication journal.')
    stage = Path(raw_stage)
    if stage.parent not in (scratch, root / 'files') or not re.fullmatch(r'\.import-[a-z0-9_]+', stage.name):
        raise ValueError(f'Invalid import staging directory {stage}.')
    planned = {}
    for entry in entries[1:]:
        name = entry[0]
        if len(entry) == 1:
            planned.pop(name, None)  # Exclusive link reported an existing occupant.
            continue
        _, key, checksum, dev, ino, size, mtime = entry
        if not (re.fullmatch(r'[A-Z0-9]{8}', key) and re.fullmatch(r'[a-f0-9]{64}', checksum)
                and re.fullmatch('import-' + key + '-' + checksum + '(?:-[a-f0-9]{32})?', name)):
            raise ValueError(f'Invalid import publication in {record}.')
        planned[name] = key, checksum, dev, ino, size, mtime
    with pdf_bundle.database(root) as db, pdf_naming.locked(db), contextlib.ExitStack() as stack:
        if library_identity(root) != catalog:
            raise ValueError(f'Import library changed at {root}.')
        marked = pdf_naming.has_table(db, 'zotpub_library_scope')
        if marked != (group is not None) or marked and db.execute('SELECT groupID FROM zotpub_library_scope').fetchall() != [(group,)]:
            raise ValueError(f'Import catalog scope changed at {root}.')
        stage_fd = None
        for name, (key, checksum, dev, ino, size, mtime) in planned.items():
            relative = 'files/' + name
            if pdf_bundle.referenced(db, relative):
                continue
            with pdf_naming.parent_fd(root, relative) as (parent, basename):
                current = pdf_naming.entry(parent, basename)
            if current is None:
                continue
            if (not stat.S_ISREG(current.st_mode) or
                    (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns) != (dev, ino, size, mtime)):
                print(f'Preserving changed import publication at {root / relative}.', file=sys.stderr)
                continue
            if stage_fd is None:
                stage_fd = os.open(stage, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                stack.callback(os.close, stage_fd)
                info = os.fstat(stage_fd)
                if stage.resolve() != stage or [info.st_dev, info.st_ino] != stage_id:
                    raise ValueError(f'Import scratch changed at {stage}.')
            slot = pdf_naming.entry(stage_fd, key)
            if slot is None or not os.path.samestat(slot, current):
                raise ValueError(f'The staged source for {root / relative} changed; retaining its receipt.')
            if not pdf_bundle.pinned_publication(root, stage_fd, key, relative, unlink=True, checksum=checksum):
                print(f'Preserving unverifiable import publication at {root / relative}.', file=sys.stderr)
    record.unlink()


def retire(record, root=None, expected=None):
    name, dev, ino, parent_dev, parent_ino = json.loads(record.read_text())
    path = Path(name)
    warning = ValueError(f'Ownership of import scratch at {path} could not be verified. Retaining its receipt.')
    valid = r'(?:files/\.import-|groups/(?:\.group-import-|[1-9][0-9]*/files/\.import-))[a-z0-9_]+'
    if ((expected is not None and path != expected) or path.parent.resolve() != path.parent
            or root is not None and (not path.is_relative_to(root) or not re.fullmatch(valid, path.relative_to(root).as_posix()))):
        raise warning
    parent = path.parent.stat()
    if (parent.st_dev, parent.st_ino) != (parent_dev, parent_ino):
        raise warning
    try:
        info = path.lstat()
    except FileNotFoundError:
        record.unlink()
        return
    if not stat.S_ISDIR(info.st_mode) or (info.st_dev, info.st_ino) != (dev, ino):
        raise warning
    with contextlib.ExitStack() as stack:
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        stack.callback(os.close, fd)
        try:
            marker = os.open('.owner-' + record.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        except OSError as exc:
            raise warning from exc
        stack.callback(os.close, marker)
        if (not stat.S_ISREG(os.fstat(marker).st_mode) or os.read(marker, 33) != record.name.encode()
                or not os.path.samestat(info, os.fstat(fd)) or not os.path.samestat(info, path.lstat())):
            raise warning
        # Remove entries through the verified descriptor. A concurrent rename
        # cannot redirect recursive cleanup into a replacement directory.
        for entry in os.listdir(fd):
            if entry == '.owner-' + record.name:
                continue
            if stat.S_ISDIR(os.stat(entry, dir_fd=fd, follow_symlinks=False).st_mode):
                shutil.rmtree(entry, dir_fd=fd)
            else:
                os.unlink(entry, dir_fd=fd)
        if not os.path.samestat(info, path.lstat()):
            raise warning
        os.unlink('.owner-' + record.name, dir_fd=fd)
        path.rmdir()
    record.unlink()


def same_filesystem(destination, scratch):
    if scratch.stat().st_dev != destination.stat().st_dev:
        return False
    # Linux can expose the same device through different bind mounts. Links
    # and renames across those mount IDs still fail with EXDEV.
    fdinfo = Path('/proc/self/fdinfo')
    if sys.platform == 'linux' and fdinfo.is_dir():
        ids = []
        for folder in (scratch, destination):
            fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
            try:
                ids.append(next(line for line in (fdinfo / str(fd)).read_text().splitlines() if line.startswith('mnt_id:')))
            finally:
                os.close(fd)
        return ids[0] == ids[1]
    return True


@contextlib.contextmanager
def workspace(destination, prefix, scratch):
    if scratch is None or destination is None or same_filesystem(destination, scratch):
        with tempfile.TemporaryDirectory(prefix=prefix, dir=scratch or destination) as tmp:
            yield Path(tmp)
        return
    # A separate group or files mount needs local links/renames. Journal its
    # exact private directory before writing any attachment or group data there.
    records = scratch / 'external'
    records.mkdir(exist_ok=True, mode=0o700)
    record = records / uuid4().hex
    path = Path(tempfile.mkdtemp(prefix=prefix, dir=destination))
    info, parent = path.stat(), destination.stat()
    marker = path / ('.owner-' + record.name)
    with marker.open('xb') as handle:
        handle.write(record.name.encode())
        handle.flush()
        os.fsync(handle.fileno())
    pending = record.with_suffix('.tmp')
    with pending.open('x') as handle:
        json.dump([str(path), info.st_dev, info.st_ino, parent.st_dev, parent.st_ino], handle)
        handle.flush()
        os.fsync(handle.fileno())
    pending.replace(record)
    for folder in (path, path.parent, records, scratch):
        directory_sync(folder)
    try:
        yield path
    finally:
        try:
            retire(record, expected=path)
        except (OSError, ValueError) as exc:
            print(f'Cleanup pending at {path}: {exc}', file=sys.stderr)


if __name__ == '__main__':
    import sqlite3

    root, scratch = map(Path, sys.argv[1:])
    for folder, recover in [('publications', lambda r: recover_publications(r, root, scratch)),
                            ('external', lambda r: retire(r, root))]:
        records = scratch / folder
        if not records.exists():
            continue
        failed = False
        for record in records.iterdir():
            if re.fullmatch(r'[0-9a-f]{32}', record.name):
                try:
                    recover(record)
                except (OSError, ValueError, sqlite3.Error) as exc:
                    print(f'Import scratch receipt {record}: {exc}', file=sys.stderr)
                    failed = True
        if failed:
            sys.exit(1)  # Keep staging witnesses for the next cleanup attempt.
