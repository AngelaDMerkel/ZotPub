"""Translate the NAS personal library into Zotero Desktop's native tables."""
import hashlib
import html
from collections import defaultdict, deque
from html.parser import HTMLParser
import json
import re
import secrets
import calendar
from datetime import date, datetime, timezone
from urllib.parse import quote, unquote

from directory_import import ANNOTATION_TYPES
from import_duplicates import qualified_links, link_id, ownership_flags
from pdf_naming import clean_filename

ALPHABET = '23456789ABCDEFGHIJKLMNPQRSTUVWXYZ'
ANNOTATIONS = {value: key for key, value in ANNOTATION_TYPES.items()}
LINK_MODES = {'imported_file': 0, 'imported_url': 1, 'linked_file': 2, 'linked_url': 3, 'embedded_image': 4}


def desktop_keys(keys, prior=None):
    """Honor earlier allocations, then reserve available native keys before mapping custom keys."""
    prior = prior or {}
    result = {k: prior[k] for k in keys if k in prior}
    used = set(prior.values())
    for key in set(keys) - result.keys():
        if key not in used and re.fullmatch(f'[{ALPHABET}]{{8}}', key):
            result[key] = key
            used.add(key)
    for key in sorted(set(keys) - set(result)):
        salt = 0
        while True:
            digest = hashlib.sha256(f'{key}/{salt}'.encode()).digest()
            candidate = ''.join(ALPHABET[i % len(ALPHABET)] for i in digest[:8])
            if candidate not in used:
                break
            salt += 1
        result[key] = candidate
        used.add(candidate)
    return result


def group_identity(db):
    if db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='zotpub_library_scope'").fetchone():
        rows = db.execute('SELECT groupID,name FROM zotpub_library_scope').fetchall()
        if len(rows) != 1 or not isinstance(rows[0][0], int) or rows[0][0] < 1:
            raise ValueError('Invalid group library identity.')
        return tuple(rows[0])
    return None


def reserve_desktop_keys(db, items, collections, group=None):
    retired = set()
    for item in items.values():
        urls = (item.get('relations') or {}).get('dc:replaces', [])
        for uri in [urls] if isinstance(urls, str) else urls:
            owner = f'groups/{group[0]}' if group else 'users/1'
            match = re.fullmatch(r'https?://zotero\.org/' + owner + r'/items/([A-Za-z0-9_-]+)', uri)
            if match:
                retired.add(match[1])
    db.execute("""CREATE TABLE IF NOT EXISTS zotero_desktop_keys(
        kind TEXT, source TEXT, desktop TEXT NOT NULL, PRIMARY KEY(kind,source), UNIQUE(kind,desktop))""")
    maps = {}
    for kind, keys in [('items', items.keys() | retired), ('collections', collections.keys())]:
        prior = dict(db.execute('SELECT source,desktop FROM zotero_desktop_keys WHERE kind=?', (kind,)))
        allocated = desktop_keys(keys, prior)
        db.executemany('INSERT INTO zotero_desktop_keys VALUES(?,?,?)',
                       ((kind,k,v) for k,v in allocated.items() if k not in prior))
        maps[kind] = allocated
    return maps


def add_related_item(data, key, group):
    relations = dict(data.get('relations') or {})
    data['relations'] = relations
    related = relations.get('dc:relation') or []
    owner = f'groups/{group[0]}' if group else 'users/1'
    uri = f'http://zotero.org/{owner}/items/{key}'
    relations['dc:relation'] = ([related] if isinstance(related, str) else related) + [uri]


