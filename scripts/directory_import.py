#!/usr/bin/env python3
"""Scan or import an explicitly staged Zotero folder. The web service owns staging and authentication."""

import argparse
from collections import defaultdict
from datetime import datetime
import contextlib
from functools import partial
import hashlib
import json
import mimetypes
import os
from pathlib import Path, PurePosixPath
import re
import sqlite3
import sys
import tempfile
import unicodedata
import zipfile

import desktop_data as shared
import import_duplicates as duplicates
import pdf_naming
import pdf_bundle
import import_scratch

WRITER_SCHEMA = (Path(__file__).resolve().parents[1] / 'server' / 'library-writer.sql').read_text()
EFFECTIVE_SYNC_KEYS = (Path(__file__).resolve().parents[1] / 'server' / 'effective-sync-keys.sql').read_text()
MAX_BYTES = pdf_bundle.MAX_BYTES
MODE = {0: 'imported_file', 1: 'imported_url', 2: 'imported_file', 3: 'linked_url', 4: 'embedded_image'}
ANNOTATION_TYPES = {1: 'highlight', 2: 'note', 3: 'image', 4: 'ink', 5: 'underline', 6: 'text'}


class Problem(ValueError):
    def __init__(self, code, text):
        super().__init__(text)
        self.code = code


def output_json(path, report):
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False, encoding='utf-8') as handle:
        temp = Path(handle.name)
        try:
            json.dump(report, handle, ensure_ascii=False, separators=(',', ':'))
            handle.flush()
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def digest_file(path, algorithm='sha256'):
    with path.open('rb') as handle:
        return shared.digest_stream(handle, algorithm)


def manifest_input(manifest):
    entries = manifest.get('files')
    if not isinstance(entries, list):
        raise Problem('invalid', 'Choose a Zotero data folder.')
    files = {}
    for entry in entries:
        path = shared.safe_name(unicodedata.normalize('NFC', entry['path']))
        size = entry['size']
        if type(size) is not int or size < 0 or path in files:
            raise Problem('invalid', 'Invalid or duplicate file in the selected folder.')
        files[path] = size
    if 'zotero.sqlite' not in files:
        raise Problem('invalid', 'Choose the folder containing zotero.sqlite.')
    if any(files.get('zotero.sqlite' + ext, 0) for ext in ('-journal', '-wal')):
        raise Problem('source_open', 'Quit Zotero and select a fresh copy of its data folder.')
    return files


def open_source(root, files):
    path = shared.confined(root, 'zotero.sqlite')
    if not path.is_file() or path.stat().st_size != files['zotero.sqlite']:
        raise Problem('invalid', 'The staged Zotero database is incomplete.')
    if any(
        p.is_file() and p.stat().st_size for p in (Path(str(path) + '-wal'), Path(str(path) + '-journal'))
    ):
        raise Problem('source_open', 'Quit Zotero and select a fresh copy of its data folder.')
    src = sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True)
    src.row_factory = sqlite3.Row
    src.execute('PRAGMA trusted_schema=OFF')
    src.execute('PRAGMA query_only=ON')
    return src


def item_graph(src, library):
    tables = {r[0] for r in src.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    annotation_select = 'an.parentItemID' if 'itemAnnotations' in tables else 'NULL'
    annotation_join = 'LEFT JOIN itemAnnotations an USING(itemID)' if 'itemAnnotations' in tables else ''
    db_hash = (
        'a.storageHash'
        if 'storageHash' in [r[1] for r in src.execute('PRAGMA table_info(itemAttachments)')]
        else 'NULL'
    )
    # A library may contain items below a trashed note, attachment, or top-level item.
    rows = src.execute(
        f"""SELECT i.*, COALESCE(tc.typeName,t.typeName) AS itemType,
        COALESCE(a.parentItemID,n.parentItemID,{annotation_select}) AS parentID, a.path,a.linkMode,a.contentType,
        {db_hash} AS storageHash, d.itemID IS NOT NULL AS trashed, n.title AS noteTitle
        FROM items i LEFT JOIN itemTypesCombined tc USING(itemTypeID) LEFT JOIN itemTypes t USING(itemTypeID)
        LEFT JOIN itemAttachments a USING(itemID) LEFT JOIN itemNotes n USING(itemID) {annotation_join}
        LEFT JOIN deletedItems d USING(itemID) WHERE i.libraryID=? ORDER BY i.itemID""",
        (library,),
    )
    records = {row['itemID']: dict(row) for row in rows}
    active = {}

    def live(id_, ancestors):
        if id_ not in active:
            if id_ in ancestors or id_ not in records:
                raise Problem('invalid', 'Invalid parent relationship in the source database.')
            row = records[id_]
            parent_active = row['parentID'] is None or live(row['parentID'], ancestors | {id_})
            active[id_] = parent_active and not row['trashed']
        return active[id_]

    titles = dict(
        src.execute(
            """SELECT d.itemID,v.value FROM itemData d JOIN itemDataValues v USING(valueID)
        LEFT JOIN fieldsCombined fc USING(fieldID) LEFT JOIN fields f USING(fieldID) JOIN items i USING(itemID)
        WHERE i.libraryID=? AND COALESCE(fc.fieldName,f.fieldName)='title' """,
            (library,),
        )
    )
    result = {}
    for id_, row in records.items():
        row['inTrash'] = not live(id_, set())
        key = shared.key_of(row['key'])
        if key in result or not row['itemType']:
            raise Problem('invalid', 'Invalid or duplicate item key in the source.')
        row['parent'] = shared.key_of(records[row['parentID']]['key']) if row['parentID'] else None
        row['title'] = titles.get(id_) or row['noteTitle'] or key
        result[key] = row
    return result


def collection_graph(src, library):
    children = defaultdict(list)
    for row in src.execute(
        'SELECT collectionID,parentCollectionID,key,collectionName FROM collections WHERE libraryID=?',
        (library,),
    ):
        children[row['parentCollectionID']].append(row)
    todo = [(None, r) for r in children[None]]
    result = {}
    while todo:
        parent, row = todo.pop()
        key = shared.key_of(row['key'])
        if key in result:
            raise Problem('invalid', 'Duplicate collection identity in the source library.')
        result[key] = (row['collectionName'], parent)
        todo.extend((key, child) for child in children[row['collectionID']])
    if len(result) != sum(len(group) for group in children.values()):
        raise Problem('invalid', 'A source collection has a missing or cyclic parent.')
    return result


def link_name(path):
    path = (path or '').replace('\\', '/')
    if path.startswith('attachments:'):
        return shared.safe_name(path[len('attachments:') :])
    # Absolute desktop paths must never be opened on the NAS.
    suffix = re.sub(r'^[A-Za-z]:/', '', path).lstrip('/')
    return shared.safe_name(suffix)


def is_snapshot(name, mime):
    return mime.partition(';')[0].strip().lower() in ('text/html', 'application/xhtml+xml') or name.lower().endswith(
        ('.html', '.htm', '.xhtml')
    )


def plan(src, files, resolutions, library=None, prefix='', contested=()):
    if not isinstance(resolutions, dict):
        raise Problem('invalid', 'Invalid attachment replacement list.')
    if library is None:
        users = src.execute("SELECT libraryID FROM libraries WHERE type='user'").fetchall()
        if len(users) != 1:
            raise Problem('invalid', 'No unique personal library was found.')
        library = users[0][0]
    records = item_graph(src, library)
    collections = collection_graph(src, library)
    counts = dict(
        collections=len(collections), references=0, notes=0, documents=0, embeddedImages=0, annotations=0
    )
    contents = defaultdict(list)
    for rel in files:
        parts = rel.split('/')
        if len(parts) > 2 and parts[0] == 'storage' and not shared.snapshot_cache(parts[2:]):
            contents[parts[1]].append(rel)
    missing, needed, attachments = [], {}, {}
    used_resolutions = set()
    for key, row in records.items():
        type_ = row['itemType']
        if type_ != 'attachment':
            counts[{'note': 'notes', 'annotation': 'annotations'}.get(type_, 'references')] += 1
            continue
        mode = row['linkMode']
        if mode not in MODE:
            raise Problem('invalid', 'Unsupported attachment link mode for ' + key + '.')
        if mode == 3:  # Web links have metadata and no local bytes.
            continue
        counts['embeddedImages' if mode == 4 else 'documents'] += 1
        if mode == 2:
            relative = link_name(row['path'])
        else:
            path = row['path'] or ''
            if not path.startswith('storage:'):
                raise Problem('invalid', 'Stored attachment has no usable filename: ' + key)
            relative = shared.safe_name(path[8:])
        relative = unicodedata.normalize('NFC', relative)
        name = PurePosixPath(relative).name
        mime = row['contentType'] or mimetypes.guess_type(name)[0] or 'application/octet-stream'
        media = mime.partition(';')[0].strip().lower()
        if media == 'application/pdf' or (media == 'application/octet-stream' and name.lower().endswith('.pdf')):
            mime = 'application/pdf'
        expected = 'storage/' + key + '/' + relative
        kind = 'linked' if mode == 2 else 'webdav'
        spec = dict(name=name, relative=relative, mime=mime, key=key)
        if mode != 2 and expected in files and key not in contested:
            paths = sorted(set(contents[key]) | {expected})
            needed.update({p: files[p] for p in paths})
            spec.update(source='stored', path=expected, parts=paths)
        elif key in resolutions:
            resolution = resolutions[key]
            staged = 'resolutions/' + prefix + key + ('.file' if kind == 'linked' else '.zip')
            if (
                resolution.get('path') != staged
                or resolution.get('kind') != kind
                or type(resolution.get('size')) is not int
                or resolution['size'] < 0
            ):
                raise Problem('invalid', 'Invalid replacement for ' + key)
            needed[staged] = resolution['size']
            spec.update(source=kind, path=staged, parts=[staged])
            used_resolutions.add(key)
        else:
            owner = records.get(row['parent']) or row
            missing.append(
                dict(
                    key=key,
                    name=name,
                    item=owner['title'],
                    parent=row['parent'],
                    kind=kind,
                    relativePath=relative,
                    **({'sharedStorage': True} if mode != 2 and key in contested and expected in files else {}),
                )
            )
        attachments[key] = spec
    if set(resolutions) != used_resolutions:
        raise Problem('invalid', 'The replacement list contains an unexpected attachment.')
    if any(size > MAX_BYTES for size in needed.values()):
        raise Problem('invalid', 'An attachment exceeds the 1 GiB import limit.')
    return (
        records,
        collections,
        attachments,
        dict(counts=counts, needed=[dict(path=p, size=n) for p, n in needed.items()], missing=missing,
             excludedLibraries=[]),
    )


def collection_scope(group, owners, source, manifest):
    account = next((owner for owner in owners if owner.isdecimal()), None)
    if group is not None:
        # A NAS group export carries a local user key and Desktop reservations.
        # A signed-in Desktop uses the group's cloud key namespace.
        namespace = '/desktop' if owners and not account else ''
        return f'groups/{group}{namespace}'
    if owners:
        return 'users/' + (account or sorted(owners)[0])
    # An anonymous database can reuse its receipts only for the same snapshot.
    return 'snapshot/' + (manifest.get('sourceSHA256') or digest_file(source / 'zotero.sqlite'))


def previously_imported(dst, records, collections, attachments, scope):
    if not dst.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='zotero_imported'"
    ).fetchone():
        return False
    known = set(dst.execute('SELECT kind,id FROM zotero_imported'))
    has_scoped_receipts = pdf_naming.has_table(dst, 'zotero_directory_collections')
    tracked_collections = ({r[0] for r in dst.execute('SELECT source FROM zotero_directory_collections WHERE scope=?', (scope,))}
                           if has_scoped_receipts else set())
    # A legacy receipt has no owner. Recognize it until it is claimed by a
    # specific source, and only while the original keys and hierarchy agree.
    legacy = {key for kind, key in known if kind in ('collection', 'matched-collection') and key in collections} - tracked_collections
    if legacy and has_scoped_receipts:
        legacy.difference_update(key for key, in dst.execute('SELECT DISTINCT source FROM zotero_directory_collections'))
    if legacy:
        local = {key: (name, parent) for key, name, parent in dst.execute('SELECT id,name,parent_id FROM collections')}
        reserved, allocated = key_reservations(dst, scope, 'collections')
        for key, shape in collections.items():
            if (key in legacy and local.get(key) == shape and reserved.get(key, key) == key and
                    (key not in allocated or key in reserved) and (not shape[1] or shape[1] in tracked_collections)):
                tracked_collections.add(key)
    return (
        bool(records or collections)
        and all(('item', k) in known for k in records)
        and all(k in tracked_collections for k in collections)
        and all(('attachment', k) in known for k in attachments)
    )


