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
        fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    try:
        yield path
    finally:
        try:
            retire(record, expected=path)
        except (OSError, ValueError) as exc:
            print(f'Cleanup pending at {path}: {exc}', file=sys.stderr)


if __name__ == '__main__':
    root, records = map(Path, sys.argv[1:])
    failed = False
    for record in records.iterdir():
        if re.fullmatch(r'[0-9a-f]{32}', record.name):
            try:
                retire(record, root)
            except (OSError, ValueError) as exc:
                print(f'Import scratch receipt {record}: {exc}', file=sys.stderr)
                failed = True
    sys.exit(int(failed))
