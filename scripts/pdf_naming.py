#!/usr/bin/env python3
"""Organize managed source files on the local bind mount. SQLite remains authoritative for attachment identity."""

import argparse
from contextlib import contextmanager
import errno
import hashlib
import json
import mimetypes
import os
from pathlib import Path
import re
import sqlite3
import stat
import unicodedata
import zipfile


ITEM_TYPES = json.loads((Path(__file__).resolve().parents[1] / 'server' / 'web-schema.json').read_text())['itemTypes']
NATIVE_CITATIONS = {
    kind: (spec.get('titleField', 'title'), next((f for f, base in spec.get('baseFields', {}).items() if base == 'date'), 'date'))
    for kind, spec in ITEM_TYPES.items()
}


class NamingError(ValueError):
    pass


@contextmanager
def locked(db):
    db.execute('BEGIN IMMEDIATE')
    try:
        yield
        db.commit()
    except BaseException:
        db.rollback()
        raise


def has_table(db, name):
    return (
        db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone()
        is not None
    )


_ACTIVE_UPLOADS = (Path(__file__).resolve().parents[1] / 'server' / 'active-file-uploads.sql').read_text()


def pending_file_writes(db, key=None):
    if not has_table(db, 'web_uploads'):
        return set()
    if key is not None:
        return {row[0] for row in db.execute('SELECT item FROM (' + _ACTIVE_UPLOADS + ') WHERE item=? LIMIT 1', (key,))}
    return {row[0] for row in db.execute(_ACTIVE_UPLOADS)}


# Generic transport types are common for bibliographies, office files and research data.
# Recover their document format from the supplied filename, never from a private staging suffix.
DOCUMENT_SUFFIXES = {
    'bib', 'bibtex', 'ris', 'enw', 'nbib', 'rdf', 'csl', 'tex', 'latex', 'md', 'rst', 'txt', 'log',
    'csv', 'tsv', 'json', 'jsonl', 'ipynb', 'xml', 'yaml', 'yml', 'html', 'htm', 'xhtml', 'pdf', 'epub',
    'doc', 'docx', 'docm', 'rtf', 'odt', 'ods', 'odp', 'odg', 'xls', 'xlsx', 'xlsm', 'ppt', 'pptx',
    'pptm', 'pages', 'numbers', 'key', 'wpd', 'djvu', 'djv', 'mobi', 'azw', 'azw3', 'fb2',
}
GENERIC_TYPES = {'', 'application/octet-stream', 'binary/octet-stream', 'text/plain'}
OPAQUE_TYPES = {'application/zip', 'application/x-zip-compressed', 'application/gzip',
                'application/x-tar', 'application/x-7z-compressed', 'application/vnd.rar'}
OFFICE_TYPES = ('application/vnd.openxmlformats-', 'application/vnd.oasis.opendocument.',
                'application/vnd.ms-word', 'application/vnd.ms-excel', 'application/vnd.ms-powerpoint',
                'application/vnd.apple.pages', 'application/vnd.apple.numbers', 'application/vnd.apple.keynote', 'application/x-iwork-')


def source_kind(name, mime):
    media = (mime or '').partition(';')[0].strip().lower()
    suffix = Path(name or '').suffix.lower().lstrip('.')
    if suffix in ('zip', 'gz', 'tar', 'bz2', 'xz', '7z', 'rar') or media.startswith(('image/', 'audio/', 'video/', 'font/')):
        return None
    if media in GENERIC_TYPES or media in OPAQUE_TYPES:
        guessed = mimetypes.guess_type('file.' + suffix)[0] if suffix else None
        if media in OPAQUE_TYPES and not (guessed == 'application/epub+zip' or (guessed or '').startswith(OFFICE_TYPES)):
            return None
        if suffix in DOCUMENT_SUFFIXES or (guessed or '').startswith('text/'):
            if guessed == 'text/plain' and suffix == 'txt':
                return guessed
            return guessed if guessed and guessed not in GENERIC_TYPES and guessed not in OPAQUE_TYPES else suffix
    if media.startswith(('text/', *OFFICE_TYPES)) or media.endswith(('+xml', '+json')):
        return media
    if media in ('application/pdf', 'application/epub+zip', 'application/json', 'application/xml',
                 'application/msword', 'application/rtf', 'application/postscript'):
        return media
    return suffix if suffix in DOCUMENT_SUFFIXES else None


ENQUEUE = """
    INSERT INTO pdf_naming_originals(id,name) VALUES(NEW.id,NEW.name)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name {when_changed};
    INSERT INTO pdf_naming_queue(id,enabled) SELECT NEW.id,enabled FROM pdf_naming_settings WHERE id=1
        ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,existing=0;
"""


def initialize(db):
    """Install enqueue triggers before accepting library writes. No nested/implicit commit."""
    with locked(db):
        # A naming worker can open an existing library before the API tables are initialized.
        db.execute(
            'CREATE TABLE IF NOT EXISTS web_file_data(key TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,data TEXT NOT NULL CHECK(json_valid(data)))'
        )
        if not has_table(db, 'pdf_naming_settings'):
            initialize_pdf_schema(db)
        initialize_document_formats(db)
        initialize_native_citations(db)


