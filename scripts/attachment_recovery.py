"""Restore verified bytes only to missing, still-registered paths in the same library."""
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import uuid
import zipfile

import desktop_data as storage
import pdf_bundle as bundle
import pdf_naming


def identity(info):
    return f'{info.st_dev}:{info.st_ino}'


class Mount:
    def __init__(self, stack, root, expected):
        self.root, self.expected = root, expected
        self.root_fd = os.open(root, bundle.DIRECTORY)
        stack.callback(os.close, self.root_fd)
        self.files = os.open('files', bundle.DIRECTORY, dir_fd=self.root_fd)
        stack.callback(os.close, self.files)
        self.check()

    def check(self):
        root = os.stat(self.root, follow_symlinks=False)
        files = os.stat('files', dir_fd=self.root_fd, follow_symlinks=False)
        catalog = os.stat('library.sqlite', dir_fd=self.root_fd, follow_symlinks=False)
        if ([identity(i) for i in (root, files, catalog)] != self.expected
                or not os.path.samestat(root, os.fstat(self.root_fd))
                or not os.path.samestat(files, os.fstat(self.files)) or not stat.S_ISREG(catalog.st_mode)):
            raise ValueError('The library mount changed. Waiting for the original library directory.')

    @contextlib.contextmanager
    def parent(self, path, directories, *, observed=None, create=False):
        parts = storage.safe_name(path).split('/')
        if parts[0] != 'files' or len(parts) < 2 or parts[1].startswith(bundle.STAGE_PREFIX):
            raise ValueError('Invalid registered file path.')
        fd = os.dup(self.files)
        prefix = 'files'
        try:
            for component in parts[1:-1]:
                prefix += '/' + component
                try:
                    child = os.open(component, bundle.DIRECTORY, dir_fd=fd)
                except FileNotFoundError:
                    if observed is not None and observed.get(prefix) is not None:
                        raise ValueError(f'The managed directory changed during recovery: {prefix}')
                    directories[prefix] = None
                    if not create:
                        yield None, parts[-1]
                        return
                    self.check()
                    os.mkdir(component, 0o700, dir_fd=fd)
                    os.fsync(fd)
                    child = os.open(component, bundle.DIRECTORY, dir_fd=fd)
                    observed[prefix] = identity(os.fstat(child))
                os.close(fd)
                fd = child
                current = identity(os.fstat(fd))
                if observed is not None and observed.get(prefix) != current:
                    raise ValueError(f'The managed directory changed during recovery: {prefix}')
                directories[prefix] = current
            yield fd, parts[-1]
        finally:
            os.close(fd)


def registered(db, key):
    row = db.execute('''SELECT a.item_id,a.path,a.name,a.mime,o.owner,o.deleted
        FROM attachments a JOIN web_attachment_owners o USING(id) WHERE a.id=?''', (key,)).fetchone()
    if not row:
        return None
    owner, relative, _, _, parent, deleted = row
    if deleted or db.execute("SELECT 1 FROM items WHERE id IN (?,?) AND data->>'$.deleted'", (owner, parent)).fetchone():
        raise ValueError('Attachment or its parent is in the trash.')
    if pdf_naming.has_table(db, 'web_uploads') and db.execute(
            "SELECT 1 FROM web_uploads WHERE item=? AND phase!='committed' AND expires>=unixepoch()", (key,)).fetchone():
        raise ValueError('An attachment replacement is in progress.')
    versions = db.execute("SELECT key,version FROM web_versions WHERE kind='items' AND key IN (?,?,?) ORDER BY key",
                          (key, owner, parent)).fetchall()
    paths = [(None, relative)]
    primary, saved, owned, kind = None, None, None, 'plain'
    package = bundle.manifest(db, key)
    legacy = db.execute('SELECT primary_path,path,sha256 FROM zotero_pdf_bundles WHERE id=?', (key,)).fetchone()
    if package:
        kind, primary = 'working', package['primary_path']
        members = bundle.working_paths(db, key, package)
        owned = bundle.companion_directory(db, None, key, package['members'], persist=False)
        for name, path in members.items():
            if name != primary:
                if not owned or not path.startswith(owned + '/'):
                    raise ValueError('Companion publication is in progress.')
                paths.append((name, path))
    elif legacy:
        kind, primary, saved = 'legacy', legacy[0], legacy[2]
        paths.append(('', legacy[1]))
    # A path can be unique in its own table yet also be claimed by a different table.
    aliases = db.execute('''WITH mine(path) AS (SELECT path FROM attachments WHERE id=?
        UNION ALL SELECT path FROM zotero_pdf_members WHERE id=? UNION ALL SELECT path FROM zotero_pdf_bundles WHERE id=?),
        claims(path) AS (SELECT a.path FROM attachments a JOIN mine USING(path)
          UNION ALL SELECT m.path FROM zotero_pdf_members m JOIN mine USING(path)
          UNION ALL SELECT b.path FROM zotero_pdf_bundles b JOIN mine USING(path))
        SELECT path FROM claims GROUP BY path HAVING count(*)>1 LIMIT 1''', (key, key, key)).fetchone()
    if aliases:
        raise ValueError('A registered file path has multiple owners.')
    revision = hashlib.sha256(json.dumps([key, row, versions, package, legacy, owned],
                                         sort_keys=True).encode()).hexdigest()
    return dict(key=key, kind=kind, primaryMember=primary, revision=revision, paths=paths, archiveSHA=saved)