def annotation_fields(src, id_):
    row = src.execute('SELECT * FROM itemAnnotations WHERE itemID=?', (id_,)).fetchone()
    if not row:
        raise Problem('invalid', 'Missing annotation metadata.')
    fields = {
        'annotation' + k[0].upper() + k[1:]: row[k]
        for k in ('text', 'comment', 'color', 'pageLabel', 'sortIndex', 'position', 'authorName')
        if row[k] is not None
    }
    fields['annotationType'] = ANNOTATION_TYPES.get(row['type'])
    if not fields['annotationType']:
        raise Problem('invalid', 'Unsupported annotation type.')
    if 'isExternal' in row.keys():
        fields['annotationIsExternal'] = bool(row['isExternal'])
    return fields


def item_metadata(src, row, file):
    data = shared.metadata(src, row)
    if row['parent']:
        data['parentItem'] = row['parent']
    if row['itemType'] == 'annotation':
        data.update(annotation_fields(src, row['itemID']))
    if row['itemType'] == 'attachment':
        data['linkMode'] = MODE[row['linkMode']]
        data['contentType'] = row['contentType'] or ''
        if file:
            data['filename'] = file['name']
            data['contentType'] = file['mime']
            if data['title'] == row['key']:
                data['title'] = file['name']
    return data


def copy_and_hash(reader, writer):
    """Hash source bytes before writing; the installed NAS file is independently read back."""
    digest = hashlib.sha256()
    shared.bounded_copy(reader, writer, MAX_BYTES, digest=digest)
    return digest.hexdigest()


def write_payload(root, spec, path):
    key, name, mime = spec['key'], spec['name'], spec['mime']
    main = shared.confined(root, spec['path'])
    with contextlib.ExitStack() as stack:
        entries = {}
        if spec['source'] == 'stored':
            entries = {p[len('storage/' + key + '/') :]: shared.confined(root, p) for p in spec['parts']}
            opener = lambda p: p.open('rb')
            total = sum(p.stat().st_size for p in entries.values())
        elif spec['source'] == 'webdav':
            archive = stack.enter_context(zipfile.ZipFile(main))
            try:
                entries = pdf_bundle.members(archive, spec['relative'], preserve_names=True)
            except pdf_bundle.MissingPrimary as exc:
                raise Problem('verification', 'WebDAV archive does not contain ' + name + ' for ' + key + '.') from exc
            if is_snapshot(name, mime):
                entries = {n: info for n, info in entries.items() if not shared.snapshot_cache(PurePosixPath(n).parts)}
            primary = next((n for n in entries if unicodedata.normalize('NFC', n) == spec['relative']), None)
            if primary is None:
                raise Problem('verification', 'WebDAV archive does not contain ' + name + ' for ' + key + '.')
            spec['relative'] = primary
            opener = archive.open
            total = sum(info.file_size for info in entries.values())

        if len(entries) > 1 or (mime == 'application/pdf' and spec['source'] == 'webdav'):
            if total > MAX_BYTES or len(entries) > 100000:
                raise Problem('invalid', 'Attachment bundle exceeds the import limit.')
            package = path.with_suffix('.zip')
            if spec['source'] == 'webdav' and not is_snapshot(name, mime):
                with main.open('rb') as reader, package.open('xb') as dest:
                    shared.bounded_copy(reader, dest, MAX_BYTES)
                checks = pdf_bundle.split(package, spec['relative'], path)
            else:
                # A snapshot may include Zotero index files. Package the actual
                # webpage assets and keep names relative to the original entry page.
                with package.open('xb') as dest:
                    expected = shared.snapshot_zip(dict(sorted(entries.items())), opener, dest, MAX_BYTES, escape_marker=True)
                checks = pdf_bundle.split(package, spec['relative'], path)
                if checks != {unicodedata.normalize('NFC', n): sha for n, sha in expected.items()}:
                    raise Problem('verification', 'Attachment bundle contents differ for ' + key + '.')
            spec.update(bundleTemp=package, bundleSHA=digest_file(package),
                        bundleSignature=pdf_bundle.archive_signature(spec['relative'], checks))
            if is_snapshot(name, mime):
                spec['snapshotMembers'] = {n: checks[unicodedata.normalize('NFC', n)] for n in entries}
            return name, mime, checks[unicodedata.normalize('NFC', spec['relative'])]
        source = opener(entries[spec['relative']]) if entries else main.open('rb')
        with source as reader, path.open('xb') as dest:
            return name, mime, copy_and_hash(reader, dest)


def prepare_files(root, attachments, records, needed, temp):
    for part in needed:
        path = shared.confined(root, part['path'])
        if not path.is_file() or path.stat().st_size != part['size']:
            raise Problem('unresolved', 'Transfer incomplete: ' + part['path'])
    for key, spec in attachments.items():
        # Staging and its recovery journal always use the original eight-character key.
        path = temp / spec['key']
        name, mime, original = write_payload(root, spec, path)
        # A Zotero sync hash, when available for a recovered individual file, authenticates the choice.
        expected = records[key]['storageHash']
        if (
            spec['source'] != 'stored'
            and (mime != 'application/zip' or isinstance(original, str))
            and expected
            and re.fullmatch('[a-fA-F0-9]{32}', expected)
        ):
            if digest_file(path, 'md5') != expected.lower():
                raise Problem('verification', 'Replacement checksum differs from Zotero for ' + key + '.')
        spec.update(name=name, mime=mime, sha256=original, temp=path)


def check_data(kind, data):
    if kind == 'note':
        return {k: data.get(k) for k in ('note', 'parentItem')}
    return {
        k: data.get(k)
        for k in (
            'parentItem',
            'annotationType',
            'annotationText',
            'annotationComment',
            'annotationColor',
            'annotationPageLabel',
            'annotationPosition',
            'annotationSortIndex',
            'annotationAuthorName',
            'annotationIsExternal',
        )
    }


def ensure_tracking(db):
    pdf_bundle.initialize(db)
    db.execute(
        'CREATE TABLE IF NOT EXISTS zotero_imported(kind TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(kind,id))'
    )
    db.execute('CREATE TABLE IF NOT EXISTS zotero_directory_seen(id TEXT PRIMARY KEY)')
    db.execute(
        'CREATE TABLE IF NOT EXISTS zotero_directory_files(id TEXT PRIMARY KEY,path TEXT NOT NULL,sha256 TEXT NOT NULL)'
    )
    db.execute("""CREATE TABLE IF NOT EXISTS zotero_directory_collections(
        scope TEXT NOT NULL,source TEXT NOT NULL,target TEXT NOT NULL,managed INTEGER NOT NULL,
        PRIMARY KEY(scope,source))""")
    # Keep the Desktop agreement independent of cloud transfers and Web Library replacements.
    db.execute("""CREATE TABLE IF NOT EXISTS zotero_directory_agreements(
        id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE, contents TEXT NOT NULL)""")
    db.execute("""CREATE TABLE IF NOT EXISTS zotero_directory_sources(
        id TEXT PRIMARY KEY, scope TEXT NOT NULL)""")


def known_export(db, owners):
    owner = next(iter(owners)) if len(owners) == 1 else ''
    return (owner.startswith('local/')
            and pdf_naming.has_table(db, 'zotero_desktop_exports')
            and db.execute('SELECT 1 FROM zotero_desktop_exports WHERE localUserKey=?',
                           (owner.removeprefix('local/'),)).fetchone() is not None)


def restore_export_keys(db, scope, records, attachments, reviewed):
    """Resolve the source graph once, retaining Desktop keys at browser and storage boundaries."""
    reserved, _ = key_reservations(db, scope, 'items')
    for desktop, row in records.items():
        if desktop in reserved:
            row['exportedKey'] = desktop
            row['key'] = reserved[desktop]
        row['parent'] = reserved.get(row['parent'], row['parent'])
    mapped = {row['key']: row for row in records.values()}
    if len(mapped) != len(records):
        raise Problem('verification', 'Two Desktop items refer to the same NAS key.')
    files = {reserved.get(key, key): spec for key, spec in attachments.items()}
    if reviewed is not None:
        reviewed = {reserved.get(key, key): match for key, match in reviewed.items()}
    return mapped, files, reviewed, reserved


def restore_export_notes(items, item_keys, owners, group):
    from desktop_export_data import DesktopLibrary
    scope = f'groups/{group}' if group else 'users/' + next(iter(owners))
    def uri(value, local=None):
        head, _, key = value.rpartition('/')
        if head in (f'http://zotero.org/{scope}/items', f'https://zotero.org/{scope}/items'):
            return head + '/' + item_keys.get(key, key)
        return value
    for key, item in items.items():
        if item.get('note'):
            item['note'] = DesktopLibrary.map_note_links(item['note'], key, item_keys, group, uri)


def source_conflicts(db, records, scope):
    """Receipt keys are local to a Desktop library, even when two profiles share a copy."""
    if scope.startswith('groups/'):
        return {}
    known = (dict(db.execute('SELECT id,scope FROM zotero_directory_sources'))
             if pdf_naming.has_table(db, 'zotero_directory_sources') else {})
    # Recognized export keys and anonymous replays can identify records.
    # Only an exact file receipt can authorize replacing their contents.
    foreign = {key for key, row in records.items() if key in known and known[key] != scope
               and not row.get('exportedKey')
               and not (scope.startswith('snapshot/') and known[key].startswith('snapshot/'))}
    if (scope.startswith('users/') and scope[6:].isdecimal() and pdf_naming.has_table(db, 'zotero_sync_state')
            and db.execute("SELECT 1 FROM zotero_sync_state WHERE id=1 AND approved=1 AND 'users/'||account<>?",
                           (scope,)).fetchone() and pdf_naming.has_table(db, 'zotero_imported')):
        # Older releases have no per-item scope. Never let a different account
        # use those receipts as proof of authority over an existing NAS file.
        foreign.update(key for key, in db.execute("SELECT id FROM zotero_imported WHERE kind IN ('item','attachment')")
                       if key not in known)
    return held_records(records, {key: 'Review required: this key belongs to another Desktop library'
                                  for key in foreign & records.keys()}) if foreign else {}