def initialize_pdf_schema(db):
    db.execute(
        'CREATE TABLE pdf_naming_settings(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL CHECK(enabled IN(0,1)))'
    )
    db.execute(
        "INSERT INTO pdf_naming_settings SELECT 1, NOT EXISTS(SELECT 1 FROM attachments WHERE lower(mime)='application/pdf')"
    )
    db.execute(
        'CREATE TABLE pdf_naming_originals(id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,name TEXT NOT NULL)'
    )
    db.execute(
        'CREATE TABLE pdf_naming_queue(id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,enabled INTEGER NOT NULL,existing INTEGER NOT NULL DEFAULT 0)'
    )
    db.execute(
        'CREATE TABLE pdf_naming_moves(id TEXT PRIMARY KEY,source TEXT NOT NULL,target TEXT NOT NULL UNIQUE,enabled INTEGER NOT NULL,dev INTEGER NOT NULL,ino INTEGER NOT NULL)'
    )
    db.execute(
        'CREATE TABLE pdf_naming_cleanup(path TEXT PRIMARY KEY,id TEXT NOT NULL,target TEXT NOT NULL,dev INTEGER NOT NULL,ino INTEGER NOT NULL)'
    )


def initialize_document_formats(db):
    if db.execute("SELECT 1 FROM sqlite_schema WHERE name='source_sibling_attachments_added'").fetchone():
        return
    # Earlier workers distinguished a designated primary from its supplements.
    # Reuse the saved original basenames and retire their enqueue triggers.
    for name in ('pdf_naming_new', 'pdf_naming_replaced', 'source_document_new', 'source_document_replaced',
                 'source_naming_new', 'source_naming_replaced', 'source_citation_changed'):
        db.execute('DROP TRIGGER IF EXISTS ' + name)
    db.execute("CREATE INDEX IF NOT EXISTS source_naming_item_parent ON items(json_extract(data,'$.parentItem'))")
    db.execute("CREATE INDEX IF NOT EXISTS source_naming_overlay_parent ON web_file_data(json_extract(data,'$.parentItem'))")
    db.execute('''CREATE TABLE pdf_naming_waiters(path TEXT NOT NULL,
        id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE, PRIMARY KEY(path,id))''')
    # Match the Web API's effective parent, including legacy metadata overlays.
    # Each branch can look up a parent's children through an index.
    db.execute("""CREATE VIEW source_naming_children(id,owner) AS
        SELECT key,json_extract(data,'$.parentItem') FROM web_file_data
            WHERE json_type(data,'$.parentItem') IS NOT NULL
        UNION ALL SELECT i.id,json_extract(i.data,'$.parentItem') FROM items i
            WHERE json_type(i.data,'$.parentItem') IS NOT NULL AND NOT EXISTS
                (SELECT 1 FROM web_file_data f WHERE f.key=i.id AND json_type(f.data,'$.parentItem') IS NOT NULL)
        UNION ALL SELECT a.id,a.item_id FROM attachments a
            WHERE NOT EXISTS (SELECT 1 FROM items i WHERE i.id=a.id AND json_type(i.data,'$.parentItem') IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM web_file_data f WHERE f.key=a.id AND json_type(f.data,'$.parentItem') IS NOT NULL)""")
    db.execute("CREATE TRIGGER source_document_new AFTER INSERT ON attachments BEGIN " + ENQUEUE.format(when_changed='') + " END")
    # A content replacement can reuse the current citation filename. In that
    # case keep the original source name that supplied its edition suffix.
    replaced = ENQUEUE.format(when_changed='WHERE NEW.name IS NOT OLD.name')
    db.execute("""CREATE TRIGGER source_document_replaced AFTER UPDATE OF path ON attachments
        WHEN OLD.path!=NEW.path AND instr(substr(NEW.path,7),'/')=0 BEGIN """ + replaced + ' END')

    def requeue(event, trigger, owners, when='1'):
        files = 'SELECT a.id FROM source_naming_children c JOIN attachments a ON a.id=c.id WHERE c.owner IN (' + owners + ')'
        db.execute(f"""CREATE TRIGGER source_sibling_{trigger} AFTER {event}
            WHEN (SELECT enabled FROM pdf_naming_settings WHERE id=1) AND ({when})
            BEGIN
              INSERT INTO pdf_naming_queue(id,enabled,existing) SELECT id,1,1 FROM ({files}) WHERE true
                ON CONFLICT(id) DO NOTHING;
              UPDATE pdf_naming_moves SET enabled=-1 WHERE id IN ({files});
            END""")

    requeue('INSERT ON attachments', 'attachments_added', 'NEW.item_id,(SELECT owner FROM source_naming_children WHERE id=NEW.id)')
    requeue('DELETE ON attachments', 'attachments_removed', 'OLD.item_id')
    requeue('UPDATE OF item_id,mime ON attachments', 'attachments_changed',
            'OLD.item_id,NEW.item_id,(SELECT owner FROM source_naming_children WHERE id=NEW.id)',
            'OLD.item_id IS NOT NEW.item_id OR OLD.mime IS NOT NEW.mime')
    requeue('UPDATE OF name ON pdf_naming_originals', 'original_changed',
            '(SELECT owner FROM source_naming_children WHERE id=NEW.id)', 'OLD.name IS NOT NEW.name')
    for table, key in [('items', 'id'), ('web_file_data', 'key')]:
        for event, sides in [('INSERT', ['NEW']), ('DELETE', ['OLD']), ('UPDATE OF data', ['OLD', 'NEW'])]:
            owners = [f"json_extract({side}.data,'$.parentItem')" for side in sides]
            current = sides[-1] + '.' + key
            owners.append(f'(SELECT item_id FROM attachments WHERE id={current})')
            if table == 'items':
                owners.append(current)  # A parent's citation or trash status changed.
            fields = ['parentItem', 'linkMode', 'deleted', 'itemType']
            if table == 'items':
                fields.extend(['title', 'date', 'creators'])
            if len(sides) == 2:
                when = ' OR '.join(f"NEW.data->>'$.{field}' IS NOT OLD.data->>'$.{field}'" for field in fields)
                if table == 'items':
                    when += """ OR (NOT EXISTS (SELECT 1 FROM attachments WHERE id=NEW.id) AND
                        (NEW.data->>'$.filename' IS NOT OLD.data->>'$.filename' OR
                         NEW.data->>'$.contentType' IS NOT OLD.data->>'$.contentType'))"""
            elif table == 'web_file_data':
                when = ' OR '.join(f"json_type({sides[0]}.data,'$.{field}') IS NOT NULL" for field in fields)
            else:
                when = '1'
            requeue(event + ' ON ' + table, table + '_' + event.split()[0].lower(), ','.join(owners), when)

    db.execute('INSERT OR IGNORE INTO pdf_naming_originals SELECT id,name FROM attachments')
    if db.execute('SELECT enabled FROM pdf_naming_settings WHERE id=1').fetchone()[0]:
        # One-time upgrade. Pending captures and imports keep their pinned choices.
        db.execute('INSERT OR IGNORE INTO pdf_naming_queue SELECT id,1,1 FROM attachments')
        db.execute('UPDATE pdf_naming_moves SET enabled=-1 WHERE enabled=1')


