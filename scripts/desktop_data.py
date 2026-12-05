"""Read Zotero Desktop records and handle managed files for the Web Library and Desktop exports."""
import base64
import binascii
import hashlib
import json
import os
from pathlib import PurePosixPath
import re
import stat
import unicodedata
import zipfile
from uuid import uuid4

import import_duplicates as duplicates
import pdf_naming

TYPE_DATES = {kind: spec['nativeDates'] for kind, spec in duplicates.SCHEMA.items() if 'nativeDates' in spec}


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


def portable_path_error(names, *, case_insensitive=True, windows_names=True):
    """Check path topology and the selected destination's filename restrictions."""
    seen = {}
    for name in names:
        parts = PurePosixPath(name).parts
        for index, part in enumerate(parts):
            if windows_names and (re.search(r'[<>:"|?*]', part) or part.endswith((' ', '.'))
                    or re.fullmatch(r'(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])(?: *\..*)?', part, re.I)
                    or len(part.encode()) > 255):
                return 'has a nonportable filename'
            component = parts[:index + 1]
            normalized = unicodedata.normalize('NFC', '/'.join(component))
            key = normalized.casefold() if case_insensitive else normalized
            directory = index + 1 < len(parts)
            if key in seen and (not directory or seen[key] != (component, True)):
                previous, previous_directory = seen[key]
                if previous == component and previous_directory != directory:
                    return 'paths collide between a file and a directory'
                if unicodedata.normalize('NFC', '/'.join(previous)) == normalized:
                    return 'paths collide after Unicode normalization'
                return 'paths collide on a case-insensitive filesystem'
            seen[key] = (component, directory)
    return None


def confined(root, relative):
    path = root / safe_name(relative)
    if not path.resolve().is_relative_to(root.resolve()):
        raise ImportProblem('attachment points outside the selected directory')
    return path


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
            raise ImportProblem('attachment exceeds the file size limit')
        if digest is not None:
            digest.update(chunk)
        writer.write(chunk)
    return size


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


def snapshot_zip(entries, open_file, writer, limit, *, escape_marker=False):
    hashes = {}
    size = 0
    with zipfile.ZipFile(writer, 'w', zipfile.ZIP_DEFLATED) as out:
        for name, source in entries.items():
            digest = hashlib.sha256()
            # A literal filename ending in Zotero's WebDAV escape marker needs escaping itself.
            member = base64.b64encode(name.encode()).decode() + '%ZB64' if escape_marker and name.endswith('%ZB64') else name
            with open_file(source) as reader, out.open(member, 'w') as dest:
                size += bounded_copy(reader, dest, limit - size, digest=digest)
            hashes[name] = digest.hexdigest()
    return hashes


def metadata(src, item):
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
    if item['itemType'] in ('note', 'attachment'):
        attached_note = src.execute('SELECT note, title FROM itemNotes WHERE itemID=?', (item_id,)).fetchone()
        if attached_note:
            fields['note'] = attached_note['note'] or ''
            if item['itemType'] == 'note':
                fields['title'] = attached_note['title'] or ''
    fields.update(key=item['key'], itemType=item['itemType'], creators=creators, tags=tags,
                  dateAdded=item['dateAdded'].replace(' ', 'T') + 'Z', dateModified=item['dateModified'].replace(' ', 'T') + 'Z')
    fields.setdefault('title', fields.get('caseName') or fields.get('nameOfAct') or fields.get('subject') or item['key'])
    return fields


def mark(dst, kind, key):
    dst.execute('INSERT INTO zotero_imported(kind,id) VALUES(?,?)', (kind, key))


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


def managed_stamp(root, relative):
    if not relative or not relative.startswith('files/'):
        return None
    try:
        info = confined(root, relative).stat()
    except FileNotFoundError:
        return None
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def publish_import_file(root, staged, key, digest, created):
    """Install a private staging inode without overwriting an unmanaged file."""
    stem = f'import-{key}-{digest}'
    name = stem
    with staged.open('rb') as data, pdf_naming.parent_fd(root, 'files/' + stem) as (directory, _):
        os.fsync(data.fileno())
        while True:
            if pdf_naming.entry(directory, name) is not None:
                name = stem + '-' + uuid4().hex
                continue
            created.plan(key, digest, name, os.fstat(data.fileno()))
            try:
                os.link(staged, name, dst_dir_fd=directory)
                break
            except FileExistsError:
                created.occupied(name)
                name = stem + '-' + uuid4().hex
        relative = 'files/' + name
        # The hardlink changes ctime. Take the receipt from the pinned source
        # inode before fsync so a directory-sync failure uses the same rollback.
        created.append((relative, os.fstat(data.fileno())))
        os.fsync(directory)
        return relative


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
