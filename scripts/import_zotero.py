#!/usr/bin/env python3
"""Import a personal library from a closed Zotero data directory into the NAS library."""
import argparse
import base64
import binascii
import contextlib
from functools import partial
import hashlib
import json
import mimetypes
import os
from pathlib import Path, PurePosixPath
import re
import sqlite3
import stat
import sys
import tempfile
from urllib import error, parse, request
import zipfile
from uuid import uuid4

import pdf_naming
import import_duplicates as duplicates


class ImportProblem(ValueError):
    pass


def key_of(key):
    if not isinstance(key, str) or not re.fullmatch(r'[A-Z0-9]{8}', key):
        raise ImportProblem('unexpected Zotero item or collection key')
    return key


def safe_name(name):
    parts = name.split('/')
    if (not name or any(p in ('', '.', '..') for p in parts) or '\\' in name
            or re.match(r'^[A-Za-z]:', name) or any(ord(c) < 32 for c in name)):
        raise ImportProblem('unsafe attachment path')
    return name


def confined(root, relative):
    path = root / safe_name(relative)
    if not path.resolve().is_relative_to(root.resolve()):
        raise ImportProblem('attachment points outside the mounted source')
    return path


class NoRedirects(request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ImportProblem('WebDAV redirected the request; use its final HTTPS URL')


def dav_headers(url):
    if not url:
        return {}
    parsed = parse.urlsplit(url)
    if (parsed.scheme != 'https' or not parsed.hostname or parsed.username is not None
            or parsed.password is not None or parsed.query or parsed.fragment):
        raise ImportProblem('supply a clean HTTPS WebDAV collection URL; put credentials in WEBDAV_USERNAME and WEBDAV_PASSWORD')
    user, password = os.getenv('WEBDAV_USERNAME'), os.getenv('WEBDAV_PASSWORD')
    if user is None and password is None:
        return {}
    if user is None or password is None or ':' in user:
        raise ImportProblem('set both WEBDAV_USERNAME and WEBDAV_PASSWORD, with no colon in the username')
    auth = base64.b64encode(f'{user}:{password}'.encode()).decode()
    return {'Authorization': f'Basic {auth}'}


def digest_stream(handle, algorithm='sha256'):
    digest = hashlib.new(algorithm)
    while chunk := handle.read(256 * 1024):
        digest.update(chunk)
    return digest.hexdigest()


def bounded_copy(reader, writer, limit, *, digest=None):
    size = 0
    while chunk := reader.read(1024 * 1024):
        size += len(chunk)
        if size > limit:
            raise ImportProblem('attachment exceeds --max-file-mib')
        if digest is not None:
            digest.update(chunk)
        writer.write(chunk)
    return size


@contextlib.contextmanager
def dav_archive(options, key):
    if options.webdav_dir:
        archive = confined(options.webdav_dir, f'{key}.zip')
        if archive.is_file() and archive.stat().st_size > options.limit:
            raise ImportProblem('WebDAV archive exceeds --max-file-mib')
        yield archive if archive.is_file() else None
    elif options.webdav_url:
        url = f"{options.webdav_url.rstrip('/')}/{key}.zip"
        req = request.Request(url, headers=options.headers)
        try:
            response = request.build_opener(NoRedirects()).open(req, timeout=45)
        except error.HTTPError as exc:
            if exc.code != 404:
                raise ImportProblem(f'WebDAV returned HTTP {exc.code} for {key}') from exc
            yield None
            return
        with response, tempfile.TemporaryFile() as buf:
            bounded_copy(response, buf, options.limit)
            buf.seek(0)
            yield buf
    else:
        yield None


def snapshot_cache(parts):
    """Exclude Finder sidecars and Zotero caches; websites can use dot-prefixed asset paths."""
    return any(p == '.DS_Store' or p.startswith(('._', '.zotero-ft-', '.zotero-reader-')) for p in parts)


def zip_members(archive):
    names = {}
    for info in archive.infolist():
        if info.is_dir():
            continue
        name = info.filename
        if name.endswith('%ZB64'):
            try:
                name = base64.b64decode(name[:-5], validate=True).decode('utf8')
            except (ValueError, binascii.Error) as exc:
                raise ImportProblem('invalid encoded WebDAV filename') from exc
        safe_name(name)
        if snapshot_cache(PurePosixPath(name).parts):
            continue
        if stat.S_ISLNK(info.external_attr >> 16) or name in names:
            raise ImportProblem('archive contains a symbolic link or duplicate path')
        names[name] = info
    return names


def member_digests(entries, opener):
    if len(entries) > 100000:
        raise ImportProblem('A snapshot contains too many files.')
    checks = {}
    for name, entry in entries.items():
        with opener(entry) as reader:
            checks[name] = digest_stream(reader)
    return checks


def file_matches(path, actual, spec, limit):
    if actual == spec['sha256']:
        return True
    expected = spec.get('snapshotMembers')
    if actual is None or not expected or not zipfile.is_zipfile(path):
        return False
    with zipfile.ZipFile(path) as archive:
        members = zip_members(archive)
        return (members.keys() == expected.keys() and sum(m.file_size for m in members.values()) <= limit
                and member_digests(members, archive.open) == expected)


def snapshot_zip(entries, open_file, writer, limit, *, record_hashes=False):
    hashes = {}
    size = 0
    with zipfile.ZipFile(writer, 'w', zipfile.ZIP_DEFLATED) as out:
        for name, source in entries.items():
            digest = hashlib.sha256() if record_hashes else None
            with open_file(source) as reader, out.open(name, 'w') as dest:
                size += bounded_copy(reader, dest, limit - size, digest=digest)
            if digest is not None:
                hashes[name] = digest.hexdigest()
    return hashes


def file_bytes(options, key, relative, mime, writer):
    """Return the display name and mime, preserving multi-file snapshots as ZIPs."""
    base = confined(options.source, f'storage/{key}')
    primary = confined(base, relative)
    name = PurePosixPath(relative).name
    html = mime in ('text/html', 'application/xhtml+xml') or name.lower().endswith(('.html', '.htm', '.xhtml'))
    if primary.is_file():
        if html:
            entries = {}
            for entry in base.rglob('*'):
                path = entry.relative_to(base)
                if snapshot_cache(path.parts):
                    continue
                if entry.is_symlink():
                    raise ImportProblem('snapshot contains a symbolic link')
                if entry.is_file():
                    entries[safe_name(path.as_posix())] = entry
            if len(entries) > 1:
                snapshot_zip(entries, lambda p: p.open('rb'), writer, options.limit)
                return f'{name}.zip', 'application/zip'
        with primary.open('rb') as src:
            bounded_copy(src, writer, options.limit)
        return name, mime
    with dav_archive(options, key) as archive:
        if archive is None:
            raise FileNotFoundError('file absent from storage and WebDAV')
        with zipfile.ZipFile(archive) as source:
            entries = zip_members(source)
            main = entries.get(relative)
            if main is None and len(entries) == 1:
                main = next(iter(entries.values()))
            if main is None:
                raise ImportProblem('primary file not found in WebDAV archive')
            if html and len(entries) > 1:
                snapshot_zip(entries, source.open, writer, options.limit)
                return f'{name}.zip', 'application/zip'
            with source.open(main) as src:
                bounded_copy(src, writer, options.limit)
            return name, mime


def metadata(src, item, has_annotations, *, include_children=True):
    item_id = item['itemID']
    fields = dict(src.execute('''SELECT COALESCE(fc.fieldName, f.fieldName), v.value
        FROM itemData d JOIN itemDataValues v USING(valueID)
        LEFT JOIN fieldsCombined fc USING(fieldID) LEFT JOIN fields f USING(fieldID)
        WHERE itemID=? AND COALESCE(fc.fieldName, f.fieldName) IS NOT NULL''', (item_id,)))
    # Zotero stores a sorting prefix alongside the original human-readable date.
    if re.match(r'^\d{4}-\d{2}-\d{2} .+', str(fields.get('date', ''))):
        fields['date'] = fields['date'][11:]
    creators = []
    for role, first, last, corporate in src.execute('''SELECT creatorType, firstName, lastName, fieldMode
        FROM itemCreators JOIN creators USING(creatorID) JOIN creatorTypes USING(creatorTypeID)
        WHERE itemID=? ORDER BY orderIndex''', (item_id,)):
        person = {'name': last or ''} if corporate else {'firstName': first or '', 'lastName': last or ''}
        creators.append({'creatorType': role, **person})
    tags = [{'tag': tag, 'type': kind} for tag, kind in src.execute('''SELECT name, type FROM itemTags
        JOIN tags USING(tagID) WHERE itemID=? ORDER BY name''', (item_id,))]
    notes = []
    if include_children:
        notes = [dict(n) for n in src.execute('''SELECT i.key, n.note, n.title FROM itemNotes n
            JOIN items i USING(itemID) WHERE parentItemID=? AND i.itemID NOT IN (SELECT itemID FROM deletedItems)''', (item_id,))]
    if item['itemType'] in ('note', 'attachment'):
        attached_note = src.execute('SELECT note, title FROM itemNotes WHERE itemID=?', (item_id,)).fetchone()
        if attached_note:
            fields['note'] = attached_note['note'] or ''
            if item['itemType'] == 'note':
                fields['title'] = attached_note['title'] or ''
    fields.update(key=item['key'], itemType=item['itemType'], creators=creators, tags=tags,
                  dateAdded=item['dateAdded'].replace(' ', 'T') + 'Z', dateModified=item['dateModified'].replace(' ', 'T') + 'Z')
    fields.setdefault('title', fields.get('caseName') or fields.get('nameOfAct') or fields.get('subject') or item['key'])
    if notes:
        fields['notes'] = notes
    if has_annotations:
        annotations = src.execute('''SELECT i.key, p.key AS parentItem, an.type AS annotationType,
            an.text AS annotationText, an.comment AS annotationComment, an.color AS annotationColor,
            an.pageLabel AS annotationPageLabel, an.sortIndex AS annotationSortIndex,
            an.position AS annotationPosition, an.authorName AS annotationAuthorName
            FROM itemAnnotations an JOIN items i USING(itemID) JOIN items p ON p.itemID=an.parentItemID
            JOIN itemAttachments a ON a.itemID=p.itemID WHERE COALESCE(a.parentItemID,a.itemID)=?
            AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
            AND p.itemID NOT IN (SELECT itemID FROM deletedItems)''', (item_id,))
        types = {1:'highlight', 2:'note', 3:'image', 4:'ink', 5:'underline', 6:'text'}
        for row in annotations:
            annotation = dict(row)
            annotation['annotationType'] = types.get(row['annotationType'], row['annotationType'])
            fields.setdefault('annotations', []).append(annotation)
    return fields


def imported(dst, kind, key):
    return dst.execute('SELECT 1 FROM zotero_imported WHERE kind=? AND id=?', (kind, key)).fetchone() is not None


def mark(dst, kind, key):
    dst.execute('INSERT INTO zotero_imported(kind,id) VALUES(?,?)', (kind, key))


# Unlike the base date, these Desktop fields retain their native sort prefix on NAS import.
TYPE_DATES = {kind: spec['nativeDates'] for kind, spec in duplicates.SCHEMA.items() if 'nativeDates' in spec}


def source_date_values(data):
    return {field: data[field] for field in TYPE_DATES.get(data['itemType'], ()) if field in data}


def remember_source_dates(db, key, data, *, replay=False):
    if data['itemType'] in TYPE_DATES:
        if replay:
            row = db.execute('SELECT data,version FROM items WHERE id=?', (key,)).fetchone()
            if row is None:
                return
            if row[1] == 1:
                current = json.loads(row[0])
                if current.get('key') == key:
                    data = current  # An untouched legacy row may predate the supplied Desktop copy.
        duplicates.ensure_source_dates(db)
        db.execute('INSERT OR IGNORE INTO zotero_source_dates VALUES(?,?)', (key, json.dumps(source_date_values(data))))


def child_metadata(src, library, key, kind='attachment'):
    item = src.execute("SELECT *, ? AS itemType FROM items WHERE libraryID=? AND key=?", (kind, library, key)).fetchone()
    data = metadata(src, item, False, include_children=False)
    if kind == 'annotation':
        row = src.execute('SELECT * FROM itemAnnotations WHERE itemID=?', (item['itemID'],)).fetchone()
        if 'isExternal' in row.keys():
            data['annotationIsExternal'] = bool(row['isExternal'])
    return data


LIVE_FILES = """FROM itemAttachments a JOIN items i USING(itemID)
    LEFT JOIN items p ON p.itemID=a.parentItemID LEFT JOIN itemNotes n ON n.itemID=p.itemID
    LEFT JOIN items grandparent ON grandparent.itemID=n.parentItemID
    WHERE i.libraryID=? AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
    AND coalesce(p.itemID,i.itemID) NOT IN (SELECT itemID FROM deletedItems)
    AND coalesce(n.parentItemID,i.itemID) NOT IN (SELECT itemID FROM deletedItems)"""


def existing_source_files(src, library, aliases, paths, excluded=()):
    for key, path, mime, owner in src.execute('SELECT i.key,a.path,a.contentType,coalesce(grandparent.key,p.key,i.key) ' + LIVE_FILES, (library,)):
        if owner not in excluded and (key in paths or key in aliases):
            yield key, path, mime, aliases.get(key, key), owner


def managed_stamp(root, relative):
    if not relative or not relative.startswith('files/'):
        return None
    try:
        info = confined(root, relative).stat()
    except FileNotFoundError:
        return None
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def pending_file_dependencies(src, dst, library, aliases):
    # Existing children and local removals require no incoming file bytes.
    known = {key for key, in dst.execute("""SELECT id FROM items UNION
        SELECT j.value->>'$.key' FROM items i,json_each(i.data,'$.annotations') j WHERE j.type='object' UNION
        SELECT j.value->>'$.key' FROM items i,json_each(i.data,'$.notes') j WHERE j.type='object'""")}
    if pdf_naming.has_table(dst, 'web_deleted'):
        known.update(k for k, in dst.execute("SELECT key FROM web_deleted WHERE kind='items'"))
    if pdf_naming.has_table(dst, 'zotero_import_values'):
        known.update(k for k, in dst.execute("SELECT value FROM zotero_import_values WHERE field IN ('notes-keys','annotations-keys')"))
    needed = set()
    if pdf_naming.has_table(src, 'itemAnnotations'):
        marks = src.execute("""SELECT i.key,p.key FROM itemAnnotations n JOIN items i USING(itemID)
            JOIN items p ON p.itemID=n.parentItemID WHERE i.libraryID=? AND i.itemID NOT IN (SELECT itemID FROM deletedItems)""", (library,))
        needed.update(parent for key, parent in marks if key not in known)
    if aliases:
        owners = duplicates.desktop_owners(src)
        for key, note, attachment in src.execute("""SELECT i.key,n.note,a.itemID FROM itemNotes n JOIN items i USING(itemID)
                LEFT JOIN itemAttachments a USING(itemID) WHERE i.libraryID=? AND i.itemID NOT IN (SELECT itemID FROM deletedItems)""", (library,)):
            links = aliases.keys() & set(duplicates.note_keys(note, owners))
            if links and (key not in known or attachment is not None) and (
                    not attachment or not duplicates.source_note_seen(dst, key, note, owners)):
                needed.update(links)
        # A note from an earlier partial import may still need its first successful redirect.
        for table, column in [('items', 'id'), ('web_file_data', 'key')]:
            for item_key, raw in dst.execute(f"""SELECT {column},data FROM {table} WHERE instr(data,'"note"') OR
                    instr(data,'"parentItem"') OR instr(data,'"dc:relation"') OR instr(data,'"annotations"')"""):
                data = json.loads(raw)
                for child in [data, *(data.get('notes') or []), *(data.get('annotations') or [])]:
                    if isinstance(child, dict):
                        if child.get('parentItem') in aliases:
                            needed.add(child['parentItem'])
                        scoped = duplicates.stored_note_targets(src, dst, library, owners, child.get('key', item_key), child.get('note'), aliases)
                        needed.update(k[1] if isinstance(k, tuple) else k for k in scoped)
                        related = (child.get('relations') or {}).get('dc:relation', [])
                        for uri in related if isinstance(related, list) else [related]:
                            if isinstance(uri, str) and (m := duplicates.ITEM_URI.fullmatch(uri)) and m[1] in aliases:
                                needed.add(m[1])
    return needed


def file_work(src, dst, library, aliases, paths, plan):
    needed = pending_file_dependencies(src, dst, library, aliases)
    for key, _, _, target, _ in existing_source_files(src, library, aliases, paths, plan.excluded):
        if key not in needed and (plan.index.enabled is True or key in aliases):
            if duplicates.pending_file_metadata(dst, key, target, child_metadata(src, library, key), plan.owners):
                needed.add(key)
    return needed


def verify_source_files(options, src, dst, library, plan):
    aliases = duplicates.attachment_redirects(dst)
    paths = duplicates.managed_paths(dst)
    if not (aliases or paths):
        return {}
    needed = file_work(src, dst, library, aliases, paths, plan)
    verified = {}
    hashes = {}
    for key, path, mime, target, _ in existing_source_files(src, library, aliases, paths, plan.excluded):
        if key not in needed:
            verified[key] = False
            continue
        stored = paths.get(target)
        stamp = managed_stamp(options.data, stored)
        if stamp is None or not (path or '').startswith('storage:'):
            continue
        try:
            dest = confined(options.data, stored)
            if stamp not in hashes:
                with dest.open('rb') as handle:
                    hashes[stamp] = digest_stream(handle)
            with tempfile.TemporaryFile(dir=options.files) as staged:
                relative = safe_name(path[8:])
                name, saved_mime = file_bytes(options, key, relative, mime, staged)
                staged.seek(0)
                spec = {'sha256': digest_stream(staged)}
                if saved_mime == 'application/zip' and name == PurePosixPath(relative).name + '.zip':
                    with zipfile.ZipFile(staged) as archive:
                        spec['snapshotMembers'] = member_digests(zip_members(archive), archive.open)
                if file_matches(dest, hashes[stamp], spec, options.limit):
                    zip_format = ((relative if 'snapshotMembers' in spec else None, mime) if saved_mime == 'application/zip' else None)
                    verified[key] = (target, stored, stamp, zip_format)
        except (OSError, ValueError, RuntimeError, zipfile.BadZipFile, EOFError) as exc:
            print(f'{key}: {exc}', file=sys.stderr)
    return verified


SOURCE_ITEMS = """SELECT i.*, COALESCE(tc.typeName,t.typeName) AS itemType FROM items i
        LEFT JOIN itemTypesCombined tc USING(itemTypeID) LEFT JOIN itemTypes t USING(itemTypeID)
        LEFT JOIN itemAttachments a USING(itemID) LEFT JOIN itemNotes n USING(itemID)
        WHERE i.libraryID=? AND i.itemID NOT IN (SELECT itemID FROM deletedItems) AND
        COALESCE(tc.typeName,t.typeName) <> 'annotation' AND a.parentItemID IS NULL AND n.parentItemID IS NULL
        ORDER BY i.itemID"""


class MountedReferences:
    def __init__(self, src, dst, library, enabled):
        dois = dict(src.execute("""SELECT d.itemID,v.value FROM itemData d JOIN items i USING(itemID)
            JOIN itemDataValues v USING(valueID) LEFT JOIN fieldsCombined fc USING(fieldID) LEFT JOIN fields f USING(fieldID)
            WHERE i.libraryID=? AND coalesce(fc.fieldName,f.fieldName)='DOI'""", (library,)))
        index = duplicates.MatchIndex(dst, enabled)
        identities = {key_of(r['key']): {'itemType': r['itemType'], 'DOI': dois.get(r['itemID'])}
                      for r in src.execute(SOURCE_ITEMS, (library,))}
        owners = duplicates.desktop_owners(src)
        history = duplicates.desktop_replacements(src, library, owners)
        matches = index.plan(identities, history=history, details=False)
        excluded = {key for key, match in matches.items() if not match['target']}
        excluded.update(key for key, identity in identities.items() if key not in matches
                        and identity['itemType'] not in duplicates.CHILD_TYPES and (key in index.reserved or key in index.aliases))
        self.index, self.matches, self.excluded = index, matches, excluded
        self.keys, self.owners, self.history = identities.keys(), owners, history
        self.note_scope = partial(duplicates.stored_note_targets, src, dst, library, owners)


def accepts_placeholder(data, key, owner):
    return (not data.get('deleted') and data.get('itemType') == 'attachment'
            and (data.get('parentItem') or key) == owner)


def copy_metadata(src, dst, library, counts, duplicate_mode, enabled, options, verified, recheck, plan):
    table_names = {r[0] for r in src.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    visible = 'WHERE collectionID NOT IN (SELECT collectionID FROM deletedCollections)' if 'deletedCollections' in table_names else ''
    # Traverse roots first, ignoring descendants of trashed collections as Zotero does.
    collections = src.execute(f'''WITH RECURSIVE live AS (SELECT * FROM collections {visible}),
        tree(id, key, name, parent) AS (
        SELECT collectionID,key,collectionName,NULL FROM live WHERE libraryID=? AND parentCollectionID IS NULL
        UNION ALL SELECT c.collectionID,c.key,c.collectionName,p.key FROM live c JOIN tree p ON p.id=c.parentCollectionID WHERE c.libraryID=?)
        SELECT key,name,parent FROM tree''', (library, library))
    for key, name, parent in collections:
        key_of(key)
        if imported(dst, 'collection', key) or dst.execute('SELECT 1 FROM collections WHERE id=?', (key,)).fetchone():
            continue
        if parent and not imported(dst, 'collection', parent):
            continue
        dst.execute('INSERT INTO collections(id,name,parent_id) VALUES(?,?,(SELECT id FROM collections WHERE id=?))', (key, name, parent))
        mark(dst, 'collection', key)
        counts['collections'] += 1

    index, matches, excluded = plan.index, plan.matches, plan.excluded
    file_aliases = duplicates.attachment_redirects(dst)
    held = set()
    paths = duplicates.managed_paths(dst)
    # The write lock protects the mapping. Recheck the path and identity after hashing outside it.
    checked = {}
    if recheck:
        idle = {key for key, stamp in verified.items() if stamp is False}
        if idle and idle & file_work(src, dst, library, file_aliases, paths, plan):
            raise ImportProblem('File dependencies changed during verification. Retry the import.')
    for key, source_path, _, target, owner in existing_source_files(src, library, file_aliases, paths):
        if owner in excluded or verified.get(key) is False:
            held.add(key)
            file_aliases.pop(key, None)
            continue
        stored = paths.get(target)
        evidence = verified.get(key)
        if stored and evidence and evidence[:3] == (target, stored, managed_stamp(options.data, stored)):
            if evidence[3]:
                record_zip_format(dst, target, *evidence[3], preserve=True)
            checked[key] = target
            continue
        held.add(key)
        file_aliases.pop(key, None)
        if (source_path or '').startswith('storage:'):
            counts['attachment_errors'] += 1
            print(f'{key}: source file could not be verified against attachment {target}', file=sys.stderr)
        else:
            counts['linked_or_unstored'] += 1
    if {key for key, stamp in verified.items() if stamp} - checked.keys() - held:
        raise ImportProblem('An attachment was removed during verification. Retry the import.')
    redirects = index.redirects(matches, file_aliases, plan.owners)
    for key, target in checked.items():
        if key not in file_aliases and enabled is not True:
            continue
        incoming = child_metadata(src, library, key)
        duplicates.remember_file(dst, key, target, incoming, redirects=redirects, owners=plan.owners)
    if plan.owners != {'1'}:
        # A verified no-op file needs no remote bytes to recover a matching legacy note.
        for key, _, _, target, owner in existing_source_files(src, library, duplicates.attachment_redirects(dst), paths, excluded):
            if key not in checked and verified.get(key) is not False:
                continue
            if not imported(dst, 'attachment', key) or duplicates.stored_order(dst, target):
                continue
            raw = src.execute('SELECT note FROM itemNotes JOIN items USING(itemID) WHERE libraryID=? AND key=?', (library, key)).fetchone()
            if raw and raw[0]:
                row = dst.execute("""SELECT coalesce(f.data->>'$.note',i.data->>'$.note') FROM attachments a
                    LEFT JOIN web_file_data f ON f.key=a.id LEFT JOIN items i ON i.id=a.id WHERE a.id=?""", (target,)).fetchone()
                if row:
                    duplicates.recover_note_accounts(dst, target, raw[0], row[0], plan.owners, redirects)
    duplicates.route_stored_file_links(dst, {key: file_aliases[key] for key in checked.keys() & file_aliases.keys()}, plan.note_scope)
    targets = {}
    tombstones = ({r[0] for r in dst.execute("SELECT key FROM web_deleted WHERE kind='items'")}
                  if pdf_naming.has_table(dst, 'web_deleted') else set())
    invalid_parents = {key for key, in dst.execute("""SELECT id FROM items WHERE
        coalesce(json_extract(data,'$.itemType'),'')!='attachment' OR coalesce(json_extract(data,'$.deleted'),0)""")}
    invalid_parents.update(tombstones)
    invalid_parents.update(key for key, in dst.execute("SELECT id FROM zotero_imported WHERE kind='attachment'") if key not in paths)
    for item in src.execute(SOURCE_ITEMS, (library,)):
        key = item['key']
        if key not in matches and (key in index.reserved or key in index.aliases):
            if key in index.tracked and item['itemType'] == 'note' and plan.owners != {'1'}:
                stored = dst.execute("SELECT json_extract(data,'$.note') FROM items WHERE id=?", (key,)).fetchone()
                raw = src.execute('SELECT note FROM itemNotes WHERE itemID=?', (item['itemID'],)).fetchone()
                if stored and raw:
                    duplicates.recover_note_accounts(dst, key, raw[0], stored[0], plan.owners, redirects)
            continue
        fields = metadata(src, item, 'itemAnnotations' in table_names)
        if fields.get('annotations'):
            owner = matches.get(key, {}).get('target', key)
            for parent in {a['parentItem'] for a in fields['annotations']} - paths.keys() - invalid_parents:
                if parent in index.reserved and parent not in file_aliases:
                    row = dst.execute('SELECT data FROM items WHERE id=?', (parent,)).fetchone()
                    if row and not accepts_placeholder(json.loads(row[0]), parent, owner):
                        held.add(parent)
            fields['annotations'] = [a for a in fields['annotations'] if a['parentItem'] not in held
                                     and file_aliases.get(a['parentItem'], a['parentItem']) not in invalid_parents]
        redirected_annotations = set()
        for annotation in fields.get('annotations', []):
            parent = annotation.get('parentItem')
            if parent in file_aliases:
                annotation['parentItem'] = file_aliases[parent]
                redirected_annotations.add(annotation['key'])
        if key in plan.history:
            duplicates.include_history(fields, plan.history[key] - plan.keys)
        original_notes = {n['key']: n.get('note') for n in fields.get('notes', [])} if plan.owners != {'1'} else {}
        for entry in [fields, *fields.get('notes', [])]:
            original = entry.get('note')
            duplicates.rewrite_note(entry, redirects)
            if key not in matches:
                duplicates.remember_note_accounts(dst, entry['key'], original, plan.owners, entry.get('note'))
        match = matches.get(key)
        if match:
            targets[key] = match['target']
            if not match['target']:
                outcome = 'preserved_deletions' if match['reason'] == 'deleted' else 'ambiguous_duplicates'
                counts[outcome] = counts.get(outcome, 0) + 1
                continue
            enrich = enabled is True and duplicate_mode == 'fill-missing'
            if key == match['target'] and key in index.tracked:
                remember_source_dates(dst, key, fields, replay=True)
            changed = duplicates.apply_match(dst, fields, match, duplicate_mode, enrich=enrich)
            if enrich or match.get('baseline'):
                for c, in src.execute('SELECT c.key FROM collectionItems ci JOIN collections c USING(collectionID) WHERE ci.itemID=?', (item['itemID'],)):
                    if match.get('baseline'):
                        duplicates.remember(dst, key, 'collections', [c])
                    elif imported(dst, 'collection', c) and duplicates.add_collection(dst, key, match['target'], c):
                        changed.append('collections')
            outcome = 'filled_duplicate_records' if changed else 'skipped_duplicates'
            counts[outcome] = counts.get(outcome, 0) + 1
            # Older CLI imports store child notes and annotations in the parent JSON.
            # Import only previously unseen child keys into the matched reference.
            local = json.loads(dst.execute('SELECT data FROM items WHERE id=?', (match['target'],)).fetchone()[0])
            embedded_notes = {n.get('key'): n.get('note') for n in local.get('notes', []) if isinstance(n, dict)} if original_notes else {}
            for group, kind in [('notes', 'note'), ('annotations', 'annotation')]:
                known = {c.get('key') for c in local.get(group, []) if isinstance(c, dict)}
                known.update(duplicates.previous(dst, key, group + '-keys'))
                if match.get('baseline'):
                    # Old mounted snapshots had no child-key history. Preserve local removals.
                    known.update(child['key'] for child in fields.get(group, []))
                for child in fields.get(group, []):
                    child_key = key_of(child['key'])
                    if kind == 'note' and child_key in original_notes and (child_key in known or child_key in index.reserved):
                        row = dst.execute("SELECT json_extract(data,'$.note') FROM items WHERE id=?", (child_key,)).fetchone()
                        stored = row[0] if row else embedded_notes.get(child_key)
                        duplicates.recover_note_accounts(dst, child_key, original_notes[child_key], stored, plan.owners, redirects)
                    if child_key in known:
                        continue
                    if child_key in index.reserved:
                        if child_key not in redirected_annotations or child_key in tombstones or dst.execute('SELECT 1 FROM items WHERE id=?',(child_key,)).fetchone():
                            continue
                    data = child_metadata(src, library, child_key, kind)
                    duplicates.remember_note_accounts(dst, child_key, data.get('note'), plan.owners, child.get('note'))
                    data.update(child, parentItem=child.get('parentItem') or match['target'])
                    dst.execute('INSERT INTO items(id,data,updated) VALUES(?,?,?)',
                                (child_key, json.dumps(data, ensure_ascii=False), data['dateModified']))
                    dst.execute("INSERT OR IGNORE INTO zotero_imported VALUES('item',?)", (child_key,))
                    index.reserved.add(child_key)
                duplicates.remember(dst, key, group + '-keys', [''] + [child['key'] for child in fields.get(group, [])])
            continue
        dst.execute('INSERT INTO items(id,data,updated,version) VALUES(?,?,?,1)', (key, json.dumps(fields, ensure_ascii=False), fields['dateModified']))
        mark(dst, 'item', key)
        duplicates.remember_metadata(dst, key, fields)
        if fields['itemType'] not in duplicates.CHILD_TYPES:
            for group in ('notes', 'annotations'):
                duplicates.remember(dst, key, group + '-keys', [''] + [child['key'] for child in fields.get(group, [])])
        remember_source_dates(dst, key, fields)
        for c, in src.execute('SELECT c.key FROM collectionItems ci JOIN collections c USING(collectionID) WHERE ci.itemID=?', (item['itemID'],)):
            if imported(dst, 'collection', c):
                duplicates.add_collection(dst, key, key, c)
        counts['items'] += 1
    return targets, redirects


def publish_import_file(files, staged, key, digest):
    """Install a private staging inode without overwriting an unmanaged file."""
    stem = f'import-{key}-{digest}'
    name = stem
    while True:
        try:
            os.link(staged, files / name)
            return 'files/' + name
        except FileExistsError:
            name = stem + '-' + uuid4().hex


def finish_pdf_naming(dst, root, keys, owners):
    for entry in pdf_naming.drain(dst, root)['errors']:
        key = entry['key']
        owner = dst.execute('SELECT item_id FROM attachments WHERE id=?', (key,)).fetchone()
        if key in keys or (owner and owner[0] in owners):
            raise ImportProblem(f"Import saved. File placement failed for {key}: {entry['error']}")


def record_zip_format(dst, key, primary, content_type, *, preserve=False):
    """Distinguish a packaged website from an ordinary ZIP when exporting back to Desktop."""
    dst.execute("""CREATE TABLE IF NOT EXISTS zotero_zip_formats(
        id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE, primaryPath TEXT, contentType TEXT)""")
    action = 'IGNORE' if preserve else 'REPLACE'
    dst.execute(f'INSERT OR {action} INTO zotero_zip_formats VALUES(?,?,?)', (key, primary, content_type))


def copy_files(options, src, dst, library, counts, rename_pdfs, targets, enabled, plan, redirects):
    source_keys = set()
    shared_parents = set(targets.values()) if enabled is not False else set()
    copies = duplicates.FileCopies(dst, shared_parents, lambda rel: confined(options.data, rel))
    file_aliases = duplicates.attachment_redirects(dst)
    records = src.execute(f'''SELECT i.key, COALESCE(p.key,i.key) AS parent, a.path,a.linkMode,a.contentType,coalesce(grandparent.key,p.key,i.key)
        {LIVE_FILES}
        ORDER BY COALESCE(p.key,i.key) IN (SELECT value FROM json_each(?)), i.itemID''',
        (library, json.dumps([k for k, target in targets.items() if target and target != k])))
    deleted = ({r[0] for r in dst.execute("SELECT key FROM web_deleted WHERE kind='items'")}
               if pdf_naming.has_table(dst, 'web_deleted') else set())
    for key, parent, path, mode, mime, owner in records:
        if owner in plan.excluded:
            continue
        source_keys.add(key_of(key))
        if key in deleted or key in file_aliases:
            continue
        tracked = imported(dst, 'item', parent)
        parent = targets.get(parent, parent)
        if not tracked or not dst.execute("SELECT 1 FROM items WHERE id=? AND NOT coalesce(json_extract(data,'$.deleted'),0)", (parent,)).fetchone():
            continue
        if imported(dst, 'attachment', key) or dst.execute('SELECT 1 FROM attachments WHERE id=?', (key,)).fetchone():
            continue
        if mode not in (0, 1) or not (path or '').startswith('storage:'):
            counts['linked_or_unstored'] += 1
            continue
        try:
            relative = safe_name(path[8:])
            mime = mime or mimetypes.guess_type(relative)[0] or 'application/octet-stream'
            with tempfile.NamedTemporaryFile(dir=options.files, delete=False) as tmp:
                staged = Path(tmp.name)
            try:
                with staged.open('wb') as f:
                    source_mime = mime
                    name, mime = file_bytes(options, key, relative, mime, f)
                # Address by content so an interrupted import can safely reuse its file.
                with staged.open('rb') as f:
                    digest = digest_stream(f)
                candidate = copies.find(parent, staged.stat().st_size, digest)
                with dst:
                    dst.execute('BEGIN IMMEDIATE')
                    if not dst.execute("SELECT 1 FROM items WHERE id=? AND NOT coalesce(json_extract(data,'$.deleted'),0)", (parent,)).fetchone():
                        continue
                    if imported(dst, 'attachment', key) or dst.execute('SELECT 1 FROM attachments WHERE id=?', (key,)).fetchone():
                        continue
                    if parent in shared_parents and copies.version != dst.execute('PRAGMA data_version').fetchone()[0]:
                        raise ImportProblem('Library changed during file comparison. Retry the import.')
                    row = dst.execute('SELECT data FROM items WHERE id=?', (key,)).fetchone()
                    placeholder = json.loads(row[0]) if row else None
                    if placeholder is not None and not accepts_placeholder(placeholder, key, parent):
                        continue
                    if candidate:
                        target, stored, stamp = candidate
                        if managed_stamp(options.data, stored) != stamp:
                            raise ImportProblem('Attachment changed during file comparison. Retry the import.')
                        if mime == 'application/zip':
                            packed = name == PurePosixPath(relative).name + '.zip'
                            record_zip_format(dst, target, relative if packed else None, source_mime, preserve=True)
                        incoming = child_metadata(src, library, key)
                        aliases = duplicates.note_redirects({key: target}, plan.owners)
                        duplicates.remember_file(dst, key, target, placeholder, incoming, redirects={**redirects, **aliases}, owners=plan.owners)
                        duplicates.route_stored_file_links(dst, {key: target}, plan.note_scope)
                        if placeholder is not None:
                            dst.execute('DELETE FROM items WHERE id=?', (key,))
                        redirects.update(aliases)
                        continue
                    managed = publish_import_file(options.files, staged, key, digest)
                    try:
                        dst.execute('INSERT INTO attachments(id,item_id,name,mime,path) VALUES(?,?,?,?,?)', (key, parent, name, mime, managed))
                        if mime.lower() == 'application/pdf':
                            pdf_naming.queue_import(dst, key, rename_pdfs)
                        if mime == 'application/zip':
                            packed = name == PurePosixPath(relative).name + '.zip'
                            record_zip_format(dst, key, relative if packed else None, source_mime)
                        duplicates.remember_file(dst, key, key, child_metadata(src, library, key),
                                                 redirects=redirects, initial_copy=placeholder is None, owners=plan.owners)
                    except BaseException:
                        (options.data / managed).unlink(missing_ok=True)
                        raise
                    copies.added(parent, key, managed)
                    counts['attachments'] += 1
            finally:
                staged.unlink(missing_ok=True)
        except FileNotFoundError:
            counts['missing_files'] += 1
            print(f'{key}: stored attachment unavailable', file=sys.stderr)
        except (OSError, ValueError, RuntimeError, zipfile.BadZipFile, EOFError) as exc:
            counts['attachment_errors'] += 1
            print(f'{key}: {exc}', file=sys.stderr)
    return source_keys


@contextlib.contextmanager
def mounted_transfer(root):
    # One advisory SQLite lock per transfer allows concurrent importers. The server
    # only needs read access to probe it. A crashed importer leaves an unlocked file.
    with tempfile.NamedTemporaryFile(dir=root, prefix='.mounted-import-', suffix='.sqlite') as marker:
        os.fchmod(marker.fileno(), 0o644)  # Empty coordination file; contains no library data.
        with contextlib.closing(sqlite3.connect(marker.name)) as barrier:
            barrier.execute('BEGIN EXCLUSIVE')
            yield


def run(opts):
    opts.source = opts.source.resolve()
    opts.data = opts.data.resolve()
    if opts.source.is_relative_to(opts.data) or opts.data.is_relative_to(opts.source):
        raise ImportProblem('source and application data must be separate directories')
    if opts.webdav_dir:
        opts.webdav_dir = opts.webdav_dir.resolve(strict=True)
        if opts.webdav_dir.is_relative_to(opts.data) or opts.data.is_relative_to(opts.webdav_dir):
            raise ImportProblem('WebDAV and application data must be separate directories')
    opts.headers = dav_headers(opts.webdav_url)
    if opts.max_file_mib < 1:
        raise ImportProblem('--max-file-mib must be positive')
    opts.limit = opts.max_file_mib * 1024 * 1024
    source_db = confined(opts.source, 'zotero.sqlite')
    if not source_db.is_file():
        raise ImportProblem('source must contain zotero.sqlite from a closed library')
    for suffix in ('-wal', '-journal'):
        journal = source_db.with_name(source_db.name + suffix)
        if journal.exists() and journal.stat().st_size:
            raise ImportProblem('source has a non-empty SQLite journal; close Zotero and recopy its data directory')
    app_db = confined(opts.data, 'library.sqlite')
    if not app_db.is_file() or app_db.samefile(source_db):
        raise ImportProblem('start the application once to initialize library.sqlite in a separate data directory')
    with contextlib.closing(sqlite3.connect(source_db.as_uri() + '?mode=ro&immutable=1', uri=True)) as src, \
            contextlib.closing(sqlite3.connect(app_db.as_uri() + '?mode=rw', uri=True, timeout=30)) as dst, \
            mounted_transfer(opts.data):
        src.row_factory = sqlite3.Row
        src.execute('PRAGMA trusted_schema=OFF')
        dst.execute('PRAGMA foreign_keys=ON')
        required = {'collections', 'memberships', 'items', 'attachments'}
        if not required.issubset({r[0] for r in dst.execute("SELECT name FROM sqlite_master WHERE type='table'")}):
            raise ImportProblem('destination does not contain an initialized NAS library schema')
        library = src.execute("SELECT libraryID FROM libraries WHERE type='user'").fetchone()
        if not library:
            raise ImportProblem('source has no personal library')
        opts.files = confined(opts.data, 'files')
        opts.files.mkdir(exist_ok=True)
        counts = dict(collections=0, items=0, attachments=0, linked_or_unstored=0, missing_files=0, attachment_errors=0)
        pdf_naming.initialize(dst)
        rename_pdfs = bool(dst.execute('SELECT enabled FROM pdf_naming_settings WHERE id=1').fetchone()[0])
        before = dst.execute('PRAGMA data_version').fetchone()[0]
        mode, enabled = duplicates.policy(dst, getattr(opts, 'duplicates', None))
        plan = MountedReferences(src, dst, library[0], enabled)
        verified = verify_source_files(opts, src, dst, library[0], plan)
        with dst:
            dst.execute('BEGIN IMMEDIATE')
            recheck = dst.execute('PRAGMA data_version').fetchone()[0] != before
            dst.execute('CREATE TABLE IF NOT EXISTS zotero_imported (kind TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(kind,id))')
            if recheck:
                mode, enabled = duplicates.policy(dst, getattr(opts, 'duplicates', None))
                plan = MountedReferences(src, dst, library[0], enabled)
            targets, redirects = copy_metadata(src, dst, library[0], counts, mode, enabled, opts, verified, recheck, plan)
        source_keys = copy_files(opts, src, dst, library[0], counts, rename_pdfs, targets, enabled, plan, redirects)
        finish_pdf_naming(dst, opts.data, source_keys, set(targets.values()))
        return counts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True, help='read-only copy containing zotero.sqlite and storage/')
    parser.add_argument('--data', type=Path, default=Path(os.getenv('APP_DATA', '/data')), help='initialized application data directory')
    parser.add_argument('--duplicates', choices=duplicates.MODES,
                        help='override the library deduplication setting with the legacy skip or fill-missing policy')
    location = parser.add_mutually_exclusive_group()
    location.add_argument('--webdav-dir', type=Path, help='directory containing Zotero <key>.zip files')
    location.add_argument('--webdav-url', help='HTTPS WebDAV collection containing <key>.zip files')
    parser.add_argument('--max-file-mib', type=int, default=1024, help='maximum input and uncompressed payload per attachment (default 1024 MiB)')
    try:
        counts = run(parser.parse_args())
    except (OSError, ValueError, sqlite3.Error) as exc:
        parser.exit(2, f'Import failed: {exc}\n')
    print(json.dumps(counts))
    return 1 if counts['attachment_errors'] or counts['missing_files'] else 0


if __name__ == '__main__':
    sys.exit(main())