def initialize_native_citations(db):
    if db.execute("SELECT 1 FROM sqlite_schema WHERE name='source_native_citation_changed'").fetchone():
        return
    # Earlier workers watched only title and date. Install the additional trigger
    # and re-evaluate the affected existing placements once, inside the same transaction.
    fields = sorted({f for names in NATIVE_CITATIONS.values() for f in names} - {'title', 'date'})
    changed = ' OR '.join(f"NEW.data->>'$.{f}' IS NOT OLD.data->>'$.{f}'" for f in fields)
    children = 'SELECT a.id FROM source_naming_children c JOIN attachments a ON a.id=c.id WHERE c.owner=NEW.id'
    db.execute(f'''CREATE TRIGGER source_native_citation_changed AFTER UPDATE OF data ON items
        WHEN (SELECT enabled FROM pdf_naming_settings WHERE id=1) AND ({changed})
        BEGIN INSERT OR IGNORE INTO pdf_naming_queue SELECT id,1,1 FROM ({children});
              UPDATE pdf_naming_moves SET enabled=-1 WHERE id IN ({children}); END''')
    if db.execute('SELECT enabled FROM pdf_naming_settings WHERE id=1').fetchone()[0]:
        kinds = [kind for kind, names in NATIVE_CITATIONS.items() if names != ('title', 'date')]
        targets = '''SELECT a.id FROM attachments a JOIN source_naming_children c ON c.id=a.id
            JOIN items i ON i.id=c.owner WHERE i.data->>'$.itemType' IN (SELECT value FROM json_each(?))'''
        params = (json.dumps(kinds),)
        db.execute(f'INSERT OR IGNORE INTO pdf_naming_queue SELECT id,1,1 FROM ({targets})', params)
        db.execute(f'UPDATE pdf_naming_moves SET enabled=-1 WHERE enabled=1 AND id IN ({targets})', params)


def queue_import(db, key, enabled):
    """Pin the import's naming choice for the newly installed attachment."""
    if enabled is None:
        return
    if type(enabled) is not bool:
        raise NamingError('Invalid import naming choice.')
    db.execute('UPDATE pdf_naming_queue SET enabled=? WHERE id=?', (int(enabled), key))


def queue_owner_files(db, owner):
    if not db.execute('SELECT enabled FROM pdf_naming_settings WHERE id=1').fetchone()[0]:
        return
    rows = db.execute("""SELECT a.id,a.name FROM attachments a LEFT JOIN items i ON i.id=a.id
        LEFT JOIN web_file_data f ON f.key=a.id WHERE a.item_id=?
        AND NOT coalesce(json_extract(f.data,'$.deleted'),json_extract(i.data,'$.deleted'),0)""", (owner,))
    for key, name in rows:
        db.execute('INSERT OR IGNORE INTO pdf_naming_originals VALUES(?,?)', (key, name))
        db.execute('INSERT INTO pdf_naming_queue VALUES(?,1,0) ON CONFLICT(id) DO UPDATE SET enabled=1,existing=0', (key,))
        db.execute('UPDATE pdf_naming_moves SET enabled=-1 WHERE id=?', (key,))


def set_setting(db, enabled):
    with locked(db):
        before = db.execute('SELECT enabled FROM pdf_naming_settings WHERE id=1').fetchone()[0]
        if bool(before) == enabled:
            return
        db.execute('UPDATE pdf_naming_settings SET enabled=? WHERE id=1', (int(enabled),))
        if enabled:
            # Files already awaiting placement retain the policy pinned for their capture or batch.
            db.execute('INSERT OR IGNORE INTO pdf_naming_queue(id,enabled,existing) SELECT id,1,1 FROM pdf_naming_originals')
        else:
            # Previously confirmed per-import choices remain in force for newly installed files.
            db.execute('DELETE FROM pdf_naming_queue WHERE existing=1')