def read_records(src, group=None):
    tables = {r[0] for r in src.execute("SELECT name FROM sqlite_schema WHERE type='table'")}

    def overlay(table):
        if table not in tables:
            return {}
        order = ' ORDER BY version,key' if table == 'web_settings' else ''
        return {key: json.loads(data) for key, data in src.execute(f'SELECT key,data FROM {table}' + order)}

    files = {r['id']: dict(r) for r in src.execute('SELECT * FROM attachments')}
    items = {}
    children = {}
    legacy_parents = {}
    for key, raw, updated in src.execute('SELECT id,data,updated FROM items'):
        data = json.loads(raw)
        data.setdefault('dateAdded', updated)
        data['dateModified'] = updated
        for field, kind in [('notes', 'note'), ('annotations', 'annotation')]:
            for index, child in enumerate(data.pop(field, []) or []):
                if isinstance(child, str) and kind == 'note':
                    child = {'note': child}
                if not isinstance(child, dict):
                    raise ValueError(f'{key}: invalid embedded {kind}')
                child = dict(child)
                child.setdefault('parentItem', key)
                child.setdefault('dateAdded', data['dateAdded'])
                child.setdefault('dateModified', updated)
                child['itemType'] = kind
                if kind == 'annotation' and child.get('parentItem') and child['parentItem'] != key:
                    legacy_parents[child['parentItem']] = key
                children[child.get('key') or f'{key}/{kind}/{index}'] = child
        items[key] = data
    items = {**children, **items}  # Explicit rows contain newer web edits.
    file_data = overlay('web_file_data')
    # Standalone connector captures have an attachment metadata row and a distinct payload key.
    # Keep the payload key (also used by reader annotations) and alias the metadata key to it.
    aliases = {}
    for key in sorted(files):
        file = files[key]
        owner = file['item_id']
        parent = items.get(owner, {})
        defaults = dict(itemType='attachment', title=file['name'], filename=file['name'], contentType=file['mime'],
                        linkMode='imported_file', dateAdded=parent.get('dateAdded'), dateModified=parent.get('dateModified'))
        if key != owner and parent.get('itemType') == 'attachment' and owner not in files:
            aliases.setdefault(owner, key)
            defaults.update(parent)
            defaults['filename'] = file['name']
            defaults['contentType'] = file['mime']
        elif key != owner:
            defaults['parentItem'] = owner
        payload = {**items.get(key, {}), **file_data.get(key, {})}
        data = {**defaults, **payload}
        if owner in aliases:
            # This is the top-level item in Desktop; its displayed name belongs to the NAS item.
            if parent.get('title'):
                data['title'] = parent['title']
            if parent.get('relations') and 'relations' in payload:
                merged = {}
                for relations in (parent['relations'], payload['relations'] or {}):
                    for predicate, targets in relations.items():
                        merged.setdefault(predicate, []).extend([targets] if isinstance(targets, str) else targets)
                data['relations'] = merged
            data['parentItem'] = parent.get('parentItem')
            if 'tags' in payload:
                data['tags'] = (parent.get('tags') or []) + (data.get('tags') or [])
            data['deleted'] = bool(parent.get('deleted') or data.get('deleted'))
        items[key] = data
    # The older CLI retained annotations even when a linked or missing attachment had no managed bytes.
    for key, owner in legacy_parents.items():
        if key not in items and key not in aliases:
            items[key] = dict(itemType='attachment', parentItem=owner, linkMode='imported_file',
                              dateAdded=items[owner].get('dateAdded'), dateModified=items[owner].get('dateModified'))
    if 'zotpub_legacy_payloads' in tables:
        for wrapper, payload in src.execute('SELECT wrapper,payload FROM zotpub_legacy_payloads'):
            if payload in files and items.get(wrapper, {}).get('deleted') and wrapper not in files:
                aliases[wrapper] = payload
    for owner in aliases:
        del items[owner]
    if aliases:
        for note_key, data in items.items():
            owner = data.get('parentItem')
            if data['itemType'] == 'note' and owner in aliases:
                attachment_key = aliases[owner]
                attachment = items[attachment_key]
                data['parentItem'] = attachment.get('parentItem')
                data['deleted'] = bool(data.get('deleted') or attachment.get('deleted'))
                add_related_item(data, attachment_key, group)
                add_related_item(attachment, note_key, group)
    extras = overlay('web_collection_data')
    collections = {key: {**extras.get(key, {}), 'name': name, 'parent': parent}
                   for key, name, parent in src.execute('SELECT id,name,parent_id FROM collections')}
    memberships = list(src.execute('SELECT item_id,collection_id FROM memberships'))
    return items, files, collections, memberships, overlay('web_settings'), aliases


def timestamp(value):
    if not value:
        return datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M:%S')
    parsed = datetime.fromisoformat(str(value).replace('Z', '+00:00'))
    if parsed.tzinfo:
        parsed = parsed.astimezone(timezone.utc)
    return parsed.strftime('%Y-%m-%d %H:%M:%S')