def migrate_embedded(db, data_by_key, owned):
    """Promote old CLI nested JSON to first-class items, carrying any NAS edits forward."""
    old = {}
    for owner, raw in db.execute(
        "SELECT id,data FROM items WHERE json_type(data,'$.notes')='array' OR json_type(data,'$.annotations')='array'"
    ).fetchall():
        if ('item', owner) not in owned:
            continue
        data = json.loads(raw)
        changed = False
        for field, kind in (('notes', 'note'), ('annotations', 'annotation')):
            retained = []
            for child in data.get(field, []):
                key = child.get('key') if isinstance(child, dict) else None
                if key not in data_by_key or data_by_key[key]['itemType'] != kind:
                    retained.append(child)
                    continue
                changed = True
                old[key] = {**data_by_key[key], **child, 'parentItem': child.get('parentItem') or owner}
            if changed and field in data:
                data[field] = retained
        if changed:
            db.execute(
                'INSERT INTO library_item_write VALUES(?,?,NULL,0,NULL)',
                (owner, json.dumps(data, ensure_ascii=False)),
            )
    return old


def key_reservations(dst, scope, kind):
    # Desktop exports reserve keys for custom local IDs. For a paired account,
    # explicit cloud bindings supersede export reservations in both directions.
    has_exports = pdf_naming.has_table(dst, 'zotero_desktop_keys')
    exports = dict(dst.execute('SELECT desktop,source FROM zotero_desktop_keys WHERE kind=?', (kind,))) if has_exports else {}
    online = scope.startswith('groups/') and not scope.endswith('/desktop')
    if scope.startswith('users/') and pdf_naming.has_table(dst, 'zotero_sync_state'):
        online = bool(dst.execute("SELECT 1 FROM zotero_sync_state WHERE id=1 AND approved=1 AND 'users/'||account=?",
                                  (scope,)).fetchone())
    if not online or not pdf_naming.has_table(dst, 'zotero_sync_bindings'):
        return exports, set(exports.values())
    mappings = EFFECTIVE_SYNC_KEYS if has_exports else 'SELECT kind,local,remote FROM zotero_sync_bindings'
    reserved = dict(dst.execute('SELECT remote,local FROM (' + mappings + ') WHERE kind=?', (kind,)))
    return reserved, set(exports.values()) | set(reserved.values())


def imported_collections(dst, collections, owned, report, scope):
    """Resolve source keys to local IDs before filing children or updating metadata."""
    local = {key: (name, parent) for key, name, parent in dst.execute('SELECT id,name,parent_id FROM collections')}
    deleted = ({key for key, in dst.execute("SELECT key FROM web_deleted WHERE kind='collections'")}
               if pdf_naming.has_table(dst, 'web_deleted') else set())
    reserved, allocated = key_reservations(dst, scope, 'collections')
    prior, registered, other_accounts = {}, set(), set()
    for owner, key, target, was_managed in dst.execute('SELECT scope,source,target,managed FROM zotero_directory_collections'):
        registered.add(target)
        if owner == scope:
            prior[key] = (target, was_managed)
        elif owner.startswith('users/') and owner[6:].isdigit() and scope.startswith('users/') and scope[6:].isdigit():
            other_accounts.add(target)
    available, managed, created = {}, set(), set()
    for key, (name, parent) in collections.items():
        receipt = prior.get(key)
        target = reserved.get(key, receipt[0] if receipt else key)
        local_parent = available.get(parent)
        status, reason = 'already present', ''
        legacy = ('collection', key) in owned or ('matched-collection', key) in owned
        if (key not in reserved and key in allocated) or (receipt and receipt[0] != target):
            status, reason = 'skipped', 'Collection key belongs to a different NAS destination'
        elif target not in local and (target in registered or key in reserved or legacy or target in deleted):
            status, reason = 'excluded', 'Preserved local deletion'
        elif receipt:
            available[key] = target
            if receipt[1]:
                managed.add(key)
        elif target in other_accounts:
            status, reason = 'skipped', 'Collection belongs to another Desktop account'
        elif parent and local_parent is None:
            status, reason = 'skipped', 'Source parent collection was skipped or deleted'
        elif target in local and local[target] != (name, local_parent):
            status, reason = 'skipped', 'Existing NAS collection has a different name or parent'
        else:
            if target not in local:
                dst.execute('INSERT INTO library_collection_write VALUES(?,?,?,1)', (target, name, local_parent))
                created.add(key)
                status = 'imported'
            if key in created or (target == key and target not in registered and ('collection', key) in owned):
                managed.add(key)
            dst.execute('INSERT INTO zotero_directory_collections VALUES(?,?,?,?)',
                        (scope, key, target, int(key in managed)))
            available[key] = target
        row = dict(kind='collection', key=key, parent=parent, name=name, status=status, reason=reason)
        if key in available and target != key:
            row['targetKey'] = target
        report['records'].append(row)
    return available, managed, created


def restore_trash(src, dst, records, collections, created_collections, inserted, held, aliases, matches, library, scope):
    """Sync only explicit Trash flags, leaving descendants attached to their original parent."""
    # Legacy zotero_directory_trash has no source identity. Leave it intact and
    # establish each profile's baseline only when its value agrees with the NAS.
    dst.execute("""CREATE TABLE IF NOT EXISTS zotero_directory_trash_agreements(
        scope TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,deleted INTEGER NOT NULL,
        PRIMARY KEY(scope,kind,id))""")
    dst.execute("""CREATE TABLE IF NOT EXISTS web_collection_data(
        key TEXT PRIMARY KEY REFERENCES collections(id) ON DELETE CASCADE,data TEXT NOT NULL CHECK(json_valid(data)))""")
    deleted_collections = set()
    if pdf_naming.has_table(src, 'deletedCollections'):
        deleted_collections = {key for key, in src.execute("""SELECT c.key FROM collections c
            JOIN deletedCollections USING(collectionID) WHERE c.libraryID=?""", (library,))}
    preserved = set()
    def apply(kind, key, incoming, local, fresh, write):
        if incoming != local:
            previous = dst.execute("""SELECT deleted FROM zotero_directory_trash_agreements
                WHERE scope=? AND kind=? AND id=?""", (scope,kind,key)).fetchone()
            if not fresh and previous != (int(local),):
                preserved.add((kind, key))
                return
            write()
        dst.execute("""INSERT INTO zotero_directory_trash_agreements VALUES(?,?,?,?) ON CONFLICT(scope,kind,id)
            DO UPDATE SET deleted=excluded.deleted WHERE deleted!=excluded.deleted""", (scope,kind,key,int(incoming)))

    for key, row in records.items():
        if key in held or key in aliases or key in matches and matches[key].get('target') != key:
            continue
        stored = dst.execute('SELECT data FROM items WHERE id=?', (key,)).fetchone()
        if not stored:
            continue
        current = json.loads(stored[0])
        incoming = bool(row['trashed'])
        def write_item():
            if incoming:
                current['deleted'] = 1
            else:
                current.pop('deleted', None)
            dst.execute('INSERT INTO library_item_write VALUES(?,?,NULL,0,NULL)', (key,json.dumps(current)))
        apply('item',key,incoming,bool(current.get('deleted')),key in inserted,write_item)
    for source_key, key in collections.items():
        if not dst.execute('SELECT 1 FROM collections WHERE id=?', (key,)).fetchone():
            continue
        stored = dst.execute('SELECT data FROM web_collection_data WHERE key=?', (key,)).fetchone()
        current = json.loads(stored[0]) if stored else {}
        incoming = source_key in deleted_collections
        def write_collection():
            if incoming:
                current['deleted'] = 1
            else:
                current.pop('deleted', None)
            dst.execute("""INSERT INTO web_collection_data VALUES(?,?) ON CONFLICT(key)
                DO UPDATE SET data=excluded.data""", (key,json.dumps(current)))
        apply('collection',key,incoming,bool(current.get('deleted')),source_key in created_collections,write_collection)
    return preserved


def import_native_fields(src, dst, library, records, managed_collections, collection_targets, skipped_collections, owners, redirects, matches, held, aliases, enrich, history, item_keys):
    """Preserve Desktop-only table values in the corresponding Web API fields."""
    incoming = defaultdict(list)
    scope = duplicates.uri_scope()
    for kind, table, relation, column in (
        ('items', 'items', 'itemRelations', 'itemID'),
        ('collections', 'collections', 'collectionRelations', 'collectionID'),
    ):
        if not pdf_naming.has_table(src, relation):
            continue
        for key, predicate, uri in src.execute(f"""SELECT o.key,p.predicate,r.object
            FROM {relation} r JOIN {table} o USING({column})
            JOIN relationPredicates p USING(predicateID) WHERE o.libraryID=?""", (library,)):
            if kind == 'items':
                key = item_keys.get(key, key)
            target = re.fullmatch(r'https?://zotero\.org/(groups/\d+|users/(?:local/[\w-]+|\d+))/(items|collections)/([\w-]+)', uri)
            if target:
                owner, resource, remote_key = target.groups()
                own = owner == scope if scope.startswith('groups/') else owner.startswith('users/') and owner[6:] in owners
                if own:
                    if resource == 'items':
                        remote_key = item_keys.get(remote_key, remote_key)
                    if resource == 'collections' and remote_key in skipped_collections:
                        continue
                    if kind == 'items' and predicate == 'dc:replaces':
                        if remote_key not in history.get(key, ()):
                            continue
                        mapped = remote_key
                    else:
                        targets = redirects if resource == 'items' else collection_targets
                        mapped = targets.get(remote_key, remote_key)
                    uri = f'http://zotero.org/{scope}/{resource}/{mapped}'
                elif scope == 'users/1' and owner == 'users/1':
                    uri = uri.replace('://zotero.org/', '://www.zotero.org/')
            incoming[kind, key].append(('relations', [predicate, uri]))
    if scope == 'users/1' and pdf_naming.has_table(src, 'publicationsItems'):
        for key, in src.execute("""SELECT key FROM publicationsItems JOIN items USING(itemID) WHERE libraryID=?""", (library,)):
            incoming['items', item_keys.get(key, key)].append(('inPublications', 1))
    if pdf_naming.has_table(src, 'charsets') and 'charsetID' in {r[1] for r in src.execute('PRAGMA table_info(itemAttachments)')}:
        for key, charset in src.execute("""SELECT key,charset FROM itemAttachments JOIN items USING(itemID)
                JOIN charsets USING(charsetID) WHERE libraryID=?""", (library,)):
            incoming['items', item_keys.get(key, key)].append(('charset', charset))
    for (kind, key), fields in incoming.items():
        if kind == 'items':
            if key in held or key not in records:
                continue
            dest = aliases.get(key) or matches.get(key, {}).get('target', key)
            if not dest or dest != key and not enrich:
                continue
            row = dst.execute('SELECT data FROM items WHERE id=?', (dest,)).fetchone()
        else:
            if key not in managed_collections:
                continue
            dest = key
            row = dst.execute("SELECT coalesce((SELECT data FROM web_collection_data WHERE key=?),'{}')", (key,)).fetchone()
        if not row:
            continue
        data = json.loads(row[0])
        if kind == 'items' and data.get('itemType') != records[key]['itemType']:
            continue
        receipt = 'desktop-native-' + kind
        previous = duplicates.previous(dst, key, receipt)
        seen = set()
        changed = False
        for field, value in fields:
            entry = json.dumps([dest, field, value])
            if entry in previous:
                continue
            seen.add(entry)
            if field == 'relations':
                predicate, uri = value
                relations = data.setdefault('relations', {})
                values = relations.get(predicate, [])
                values = [values] if isinstance(values, str) else list(values)
                if uri not in values and uri != f'http://zotero.org/{scope}/{kind}/{dest}':
                    relations[predicate] = [*values, uri]
                    changed = True
            elif not data.get(field):
                data[field] = value
                changed = True
        if changed:
            encoded = json.dumps(data, ensure_ascii=False)
            if kind == 'items':
                dst.execute('INSERT INTO library_item_write VALUES(?,?,NULL,0,NULL)', (dest, encoded))
            else:
                dst.execute("""INSERT INTO web_collection_data VALUES(?,?) ON CONFLICT(key)
                    DO UPDATE SET data=excluded.data""", (dest, encoded))
        duplicates.remember(dst, key, receipt, seen)