def clean_component(value):
    value = unicodedata.normalize('NFC', str(value or ''))
    value = ''.join(' ' if unicodedata.category(c) in ('Cf', 'Cc', 'Cs') else c for c in value)
    value = re.sub(r'[<>:"/\\|?*]+', '-', value)
    value = ' '.join(value.split()).strip(' .')
    if re.match(r'^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)', value, re.I):
        value = '_' + value
    return value


def clean_filename(value):
    # A leading dot can be part of the supplied filename (e.g. .editorconfig).
    # Sanitizing a metadata component and sanitizing a basename serve different purposes.
    text = str(value or '')
    body = clean_component(text)
    if not body:
        return ''
    return text[:len(text) - len(text.lstrip('.'))] + body


def managed_name(stem, extra='', extension='.pdf'):
    if extension and stem.lower().endswith(extension.lower()):
        stem = stem[:-len(extension)]
    # Leave ample room for NAS/SMB limits while counting UTF-8 bytes, not characters.
    room = 240 - len((extra + extension).encode())
    stem = stem.encode()[:room].decode('utf8', 'ignore').rstrip(' .') or 'Attachment'
    return stem + extra + extension


def file_extension(source, original, mime, *, supplied=False):
    mime = mime.partition(';')[0].strip().lower()
    stored, label = Path(source).suffix, Path(clean_filename(original)).suffix
    if supplied and (not stored or re.fullmatch(r'files/[a-f0-9-]{36}\.sync', source) or stored.lower() == label.lower()):
        return label
    if mime == 'application/pdf':
        return label if label.lower() == '.pdf' else '.pdf'
    # Synced downloads use a private UUID staging name. Its suffix describes
    # the transfer, not the document (e.g. a .bib served as text/plain).
    sync_staging = re.fullmatch(r'files/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.sync', source)
    if sync_staging:
        stored = ''
    generic = mime in GENERIC_TYPES
    if label and (generic or mime in OPAQUE_TYPES and label.lower().lstrip('.') in DOCUMENT_SUFFIXES):
        return label
    if label and stored.lower() == label.lower():
        return label
    if stored and generic and not label:
        return stored
    if generic and label and not stored:
        # Imported bytes are addressed by their digest; the original filename carries the suffix.
        return label
    valid = mimetypes.guess_all_extensions(mime, strict=False)
    for suffix in (label, stored):
        if suffix.lower() in valid:
            return suffix
    if valid and mime != 'application/octet-stream':
        return mimetypes.guess_extension(mime, strict=False) or valid[0]
    return stored or label or (valid[0] if valid else '')


def json_object(value):
    data = json.loads(value or '{}')
    return data if isinstance(data, dict) else {}


def citation_parts(parent):
    title_field, date_field = NATIVE_CITATIONS.get(parent.get('itemType'), ('title', 'date'))
    match = re.search(r'(?<!\d)([12]\d{3})(?!\d)', str(parent.get(date_field) or parent.get('date') or ''))
    year = match.group(1) if match else ''
    title = clean_component(parent.get(title_field) or parent.get('title'))
    if not title or parent.get('itemType') in ('attachment', 'note', 'annotation'):
        return year or 'Undated', None
    people = [c for c in parent.get('creators') or [] if isinstance(c, dict)]
    authors = [c for c in people if c.get('creatorType') == 'author']
    editors = [c for c in people if c.get('creatorType') == 'editor']
    names = [clean_component(c.get('lastName') or c.get('name') or c.get('firstName')) for c in authors or editors or people]
    names = [n for n in names if n]
    creator = (names[0] + ' et al.') if len(names) > 2 else ' and '.join(names)
    return year or 'Undated', ' - '.join(part for part in (creator, year, title) if part)


def edition_suffix(db, owner, key, kind, citation):
    rows = db.execute("""SELECT c.id,coalesce(o.name,a.name,i.data->>'$.filename',''),
            coalesce(a.mime,i.data->>'$.contentType',''),a.path
        FROM source_naming_children c LEFT JOIN attachments a ON a.id=c.id
        LEFT JOIN pdf_naming_originals o ON o.id=c.id LEFT JOIN items i ON i.id=c.id
        LEFT JOIN web_file_data f ON f.key=c.id WHERE c.owner=? AND c.id<>c.owner
            AND NOT coalesce(f.data->>'$.deleted',i.data->>'$.deleted',0)
            AND (a.id IS NOT NULL OR i.data->>'$.itemType'='attachment')
            AND coalesce(f.data->>'$.linkMode',i.data->>'$.linkMode',
                CASE WHEN a.id IS NOT NULL THEN 'imported_file' END) IN ('imported_file','imported_url')
        """, (owner,))
    labels = {}
    for identity, name, media, path in rows:
        if source_kind(name, media) != kind:
            continue
        cleaned = clean_filename(name)
        ext = file_extension(path or name, name, media)
        label = cleaned[:-len(ext)] if ext and cleaned.lower().endswith(ext.lower()) else cleaned
        # An export can return with the already-published basename as its
        # only original. Reuse that edition instead of nesting the citation.
        published = re.search(r' \[([^\[\]]+)\]$', label)
        if published and fold(cleaned) == fold(managed_name(citation, published[0], ext)):
            label = published[1]
        elif fold(cleaned) == fold(managed_name(citation, '', ext)):
            label = ''
        # Reserve room for the citation, file extension and physical collision suffix.
        labels[identity] = clean_component(label).encode()[:96].decode('utf8', 'ignore').rstrip(' .')
    if len(labels) < 2 or key not in labels:
        return ''
    # Reserve the actual key labels as well: an original can literally be named
    # after a different attachment's fallback key.
    while True:
        grouped = {}
        for identity, label in labels.items():
            grouped.setdefault(fold(label), []).append(identity)
        conflicts = {identity for label, ids in grouped.items() if not label or len(ids) > 1 for identity in ids
                     if labels[identity] != key_label(identity)}
        if not conflicts:
            break
        for identity in conflicts:
            labels[identity] = key_label(identity)
    return ' [' + labels[key] + ']'