def date_prefix(value):
    numeric = re.search(r'(?<!\d)(\d{1,4})([-/.])(\d{1,4})(?:\2(\d{1,4}))?(?!\d)', value)
    if numeric:
        first, second, last = numeric[1], numeric[3], numeric[4]
        if len(first) == 4:
            year, month, day = int(first), int(second), int(last or 0)
        elif last is None and len(second) == 4:
            year, month, day = int(second), int(first), 0
        elif last:
            year, month, day = int(last), int(first), int(second)
            if month > 12:
                month, day = day, month
            if len(last) <= 2:
                current = date.today().year
                year += current - current % 100 - (100 if year > current % 100 else 0)
        else:
            year, month, day = 0, 0, 0
        try:
            date(year, month, day or 1)
            return f'{year:04d}-{month:02d}-{day:02d}'
        except ValueError:
            pass
    # The sortable prefix is separate from the user's verbatim date.
    m = re.search(r'\b(\d{4})(?:-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?)?\b', value)
    year, month, day = m.groups() if m else ('0000', None, None)
    if not month and m:
        words = re.findall(r'[A-Za-z]+|\d+', value.lower())
        months = {name.lower(): i for names in (calendar.month_name, calendar.month_abbr)
                  for i, name in enumerate(names) if name}
        for i, word in enumerate(words):
            if word in months:
                month = f'{months[word]:02d}'
                adjacent = words[max(0, i-1):i] + words[i+1:i+2]
                day = next((v.zfill(2) for v in adjacent if v.isdigit() and 1 <= int(v) <= 31), None)
                break
    return '-'.join((year, month or '00', day or '00'))


def multipart_date(value, *, original=None):
    if value == original and re.match(r'^\d{4}-(?:0\d|1[012])-(?:[012]\d|3[01]) .', value, re.S):
        return value
    return date_prefix(value) + ' ' + value


