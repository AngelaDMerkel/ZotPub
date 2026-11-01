"""Translate the NAS personal library into Zotero Desktop's native tables."""
import hashlib
import html
import json
import re
import secrets
import calendar
from datetime import date, datetime, timezone
from urllib.parse import quote, unquote

from directory_import import ANNOTATION_TYPES
from pdf_naming import clean_component

ALPHABET = '23456789ABCDEFGHIJKLMNPQRSTUVWXYZ'
ANNOTATIONS = {value: key for key, value in ANNOTATION_TYPES.items()}
LINK_MODES = {'imported_file': 0, 'imported_url': 1, 'linked_file': 2, 'linked_url': 3, 'embedded_image': 4}


def desktop_keys(keys):
    """Keep native keys. Deterministically map custom Web API keys into Zotero's alphabet."""
    result = {k: k for k in keys if re.fullmatch(f'[{ALPHABET}]{{8}}', k)}
    used = set(result.values())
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


def read_records(src):
    tables = {r[0] for r in src.execute("SELECT name FROM sqlite_schema WHERE type='table'")}

    def overlay(table):
        if table not in tables:
            return {}
        return {key: json.loads(data) for key, data in src.execute(f'SELECT key,data FROM {table}')}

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
        data = {**defaults, **items.get(key, {}), **file_data.get(key, {})}
        if owner in aliases:
            data['parentItem'] = parent.get('parentItem')
            if 'tags' in file_data.get(key, {}) or 'tags' in items.get(key, {}):
                data['tags'] = (parent.get('tags') or []) + (data.get('tags') or [])
            data['deleted'] = bool(parent.get('deleted') or data.get('deleted'))
        items[key] = data
    # The older CLI retained annotations even when a linked or missing attachment had no managed bytes.
    for key, owner in legacy_parents.items():
        if key not in items and key not in aliases:
            items[key] = dict(itemType='attachment', parentItem=owner, linkMode='imported_file',
                              dateAdded=items[owner].get('dateAdded'), dateModified=items[owner].get('dateModified'))
    for owner in aliases:
        del items[owner]
    if aliases:
        for data in items.values():
            owner = data.get('parentItem')
            if data['itemType'] == 'note' and owner in aliases:
                data.pop('parentItem')
                relations = data.setdefault('relations', {})
                related = relations.get('dc:relation', [])
                relations['dc:relation'] = ([related] if isinstance(related, str) else related) + [
                    f'http://zotero.org/users/1/items/{aliases[owner]}'
                ]
    extras = overlay('web_collection_data')
    collections = {key: {**extras.get(key, {}), 'name': name, 'parent': parent}
                   for key, name, parent in src.execute('SELECT id,name,parent_id FROM collections')}
    memberships = list(src.execute('SELECT item_id,collection_id FROM memberships'))
    return items, files, collections, memberships, overlay('web_settings'), aliases


def timestamp(value):
    if not value:
        return datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M:%S')
    date = datetime.fromisoformat(str(value).replace('Z', '+00:00'))
    if date.tzinfo:
        date = date.astimezone(timezone.utc)
    return date.strftime('%Y-%m-%d %H:%M:%S')


def multipart_date(value):
    prefixed = re.match(r'^(\d{4})-\d\d-\d\d (.+)', value)
    if prefixed and (prefixed[1] == '0000' or prefixed[1] in prefixed[2]):
        return value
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
            return f'{year:04d}-{month:02d}-{day:02d} ' + value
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
    prefix = '-'.join((year, month or '00', day or '00'))
    return prefix + ' ' + value