def name_parts(db, key, owner, original, enabled, mime):
    row = db.execute('SELECT data FROM items WHERE id=?', (owner,)).fetchone()
    parent = json_object(row[0]) if row else {}
    year, citation = citation_parts(parent)
    original = clean_filename(original) or clean_component(key)
    kind = source_kind(original, mime)
    if parent.get('deleted'):
        return year, None, ''
    if not (enabled and citation and kind and key != owner):
        return year, original, ''
    return year, citation, edition_suffix(db, owner, key, kind, citation)


@contextmanager
def parent_fd(root, relative, create=False):
    """Use directory descriptors so a symlink in a source or target path cannot escape files/."""
    parts = relative.split('/')
    if (
        len(parts) < 2
        or parts[0] != 'files'
        or any(not p or p in ('.', '..') or '\\' in p or '\x00' in p for p in parts)
    ):
        raise NamingError('Invalid managed attachment path.')
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(root, flags)
    try:
        for part in parts[:-1]:
            if create:
                try:
                    os.mkdir(part, dir_fd=fd)
                    os.fsync(fd)
                except FileExistsError:
                    pass
            nxt = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = nxt
        yield fd, parts[-1]
    finally:
        os.close(fd)


def entry(fd, name):
    try:
        return os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return None


def identity(info):
    if info is None or not stat.S_ISREG(info.st_mode):
        raise NamingError('The managed file is missing or is not a regular file.')
    return info.st_dev, info.st_ino


def keyed(db, key):
    return db.execute(
        """SELECT coalesce((SELECT owner FROM source_naming_children WHERE id=q.id),a.id),a.path,a.name,o.name,q.enabled,a.mime,
        coalesce(json_extract(f.data,'$.linkMode'),json_extract(i.data,'$.linkMode')),
        coalesce(json_extract(f.data,'$.filename'),json_extract(i.data,'$.filename')),
        coalesce(f.data->>'$.deleted',i.data->>'$.deleted',0) FROM pdf_naming_queue q
        JOIN attachments a ON a.id=q.id JOIN pdf_naming_originals o ON o.id=q.id
        LEFT JOIN items i ON i.id=q.id LEFT JOIN web_file_data f ON f.key=q.id WHERE q.id=?""",
        (key,),
    ).fetchone()


def fold(name):
    return unicodedata.normalize('NFC', name).casefold()


class NameIndex:
    """A bulk migration scans each year folder once while it remains unchanged."""

    def __init__(self):
        self.version = None
        self.claims = {}
        self.disk = {}

    def database(self, db, folder):
        version = db.execute('PRAGMA data_version').fetchone()[0]
        if self.version != version:
            self.claims.clear()
            self.version = version
        if folder not in self.claims:
            bucket = self.claims[folder] = {}
            for key, path in db.execute(
                """SELECT id,path FROM attachments WHERE path GLOB ?
                    UNION ALL SELECT id,target FROM pdf_naming_moves WHERE target GLOB ?""",
                (folder + '/*', folder + '/*'),
            ):
                bucket.setdefault(fold(path.rsplit('/', 1)[1]), set()).add(key)
        return self.claims[folder]

    def claim(self, path, key, add):
        folder, name = path.rsplit('/', 1)
        if folder in self.claims:
            owners = self.claims[folder].setdefault(fold(name), set())
            owners.add(key) if add else owners.discard(key)

    @staticmethod
    def signature(fd):
        info = os.fstat(fd)
        return (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns)

    def filesystem(self, folder, fd):
        signature = self.signature(fd)
        saved = self.disk.get(folder)
        if not saved or saved[0] != signature:
            bucket = {}
            for name in os.listdir(fd):
                bucket.setdefault(fold(name), set()).add(name)
            self.disk[folder] = signature, bucket
        return self.disk[folder][1]

    def added(self, folder, fd, name, before):
        old = self.disk.get(folder)
        if old and old[0] == before:
            old[1].setdefault(fold(name), set()).add(name)
            self.disk[folder] = self.signature(fd), old[1]


def key_label(key):
    return clean_component(key).encode()[:48].decode('utf8', 'ignore') or 'attachment'