def missing_state(db, mount, key):
    data = registered(db, key)
    if data is None:
        return None
    directories, missing = {}, []
    for member, path in data.pop('paths'):
        with mount.parent(path, directories) as (parent, name):
            info = pdf_naming.entry(parent, name) if parent is not None else None
            if info is None:
                missing.append(dict(member=member, path=path))
            elif not stat.S_ISREG(info.st_mode):
                raise ValueError(f'The registered file is not a regular file: {path}')
    mount.check()
    return dict(data, missing=missing, directories=directories) if missing else None


def stage_missing(fd, plan, source):
    slots = []
    with contextlib.ExitStack() as stack:
        handle = stack.enter_context(os.fdopen(os.open(source['path'], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb'))
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > bundle.MAX_BYTES:
            raise ValueError('Invalid attachment recovery source.')
        hashes = bundle.digest_pair(handle)
        if hashes['md5'] != source['md5'] or ('sha256' in source and hashes['sha256'] != source['sha256']):
            raise ValueError('Attachment recovery source checksum mismatch.')
        primary = source.get('archivePrimary')
        if primary is not None:
            archive = stack.enter_context(zipfile.ZipFile(handle))
            entries = bundle.members(archive, primary, preserve_names=True, transfer_only=plan['kind'] == 'legacy')
            primary = bundle.primary_name(entries, primary)
            names = {bundle.nfc(name): entry for name, entry in entries.items()}
        allowed = set(source['paths']) if 'paths' in source else None
        for i, target in enumerate(plan['missing']):
            if allowed is not None and target['path'] not in allowed:
                continue
            member = target['member']
            if member == '':
                if hashes['sha256'] != plan['archiveSHA']:
                    raise ValueError('The original companion archive checksum does not match.')
            if primary is not None and member != '':
                entry = names.get(bundle.nfc(primary if member is None else member))
                if not entry:
                    raise ValueError(f'The verified archive does not contain the missing member: {member}')
                reader = archive.open(entry)
            else:
                if member not in (None, ''):
                    raise ValueError('A verified archive is required to restore a companion.')
                handle.seek(0)
                reader = contextlib.nullcontext(handle)
            slot = str(i)
            with reader as src, bundle.open_new(fd, slot) as writer:
                storage.bounded_copy(src, writer, bundle.MAX_BYTES)
                writer.flush()
                os.fsync(writer.fileno())
                staged = bundle.stamp(os.fstat(writer.fileno()))
            slots.append((slot, target['path'], staged))
        if bundle.stamp(os.fstat(handle.fileno())) != bundle.stamp(info):
            raise ValueError('Attachment recovery source changed.')
    return slots


def recheck_state(db, mount, plan):
    state = missing_state(db, mount, plan['key'])
    if state is None:
        current = registered(db, plan['key'])
        if not current or current['revision'] != plan['revision']:
            raise ValueError('Attachment registration changed during recovery.')
        return None
    before = {target['path']: target['member'] for target in plan['missing']}
    if (state['revision'] != plan['revision']
            or any(t['path'] not in before or before[t['path']] != t['member'] for t in state['missing'])
            or any(plan['directories'].get(k) != v for k, v in state['directories'].items())):
        raise ValueError('Attachment registration or a managed directory changed during recovery.')
    return state


def restore(db, mount, plan, source, guard):
    mount.check()
    bundle.recover_stages(db, mount.root, repairs_only=True, verify_mount=mount.check)
    token = 'repair-' + uuid.uuid4().hex
    stage = bundle.STAGE_PREFIX + token
    with contextlib.ExitStack() as active:
        # Startup cleanup observes the same lock order. The stage lock is released
        # by the kernel on exit, even after a killed process or a lost connection.
        with pdf_naming.locked(db):
            state = recheck_state(db, mount, plan)
            if state is None:
                return
            os.mkdir(stage, 0o700, dir_fd=mount.files)
            os.fsync(mount.files)
            stage_fd = os.open(stage, bundle.DIRECTORY, dir_fd=mount.files)
            active.callback(os.close, stage_fd)
            fcntl.flock(stage_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            bundle.mark_stage(stage_fd, token)
        try:
            slots = stage_missing(stage_fd, state, source)
            guard('recheck')
            with pdf_naming.locked(db):
                state = recheck_state(db, mount, plan)
                if state is None:
                    return
                guard('verify')
                # Only link complete bytes. A racing editor retains its file.
                for slot, path, staged in slots:
                    mount.check()
                    if bundle.stamp(os.stat(slot, dir_fd=stage_fd, follow_symlinks=False)) != staged:
                        raise ValueError('The staged recovery bytes changed.')
                    directories = state['directories']
                    with mount.parent(path, {}, observed=directories, create=True) as (parent, name):
                        with mount.parent(path, {}, observed=directories) as (live, _):
                            if live is None or not os.path.samestat(os.fstat(parent), os.fstat(live)):
                                raise ValueError('The attachment directory was replaced during recovery.')
                        try:
                            os.link(slot, name, src_dir_fd=stage_fd, dst_dir_fd=parent, follow_symlinks=False)
                            # A hardlink changes ctime. Confirm inode, size and mtime of the linked bytes.
                            published = os.stat(name, dir_fd=parent, follow_symlinks=False)
                            if bundle.stamp(published)[:-1] != staged[:-1] or not stat.S_ISREG(published.st_mode):
                                raise ValueError('The recovery file changed during publication.')
                        except FileExistsError:
                            if not stat.S_ISREG(os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode):
                                raise ValueError('The missing file was replaced by a nonregular entry.')
                        os.fsync(parent)
                mount.check()
        finally:
            with pdf_naming.locked(db):
                mount.check()
                if not os.path.samestat(os.fstat(stage_fd), os.stat(stage, dir_fd=mount.files, follow_symlinks=False)):
                    raise ValueError('The recovery staging directory was replaced.')
                bundle.finish_stage(db, mount.root, token)



def main():
    request = json.loads(sys.stdin.readline())
    root = Path(request['root']).absolute()
    with contextlib.ExitStack() as stack:
        mount = Mount(stack, root, request['mount'])
        inspecting = 'plan' not in request
        db = stack.enter_context(bundle.database(root, readonly=inspecting))
        if inspecting:
            db.execute('BEGIN')
            result = missing_state(db, mount, request['key'])
        else:
            def guard(action):
                print(json.dumps({'guard': action}), flush=True)
                if sys.stdin.readline().strip() != 'publish':
                    raise ValueError('Recovery was interrupted before publication.')
            restore(db, mount, request['plan'], request['source'], guard)
            result = None
        print(json.dumps({'result': result}))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, zipfile.BadZipFile) as error:
        sys.exit(str(error))