def check_review(matches, reviewed):
    if reviewed is None:
        return
    # Exact-key arrivals can safely be skipped. A different destination for
    # the same reference needs a fresh review before any children are moved.
    for key in matches.keys() | reviewed.keys():
        actual = matches.get(key, {}).get('target', key)
        expected = reviewed.get(key, {}).get('target', key)
        if actual != expected:
            raise Problem('duplicates_changed', 'Duplicate matches changed. Review the library import again.')


def held_records(records, reasons):
    held = dict(reasons)
    for key, row in records.items():
        parent = row['parent']
        while parent:
            if parent in held:
                held[key] = held[parent]
                break
            parent = records[parent]['parent']
    return held


def same_creation(left, right):
    try:
        a = datetime.fromisoformat(left.replace('Z', '+00:00'))
        b = datetime.fromisoformat(right.replace('Z', '+00:00'))
        return a.tzinfo is not None and b.tzinfo is not None and a == b
    except (AttributeError, TypeError, ValueError):
        return False


def verified_link_aliases(db, aliases, incoming, held):
    keys = [key for key in aliases.keys() & incoming.keys() if incoming[key].get('linkMode') == 'linked_url']
    if not keys:
        return {}
    # Downloading a merged link creates a fresh stored item carrying the merge
    # history. The download receipt ties its file key to the original link URL.
    converted = set()
    if pdf_naming.has_table(db, 'linked_pdf_replacements'):
        targets = json.dumps(sorted({aliases[key] for key in keys}))
        converted.update(db.execute("""
            SELECT r.stored,r.url FROM linked_pdf_replacements r JOIN attachments a ON a.id=r.stored
            WHERE r.stored IN (SELECT value FROM json_each(?)) AND a.mime='application/pdf'
        """, (targets,)))
    links = {}
    for key in keys:
        target = aliases[key]
        row = db.execute("""SELECT i.data,f.data FROM items i LEFT JOIN web_file_data f ON f.key=i.id
                            WHERE i.id=?""", (target,)).fetchone()
        survivor = {**json.loads(row[0]), **json.loads(row[1] or '{}')} if row else {}
        url = incoming[key].get('url')
        if not url or survivor.get('url') != url:
            held[key] = 'The merged link has a different URL from attachment ' + target
        elif survivor.get('linkMode') == 'linked_url' or (
                survivor.get('linkMode') == 'imported_url' and (target, url) in converted):
            links[key] = target
            continue
        else:
            held[key] = 'Could not verify the merged link against attachment ' + target
        del aliases[key]
    return links


def protect_retired_sources(db, records, matches, held, aliases, data_by_key, owned):
    # Desktop Trash can contain the predecessor of an active record with another
    # source key. Preserve the already selected NAS survivor and its children.
    live_targets = {m['target'] for m in matches.values() if m['target']}
    for key, row in records.items():
        if row['inTrash'] and (key in live_targets or key in aliases and aliases[key] != key):
            held[key] = 'Trashed source already represented by a surviving NAS record'
        elif not row['parent'] and key not in matches and ('item', key) not in owned and key not in held:
            stored = db.execute('SELECT data FROM items WHERE id=?', (key,)).fetchone()
            existing = json.loads(stored[0]) if stored else {}
            if (existing.get('itemType') == row['itemType'] and not existing.get('parentItem')
                    and bool(existing.get('deleted')) != bool(row['trashed'])
                    and same_creation(existing.get('dateAdded'), data_by_key[key].get('dateAdded'))):
                held[key] = ('Desktop item is in Trash; kept the existing live NAS item' if row['trashed']
                             else 'Kept the existing NAS item in Trash')
    return held_records(records, held)


def same_standalone_storage(db, key, existing, incoming, file, stored_owner, trashed):
    """Recognize a top-level stored item established outside the Desktop worker."""
    if (incoming['itemType'] != 'attachment' or incoming.get('parentItem')
            or incoming.get('linkMode') not in ('imported_file', 'imported_url') or not file):
        return False
    if pdf_naming.has_table(db, 'web_file_data'):
        overlay = db.execute('SELECT data FROM web_file_data WHERE key=?', (key,)).fetchone()
        if overlay:
            existing = {**existing, **json.loads(overlay[0])}
    if (existing.get('itemType') != 'attachment' or existing.get('parentItem')
            or existing.get('linkMode') != incoming['linkMode'] or bool(existing.get('deleted')) != bool(trashed)):
        return False
    if stored_owner is not None:
        # The earlier content comparison verified the primary and companions.
        return stored_owner == key and bool(file.get('verifiedFile'))
    # A synced metadata-only record has no managed bytes to compare. Require
    # matching creation time and a document identifier before supplying them.
    if (not same_creation(existing.get('dateAdded'), incoming.get('dateAdded'))
            or existing.get('contentType') and existing['contentType'] != incoming.get('contentType')):
        return False
    expected = existing.get('md5')
    if file.get('temp') and expected:
        return isinstance(expected, str) and digest_file(file['temp'], 'md5') == expected.lower()
    return (bool(incoming.get('filename')) and existing.get('filename') == incoming['filename']
            or bool(incoming.get('url')) and existing.get('url') == incoming['url'])