def choose_path(db, root, key, source, year, stem, index, extension, siblings=(), edition=''):
    folder = 'files/' + year
    claimed = index.database(db, folder)
    with parent_fd(root, folder + '/placeholder', create=True) as (fd, _):
        disk = index.filesystem(folder, fd)
    current = source.rsplit('/', 1)[1] if source.startswith(folder + '/') else None
    identifier = key_label(key)
    i = 0
    while True:
        suffix = '' if i == 0 else ' [' + identifier + ('' if i == 1 else '-' + str(i)) + ']'
        extra = edition + suffix
        if edition == ' [' + identifier + ']' and i:
            extra = ' [' + identifier + '-' + str(i + 1) + ']'
        name = managed_name(stem, extra, extension)
        taken = disk.get(fold(name), set())
        if fold(name) not in siblings and not (taken - {current}) and not (claimed.get(fold(name), set()) - {key}):
            dest = folder + '/' + name
            if fold(source) == fold(dest):
                return source
            return dest
        # The holder can itself be moving under the new citation. Retry this
        # attachment when the old link is retired, even across a worker crash.
        for occupant in taken - {current}:
            occupied_path = folder + '/' + occupant
            db.execute('''INSERT OR IGNORE INTO pdf_naming_waiters(path,id)
                SELECT ?,? WHERE EXISTS(SELECT 1 FROM pdf_naming_cleanup WHERE path=?)
                    OR EXISTS(SELECT 1 FROM attachments a JOIN pdf_naming_queue q ON a.id=q.id WHERE a.path=? AND a.id<>?)''',
                       (occupied_path, key, occupied_path, occupied_path, key))
        i += 1


def companion_names(db, root, key):
    from pdf_bundle import discover_companions, managed_reader, members, sibling_names

    if has_table(db, 'zotero_pdf_working'):
        working = db.execute('SELECT primary_path FROM zotero_pdf_working WHERE id=?', (key,)).fetchone()
        if working:
            names = (r['member'] for r in discover_companions(db, root, key))
            return sibling_names(names, working[0])
    if has_table(db, 'zotero_pdf_bundles'):
        archive_row = db.execute('SELECT primary_path,path FROM zotero_pdf_bundles WHERE id=?', (key,)).fetchone()
        if archive_row:
            primary, path = archive_row
            try:
                with managed_reader(root, path) as reader, zipfile.ZipFile(reader) as archive:
                    return sibling_names(members(archive, primary), primary)
            except (ValueError, zipfile.BadZipFile) as exc:
                raise NamingError('Invalid PDF companion archive.') from exc
    return ()


def plan(db, root, key, index=None):
    index = index or NameIndex()
    with locked(db):
        previous = db.execute(
            'SELECT source,target,enabled,dev,ino FROM pdf_naming_moves WHERE id=?', (key,)
        ).fetchone()
        row = keyed(db, key)
        if previous:
            return previous
        if not row:
            # Some older catalogs reassigned a child key without moving its
            # naming receipts. Adopt the current basename before placement.
            db.execute('INSERT OR IGNORE INTO pdf_naming_originals SELECT id,name FROM attachments WHERE id=?', (key,))
            row = keyed(db, key)
            if not row:
                db.execute('DELETE FROM pdf_naming_queue WHERE id=?', (key,))
                return None
        owner, source, _label, original, enabled, mime, mode, recorded_filename, deleted = row
        # A metadata conflict can reserve a second key before its bytes are
        # copied. The source temporarily carries the online edition's metadata.
        # Publishing the sibling will enqueue this family again.
        forking = has_table(db, 'zotero_sync_attachment_forks') and db.execute(
            'SELECT 1 FROM zotero_sync_attachment_forks WHERE source=?', (key,)).fetchone()
        if deleted or forking or mode not in (None, '', 'imported_file', 'imported_url'):
            db.execute('DELETE FROM pdf_naming_queue WHERE id=?', (key,))
            return None
        year, stem, edition = name_parts(db, key, owner, original, enabled, mime)
        if stem is None:
            db.execute('DELETE FROM pdf_naming_queue WHERE id=?', (key,))
            return None
        with parent_fd(root, source) as (fd, name):
            dev, ino = identity(entry(fd, name))
        extension = file_extension(source, original, mime, supplied=bool(recorded_filename))
        if len(extension.encode()) > 80:
            extension = ''
        siblings = companion_names(db, root, key)
        target = choose_path(db, root, key, source, year, stem, index, extension, siblings, edition)
        if target == source:
            update_names(db, key, owner, source, target)
            db.execute('DELETE FROM pdf_naming_queue WHERE id=?', (key,))
            return None
        db.execute(
            'INSERT INTO pdf_naming_moves(id,source,target,enabled,dev,ino) VALUES(?,?,?,?,?,?)',
            (key, source, target, enabled, dev, ino),
        )
        index.claim(target, key, True)
        return source, target, enabled, dev, ino


def legacy_receipt(db, root, key, source, dev, ino):
    """Retain the integrity guarantee formerly encoded in legacy import filenames."""
    match = re.fullmatch(r'files/import-' + re.escape(key) + r'-([0-9a-f]{64})(?:-[0-9a-f]{32})?', source)
    if not match:
        return
    if (
        has_table(db, 'zotero_directory_files')
        and db.execute(
            'SELECT 1 FROM zotero_directory_files WHERE id=? AND path=? AND sha256=?', (key, source, match[1])
        ).fetchone()
    ):
        return
    with parent_fd(root, source) as (fd, name):
        with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd), 'rb') as data:
            if identity(os.fstat(data.fileno())) != (dev, ino):
                raise NamingError('The managed file was replaced during naming.')
            h = hashlib.sha256()
            while block := data.read(1024 * 1024):
                h.update(block)
    if h.hexdigest() != match[1]:
        raise NamingError('The legacy managed file checksum has changed.')
    return match[1]


