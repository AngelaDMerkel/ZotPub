"""Keep each authenticated Desktop group in its own NAS database and storage directory."""
import contextlib
from collections import Counter
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import import_duplicates
import import_scratch

import pdf_naming


class GroupUnavailable(ValueError):
    pass


def request_access(group=None, account=None):
    print('verify-groups' if group is None else f'verify-group {group} {account}', flush=True)
    line = sys.stdin.readline()
    return json.loads(line) if line else {}


def source_libraries(src):
    personal = src.execute("SELECT libraryID FROM libraries WHERE type='user'").fetchall()
    if len(personal) != 1:
        raise ValueError('No unique personal library was found.')
    groups = {}
    if {'libraryID', 'groupID', 'name'} <= {r[1] for r in src.execute('PRAGMA table_info(groups)')}:
        for local, remote, name in src.execute('SELECT libraryID,groupID,name FROM groups'):
            groups.setdefault(local, []).append((remote, name))
    identities = Counter(n for entries in groups.values() for n, _ in entries)
    result = []
    for local, in src.execute("SELECT libraryID FROM libraries WHERE type='group' ORDER BY libraryID"):
        rows = groups.get(local, [])
        remote, name = rows[0] if len(rows) == 1 else (None, None)
        valid = type(remote) is int and 0 < remote <= 2**53-1 and identities[remote] == 1
        result.append((local, remote if valid else None, str(name or f'Group library {local}')))
    return personal[0][0], result


def full_access(access, group, account=None):
    current = access and access.get('account')
    if type(current) is not int or not 0 < current <= 2**53-1:
        raise GroupUnavailable('ZotPub couldn’t verify this group on zotero.org.')
    if account is not None and current != account:
        raise GroupUnavailable('The connected account changed after this group was reviewed.')
    matches = [g for g in access.get('groups', []) if type(g.get('id')) is int and g['id'] == group]
    if len(matches) != 1:
        raise GroupUnavailable('This group ID is not visible to the connected Zotero account and API key.')
    member = matches[0]
    for permission, detail in [('read', 'read records'), ('write', 'edit records'),
                               ('filesRead', 'read files'), ('filesWrite', 'edit files')]:
        if member.get(permission) is not True:
            raise GroupUnavailable(member.get('importRestriction') or
                                   f'The connected account and API key cannot {detail} in this group.')
    return current, member.get('name')


def initialize_group(path, group, name, account):
    init = Path(__file__).resolve().parents[1] / 'server' / 'init-import-group.ts'
    subprocess.run(['node', str(init), str(path), str(group), name, str(account)], check=True, stdout=subprocess.DEVNULL)


def checked_group(data, group, account):
    target = data / 'groups' / str(group)
    for path in (target.parent, target, target / 'library.sqlite', target / 'files'):
        if path.is_symlink():
            raise GroupUnavailable('The NAS group storage path could not be verified.')
    with contextlib.closing(sqlite3.connect((data / 'library.sqlite').as_uri() + '?mode=ro', uri=True)) as db:
        row = (db.execute('SELECT account FROM zotpub_groups WHERE id=?', (group,)).fetchone()
               if pdf_naming.has_table(db, 'zotpub_groups') else None)
        if row and row[0] is not None and row[0] != account:
            raise GroupUnavailable('This NAS group belongs to another configured account.')
    if target.exists():
        if not (target / 'files').is_dir():
            raise GroupUnavailable('The files directory for this NAS group is unavailable.')
        if not (target / 'library.sqlite').is_file():
            raise GroupUnavailable('The existing group directory has no verified library identity.')
        try:
            with contextlib.closing(sqlite3.connect((target / 'library.sqlite').as_uri() + '?mode=ro', uri=True)) as db:
                if not pdf_naming.has_table(db, 'zotpub_library_scope') or db.execute(
                        'SELECT groupID FROM zotpub_library_scope').fetchall() != [(group,)]:
                    raise GroupUnavailable('The existing group database identity does not match the Desktop group.')
                owners = (db.execute('SELECT account FROM zotpub_group_account').fetchall()
                          if pdf_naming.has_table(db, 'zotpub_group_account') else [])
                if owners != [(account,)] and (owners or not row or row[0] != account):
                    raise GroupUnavailable('The existing group database has no matching account identity.')
        except sqlite3.DatabaseError as exc:
            raise GroupUnavailable('The existing group database identity could not be verified.') from exc
    return target