def materialize(src, dst, records, collections, scope, owned, data_by_key, report, matches, mode, reviewed, enrich, held, file_aliases, linked_aliases, redirects, owners, library, attachments):
    known_files = dict(dst.execute('SELECT id,item_id FROM attachments'))
    seen_before = {r[0] for r in dst.execute('SELECT id FROM zotero_directory_seen')}
    embedded = migrate_embedded(dst, {k: v for k, v in data_by_key.items() if k not in held} if held else data_by_key, owned)
    changes = {}
    matched_parents = {m['target'] for m in matches.values()}
    processed = set()
    deleted = (
        {r[0] for r in dst.execute("SELECT key FROM web_deleted WHERE kind='items'")}
        if pdf_naming.has_table(dst, 'web_deleted')
        else set()
    )
    inserted = set()
    preserved_deletes = set()
    adopted = set()
    reserved, allocated = key_reservations(dst, scope, 'items')
    same_account = True
    if scope.startswith('users/') and scope[6:].isdecimal() and pdf_naming.has_table(dst, 'zotero_sync_state'):
        account = dst.execute('SELECT account FROM zotero_sync_state WHERE id=1 AND approved=1').fetchone()
        same_account = not account or scope == 'users/' + str(account[0])

    # All note parent rows must exist before storing files attached to them.
    def save(key):
        if key in processed:
            return
        processed.add(key)
        original = data_by_key[key]
        source_note = original.get('note')
        if original['itemType'] == 'attachment':
            original = original.copy()
        duplicates.rewrite_note(original, redirects)
        if key in held:
            if key in matches:
                report['duplicateResults']['skipped'] += 1
                report['records'].append(dict(kind='reference', key=key, name=matches[key]['title'], status='skipped',
                                              reason=matches[key]['holdReason']))
            return
        if key in file_aliases and original['itemType'] == 'attachment':
            shared_key = file_aliases[key]
            if shared_key in records:
                save(shared_key)
            if key in linked_aliases:
                duplicates.remember_file(dst, key, shared_key, data_by_key[key], redirects=redirects, owners=owners)
            return
        if key in matches:
            match = matches[key]
            if match['target'] != key and match['target'] in records:
                save(match['target'])
            allowed = None if reviewed is None else reviewed.get(key, {}).get('fields', [])
            if key == match['target'] and ('item', key) in owned:
                shared.remember_source_dates(dst, key, original, replay=True)
            changes[key] = duplicates.apply_match(dst, original, match, mode, allowed, enrich)
            return
        parent = original.get('parentItem')
        redirected_child = ((original['itemType'] == 'annotation' and parent in file_aliases)
                            or (original['itemType'] == 'note' and parent in linked_aliases))
        if redirected_child:
            parent = original['parentItem'] = file_aliases[parent]
        if parent in matches:
            parent = original['parentItem'] = matches[parent]['target']
        if parent in records:
            save(parent)
        row = dst.execute('SELECT data FROM items WHERE id=?', (key,)).fetchone()
        parent_data = (
            dst.execute('SELECT data FROM items WHERE id=?', (parent,)).fetchone() if parent else None
        )
        parent_removed = parent and ((not parent_data and parent not in known_files) or (parent_data and json.loads(parent_data[0]).get('deleted')
                                     and not records.get(parent, {}).get('inTrash')))
        legacy_child = bool(
            parent and parent == records[key]['parent'] and ('item', parent) in owned and original['itemType'] in ('note', 'annotation')
        )
        if row:
            existing = json.loads(row[0])
            if original['itemType'] == 'attachment' and existing.get('itemType') != 'attachment':
                raise Problem('verification', 'A NAS item already uses source key ' + key + '.')
            duplicates.recover_note_accounts(dst, key, source_note, existing.get('note'), owners, redirects)
            changed = duplicates.rewrite_stored_note(dst, existing, redirects, key)
            if redirected_child and existing.get('itemType') == original['itemType'] and existing.get('parentItem') == records[key]['parent']:
                existing['parentItem'] = parent
                changed = True
            if changed:
                dst.execute('INSERT INTO library_item_write VALUES(?,?,NULL,0,NULL)', (key, json.dumps(existing, ensure_ascii=False)))
            same_child = (parent and existing.get('parentItem') == parent and existing.get('itemType') == original['itemType'])
            if ('item', key) not in owned:
                exported = records[key].get('exportedKey')
                exact_root = (not parent and same_account and (bool(exported) or (
                    reserved.get(key, key) == key and (key not in allocated or key in reserved))))
                if exact_root and same_standalone_storage(dst, key, existing, original, attachments.get(key),
                                                          known_files.get(key), records[key]['trashed']):
                    adopted.add(key)
                    matched_parents.add(key)
                elif (exact_root and exported and not existing.get('parentItem')
                      and existing.get('itemType') == original['itemType']
                      and (original['itemType'] == 'note' or
                           original.get('linkMode') == existing.get('linkMode') == 'linked_url')):
                    # An exported standalone note or URL has neither a matched
                    # parent nor file bytes. Preserve its current NAS content.
                    matched_parents.add(key)
                elif (exact_root and records[key]['trashed'] and existing.get('deleted') and not existing.get('parentItem')
                      and existing.get('itemType') == original['itemType']
                      and original['itemType'] not in duplicates.CHILD_TYPES
                      and same_creation(existing.get('dateAdded'), original.get('dateAdded'))):
                    # The first Desktop import can meet the same reference already in NAS Trash.
                    matched_parents.add(key)
                elif not (same_child and (legacy_child or parent in matched_parents)):
                    raise Problem('verification', 'A NAS item already uses source key ' + key + '.')
                # A missing Desktop file establishes no file edition. Recheck a
                # matched placeholder when a later import actually supplies bytes.
                if key not in adopted or attachments[key].get('temp'):
                    shared.mark(dst, 'item', key)
                    owned.add(('item', key))
            if same_child and parent in matched_parents and not existing.get('deleted'):
                matched_parents.add(key)
            shared.remember_source_dates(dst, key, original, replay=True)
            return
        if (
            key in deleted
            or (('item', key) in owned and not redirected_child)
            or parent_removed
            or (('attachment', key) in owned and key not in known_files)
            or (
                legacy_child
                and parent not in seen_before
                and key not in embedded
                and original['itemType'] == 'note'
                and (not (known_notes := duplicates.previous(dst, parent, 'notes-keys')) or key in known_notes)
            )
        ):
            preserved_deletes.add(key)
            dst.execute("INSERT OR IGNORE INTO zotero_imported VALUES('item',?)", (key,))
            return
        if key in known_files and ('attachment', key) not in owned:
            if original['itemType'] != 'attachment' or parent not in matched_parents or known_files[key] != parent:
                raise Problem('verification', 'A NAS attachment already uses source key ' + key + '.')
            owned.add(('attachment', key))
        if parent in matched_parents:
            matched_parents.add(key)
        value = embedded.get(key, original)
        if redirected_child:
            value['parentItem'] = parent
        if key in embedded:
            duplicates.recover_note_accounts(dst, key, source_note, value.get('note'), owners, redirects)
            duplicates.rewrite_stored_note(dst, value, redirects, key)
        else:
            duplicates.rewrite_note(value, redirects)
        if key in known_files:
            # A partial replay can encounter the old CLI's repackaged snapshot before it receives a source ZIP.
            name, mime = dst.execute('SELECT name,mime FROM attachments WHERE id=?', (key,)).fetchone()
            value = {**value, 'filename': name, 'contentType': mime}
        if key in known_files and pdf_naming.has_table(dst, 'web_file_data'):
            overlay = dst.execute('SELECT data FROM web_file_data WHERE key=?', (key,)).fetchone()
            if overlay:
                value = {**value, **json.loads(overlay[0])}
                dst.execute('DELETE FROM web_file_data WHERE key=?', (key,))
            duplicates.recover_note_accounts(dst, key, source_note, value.get('note'), owners, redirects)
        dst.execute(
            'INSERT INTO library_item_write VALUES(?,?,?,1,NULL)',
            (key, json.dumps(value, ensure_ascii=False), value['dateModified']),
        )
        if ('item', key) not in owned:
            shared.mark(dst, 'item', key)
        shared.remember_source_dates(dst, key, original)
        if key not in embedded and key not in known_files:
            inserted.add(key)
            duplicates.remember_note_accounts(dst, key, source_note, owners, value.get('note'))
            if original['itemType'] == 'attachment':
                duplicates.baseline_file(dst, key, data_by_key[key], redirects, owners)

    for key in records:
        save(key)
        if key in inserted and data_by_key[key]['itemType'] not in duplicates.CHILD_TYPES:
            duplicates.remember_metadata(dst, key, data_by_key[key])
    # A new item's membership can outlive a skipped collection. Retry only an
    # association that is still requested by this source and still valid locally.
    pending = set(dst.execute('SELECT item,collection FROM zotero_directory_pending_memberships WHERE scope=?', (scope,)))
    remaining = set()
    for source_collection, item in src.execute("""SELECT c.key,i.key FROM collectionItems x JOIN collections c USING(collectionID)
        JOIN items i USING(itemID) WHERE i.libraryID=c.libraryID AND c.libraryID=?""", (library,)):
        if reserved.get(item) in records and records[reserved[item]].get('exportedKey') == item:
            item = reserved[item]
        # Pending filing belongs to the live NAS item chosen by a confirmed
        # merge. Bibliographic similarity alone cannot transfer that intent.
        match = matches.get(item, {})
        target = file_aliases.get(item, item)
        if match.get('reason') in ('previous', 'merge') and match.get('target'):
            target = match['target']
        pair = target, source_collection
        if item in held or source_collection not in collections:
            if pair in pending or ((item in inserted or enrich and item in adopted) and not records[item]['parent']):
                remaining.add(pair)
            continue
        collection = collections[source_collection]
        if item in inserted or enrich and item in adopted:
            duplicates.add_collection(dst, item, item, collection)
        elif pair in pending:
            local = dst.execute("""SELECT coalesce(data->>'$.deleted',0) FROM items
                WHERE id=? AND data->>'$.itemType'=? AND coalesce(data->>'$.parentItem','')=''""",
                (target, records[item]['itemType'])).fetchone()
            if local and not records[item]['parent']:
                if local[0] and not records[item]['trashed']:
                    remaining.add(pair)
                else:
                    duplicates.add_collection(dst, item, target, collection)
        elif reviewed is not None and item not in reviewed:
            continue
        elif item in matches and matches[item].get('baseline'):
            duplicates.remember(dst, item, 'collections', [collection])
        elif enrich and item in matches and duplicates.add_collection(dst, item, matches[item]['target'], collection):
            if 'collections' not in changes[item]:
                changes[item].append('collections')
    dst.executemany('DELETE FROM zotero_directory_pending_memberships WHERE scope=? AND item=? AND collection=?',
                    ((scope, item, col) for item, col in pending - remaining))
    dst.executemany('INSERT INTO zotero_directory_pending_memberships VALUES(?,?,?)',
                    ((scope, item, col) for item, col in remaining - pending))
    for key, fields in changes.items():
        match = matches[key]
        status = 'filled' if fields else 'skipped'
        report['duplicateResults'][status] += 1
        reason = f"Matched {match['target']} ({match['identifier'] or match['reason']})"
        if fields:
            reason += '; merged ' + ', '.join(fields)
        report['records'].append(dict(kind='reference', key=key, name=match['title'], status=status,
                                      targetKey=match['target'], fields=fields, match=match['reason'], reason=reason))
    dst.executemany('INSERT OR IGNORE INTO zotero_directory_seen VALUES(?)', ((k,) for k in records if k not in held))
    return inserted, preserved_deletes


def audit(report, category, key, status, **details):
    report[status][category] += 1
    report['records'].append(dict(kind=category, key=key, status=status, **details))


def complete_inventory(report, records, attachments, inserted, held, retired, aliases):
    """Add catalog and member outcomes to the existing detailed import report."""
    rows = report['records']
    documented = {(r['kind'], r['key']) for r in rows if 'key' in r}
    file_results = {r['key']: r for r in rows if r['kind'] == 'files'}
    for key, row in records.items():
        kind = {'note':'notes', 'annotation':'annotations', 'attachment':'attachment'}.get(row['itemType'], 'reference')
        if (kind, key) not in documented and not (kind == 'attachment' and key in file_results):
            reason = held.get(key)
            if key in retired:
                reason = 'Preserved local deletion'
            target = aliases.get(key, key)
            if key in inserted:
                status = 'imported'
            elif reason:
                status = 'excluded'
            else:
                status = 'already present'
            rows.append(dict(kind=kind, key=key, name=row['title'], parent=row['parent'],
                             status=status, targetKey=target, reason=reason or ''))
        if key not in file_results:
            continue
        spec = attachments[key]
        members = spec.get('snapshotMembers') or dict(spec.get('bundleSignature', (None, []))[1])
        result = file_results[key]
        for name, digest in sorted(members.items()):
            rows.append(dict(kind='attachment member', key=key, parent=key, name=name, status=result['status'],
                             sourceSHA256=digest, reason=result.get('reason', '')))


def verify_note_rows(dst, records, data_by_key, inserted, report, held):
    for key, source in data_by_key.items():
        kind = source['itemType']
        if kind not in ('note', 'annotation'):
            continue
        if key in held:
            audit(report, 'notes' if kind == 'note' else 'annotations', key, 'skipped', reason=held[key])
            continue
        row = dst.execute('SELECT data FROM items WHERE id=?', (key,)).fetchone()
        dest = json.loads(row[0]) if row else {}
        retained = dest.get('itemType') == kind
        same = (retained and bool(dest.get('deleted')) == bool(records[key]['trashed'])
                and check_data(kind, source) == check_data(kind, dest))
        parent = source.get('parentItem')
        if same and parent:
            parent_row = dst.execute('SELECT data FROM items WHERE id=?', (parent,)).fetchone()
            if parent_row:
                same = not json.loads(parent_row[0]).get('deleted') or records[key]['inTrash']
            else:
                same = bool(dst.execute('SELECT 1 FROM attachments WHERE id=?', (parent,)).fetchone())
        if key in inserted and not same:
            raise Problem('verification', 'Note or annotation verification failed for ' + key + '.')
        audit(
            report,
            'notes' if kind == 'note' else 'annotations',
            key,
            'verified' if same else 'preserved' if retained else 'skipped',
            parent=parent,
        )


def managed_digest(dst, root, key, relative, *, missing_ok=False):
    if not relative.startswith('files/'):
        raise Problem('verification', 'Invalid managed file path for ' + key + '.')
    dest = shared.confined(root, relative)
    if not dest.is_file():
        if missing_ok and not dest.exists():
            return None
        raise Problem('verification', 'Managed file bytes are missing for ' + key + '.')
    with pdf_bundle.managed_reader(root, relative) as reader:
        return shared.digest_stream(reader)


def publish_verified(dst, root, key, spec, created):
    relative = shared.publish_import_file(root, spec['temp'], spec['key'], spec['sha256'], created)
    actual = managed_digest(dst, root, key, relative)
    if actual != spec['sha256']:
        raise Problem('verification', 'File checksum verification failed for ' + key + '.')
    return relative, actual