class DesktopLibrary:
    def __init__(self, db, items, collections, warnings, aliases):
        self.db = db
        self.items = items
        self.collections = collections
        self.item_keys = desktop_keys(items)
        self.aliases_to_payload = aliases
        self.item_keys.update({alias: self.item_keys[key] for alias, key in aliases.items()})
        self.collection_keys = desktop_keys(collections)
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

    def uri(self, uri):
        match = re.fullmatch(r'https?://zotero\.org/users/(?:1|local/[A-Za-z0-9]+)/(items|collections)/([^/]+)', uri)
        if match:
            kind, key = match.groups()
            keys = self.item_keys if kind == 'items' else self.collection_keys
            if key in keys:
                return f'http://zotero.org/users/local/{self.local}/{kind}/{keys[key]}'
        return uri

    def note_links(self, note):
        def remap(value, field=''):
            if isinstance(value, list):
                return [remap(v, field) for v in value]
            if isinstance(value, dict):
                return {k: remap(v, k) for k, v in value.items()}
            if isinstance(value, str):
                if field in ('uris', 'uri', 'attachmentURI', 'id'):
                    return self.uri(value)
                if field in ('annotationKey', 'attachmentKey'):
                    return self.item_keys.get(value, value)
            return value

        def attribute(match):
            name, delimiter, raw = match.groups()
            if name == 'href':
                link = re.fullmatch(r'(zotero://(?:select|open-pdf)/library/items/)([\w.-]+)([?#].*)?', raw)
                if not link:
                    return match[0]
                suffix = re.sub(r'([?&](?:amp;)?annotation=)([\w.-]+)',
                                lambda m: m[1] + self.item_keys.get(m[2], m[2]), link[3] or '')
                new = link[1] + self.item_keys.get(link[2], link[2]) + suffix
            elif name == 'data-attachment-key':
                new = self.item_keys.get(raw, raw)
            else:
                try:
                    original = json.loads(unquote(html.unescape(raw)))
                except ValueError:
                    return match[0]
                updated = remap(original)
                if original == updated:
                    return match[0]
                new = quote(json.dumps(updated, ensure_ascii=False, separators=(',', ':')), safe='')
            return name + '=' + delimiter + new + delimiter

        return re.sub(r"""\b(href|data-(?:attachment-key|annotation|citation(?:-items)?))=(["'])(.*?)\2""",
                      attribute, note, flags=re.DOTALL)

    def relations(self, table, id_, data):
        for predicate, objects in (data.get('relations') or {}).items():
            self.db.execute('INSERT OR IGNORE INTO relationPredicates(predicate) VALUES(?)', (predicate,))
            for uri in [objects] if isinstance(objects, str) else objects:
                self.db.execute(f'''INSERT OR IGNORE INTO {table} SELECT ?,predicateID,? FROM relationPredicates
                    WHERE predicate=?''', (id_, self.uri(uri), predicate))

    def primary_rows(self):
        for key, data in self.collections.items():
            self.cids[key] = self.db.execute('INSERT INTO collections(collectionName,libraryID,key) VALUES(?,1,?)',
                                             (data['name'], self.collection_keys[key])).lastrowid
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
                VALUES(?,1,?,?,?,?)''', (self.types[kind], self.item_keys[key], timestamp(data.get('dateAdded')), modified, modified)).lastrowid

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
                value = multipart_date(value)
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
                filename = clean_component(data.get('filename')) or self.item_keys[key]
                path = 'storage:' + filename
                self.warnings.append(f'{key}: file unavailable on the NAS, {filename}')
            charset = self.db.execute('SELECT charsetID FROM charsets WHERE charset=? COLLATE NOCASE', (data.get('charset'),)).fetchone()
            self.db.execute('''INSERT INTO itemAttachments(itemID,parentItemID,linkMode,contentType,charsetID,path)
                VALUES(?,?,?,?,?,?)''', (id_, pid, LINK_MODES[mode], mime, charset[0] if charset else None, path))
        if kind == 'note' or (kind == 'attachment' and data.get('note')):
            note = str(data.get('note') or '')
            note = self.note_links(note)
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
            self.db.execute('INSERT INTO syncedSettings(setting,libraryID,value) VALUES(?,1,?)', (name, json.dumps(value, ensure_ascii=False)))
        self.db.execute("INSERT INTO settings VALUES('search','normalizeBackfill',1)")