class NoteAttributes(HTMLParser):
    """Parse HTML boundaries, preserving the original markup outside changed attribute values."""
    CDATA_CONTENT_ELEMENTS = ('script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'textarea', 'title')
    tokens = re.compile(r"""([^\s=/>'"<]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?""")
    targets = {'href', 'data-attachment-key', 'data-annotation', 'data-citation', 'data-citation-items'}

    def __init__(self, source, transform):
        super().__init__(convert_charrefs=False)
        self.source = source
        self.transform = transform
        self.lines = [0] + [m.end() for m in re.finditer('\n', source)]
        self.cursor = 0
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if not any(name in self.targets for name, _ in attrs):
            return
        line, column = self.getpos()
        offset = self.lines[line - 1] + column
        for token in self.tokens.finditer(self.get_starttag_text()):
            group = token.lastindex
            name = token[1].lower()
            if group == 1 or name not in self.targets:
                continue
            value = html.unescape(token[group])
            new = self.transform(name, value, offset + token.start(group), offset + token.end(group))
            if new != value:
                self.parts.extend((self.source[self.cursor:offset + token.start(group)], html.escape(new, quote=True)))
                self.cursor = offset + token.end(group)

    @classmethod
    def rewrite(cls, source, transform):
        parser = cls(source, transform)
        parser.feed(source)
        parser.close()
        return ''.join(parser.parts) + source[parser.cursor:]


class DesktopLibrary:
    def __init__(self, db, items, collections, warnings, aliases, key_maps, source_dates=None, note_accounts=None, group=None):
        self.db = db
        self.group = group
        self.library_id = 1
        if group:
            self.library_id = db.execute("""INSERT INTO libraries(type,editable,filesEditable)
                VALUES('group',1,1)""").lastrowid
            db.execute("INSERT INTO groups(groupID,libraryID,name,description,version) VALUES(?,?,?,'',0)",
                       (group[0],self.library_id,group[1]))
        self.items = items
        self.collections = collections
        self.replaced_keys = key_maps['items']
        self.item_keys = {key: self.replaced_keys[key] for key in items}
        self.source_dates = source_dates or {}
        self.note_accounts = note_accounts or {}
        self.aliases_to_payload = aliases
        self.item_keys.update({alias: self.item_keys[key] for alias, key in aliases.items()})
        self.collection_keys = key_maps['collections']
        self.ids = {}
        self.cids = {}
        self.warnings = warnings
        self.local = ''.join(secrets.choice(ALPHABET) for _ in range(8))
        db.execute("INSERT INTO settings VALUES ('account','localUserKey',?)", (self.local,))
        self.types = dict(db.execute('SELECT typeName,itemTypeID FROM itemTypesCombined'))
        self.roles = dict(db.execute('SELECT creatorType,creatorTypeID FROM creatorTypes'))
        self.fields = {}
        for kind, name, fid in db.execute('''SELECT itemTypeID,fieldName,fieldID FROM itemTypeFieldsCombined
                JOIN fieldsCombined USING(fieldID)'''):
            self.fields.setdefault(kind, {})[name] = fid
        self.aliases = {(kind, name): fid for kind, name, fid in db.execute('''SELECT itemTypeID,fieldName,b.fieldID
                FROM baseFieldMappingsCombined b JOIN fieldsCombined f ON f.fieldID=b.baseFieldID''')}
        self.date_fields = {r[0] for r in db.execute("""SELECT fieldID FROM fieldsCombined WHERE fieldName IN ('date','filingDate')
            UNION SELECT b.fieldID FROM baseFieldMappingsCombined b JOIN fieldsCombined f ON b.baseFieldID=f.fieldID
            WHERE f.fieldName='date'""")}

    def uri(self, uri, local=None, *, replaced=False):
        if self.group:
            match = re.fullmatch(r'(https?://zotero\.org/groups/(\d+)/(items|collections)/)([^/]+)', uri)
            if not match or int(match[2]) != self.group[0]:
                return uri
            keys = self.collection_keys if match[3] == 'collections' else self.replaced_keys if replaced else self.item_keys
            return match[1] + keys.get(match[4], match[4])
        if re.fullmatch(r'https?://www\.zotero\.org/users/1/(items|collections)/[^/]+', uri):
            return uri.replace('://www.zotero.org/', '://zotero.org/')
        match = re.fullmatch(r'https?://zotero\.org/users/(\d+|local/[A-Za-z0-9]+)/(items|collections)/([^/]+)', uri)
        if match:
            owner, kind, key = match.groups()
            if local is None:
                local = owner == '1'
            if not local:
                return uri
            keys = self.item_keys if kind == 'items' else self.collection_keys
            mapped = keys.get(key)
            if mapped is None and replaced and kind == 'items':
                mapped = self.replaced_keys.get(key)
            if mapped:
                return f'http://zotero.org/users/local/{self.local}/{kind}/{mapped}'
        return uri

    def note_links(self, note, key):
        return self.map_note_links(note, key, self.item_keys, self.group and self.group[0], self.uri,
                                   self.note_accounts.get(key))

    @staticmethod
    def map_note_links(note, key, item_keys, group_id, uri, scope=None):
        # Align parsed attributes with the original note's link occurrences, including
        # citations repeated in visible text or in unrelated markup.
        spans = deque(zip(qualified_links(note), ownership_flags(note, *scope))) if scope else deque()

        def remap(value, occurrence_flags, field=''):
            if isinstance(value, list):
                return [remap(v, occurrence_flags, field) for v in value]
            if isinstance(value, dict):
                return {k: remap(v, occurrence_flags, k) for k, v in value.items()}
            if isinstance(value, str):
                local = None
                for m in qualified_links(value):
                    queue = occurrence_flags.get(link_id(m))
                    if queue:
                        local = queue.popleft()
                        if local is None and field in ('uris', 'uri', 'attachmentURI', 'id'):
                            if uri(value, local=True) != value:
                                raise ValueError(f'{key}: cannot identify edited citation to {m["key"]}.')
                            return value
                if field in ('uris', 'uri', 'attachmentURI', 'id'):
                    return uri(value, local)
                if field in ('annotationKey', 'attachmentKey'):
                    return item_keys.get(value, value)
            return value

        def attribute(name, raw, start, end):
            occurrence_flags = defaultdict(deque)
            while spans and spans[0][0].start() < end:
                m, flag = spans.popleft()
                if m.start() >= start:
                    occurrence_flags[link_id(m)].append(flag)
            if name == 'href':
                local_path = f'groups/{group_id}' if group_id else 'library'
                link = re.fullmatch(r'(zotero://(?:select|open-pdf)/' + local_path + r'/items/)([\w.-]+)([?#].*)?', raw)
                if group_id and not link:
                    path, separator, suffix = raw.partition('#')
                    return uri(path) + separator + suffix
                if not link:
                    item = next(qualified_links(raw), None)
                    if not item or item.start() or (raw[item.end():] and raw[item.end()] not in '?#'):
                        return raw
                    mapped = remap(item[0], occurrence_flags, 'uri')
                    return mapped + raw[item.end():]
                suffix = re.sub(r'([?&]annotation=)([\w.-]+)',
                                lambda m: m[1] + item_keys.get(m[2], m[2]), link[3] or '')
                new = link[1] + item_keys.get(link[2], link[2]) + suffix
            elif name == 'data-attachment-key':
                new = item_keys.get(raw, raw)
            elif name in ('data-annotation', 'data-citation', 'data-citation-items'):
                try:
                    original = json.loads(unquote(raw))
                except ValueError:
                    return raw
                updated = remap(original, occurrence_flags)
                if original == updated:
                    return raw
                new = quote(json.dumps(updated, ensure_ascii=False, separators=(',', ':')), safe='')
            else:
                return raw
            return new

        return NoteAttributes.rewrite(note, attribute)

    def relations(self, table, id_, data):
        for predicate, objects in (data.get('relations') or {}).items():
            self.db.execute('INSERT OR IGNORE INTO relationPredicates(predicate) VALUES(?)', (predicate,))
            for uri in [objects] if isinstance(objects, str) else objects:
                self.db.execute(f'''INSERT OR IGNORE INTO {table} SELECT ?,predicateID,? FROM relationPredicates
                    WHERE predicate=?''', (id_, self.uri(uri, replaced=predicate == 'dc:replaces'), predicate))

    def primary_rows(self):
        for key, data in self.collections.items():
            self.cids[key] = self.db.execute('INSERT INTO collections(collectionName,libraryID,key) VALUES(?,?,?)',
                                             (data['name'], self.library_id, self.collection_keys[key])).lastrowid
        for key, data in self.collections.items():
            id_ = self.cids[key]
            if data['parent']:
                self.db.execute('UPDATE collections SET parentCollectionID=? WHERE collectionID=?', (self.cids[data['parent']], id_))
            if data.get('deleted'):
                self.db.execute('INSERT INTO deletedCollections(collectionID) VALUES(?)', (id_,))
            self.relations('collectionRelations', id_, data)
        for key, data in self.items.items():
            kind = data['itemType']
            if kind not in self.types:
                raise ValueError(f'{key}: unsupported Desktop item type {kind}')
            modified = timestamp(data.get('dateModified'))
            self.ids[key] = self.db.execute('''INSERT INTO items(itemTypeID,libraryID,key,dateAdded,dateModified,clientDateModified)
                VALUES(?,?,?,?,?,?)''', (self.types[kind], self.library_id, self.item_keys[key], timestamp(data.get('dateAdded')), modified, modified)).lastrowid

        self.ids.update({alias: self.ids[key] for alias, key in self.aliases_to_payload.items()})

    def metadata(self, key, data):
        id_ = self.ids[key]
        kind = self.types[data['itemType']]
        fields = self.fields.get(kind, {})
        values = {}
        for name, value in data.items():
            if value is None or value == '':
                continue
            fid = fields.get(name) or self.aliases.get((kind, name))
            if not fid or (name not in fields and fid in values):
                continue
            value = str(value)
            if fid in self.date_fields:
                original = self.source_dates.get(key, {}).get(name)
                value = multipart_date(value, original=original)
            elif name == 'accessDate':
                if value == 'CURRENT_TIMESTAMP':
                    value = timestamp(data.get('dateAdded'))
                elif 'T' in value:
                    value = timestamp(value)
            values[fid] = value
        for fid, value in values.items():
            self.db.execute('INSERT OR IGNORE INTO itemDataValues(value) VALUES(?)', (value,))
            self.db.execute('INSERT INTO itemData SELECT ?,?,valueID FROM itemDataValues WHERE value=?', (id_, fid, value))
        for i, creator in enumerate(data.get('creators') or []):
            corporate = 'name' in creator or creator.get('fieldMode') == 1
            first = '' if corporate else creator.get('firstName', '')
            last = creator.get('name') or creator.get('lastName', '')
            if not (first or last):
                continue
            role = creator.get('creatorType') or 'author'
            if role not in self.roles:
                raise ValueError(f'{key}: unknown creator type {role}')
            self.db.execute('INSERT OR IGNORE INTO creators(firstName,lastName,fieldMode) VALUES(?,?,?)', (first, last, int(corporate)))
            self.db.execute('''INSERT INTO itemCreators SELECT ?,creatorID,?,? FROM creators
                WHERE lastName=? AND firstName=? AND fieldMode=?''', (id_, self.roles[role], i, last, first, int(corporate)))
        for tag in data.get('tags') or []:
            name, type_ = (tag, 0) if isinstance(tag, str) else (tag['tag'], tag.get('type', 0))
            if not name.strip():
                continue
            self.db.execute('INSERT OR IGNORE INTO tags(name) VALUES(?)', (name,))
            self.db.execute('INSERT OR IGNORE INTO itemTags SELECT ?,tagID,? FROM tags WHERE name=?', (id_, type_, name))
        if data.get('deleted'):
            self.db.execute('INSERT INTO deletedItems(itemID) VALUES(?)', (id_,))
        if data.get('inPublications'):
            self.db.execute('INSERT INTO publicationsItems VALUES(?)', (id_,))
        self.relations('itemRelations', id_, data)

    def children(self, key, data, stored):
        id_, kind = self.ids[key], data['itemType']
        parent = data.get('parentItem')
        if parent and parent not in self.ids:
            raise ValueError(f'{key}: missing parent item {parent}')
        pid = self.ids.get(parent)
        if kind == 'attachment':
            mode = data.get('linkMode') or 'imported_file'
            mime = data.get('contentType', '')
            path = None
            if stored:
                filename, mime = stored
                path = 'storage:' + filename
                if mode not in ('imported_url','embedded_image'):
                    mode = 'imported_file'
            elif mode == 'linked_file':
                path = data.get('path')
                self.warnings.append(f'{key}: externally linked file, {path or "path unavailable"}')
            elif mode != 'linked_url':
                filename = clean_filename(data.get('filename')) or self.item_keys[key]
                path = 'storage:' + filename
                self.warnings.append(f'{key}: file unavailable on the NAS, {filename}')
            charset = self.db.execute('SELECT charsetID FROM charsets WHERE charset=? COLLATE NOCASE', (data.get('charset'),)).fetchone()
            self.db.execute('''INSERT INTO itemAttachments(itemID,parentItemID,linkMode,contentType,charsetID,path)
                VALUES(?,?,?,?,?,?)''', (id_, pid, LINK_MODES[mode], mime, charset[0] if charset else None, path))
        if kind == 'note' or (kind == 'attachment' and data.get('note')):
            note = str(data.get('note') or '')
            note = self.note_links(note, key)
            lines = re.sub(r'<(?:br\b[^>]*|/(?:p|div|h[1-6]|li))>', '\n', note, flags=re.I)
            title = html.unescape(re.sub(r'<[^>]*>', '', lines)).strip().splitlines()
            if not re.match(r'^<div class="zotero-note znv\d+">', note):
                note = '<div class="zotero-note znv1">' + note + '</div>'
            self.db.execute('INSERT INTO itemNotes VALUES(?,?,?,?)', (id_, pid if kind == 'note' else None, note, (title or [''])[0][:120]))
        if kind == 'annotation':
            pos = data.get('annotationPosition')
            if isinstance(pos, dict):
                pos = json.dumps(pos, ensure_ascii=False)
            self.db.execute('''INSERT INTO itemAnnotations(itemID,parentItemID,type,authorName,text,comment,color,pageLabel,sortIndex,position,isExternal)
                VALUES(?,?,?,?,?,?,?,?,?,?,?)''', (id_, pid, ANNOTATIONS[data['annotationType']], data.get('annotationAuthorName'),
                data.get('annotationText'), data.get('annotationComment'), data.get('annotationColor'), data.get('annotationPageLabel'),
                data['annotationSortIndex'], pos, int(bool(data.get('annotationIsExternal')))))

    def populate(self, memberships, settings, stored):
        self.primary_rows()
        # Native annotations reference itemAttachments directly.
        for key in sorted(self.items, key=lambda k: self.items[k]['itemType']=='annotation'):
            try:
                data = self.items[key]
                self.metadata(key, data)
                self.children(key, data, stored.get(key))
            except (KeyError, TypeError, ValueError) as exc:
                raise ValueError(f'Could not export item {key}: {exc}') from exc
        for key, cid in memberships:
            self.db.execute('INSERT OR IGNORE INTO collectionItems(collectionID,itemID) VALUES(?,?)', (self.cids[cid], self.ids[key]))
        for name, value in settings.items():
            prefix = 'lastPageIndex_u_'
            if name.startswith(prefix):
                key = name[len(prefix):]
                name = prefix + self.item_keys.get(key, key)
            self.db.execute('INSERT OR REPLACE INTO syncedSettings(setting,libraryID,value) VALUES(?,?,?)', (name, self.library_id, json.dumps(value, ensure_ascii=False)))
        self.db.execute("INSERT INTO settings VALUES('search','normalizeBackfill',1)")