def install_file(dst, root, key, spec, data, created, rename_pdfs):
    relative, actual = publish_verified(dst, root, key, spec, created)
    parent = data.get('parentItem') or key
    dst.execute(
        'INSERT INTO library_file_write VALUES(?,?,?,?,?,1)',
        (key, parent, spec['name'], spec['mime'], relative),
    )
    pdf_naming.queue_import(dst, key, rename_pdfs)
    # Restoring a multi-file snapshot can turn a pending HTML placeholder into a managed ZIP.
    changed = {
        field: value
        for field, value in (('filename', spec['name']), ('contentType', spec['mime']))
        if field in spec.get('sourceFormat', {})
        and data.get(field) == spec['sourceFormat'][field]
        and value != data[field]
    }
    if changed:
        data.update(changed)
        dst.execute(
            'INSERT INTO library_item_write VALUES(?,?,NULL,0,NULL)',
            (key, json.dumps(data, ensure_ascii=False)),
        )
    return relative, actual


def compatible_bundle(dst, root, key, spec):
    if 'bundleTemp' not in spec:
        return True
    file = dst.execute('SELECT mime FROM attachments WHERE id=?', (key,)).fetchone()
    if file and file[0].lower() != spec['mime'].lower():
        return False
    current = pdf_bundle.current_signature(dst, root, key)
    # A verified plain PDF can acquire the companions missing from older imports.
    return current is None or current == spec['bundleSignature']


def retain_bundle(dst, root, key, spec):
    if 'bundleTemp' not in spec or spec.get('matchedLegacyArchive'):
        return
    current = pdf_bundle.current_signature(dst, root, key)
    if current is not None:
        if current != spec['bundleSignature']:
            raise Problem('verification', 'Merged sources contain different companions for ' + key + '.')
        return
    if digest_file(spec['bundleTemp']) != spec['bundleSHA']:
        raise Problem('verification', 'Attachment bundle checksum verification failed for ' + key + '.')
    pdf_bundle.materialize(dst, root, key, spec['bundleTemp'], spec['relative'])
    # A plain PDF imported by an earlier version may already occupy a name used
    # by a recovered companion. Let the naming worker reserve a safe primary basename.
    name, = dst.execute('SELECT name FROM attachments WHERE id=?', (key,)).fetchone()
    companions = (member for member, _ in spec['bundleSignature'][1])
    # A move planned before the companions arrived must also choose a new collision-safe target.
    dst.execute('UPDATE pdf_naming_moves SET enabled=-1 WHERE id=?', (key,))
    if pdf_naming.fold(name) in pdf_bundle.sibling_names(companions, spec['relative']):
        dst.execute('INSERT OR IGNORE INTO pdf_naming_originals VALUES(?,?)', (key, spec['name']))
        dst.execute('INSERT OR IGNORE INTO pdf_naming_queue(id,enabled) SELECT ?,enabled FROM pdf_naming_settings', (key,))
    # An upgrade of an existing plain PDF changes what sync and export can transfer.
    dst.execute('UPDATE attachments SET path=path WHERE id=?', (key,))


def incoming_contents(spec):
    return pdf_bundle.file_contents(spec['sha256'], spec.get('bundleSignature'))


def working_stamps(db, root, key, relative):
    paths = [relative]
    paths.extend(entry['path'] for entry in pdf_bundle.discover_companions(db, root, key, persist=False))
    return {path: pdf_bundle.current_stamp(root, path) for path in paths}


def compare_import_file(db, root, key, target, relative, spec, scope):
    """Only an established Desktop attachment can authorize a replacement."""
    actual = managed_digest(db, root, target, relative, missing_ok=True)
    if actual is None:
        return 'Managed file is missing for ' + target
    current = pdf_bundle.current_signature(db, root, target)
    incoming = incoming_contents(spec)
    local = pdf_bundle.file_contents(actual, current)
    path = shared.confined(root, relative)
    if 'snapshotMembers' in spec and current is None and actual != spec['sha256'] and zipfile.is_zipfile(path):
        if shared.file_matches(path, actual, spec, MAX_BYTES):
            # A pre-marker snapshot can still match byte-for-byte by member.
            # Keep the original representation until its own integrity is established.
            spec['matchedLegacyArchive'] = True
            local = incoming
        else:
            return 'Review required: existing archive differs from the incoming snapshot'
    row = db.execute('SELECT contents FROM zotero_directory_agreements WHERE id=?', (target,)).fetchone()
    base = row[0] if row and key == target else None
    owned = key == target and db.execute(
        "SELECT 1 FROM zotero_imported WHERE kind='attachment' AND id=?", (key,)).fetchone()
    if not base and owned:
        legacy = db.execute('SELECT sha256 FROM zotero_directory_files WHERE id=?', (key,)).fetchone()
        if not legacy:
            named = re.fullmatch(r'files/import-' + re.escape(key) + r'-([0-9a-f]{64})(?:-[0-9a-f]{32})?', relative)
            if named:
                legacy = (named[1],)
        if legacy:
            package = pdf_bundle.manifest(db, key)
            old_signature = pdf_bundle.archive_signature(package['primary_path'],
                {entry['member']: entry['sha256'] for entry in package['members']}) if package else None
            base = pdf_bundle.file_contents(legacy[0], old_signature)
            if 'snapshotMembers' in spec and current is None and legacy[0] == actual:
                base = local
    spec['fileComparison'] = dict(baseline=base, local=local, incoming=incoming,
                                  sourceSHA256=spec['sha256'], destinationSHA256=actual)
    owner = db.execute('SELECT scope FROM zotero_directory_sources WHERE id=?', (key,)).fetchone()
    # Matching bytes can verify another copy without changing the original
    # profile's common baseline or claiming a divergent pre-upgrade receipt.
    if (owner and owner[0] != scope) or (not owner and base and base != incoming):
        spec['preserveAgreement'] = True
    if local == incoming:
        if current is None and 'bundleTemp' in spec and not spec.get('matchedLegacyArchive') and not compatible_bundle(db, root, target, spec):
            return 'Source file format differs from attachment ' + target
        spec['verifiedFile'] = (relative, shared.managed_stamp(root, relative), actual)
        return None
    # Older imports/merged sources sometimes have only the primary. Matching bytes
    # can safely acquire newly available companions when there is no agreement.
    if base is None and current is None and spec.get('bundleSignature') and actual == spec['sha256']:
        if compatible_bundle(db, root, target, spec):
            spec['verifiedFile'] = (relative, shared.managed_stamp(root, relative), actual)
            return None
    if not owned or base is None:
        return 'Source file could not be verified against attachment ' + target
    expected_members = dict(current[1]) if current else {}
    incoming_members = dict(spec.get('bundleSignature', ('', ()))[1])
    if incoming == base:
        spec['fileHold'] = 'Kept file edited on NAS'
    elif local != base:
        spec['fileHold'] = 'Review required: both NAS and Desktop changed this attachment'
    elif not owner or owner[0] != scope:
        spec['fileHold'] = 'Review required: the earlier attachment has no verified Desktop library match'
    elif expected_members.keys() - incoming_members.keys():
        spec['fileHold'] = 'Review required: incoming file omits existing companions'
    else:
        # A content-only replacement keeps the NAS filename, media type and
        # reader annotations. It cannot safely change the document format.
        name, mime = db.execute('SELECT name,mime FROM attachments WHERE id=?', (target,)).fetchone()
        def file_format(name, mime):
            return PurePosixPath(name).suffix.lower(), mime.partition(';')[0].strip().lower()
        if file_format(name, mime) != file_format(spec['name'], spec['mime']):
            spec['fileHold'] = 'Review required: Desktop changed the attachment format'
        else:
            spec['replaceFile'] = True
    return None


def replace_import_file(db, root, key, old, spec, created, rename_pdfs):
    stamps = spec['workingStamps']
    if working_stamps(db, root, key, old) != stamps:
        raise Problem('verification', 'Attachment changed during import: ' + key)
    actual = spec['fileComparison']['destinationSHA256']
    relative = old
    if actual != spec['sha256']:
        relative, actual = publish_verified(db, root, key, spec, created)
    for path, expected in stamps.items():
        if path == relative:
            continue
        with pdf_naming.parent_fd(root, path) as (fd, name):
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if pdf_bundle.stamp(info) != expected:
                raise Problem('verification', 'Attachment changed during import: ' + key)
            pdf_bundle.queue_archive(db, path, info)
    if pdf_bundle.manifest(db, key):
        pdf_bundle.discover_companions(db, root, key, persist=True)
        db.execute('DELETE FROM zotero_pdf_working WHERE id=?', (key,))
    db.execute('UPDATE attachments SET path=? WHERE id=?', (relative, key))
    pdf_naming.queue_import(db, key, rename_pdfs)
    if relative != old and pdf_naming.has_table(db, 'web_file_hashes'):
        with pdf_bundle.managed_reader(root, relative) as reader:
            md5 = shared.digest_stream(reader, 'md5')
        db.execute('INSERT OR REPLACE INTO web_file_hashes VALUES(?,?,?)', (key, relative, md5))
    if pdf_naming.has_table(db, 'zotero_zip_formats'):
        db.execute('DELETE FROM zotero_zip_formats WHERE id=?', (key,))
    return relative, actual


def match_import_files(dst, root, available, records, matches, aliases, data_by_key, separate, related):
    owners = {m['target'] for m in matches.values() if m['target']}
    if not owners:
        return
    reserved = {r[0] for r in dst.execute('SELECT id FROM attachments')}
    reserved.update(r[0] for r in dst.execute("SELECT id FROM zotero_imported WHERE kind='attachment'"))
    if pdf_naming.has_table(dst, 'web_deleted'):
        reserved.update(r[0] for r in dst.execute("SELECT key FROM web_deleted WHERE kind='items'"))
    staged, editions, contributors = defaultdict(list), {}, defaultdict(set)
    claimed = {aliases.get(k, k): spec.get('bundleSignature') for k, spec in available.items()
               if spec.get('verifiedFile')}
    copies = duplicates.FileCopies(dst, owners, lambda relative: shared.confined(root, relative), related)
    def compatible(candidate, incoming, links):
        if candidate in separate or candidate in links or not links.isdisjoint(contributors[candidate]):
            return False
        if candidate not in editions:
            editions[candidate] = copies.edition(candidate)
        known = editions[candidate]
        return all(known[field] == incoming[field] for field in known.keys() & incoming.keys())

    for key in sorted(available, key=lambda k: records[k]['parent'] in matches):
        original = records[key]['parent']
        parent = matches.get(original, {}).get('target', original)
        if parent not in owners or key in reserved or key in aliases or key in separate:
            continue
        local = dst.execute('SELECT data FROM items WHERE id=?', (key,)).fetchone()
        if local:
            data = json.loads(local[0])
            if data.get('deleted') or data.get('itemType') != 'attachment' or data.get('parentItem') != parent:
                continue
        elif dst.execute("SELECT 1 FROM zotero_imported WHERE kind='item' AND id=?", (key,)).fetchone():
            continue
        spec = available[key]
        signature = spec.get('bundleSignature')
        identity = (parent, spec['sha256'], signature)
        incoming = duplicates.file_edition(data_by_key[key])
        if local:
            placeholder = duplicates.file_edition(data)
            if any(placeholder[f] != incoming[f] for f in placeholder.keys() & incoming.keys()):
                continue
            # Preserve local scalar contributions if the placeholder is folded.
            incoming.update(placeholder)
        links = related[key]
        target = next((k for k in staged[identity] if compatible(k, incoming, links)), None)
        if not target:
            upgrade = None
            for candidate, _path, _stamp in copies.matching(parent, spec['temp'].stat().st_size, spec['sha256'], separate):
                if (candidate in claimed and claimed[candidate] != signature) or not compatible(candidate, incoming, links):
                    continue
                current = pdf_bundle.current_signature(dst, root, candidate)
                if current == signature:
                    target = candidate
                    break
                if current is None and signature and not upgrade and compatible_bundle(dst, root, candidate, spec):
                    upgrade = candidate
            target = target or upgrade
            if target:
                claimed[target] = signature
        if target:
            aliases[key] = target
        survivor = target or key
        if survivor not in staged[identity]:
            staged[identity].append(survivor)
        edition = editions.setdefault(survivor, {})
        if not target:
            title = (data if local else data_by_key[key]).get('title')
            if title:
                edition['title'] = title
        edition.update(incoming)
        contributors[survivor].add(key)