def publish_group(data, target, stage, group, name, account):
    with contextlib.closing(sqlite3.connect(data / 'library.sqlite', timeout=30)) as db, pdf_naming.locked(db):
        db.execute("""CREATE TABLE IF NOT EXISTS zotpub_groups(id INTEGER PRIMARY KEY,name TEXT NOT NULL,
            metadata TEXT NOT NULL DEFAULT '{}',account INTEGER,writable INTEGER NOT NULL DEFAULT 0,
            file_writable INTEGER NOT NULL DEFAULT 0)""")
        checked_group(data, group, account)
        if stage != target:
            if target.exists():
                raise GroupUnavailable('The group was opened by another operation. Rescan this group.')
            os.rename(stage, target)
            fd = os.open(target.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        db.execute("""INSERT INTO zotpub_groups(id,name,metadata,account,writable,file_writable) VALUES(?,?,?,?,1,1)
            ON CONFLICT(id) DO UPDATE SET name=excluded.name,account=excluded.account,writable=1,file_writable=1""",
            (group,name,json.dumps({'id':group,'name':name}),account))


def group_policy(stage, prior):
    # Keep each reviewed pair of switches stable through transfer and retries.
    if prior and all(type(prior.get(k)) is bool for k in ('deduplicateImports', 'renameSourceFiles')):
        return dict(deduplicateImports=prior['deduplicateImports'], renameSourceFiles=prior['renameSourceFiles'])
    with contextlib.closing(sqlite3.connect((stage / 'library.sqlite').as_uri() + '?mode=ro', uri=True)) as db:
        db.execute('BEGIN')
        _, deduplicate = import_duplicates.policy(db)
        if pdf_naming.has_table(db, 'pdf_naming_settings'):
            rename = db.execute('SELECT enabled FROM pdf_naming_settings WHERE id=1').fetchone()[0]
        else:
            # Match the naming worker's default for a new or pre-naming catalog.
            rename = not db.execute("SELECT 1 FROM attachments WHERE lower(mime)='application/pdf' LIMIT 1").fetchone()
        return dict(deduplicateImports=deduplicate, renameSourceFiles=bool(rename))


def scoped_manifest(manifest, group, policy=None):
    result = dict(manifest)
    if group:
        result.pop('libraryMount', None)
        # Derive the mode from this catalog's switch in import_duplicates.policy.
        result.pop('duplicateMode', None)
        result.update(policy)
    prefix = f'g{group}.' if group else ''
    for field in ('resolutions', 'duplicateReview'):
        if field in result and isinstance(result[field], dict):
            result[field] = {k[len(prefix):]: v for k, v in result[field].items()
                             if (k.startswith(prefix) if group else not re.match(r'^g[1-9][0-9]*\.', k))}
    return result


def combine(total, result, group, name):
    for field in ('counts','verified','preserved','skipped','duplicateResults'):
        for key, count in result.get(field, {}).items():
            total[field][key] += count
    paths = {r['path'] for r in total['needed']}
    total['needed'].extend(r for r in result['needed'] if r['path'] not in paths)
    for field in ('missing','duplicates','records'):
        for row in result.get(field, []):
            row.update(groupID=group, libraryName=name)
            total[field].append(row)
    total['previouslyImported'] = total['previouslyImported'] and result['previouslyImported']


def run(command, source, data, manifest, single, group_access, reviewed, scratch=None, authorize_group=None):
    from directory_import import manifest_input, open_source
    source, data = source.resolve(strict=True), data.resolve(strict=True)
    expected = import_scratch.service_mount(manifest)
    import_scratch.check_mount(data, expected)
    with contextlib.closing(open_source(source, manifest_input(manifest))) as src:
        personal, groups = source_libraries(src)
        # A Desktop storage directory has only an attachment key in its name. When
        # different libraries claim the key, require a separately scoped resolution.
        contested = {key for key, in src.execute("""SELECT i.key FROM items i JOIN itemAttachments a USING(itemID)
            WHERE a.linkMode IN (0,1,4) GROUP BY i.key HAVING count(DISTINCT i.libraryID)>1""")} if groups else set()
    result = single(command, source, data, scoped_manifest(manifest, None), personal, contested=contested, scratch=scratch)
    def section(report, name, group=None):
        return dict(name=name, groupID=group, counts=dict(report['counts']),
                    missing=len(report['missing']), duplicates=len(report.get('duplicates', [])))
    result['libraries'] = [section(result, 'My Library')]
    if not groups:
        return result
    get_access = group_access or (lambda: {})
    # Scan discovers all memberships once. A reviewed transfer subsequently
    # checks only its own group, both before staging and immediately at publication.
    targeted = command == 'import' and reviewed is not None and authorize_group is not None
    access = None if targeted else get_access()
    result['groupReview'] = []
    for local, group, original_name in groups:
        name = original_name
        try:
            if group is None:
                raise GroupUnavailable('The Desktop database has no unique Zotero group ID for this library.')
            prior = next((x for x in reviewed or [] if type(x.get('id')) is int and x['id'] == group), None)
            if reviewed is not None and (not prior or type(prior.get('account')) is not int or
                                         not 0 < prior['account'] <= 2**53-1):
                raise GroupUnavailable('This group and account were outside the reviewed import scope.')
            expected_account = prior['account'] if prior else None
            grant = authorize_group(group, expected_account) if targeted else access
            account, verified_name = full_access(grant, group, expected_account)
            name = verified_name or original_name
            target = checked_group(data, group, account)
            def verify():
                import_scratch.check_mount(data, expected)
                current = authorize_group(group, account) if targeted else get_access()
                full_access(current, group, account)
            with contextlib.ExitStack() as stack:
                stage = target
                if not target.exists():
                    base = None
                    if command == 'import':
                        target.parent.mkdir(exist_ok=True, mode=0o700)
                        base = target.parent
                    tmp = stack.enter_context(import_scratch.workspace(base, '.group-import-', scratch))
                    stage = Path(tmp) / str(group)
                    initialize_group(stage, group, name, account)
                policy = group_policy(stage, prior)
                with import_duplicates.group_scope(group):
                    group_result = single(command, source, stage, scoped_manifest(manifest, group, policy), local, group=group,
                                          contested=contested, before_commit=verify if stage == target else None,
                                          scratch=tmp if stage != target else scratch, private_group=stage != target)
                if command == 'import':
                    if stage != target:
                        verify()
                    import_scratch.check_mount(data, expected)
                    publish_group(data, target, stage, group, name, account)
                result['groupReview'].append(dict(id=group, account=account, counts=group_result['counts'], **policy))
                result['libraries'].append(section(group_result, name, group))
                combine(result, group_result, group, name)
        except GroupUnavailable as exc:
            excluded = dict(kind='library',name=name,status='excluded',reason=str(exc),groupID=group)
            result['libraries'].append(excluded)
            result['excludedLibraries'].append(excluded)
            if command == 'import':
                result['records'].append(excluded)
    return result