def update_names(db, key, owner, source, target):
    name = target.rsplit('/', 1)[1]
    db.execute(
        'UPDATE attachments SET path=?,name=? WHERE id=? AND (path!=? OR name!=?)',
        (target, name, key, target, name),
    )
    if db.execute('SELECT 1 FROM items WHERE id=?', (key,)).fetchone():
        db.execute(
            """UPDATE items SET data=json_set(data,'$.filename',?),version=version+1
            WHERE id=? AND json_extract(data,'$.filename') IS NOT ?""",
            (name, key, name),
        )
    # Legacy Connector rows have no item record of their own. Preserve the label before changing their filename.
    if not db.execute('SELECT 1 FROM items WHERE id=?', (key,)).fetchone():
        db.execute(
            """INSERT INTO web_file_data(key,data)
            SELECT id,json_object('title',name,'filename',?) FROM pdf_naming_originals WHERE id=?
            ON CONFLICT(key) DO UPDATE SET data=json_insert(json_set(web_file_data.data,'$.filename',?),'$.title',json_extract(excluded.data,'$.title'))
            WHERE json_extract(web_file_data.data,'$.filename') IS NOT ? OR json_type(web_file_data.data,'$.title') IS NULL""",
            (name, key, name, name),
        )
    else:
        db.execute(
            """UPDATE web_file_data SET data=json_set(data,'$.filename',?)
            WHERE key=? AND json_extract(data,'$.filename') IS NOT ?""",
            (name, key, name),
        )
    if source == target:
        return
    if has_table(db, 'zotero_directory_files'):
        db.execute('UPDATE zotero_directory_files SET path=? WHERE id=? AND path=?', (target, key, source))
    if has_table(db, 'web_file_hashes'):
        db.execute('UPDATE web_file_hashes SET path=? WHERE item=? AND path=?', (target, key, source))
    if has_table(db, 'web_uploads'):
        db.execute(
            "UPDATE web_uploads SET previous=? WHERE item=? AND previous=? AND phase!='committed'",
            (target, key, source),
        )
        if source.count('/') == 1 and source != target and has_table(db, 'web_versions'):
            # A just-committed upload was published at the staging path. Its idempotent response
            # must reflect the revision *after* naming, without touching receipts for previous bytes.
            db.execute(
                """UPDATE web_uploads SET version=(SELECT version FROM web_versions WHERE kind='items' AND key=?)
                WHERE item=? AND path=? AND phase='committed'
                AND EXISTS(SELECT 1 FROM web_versions WHERE kind='items' AND key=?)""",
                (key, key, source, key),
            )


def apply_plan(db, root, key, planned, index=None):
    index = index or NameIndex()
    source, target, enabled, dev, ino = planned
    live = keyed(db, key)
    digest = None
    if live and live[1] == source and live[4] == enabled:
        try:
            digest = legacy_receipt(db, root, key, source, dev, ino)
        except (NamingError, OSError):
            # Another worker may have committed and retired the old inode while we opened it.
            if not db.execute(
                'SELECT 1 FROM pdf_naming_moves WHERE id=? AND source=? AND target=?', (key, source, target)
            ).fetchone():
                return False
            raise
    with locked(db):
        if (
            db.execute(
                'SELECT source,target,enabled,dev,ino FROM pdf_naming_moves WHERE id=?', (key,)
            ).fetchone()
            != planned
        ):
            return False
        row = keyed(db, key)
        if not row or row[1] != source or row[4] != enabled:
            # An ingest replaced the source or the user cancelled a pending bulk operation.
            with parent_fd(root, target) as (fd, name):
                seen = entry(fd, name)
                if (
                    seen
                    and (seen.st_dev, seen.st_ino) == (dev, ino)
                    and not db.execute('SELECT 1 FROM attachments WHERE path=?', (target,)).fetchone()
                ):
                    os.unlink(name, dir_fd=fd)
                    os.fsync(fd)
            index.claim(target, key, False)
            db.execute('DELETE FROM pdf_naming_moves WHERE id=?', (key,))
            return False
        with parent_fd(root, source) as (src, old), parent_fd(root, target, create=True) as (dst, new):
            if identity(entry(src, old)) != (dev, ino):
                raise NamingError('The managed file changed during naming.')
            occupied = entry(dst, new)
            if occupied is None:
                folder = target.rsplit('/', 1)[0]
                if index.filesystem(folder, dst).get(fold(new)):
                    index.claim(target, key, False)
                    db.execute('DELETE FROM pdf_naming_moves WHERE id=?', (key,))
                    return False
                before = index.signature(dst)
                try:
                    os.link(old, new, src_dir_fd=src, dst_dir_fd=dst, follow_symlinks=False)
                except OSError as exc:
                    if exc.errno in (errno.EOPNOTSUPP, errno.EXDEV, errno.EPERM):
                        raise NamingError(
                            'Attachment naming requires hard links within the NAS data volume. Original retained.'
                        ) from exc
                    raise
                index.added(target.rsplit('/', 1)[0], dst, new, before)
                os.fsync(dst)
            elif (occupied.st_dev, occupied.st_ino) != (dev, ino):
                # A conflicting unmanaged file appeared after planning. Choose a new suffix.
                index.claim(target, key, False)
                db.execute('DELETE FROM pdf_naming_moves WHERE id=?', (key,))
                return False
            if identity(entry(dst, new)) != (dev, ino):
                raise NamingError('The destination is not the managed file.')
            if digest:
                db.execute(
                    'CREATE TABLE IF NOT EXISTS zotero_directory_files(id TEXT PRIMARY KEY,path TEXT NOT NULL,sha256 TEXT NOT NULL)'
                )
                db.execute(
                    'INSERT INTO zotero_directory_files VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET path=excluded.path,sha256=excluded.sha256',
                    (key, source, digest),
                )
            update_names(db, key, row[0], source, target)
            index.claim(source, key, False)
            index.claim(target, key, True)
            db.execute(
                'INSERT OR REPLACE INTO pdf_naming_cleanup(path,id,target,dev,ino) VALUES(?,?,?,?,?)',
                (source, key, target, dev, ino),
            )
            db.execute('DELETE FROM pdf_naming_moves WHERE id=?', (key,))
            db.execute('DELETE FROM pdf_naming_queue WHERE id=?', (key,))
    return True