def remember_verified_format(dst, key, spec):
    if spec['mime'] == 'application/zip':
        primary = spec['relative'] if 'snapshotMembers' in spec else None
        mime = spec.get('sourceFormat', {}).get('contentType', spec['mime'])
        shared.record_zip_format(dst, key, primary, mime, preserve=True)


def assemble_files(dst, root, files, records, owned, preserved_deletes, created, report, rename_pdfs, matches, held, file_aliases, data_by_key, enrich, redirects, owners, note_scope):
    missing = {entry['key'] for entry in report['missing']}
    retired = {}
    for key in sorted(files, key=lambda k: k in file_aliases):
        spec = files[key]
        file_hold = held.get(key) or spec.get('fileHold')
        if file_hold and spec['key'] not in missing:
            comparison = spec.get('fileComparison', {})
            tracked = ('item', key) in owned or ('attachment', key) in owned
            status = 'preserved' if (tracked or spec.get('fileHold')) and comparison.get('destinationSHA256') else 'skipped'
            audit(report, 'files', key, status, name=spec['name'], reason=file_hold, **comparison)
            continue
        target = file_aliases.get(key, key)
        current = dst.execute('SELECT item_id,path FROM attachments WHERE id=?', (target,)).fetchone()
        verified = spec.get('verifiedFile')
        if current:
            # Locally uploaded bytes on an imported placeholder also belong to its existing item.
            if key not in held and target == key and ('attachment', key) not in owned and ('item', key) not in owned:
                raise Problem('verification', 'A NAS file already uses source key ' + key + '.')
            relative = current[1]
            if verified:
                if verified[:2] != (relative, shared.managed_stamp(root, relative)):
                    raise Problem('verification', 'Attachment changed during import: ' + target)
                actual = verified[2]
            else:
                actual = managed_digest(dst, root, target, relative, missing_ok=spec['key'] in missing)
        original_parent = records[key]['parent']
        source_parent = matches.get(original_parent, {}).get('target', original_parent)
        if 'source' not in spec:
            record = dict(
                kind='files',
                key=key,
                status='missing',
                name=spec['name'],
                parent=source_parent,
                item=records[original_parent or key]['title'],
                reason='source unavailable',
            )
            if current and actual is not None:
                record['destinationSHA256'] = actual
            report['records'].append(record)
            continue
        if target != key:
            if not current or (not verified and actual != spec['sha256']):
                raise Problem('verification', 'Merged attachment changed during import: ' + target)
            row = dst.execute('SELECT data FROM items WHERE id=?', (key,)).fetchone()
            placeholder = json.loads(row[0]) if row else None
            if row and (placeholder.get('itemType') != 'attachment' or placeholder.get('deleted')
                        or placeholder.get('parentItem') != source_parent
                        or dst.execute('SELECT 1 FROM attachments WHERE id=?', (key,)).fetchone()):
                raise Problem('verification', 'A NAS item already uses source key ' + key + '.')
            duplicates.remember_file(dst, key, target, placeholder, data_by_key[key], redirects=redirects, owners=owners)
            retain_bundle(dst, root, target, spec)
            remember_verified_format(dst, target, spec)
            retired[key] = target
            if row:
                dst.execute('DELETE FROM items WHERE id=?', (key,))
            audit(report, 'files', key, 'verified',
                  name=spec['name'], parent=source_parent, targetKey=target, sourceSHA256=spec['sha256'],
                  destinationSHA256=actual, reason='Reused merged attachment ' + target)
            continue
        data_row = dst.execute('SELECT data FROM items WHERE id=?', (key,)).fetchone()
        data = json.loads(data_row[0]) if data_row else {}
        if key in preserved_deletes or not data_row or (not current and ('attachment', key) in owned):
            audit(
                report,
                'files',
                key,
                'skipped',
                name=spec['name'],
                parent=source_parent,
                reason='deleted on NAS',
            )
            continue
        if not current:
            if (data.get('deleted') and not records[key]['trashed']) or data.get('itemType') != 'attachment':
                audit(
                    report,
                    'files',
                    key,
                    'skipped',
                    name=spec['name'],
                    parent=source_parent,
                    reason='edited on NAS',
                )
                continue
            relative, actual = install_file(dst, root, key, spec, data, created, rename_pdfs)
        elif (spec.get('replaceFile') and current[0] == (source_parent or key)
              and not data.get('deleted') and data.get('parentItem') == source_parent):
            relative, actual = replace_import_file(dst, root, key, relative, spec, created, rename_pdfs)
        identical = bool(verified) or shared.file_matches(shared.confined(root, relative), actual, spec, MAX_BYTES)
        details = {}
        if identical and actual != spec['sha256']:
            details = {'comparison': 'snapshot-member-checksums', 'memberCount': len(spec['snapshotMembers'])}
        same = (
            identical
            and (not current or current[0] == (source_parent or key))
            and (not data.get('deleted') or records[key]['trashed'])
            and data.get('parentItem') == source_parent
        )
        if same:
            retain_bundle(dst, root, key, spec)
            remember_verified_format(dst, key, spec)
            if not spec.get('preserveAgreement'):
                dst.execute('INSERT OR REPLACE INTO zotero_directory_agreements VALUES(?,?)', (key, incoming_contents(spec)))
            if not current or spec.get('replaceFile'):
                dst.execute('INSERT OR REPLACE INTO zotero_directory_files VALUES(?,?,?)', (key, relative, actual))
        if same and enrich:
            duplicates.remember_file(dst, key, key, data_by_key[key], redirects=redirects, owners=owners)
        audit(
            report,
            'files',
            key,
            'verified' if same else 'preserved',
            name=spec['name'],
            sourceSHA256=spec['sha256'],
            destinationSHA256=actual,
            parent=source_parent,
            **details,
        )
        dst.execute("INSERT OR IGNORE INTO zotero_imported VALUES('attachment',?)", (key,))
        dst.execute('INSERT OR IGNORE INTO zotero_directory_files VALUES(?,?,?)', (key, relative, actual))
    duplicates.route_stored_file_links(dst, retired, note_scope)


def execute(command, source, data, manifest, *, group_access=None, reviewed_groups=None, scratch=None, authorize_group=None):
    import directory_import_groups
    return directory_import_groups.run(command, source, data, manifest, execute_single, group_access, reviewed_groups,
                                       scratch, authorize_group)