def cleanup(db, root, source):
    with locked(db):
        pending = db.execute(
            'SELECT id,target,dev,ino FROM pdf_naming_cleanup WHERE path=?', (source,)
        ).fetchone()
        if not pending:
            return
        key, target, dev, ino = pending
        if not db.execute('SELECT 1 FROM attachments WHERE path=?', (source,)).fetchone():
            with parent_fd(root, source) as (fd, name):
                old = entry(fd, name)
                if old and (old.st_dev, old.st_ino) == (dev, ino):
                    # If the NAS user removes the destination before cleanup, preserve the remaining copy.
                    if db.execute(
                        'SELECT 1 FROM attachments WHERE id=? AND path=?', (key, target)
                    ).fetchone():
                        with parent_fd(root, target) as (dst, new):
                            if identity(entry(dst, new)) != (dev, ino):
                                raise NamingError('Destination changed before cleanup; original retained.')
                    os.unlink(name, dir_fd=fd)
                    os.fsync(fd)
            db.execute("""INSERT INTO pdf_naming_queue(id,enabled,existing)
                SELECT id,1,1 FROM pdf_naming_waiters WHERE path=? AND (SELECT enabled FROM pdf_naming_settings WHERE id=1)
                ON CONFLICT(id) DO NOTHING""", (source,))
        db.execute('DELETE FROM pdf_naming_waiters WHERE path=?', (source,))
        db.execute('DELETE FROM pdf_naming_cleanup WHERE path=?', (source,))


def drain(db, root):
    root = Path(root).resolve(strict=True)
    count = 0
    errors = []
    index = NameIndex()
    failed_keys, failed_paths = set(), set()
    while True:
        keys = [k for k, in db.execute('SELECT id FROM pdf_naming_queue UNION SELECT id FROM pdf_naming_moves ORDER BY id')
                if k not in failed_keys]
        cleanups = [p for p, in db.execute('SELECT path FROM pdf_naming_cleanup') if p not in failed_paths]
        if not keys and not cleanups:
            break
        for source in cleanups:
            try:
                cleanup(db, root, source)
            except (NamingError, OSError, sqlite3.Error) as exc:
                failed_paths.add(source)
                row = db.execute('SELECT id FROM pdf_naming_cleanup WHERE path=?', (source,)).fetchone()
                errors.append({'key': row[0] if row else source, 'error': str(exc)})
        for key in keys:
            try:
                while move := plan(db, root, key, index):
                    if apply_plan(db, root, key, move, index):
                        count += 1
                        break
            except (NamingError, OSError, sqlite3.Error) as exc:
                failed_keys.add(key)
                errors.append({'key': key, 'error': str(exc)})
    return {
        'renameSourceFiles': bool(
            db.execute('SELECT enabled FROM pdf_naming_settings WHERE id=1').fetchone()[0]
        ),
        'renamed': count,
        'pending': db.execute('SELECT count(*) FROM pdf_naming_queue').fetchone()[0],
        'errors': errors,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data', type=Path, required=True)
    parser.add_argument('command', choices=('status', 'on', 'off', 'drain'))
    opts = parser.parse_args()
    root = opts.data.resolve(strict=True)
    db = sqlite3.connect((root / 'library.sqlite').as_uri() + '?mode=rw', uri=True, timeout=30)
    try:
        db.execute('PRAGMA foreign_keys=ON')
        initialize(db)
        if opts.command in ('on', 'off'):
            set_setting(db, opts.command == 'on')
        if opts.command == 'status':
            result = {
                'renameSourceFiles': bool(
                    db.execute('SELECT enabled FROM pdf_naming_settings WHERE id=1').fetchone()[0]
                ),
                'pending': db.execute('SELECT count(*) FROM pdf_naming_queue').fetchone()[0],
                'renamed': 0,
                'errors': [],
            }
        else:
            result = drain(db, root)
        print(json.dumps(result))
    finally:
        db.close()


if __name__ == '__main__':
    main()