def execute_single(command, source, data, manifest, library, *, group=None, contested=(), before_commit=None, scratch=None, private_group=False):
    source = source.resolve(strict=True)
    data = data.resolve(strict=True)
    duplicate_mode = manifest.get('duplicateMode')
    enabled = manifest.get('deduplicateImports')
    if enabled is not None and type(enabled) is not bool:
        raise Problem('invalid', 'Invalid deduplication setting.')
    if duplicate_mode is not None and duplicate_mode not in duplicates.MODES:
        raise Problem('invalid', 'Choose whether to skip or fill missing fields on duplicate records.')
    reviewed = manifest.get('duplicateReview')
    rename_pdfs = manifest.get('renameSourceFiles')
    if 'renameSourceFiles' in manifest and type(rename_pdfs) is not bool:
        raise Problem('invalid', 'The PDF naming option must be a boolean.')
    source_bytes = manifest_input(manifest)
    target = shared.confined(data, 'library.sqlite')
    if not target.is_file() or target.samefile(shared.confined(source, 'zotero.sqlite')):
        raise Problem('invalid', 'Choose a separate, initialized NAS library.')
    expected = import_scratch.library_identity(data) if group else import_scratch.service_mount(manifest)
    import_scratch.check_mount(data, expected)
    mode = 'ro' if command == 'scan' else 'rw'
    with (
        contextlib.closing(open_source(source, source_bytes)) as src,
        contextlib.closing(sqlite3.connect(target.as_uri() + '?mode=' + mode, uri=True, timeout=30)) as dst,
    ):
        dst.execute('PRAGMA foreign_keys=ON')
        if command == 'import':
            # Install the same connection-local mutation commands used by the HTTP server
            # before beginning any transaction (executescript can commit a pending one).
            dst.executescript(WRITER_SCHEMA)
        dst.execute('BEGIN')
        records, collections, attachments, report = plan(src, source_bytes, manifest.get('resolutions', {}), library,
                                                        f'g{group}.' if group else '', contested)
        source_owners = duplicates.desktop_owners(src)
        profile = collection_scope(None, source_owners, source, manifest)
        scope = collection_scope(group, source_owners, source, manifest) if group else profile
        # Profile recognition controls key translation, never replacement authority.
        # Each export has a distinct local key. Anonymous catalogs use their exact hash.
        exported = known_export(dst, source_owners)
        item_scope = scope + '/' + next(iter(source_owners)) if group and exported else scope
        item_keys = {}
        if exported:
            records, attachments, reviewed, item_keys = restore_export_keys(dst, scope, records, attachments, reviewed)
        conflicts = source_conflicts(dst, records, item_scope)
        owners = set() if group else source_owners or {'1'}
        report['previouslyImported'] = not conflicts and previously_imported(dst, records, collections, attachments, scope)
        duplicate_mode, enabled = duplicates.policy(dst, duplicate_mode, enabled)
        enrich = enabled is True and duplicate_mode == 'fill-missing'
        refs = {k: item_metadata(src, row, None) for k, row in records.items()
                if k not in conflicts and not row['parent'] and not row['inTrash'] and row['itemType'] not in duplicates.CHILD_TYPES}
        history = duplicates.desktop_replacements(src, library, owners, group=group)
        if item_keys:
            history = {item_keys.get(k, k): {item_keys.get(old, old) for old in retired}
                       for k, retired in history.items()}
        for key, retired in history.items():
            if key in refs:
                duplicates.include_history(refs[key], {old for old in retired if old not in records or records[old]['inTrash']})
        related = duplicates.desktop_related_items(src, library, owners,
            {records[k].get('exportedKey', k) for k in refs.keys() | attachments.keys()})
        if item_keys:
            related = {item_keys.get(k, k): {item_keys.get(other, other) for other in links}
                       for k, links in related.items()}
        matches = duplicates.MatchIndex(dst, enabled, related).plan(refs, history=history)
        held = held_records(records, conflicts | {key: match['holdReason'] for key, match in matches.items() if not match['target']})
        if held:
            needed = {p for key, spec in attachments.items() if key not in held for p in spec.get('parts', [])}
            report['needed'] = [f for f in report['needed'] if f['path'] in needed]
            report['missing'] = [f for f in report['missing'] if item_keys.get(f['key'], f['key']) not in held]
        dst.commit()
        if command == 'scan':
            report['duplicates'] = [{**match, 'key': records[k].get('exportedKey', k)}
                                    for k, match in matches.items()]
            return report
        check_review(matches, reviewed)
        if report['missing'] and manifest.get('allowMissing') is not True:
            raise Problem('unresolved', 'Locate all missing files before importing.')
        stats = {'notes': 0, 'files': 0, 'annotations': 0}
        report.update(verified=dict(stats), preserved=dict(stats), skipped=dict(stats), duplicateResults=dict(filled=0, skipped=0), records=list(report['excludedLibraries']))
        output = shared.confined(data, 'files')
        if expected is None:
            output.mkdir(exist_ok=True)
        import_scratch.check_mount(data, expected)
        with (import_scratch.workspace(output, '.import-', scratch) as temp,
              import_scratch.Publications(None if private_group else scratch, data, temp, group) as created):
            available = {key: spec for key, spec in attachments.items() if 'source' in spec and key not in held}
            prepare_files(source, available, records, report['needed'], Path(temp))
            data_by_key = dict(refs)
            data_by_key.update({k: item_metadata(src, row, attachments.get(k)) for k, row in records.items() if k not in refs})
            if item_keys:
                restore_export_notes(data_by_key, item_keys, source_owners, group)
            pdf_naming.initialize(dst)
            aliases = duplicates.attachment_redirects(dst)
            upgrade_warnings = []
            pdf_bundle.migrate(dst, data, only_keys={aliases.get(key, key) for key in available}, errors=upgrade_warnings)
            upgrade_issues = {message.split(':',1)[0]: message for message in upgrade_warnings}
            for key in available:
                if aliases.get(key,key) in upgrade_issues:
                    held[key] = upgrade_issues[aliases.get(key,key)]
            for warning in upgrade_warnings:
                report['records'].append(dict(kind='migration', name=warning.split(':',1)[0],
                                              status='preserved', reason=warning))
            dst.execute('BEGIN IMMEDIATE')
            try:
                versioned = pdf_naming.has_table(dst, 'web_clock')
                if versioned:
                    dst.execute('UPDATE web_clock SET batch=version+1 WHERE id=1')
                index = duplicates.MatchIndex(dst, enabled, related)
                current = index.plan(refs, history=history)
                check_review(current, matches)
                matches = current
                ensure_tracking(dst)
                if source_conflicts(dst, records, item_scope) != conflicts:
                    raise Problem('duplicates_changed', 'Desktop library ownership changed. Review the library import again.')
                if exported and key_reservations(dst, scope, 'items')[0] != item_keys:
                    raise Problem('duplicates_changed', 'Desktop key reservations changed. Review the library import again.')
                file_aliases = duplicates.attachment_redirects(dst)
                pending_uploads = pdf_naming.pending_file_writes(dst)
                affected = attachments.keys() - held.keys()
                busy = (affected | {file_aliases[k] for k in affected & file_aliases.keys()}) & pending_uploads
                if busy:
                    raise Problem('interrupted', 'An attachment upload is in progress for ' + min(busy) +
                                  '. Retry the import after the upload finishes.')
                paths = duplicates.managed_paths(dst)
                for key in attachments.keys() & (file_aliases.keys() | paths.keys()):
                    if key in held:
                        continue
                    target = file_aliases.get(key, key)
                    path = paths.get(target)
                    if path is None and key == target and records[key]['trashed']:
                        # An exact replay may verify the same imported file in Trash.
                        # Other incoming keys must never reuse its bytes.
                        prior = dst.execute("""SELECT a.path FROM attachments a JOIN zotero_imported z
                            ON z.id=a.id AND z.kind='attachment' WHERE a.id=?""", (key,)).fetchone()
                        if prior:
                            path = prior[0]
                    spec = available.get(key)
                    reason = 'Source file could not be verified against attachment ' + target
                    if path and spec:
                        try:
                            stamps = working_stamps(dst, data, target, path)
                            reason = compare_import_file(dst, data, key, target, path, spec, item_scope)
                            if working_stamps(dst, data, target, path) != stamps:
                                reason = 'Attachment changed during import: ' + target
                            if not reason:
                                spec['workingStamps'] = stamps
                                continue
                        except FileNotFoundError:
                            reason = 'Managed attachment file is missing for ' + target
                    held[key] = reason
                    file_aliases.pop(key, None)
                # A file hold leaves the attachment identity intact. Only an annotation
                # anchored to a different primary needs to wait alongside the bytes.
                for key, row in records.items():
                    parent = available.get(row['parent'], {})
                    if row['itemType'] == 'annotation' and parent.get('fileHold'):
                        check = parent['fileComparison']
                        if check['sourceSHA256'] != check['destinationSHA256']:
                            held[key] = 'Annotation held because the Desktop and NAS documents have different contents'
                owned = set(dst.execute('SELECT kind,id FROM zotero_imported'))
                linked_aliases = verified_link_aliases(dst, file_aliases, data_by_key, held)
                held = protect_retired_sources(dst, records, matches, held, file_aliases, data_by_key, owned)
                if enabled is not False:
                    candidates = {k: v for k, v in available.items() if k not in held}
                    match_import_files(dst, data, candidates, records, matches, file_aliases, data_by_key,
                                       pending_uploads | index.protected, index.related)
                redirects = index.redirects(matches, file_aliases, owners)
                available_collections, managed_collections, created_collections = imported_collections(dst, collections, owned, report, scope)
                inserted, preserved_deletes = materialize(
                    src, dst, records, available_collections, scope, owned, data_by_key, report, matches, duplicate_mode, reviewed, enrich, held, file_aliases, linked_aliases, redirects, owners, library, attachments
                )
                assemble_files(
                    dst, data, attachments, records, owned, preserved_deletes, created, report, rename_pdfs, matches, held, file_aliases, data_by_key, enrich, redirects, owners,
                    partial(duplicates.stored_note_targets, src, dst, library, owners)
                )
                # An exported collection can carry a reserved Desktop key for
                # a custom NAS ID. Matching another folder by name is insufficient.
                exported_collections = key_reservations(dst, scope, 'collections')[0] if exported else {}
                trash_collections = {key: target for key, target in available_collections.items()
                                     if key in managed_collections or exported_collections.get(key) == target}
                preserved_trash = restore_trash(src, dst, records, trash_collections, created_collections,
                    inserted, held, file_aliases, matches, library, profile)
                import_native_fields(src, dst, library, records, managed_collections, available_collections, collections.keys() - available_collections.keys(),
                                     owners, redirects, matches, held, file_aliases, enrich, history, item_keys)
                verify_note_rows(dst, records, data_by_key, inserted, report, held)
                dst.executemany("INSERT OR IGNORE INTO zotero_directory_sources VALUES(?,?)",
                    ((key, item_scope) for key in records if key not in held and key not in preserved_deletes
                     and not attachments.get(key, {}).get('preserveAgreement')
                     and (key not in attachments or key in inserted or attachments[key].get('verifiedFile')
                          or key not in paths and key in available)))
                complete_inventory(report, records, attachments, inserted, held, preserved_deletes, file_aliases)
                if preserved_trash:
                    for row in report['records']:
                        kind = 'collection' if row['kind'] == 'collection' else 'item'
                        key = row.get('targetKey', row.get('key')) if kind == 'collection' else row.get('key')
                        if (kind, key) in preserved_trash:
                            if row['status'] == 'already present':
                                row['status'] = 'preserved'
                            row['reason'] = (row.get('reason') or '') + ' Kept the NAS Trash state for this source.'
                            row['reason'] = row['reason'].strip()
                for spec in available.values():
                    if spec.get('replaceFile') and any(
                        pdf_bundle.current_stamp(data, path) != stamp for path, stamp in spec['workingStamps'].items()
                    ):
                        raise Problem('verification', 'Attachment changed during import: ' + spec['key'])
                if versioned:
                    dst.execute('UPDATE web_clock SET batch=NULL WHERE id=1')
                if before_commit:
                    before_commit()
                import_scratch.check_mount(data, expected or created.mount)
                dst.commit()
            except BaseException:
                # A NAS editor can replace or edit a published file before the transaction commits.
                try:
                    import_scratch.check_mount(data, expected or created.mount)
                    for relative, published in created:
                        with pdf_naming.parent_fd(data, relative) as (fd, name):
                            current = pdf_naming.entry(fd, name)
                            if current and pdf_bundle.stamp(current) == pdf_bundle.stamp(published):
                                os.unlink(name, dir_fd=fd)
                                os.fsync(fd)
                finally:
                    dst.rollback()
                created.rolled_back = True
                raise
            finally:
                import_scratch.check_mount(data, expected or created.mount)
                pdf_bundle.recover_stages(dst, data)
        pdf_bundle.clean_archives(dst, data)
        for key, spec in available.items():
            if 'bundleTemp' in spec and key not in held and not spec.get('fileHold'):
                pdf_bundle.place_companions(dst, data, file_aliases.get(key, key))
        shared.finish_pdf_naming(dst, data, attachments, {match['target'] for match in matches.values()})
        return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('scan', 'import'))
    for name in ('source', 'data', 'manifest', 'report'):
        parser.add_argument('--' + name, type=Path, required=True)
    parser.add_argument('--group-channel', action='store_true')
    args = parser.parse_args()
    try:
        manifest = json.loads(args.manifest.read_text())
        from directory_import_groups import request_access
        reviewed = manifest.get('reviewedGroups') if args.group_channel else None
        result = execute(args.command, args.source, args.data, manifest,
                         group_access=request_access if args.group_channel else None, reviewed_groups=reviewed,
                         authorize_group=request_access if args.group_channel else None,
                         scratch=Path(os.environ['ZOTPUB_IMPORT_SCRATCH']) if 'ZOTPUB_IMPORT_SCRATCH' in os.environ else None)
    except Problem as exc:
        output_json(args.report, dict(error=str(exc), code=exc.code))
        return 1
    except (
        OSError,
        KeyError,
        TypeError,
        ValueError,
        AttributeError,
        OverflowError,
        sqlite3.Error,
        zipfile.BadZipFile,
        RuntimeError,
    ) as exc:
        # Filesystem errors can contain internal absolute staging paths.
        detail = (
            str(exc)
            if isinstance(exc, (shared.ImportProblem, import_scratch.MountChanged))
            else 'Invalid or unreadable Zotero database or attachment.'
        )
        output_json(args.report, dict(error=detail, code='invalid'))
        return 1
    output_json(args.report, result)
    if args.command == 'import':
        summary = {k: result[k] for k in ('counts', 'verified', 'preserved', 'skipped', 'missing', 'duplicateResults')}
        summary['excludedLibraries'] = result.get('excludedLibraries', [])
        summary['skippedCollections'] = sum(1 for row in result['records']
                                            if row['kind'] == 'collection' and row['status'] in ('skipped', 'excluded'))
        output_json(Path(str(args.report) + '.summary.json'), summary)
    return 0


if __name__ == '__main__':
    sys.exit(main())
