"""Match incoming bibliographic references to the single-user NAS library."""

from bisect import bisect_left
from contextlib import contextmanager
from contextvars import ContextVar
from functools import lru_cache
from collections import Counter, defaultdict
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re

from pdf_naming import has_table, queue_owner_files


CHILD_TYPES = {'note', 'attachment', 'annotation'}
MODES = ('skip', 'fill-missing')
SCHEMA = json.loads((Path(__file__).resolve().parents[1] / 'server' / 'web-schema.json').read_text())['itemTypes']
_group = ContextVar('desktop_import_group', default=None)


@contextmanager
def group_scope(group):
    previous = _group.set(group)
    try:
        yield
    finally:
        _group.reset(previous)


def uri_scope():
    return 'groups/' + str(_group.get()) if _group.get() else 'users/1'


@lru_cache(maxsize=64)
def scoped_uri(scope):
    return re.compile(r'https?://zotero\.org/' + re.escape(scope) + r'/items/([A-Za-z0-9_-]+)$')



def doi(value):
    if not isinstance(value, str):
        return ''
    value = re.sub(r'^(?:doi:\s*|https?://(?:dx\.)?doi\.org/)', '', value.strip(), flags=re.I).casefold()
    return value if re.fullmatch(r'10\.\d{4,9}/[^\s]+', value) else ''


def populated(data, field):
    value = data.get(field)
    if isinstance(value, str):
        return bool(value.strip())
    if field == 'creators' and isinstance(value, list):
        return any(isinstance(c, dict) and any(str(c.get(k) or '').strip() for k in ('name', 'firstName', 'lastName')) for c in value)
    return value not in (None, [])


def missing_fields(incoming, existing, key, target):
    if incoming['itemType'] != existing.get('itemType'):
        return {}
    schema = SCHEMA.get(incoming['itemType'], {})
    title = schema.get('titleField', 'title')
    if title != 'title':
        incoming = {**incoming, title: incoming.get(title, incoming.get('title'))}
        existing = {**existing, title: existing.get(title, existing.get('title'))}
    fields = dict.fromkeys([title, 'creators', *schema.get('fields', [])])
    return {f: incoming[f] for f in fields if populated(incoming, f) and (not populated(existing, f) or (f == title and existing.get(f) == target))
            and not (f == title and incoming[f] == key)}


def policy(db, mode=None, enabled=None):
    if enabled is None and mode is None:
        row = (db.execute("SELECT data FROM web_settings WHERE key='nasDeduplicateImports'").fetchone()
               if has_table(db, 'web_settings') else None)
        enabled = row is None or json.loads(row[0]) is not False
    return mode or ('fill-missing' if enabled else 'skip'), enabled


def identity(field, value):
    if field == 'tags':
        return str(value.get('tag', '') if isinstance(value, dict) else value).strip().casefold()
    if not isinstance(value, dict):
        return ''
    return json.dumps([str(value.get(k) or '').strip().casefold()
                       for k in ('creatorType', 'name', 'firstName', 'lastName')], ensure_ascii=False)


def remember(db, source, field, values):
    if not values:
        return
    db.execute('CREATE TABLE IF NOT EXISTS zotero_import_values(source TEXT,field TEXT,value TEXT,PRIMARY KEY(source,field,value))')
    db.executemany('INSERT OR IGNORE INTO zotero_import_values VALUES(?,?,?)', ((source,field,v) for v in values))


def previous(db, source, field):
    if not has_table(db, 'zotero_import_values'):
        return set()
    return {r[0] for r in db.execute('SELECT value FROM zotero_import_values WHERE source=? AND field=?', (source,field))}


def scalar_receipt(field, value):
    return field + ':' + hashlib.sha256(str(value).encode()).hexdigest()


def remember_metadata(db, key, incoming, accepted=None):
    remember(db, key, 'baseline', ['1'])
    fields = SCHEMA.get(incoming.get('itemType'), {}).get('fields', [])
    remember(db, key, 'scalars', [scalar_receipt(f, incoming[f]) for f in fields
                                 if populated(incoming, f) and (accepted is None or accepted.get(f) == incoming[f])])
    for field in ('tags', 'creators'):
        values = {identity(field, v) for v in incoming.get(field, [])}
        if accepted is not None:
            values.intersection_update(identity(field, v) for v in accepted.get(field, []) or [])
        remember(db, key, field, values)


def metadata_delta(db, incoming, local, key, target, enrich):
    if incoming['itemType'] != local.get('itemType'):
        return {}
    fields = missing_fields(incoming, local, key, target)
    if enrich:
        received = previous(db, key, 'scalars')
        fields = {f: v for f, v in fields.items() if f == 'creators' or scalar_receipt(f, v) not in received}
        for field in ('tags', 'creators'):
            fields.pop(field, None)
            current = local.get(field) or []
            if field == 'creators' and not populated(local, field):
                current = []
            seen = previous(db, key, field) | {identity(field, v) for v in current}
            additions = []
            for entry in incoming.get(field) or []:
                value = identity(field, entry)
                if value and value not in seen:
                    seen.add(value)
                    additions.append(entry)
            if additions:
                fields[field] = current + additions
    return fields


def add_collection(db, source, target, collection):
    # Remember imported memberships so a later snapshot does not undo a local removal.
    if has_table(db, 'zotero_import_values') and db.execute(
        "SELECT 1 FROM zotero_import_values WHERE source=? AND field='collections' AND value=?", (source, collection)
    ).fetchone():
        return False
    added = db.execute('''SELECT 1 FROM collections WHERE id=? AND NOT EXISTS
        (SELECT 1 FROM memberships WHERE item_id=? AND collection_id=?)''', (collection, target, collection)).fetchone()
    if added:
        db.execute('INSERT INTO library_membership_write VALUES(?,?)', (target, collection))
    remember(db, source, 'collections', [collection])
    return bool(added)


def field_preview(value):
    if isinstance(value, list):
        value = ', '.join(c.get('tag') or c.get('name') or ' '.join(filter(None, (c.get('firstName'), c.get('lastName'))))
                          for c in value if isinstance(c, dict))
    text = str(value)
    return text if len(text) <= 180 else text[:179] + '…'


def desktop_owners(src):
    account = dict(src.execute("SELECT key,value FROM settings WHERE setting='account'")) if has_table(src, 'settings') else {}
    owners = {str(account['userID'])} if account.get('userID') else set()
    if account.get('localUserKey'):
        owners.add('local/' + account['localUserKey'])
    return owners


def desktop_replacements(src, library, owners, *, group=None):
    """Read personal-library replacement keys in the Desktop schema."""
    history = defaultdict(set)
    if not has_table(src, 'itemRelations'):
        return history
    retired_keys = set()
    for key, uri in src.execute("""SELECT i.key,r.object FROM itemRelations r JOIN items i USING(itemID)
        JOIN relationPredicates p USING(predicateID) WHERE p.predicate='dc:replaces' AND i.libraryID=?
        AND i.itemID NOT IN (SELECT itemID FROM deletedItems)""", (library,)):
        if group:
            match = re.fullmatch(r'https?://zotero\.org/groups/' + str(group) + r'/items/([A-Z0-9]{8})', uri)
            prior = match[1] if match else None
        else:
            match = re.fullmatch(r'https?://zotero\.org/users/(local/[A-Za-z0-9]+|[0-9]+)/items/([A-Z0-9]{8})', uri)
            prior = match[2] if match and match[1] in owners else None
        if prior and prior != key:
            history[key].add(prior)
            retired_keys.add(prior)
    if retired_keys:
        # A restored note or file can still be a valid link destination in this snapshot.
        live = {key for key, in src.execute("""SELECT key FROM items WHERE libraryID=?
            AND key IN (SELECT value FROM json_each(?)) AND itemID NOT IN (SELECT itemID FROM deletedItems)""",
            (library, json.dumps(sorted(retired_keys))))}
        for keys in history.values():
            keys.difference_update(live)
    return history


def include_history(data, keys):
    if keys:
        data['relations'] = {'dc:replaces': ['http://zotero.org/' + uri_scope() + '/items/' + k for k in sorted(keys)]}


class MatchIndex:
    def __init__(self, db, enabled=None, related=None):
        self.enabled = enabled
        self.related = defaultdict(set, {key: set(links) for key, links in (related or {}).items()})
        self.proposed = {}
        self.protected = ({key for key, in db.execute('SELECT key FROM zotero_sync_preserved_items')}
                          if has_table(db, 'zotero_sync_preserved_items') else set())
        self.db = db
        self.refs = {}
        self.ref_doi = {}
        self.dois = defaultdict(set)
        self.replaced = defaultdict(set)
        self.reserved = {row[0] for row in db.execute('SELECT id FROM items UNION ALL SELECT id FROM attachments')}
        self.aliases = (dict(db.execute('SELECT source,target FROM zotero_import_matches'))
                        if has_table(db, 'zotero_import_matches') else {})
        active = """SELECT id,json_extract(data,'$.itemType'),json_extract(data,'$.DOI'),
                    data->'$.relations."dc:replaces"',data->'$.relations."dc:relation"' FROM items
                    WHERE NOT coalesce(json_extract(data,'$.deleted'),0)
                    AND coalesce(json_extract(data,'$.parentItem'),'') IN ('',0)
                    AND json_extract(data,'$.itemType') NOT IN ('attachment','note','annotation')"""
        for key, kind, raw_doi, replaced, related_links in db.execute(active):
            self.refs[key] = kind
            links = json.loads(related_links) if related_links else []
            for uri in links if isinstance(links, list) else [links]:
                collect_related(self.related, key, uri, (uri_scope(),))
            identifier = doi(raw_doi)
            if identifier:
                self.ref_doi[key] = identifier
                self.dois[kind, identifier].add(key)
            urls = json.loads(replaced) if replaced else []
            for url in urls if isinstance(urls, list) else [urls]:
                match = scoped_uri(uri_scope()).fullmatch(url) if isinstance(url, str) else None
                if match:
                    self.replaced[match[1]].add(key)
        if has_table(db, 'web_deleted'):
            self.reserved.update(r[0] for r in db.execute("SELECT key FROM web_deleted WHERE kind='items'"))
        self.tracked = ({r[0] for r in db.execute("SELECT id FROM zotero_imported WHERE kind='item'")}
                        if has_table(db, 'zotero_imported') else set())
        self.reserved.update(self.tracked)
        self.legacy = self.tracked.copy()
        if has_table(db, 'zotero_import_values'):
            self.legacy.difference_update(r[0] for r in db.execute('SELECT DISTINCT source FROM zotero_import_values'))

    def redirects(self, matches, files, owners=()):
        targets = {old: next(iter(ids)) for old, ids in self.replaced.items()
                   if len(ids) == 1 and old not in self.refs}
        for old, target in self.aliases.items():
            target = targets.get(target, target)
            if target in self.refs and old not in self.refs:
                targets[old] = target
        targets.update({key: m['target'] for key, m in matches.items() if m['target'] and m['target'] != key})
        for old, successors in self.incoming.items():
            resolved = {matches.get(k, {}).get('target', k if k not in self.reserved else '') for k in successors}
            if old in targets:
                resolved.add(targets[old])
            if len(resolved) == 1 and '' not in resolved:
                target, = resolved
                if target == old or old not in self.refs:
                    targets[old] = target
        targets.update(files)
        # Desktop citation URIs identify their source account. Keep other libraries' links intact.
        return note_redirects(targets, owners)

    def plan(self, references, *, history=None):
        self.desktop = {}
        self.incoming = defaultdict(set)
        self.deleted_predecessors = set()
        for key, retired in (history or {}).items():
            if key not in references or references[key]['itemType'] in CHILD_TYPES:
                continue
            if key in self.reserved and key not in self.refs and key not in self.aliases:
                continue
            owners = set()
            removed = False
            for old in retired:
                if old in references:
                    continue
                if old not in self.reserved or old in self.refs:
                    self.incoming[old].add(key)
                target = self.aliases.get(old, old)
                candidates = {target} if target in self.refs else self.replaced.get(target, ())
                owners.update(k for k in candidates if k in self.tracked or self.refs[k] == references[key]['itemType'])
                if not candidates and target in self.reserved:
                    row = self.db.execute("SELECT json_extract(data,'$.deleted'),json_extract(data,'$.itemType') FROM items WHERE id=?", (target,)).fetchone()
                    removed |= bool(row and row[0] and (target in self.tracked or row[1] == references[key]['itemType'])) or (
                        row is None and not self.db.execute('SELECT 1 FROM attachments WHERE id=?', (target,)).fetchone())
            if removed and not owners:
                self.deleted_predecessors.add(key)
            if owners:
                prior = key if key in self.refs else self.aliases.get(key, key)
                owners.update({prior} if prior in self.refs else self.replaced.get(prior, ()))
                self.desktop[key] = owners
        # A known Zotero key can identify the owner even when the DOI is new
        # to the destination and that source row comes later in the snapshot.
        if self.enabled:
            for key, data in references.items():
                kind = data['itemType']
                target = self.aliases.get(key, key)
                if target not in self.refs and len(self.replaced.get(target, ())) == 1:
                    target = next(iter(self.replaced[target]))
                if len(self.desktop.get(key, ())) == 1:
                    target = next(iter(self.desktop[key]))
                identifier = doi(data.get('DOI'))
                if identifier and self.refs.get(target) == kind and self.ref_doi.get(target, identifier) == identifier:
                    self.dois[kind, identifier].add(target)
        return {k: match for k, data in references.items() if (match := self.match(k, data))}

    def match(self, key, incoming):
        kind = incoming['itemType']
        if kind in CHILD_TYPES or incoming.get('parentItem'):
            return None
        prior = self.aliases.get(key, key)
        identifier = doi(incoming.get('DOI'))
        desktop = self.desktop.get(key, ())
        if len(desktop) > 1:
            return dict(key=key, target='', reason='ambiguous', title=incoming.get('title') or key,
                        incomingTitle=incoming.get('title') or key, identifier=identifier,
                        holdReason='Multiple existing records match Desktop merge history', fields={})
        if key in self.refs:
            target, reason = key, 'key'
        elif prior in self.refs:
            target, reason = prior, 'previous'
        elif len(self.replaced.get(prior, ())) == 1:
            target, reason = next(iter(self.replaced[prior])), 'merge'
        elif desktop:
            target, reason = next(iter(desktop)), 'merge'
        elif key in self.deleted_predecessors:
            return dict(key=key, target='', reason='deleted', title=incoming.get('title') or key,
                        incomingTitle=incoming.get('title') or key, identifier=identifier,
                        holdReason='Desktop merge predecessor was removed from the NAS library', fields={})
        elif self.enabled is False or key in self.reserved or key in self.aliases or prior in self.replaced or not identifier:
            return None
        else:
            candidates = self.dois[kind, identifier]
            if not candidates:
                if self.enabled:
                    self.proposed[key] = incoming
                    candidates.add(key)
                return None
            if len(candidates) > 1:
                if not self.enabled:
                    return None
                return dict(key=key, target='', reason='ambiguous', title=incoming.get('title') or key,
                            incomingTitle=incoming.get('title') or key, identifier=identifier,
                            holdReason='Multiple existing records share DOI ' + identifier, fields={})
            target, reason = next(iter(candidates)), 'doi'
            if target in self.protected or target in self.related.get(key, ()):
                # An identifier cannot override explicit separation of two editions.
                return None
        if target in self.proposed:
            local = self.proposed[target]
        elif self.refs[target] == kind or reason in ('previous', 'merge') or (
            reason == 'key' and key in self.tracked
        ):
            local = json.loads(self.db.execute('SELECT data FROM items WHERE id=?', (target,)).fetchone()[0])
        else:
            return None
        baseline = key in self.legacy
        fields = {} if baseline else metadata_delta(self.db, incoming, local, key, target, self.enabled)
        return dict(key=key, target=target, reason=reason, title=local.get('title') or target,
                    incomingTitle=incoming.get('title') or key, baseline=baseline,
                    identifier=doi(incoming.get('DOI')) if reason == 'doi' else None,
                    fields={name: field_preview(value) for name, value in fields.items()})


def modification_time():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def encode_merged(data, kind):
    encoded = json.dumps(data, ensure_ascii=False, separators=(',', ':'))
    if len(encoded.encode()) > 1048576:
        raise ValueError(f'Merged {kind} metadata is too large.')
    return encoded


def ensure_source_dates(db):
    db.execute("""CREATE TABLE IF NOT EXISTS zotero_source_dates(
        id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE, fields TEXT NOT NULL)""")


def apply_match(db, incoming, match, mode, allowed_fields=None, enrich=False):
    key, target = match['key'], match['target']
    retired = []
    for uri in incoming.get('relations', {}).get('dc:replaces', []):
        old = scoped_uri(uri_scope()).fullmatch(uri)[1]
        if old != target and not db.execute('SELECT 1 FROM items WHERE id=? UNION ALL SELECT 1 FROM attachments WHERE id=?',
                                            (old, old)).fetchone():
            retired.append(old)
    if key != target or retired:
        db.execute('CREATE TABLE IF NOT EXISTS zotero_import_matches(source TEXT PRIMARY KEY,target TEXT NOT NULL)')
        if key != target:
            db.execute('INSERT INTO zotero_import_matches VALUES(?,?) ON CONFLICT(source) DO UPDATE SET target=excluded.target',
                       (key, target))
        db.executemany('INSERT OR IGNORE INTO zotero_import_matches VALUES(?,?)', ((old, target) for old in retired))
    db.execute("INSERT OR IGNORE INTO zotero_imported VALUES('item',?)", (key,))
    if match.get('baseline'):
        # This source predates value receipts. Its first snapshot establishes a
        # baseline, so an old export cannot undo a removal or edit on the NAS.
        remember_metadata(db, key, incoming)
        return []
    remember(db, key, 'baseline', ['1'])
    if mode == 'skip':
        return []
    raw, updated, version = db.execute('SELECT data,updated,version FROM items WHERE id=?', (target,)).fetchone()
    data = json.loads(raw)
    fields = metadata_delta(db, incoming, data, key, target, enrich)
    if allowed_fields is not None:
        fields = {k: v for k, v in fields.items() if k in allowed_fields}
    if fields:
        now = modification_time()
        native = SCHEMA.get(data['itemType'], {}).get('nativeDates', ())
        accepted_dates = {f: fields[f] for f in native if f in fields}
        if key != target and native and version == 1 and data.get('key') == target and db.execute(
                "SELECT 1 FROM zotero_imported WHERE kind='item' AND id=?", (target,)).fetchone():
            ensure_source_dates(db)
            db.execute('INSERT OR IGNORE INTO zotero_source_dates VALUES(?,?)',
                       (target, json.dumps({f:data[f] for f in native if f in data})))
        if accepted_dates:
            ensure_source_dates(db)
            db.execute("""INSERT INTO zotero_source_dates VALUES(?,?) ON CONFLICT(id) DO UPDATE
                SET fields=json_patch(fields,excluded.fields)""", (target, json.dumps(accepted_dates)))
        data.update(fields, dateModified=now)
        data['dateAdded'] = data.get('dateAdded') or updated
        title = SCHEMA.get(data['itemType'], {}).get('titleField')
        if title in fields:
            data['title'] = fields[title]
        db.execute('INSERT INTO library_item_write VALUES(?,?,?,0,NULL)',
                   (target, encode_merged(data, 'reference'), now))
        if fields.keys() & {'title', 'date', 'creators', title}:
            queue_owner_files(db, target)
    if enrich and data.get('itemType') == incoming['itemType']:
        remember_metadata(db, key, incoming, accepted=data)
    return list(fields)


def attachment_redirects(db):
    """Read replacement history from both first-class and legacy managed attachments."""
    targets = defaultdict(set)
    for key, raw in db.execute("""
        WITH keys AS (SELECT id FROM attachments UNION SELECT id FROM items WHERE json_extract(data,'$.itemType')='attachment')
        SELECT k.id, coalesce(f.data->'$.relations', i.data->'$.relations')
        FROM keys k LEFT JOIN items i ON i.id=k.id LEFT JOIN web_file_data f ON f.key=k.id
        WHERE NOT coalesce(json_extract(f.data,'$.deleted'),json_extract(i.data,'$.deleted'),0)
    """):
        relations = json.loads(raw) if raw else {}
        urls = relations.get('dc:replaces', []) if isinstance(relations, dict) else []
        for url in urls if isinstance(urls, list) else [urls]:
            match = scoped_uri(uri_scope()).fullmatch(url) if isinstance(url, str) else None
            if match:
                targets[match[1]].add(key)
    occupied = 'SELECT 1 FROM items WHERE id=? UNION ALL SELECT 1 FROM attachments WHERE id=? LIMIT 1'
    return {key: next(iter(values)) for key, values in targets.items()
            if len(values) == 1 and not db.execute(occupied, (key, key)).fetchone()}

def managed_paths(db):
    # Keep trashed keys reserved while withholding their bytes from import matches.
    return dict(db.execute("""SELECT a.id,CASE WHEN NOT coalesce(json_extract(f.data,'$.deleted'),
        json_extract(i.data,'$.deleted'),0) THEN a.path END FROM attachments a
        LEFT JOIN items i ON i.id=a.id LEFT JOIN web_file_data f ON f.key=a.id"""))


_NOTE_ITEM = re.compile(
    r'(https?://zotero\.org/users/(?P<user>(?:local/[a-z0-9]+|\d+))/items/|zotero://(?:select|open-pdf)/library/items/|'
    r'https?%3a%2f%2fzotero\.org%2fusers%2f(?P<encoded_user>(?:local%2f[a-z0-9]+|\d+))%2fitems%2f|'
    r'zotero%3a%2f%2f(?:select|open-pdf)%2flibrary%2fitems%2f)'
    r'(?P<key>[a-z0-9_-]+)', re.I)


@lru_cache(maxsize=64)
def note_pattern(group):
    if group is None:
        return _NOTE_ITEM
    # Explicit group URIs belong to this group only. Personal and other group links are external.
    prefix = r'(?:https?://zotero\.org|zotero://(?:select|open-pdf))/groups/' + str(group) + '/items/'
    encoded = r'(?:https?%3a%2f%2fzotero\.org|zotero%3a%2f%2f(?:select|open-pdf))%2fgroups%2f' + str(group) + '%2fitems%2f'
    return re.compile('(' + prefix + '|' + encoded + r')(?P<key>[a-z0-9_-]+)', re.I)


def note_redirects(targets, owners=('1',)):
    qualified = {(owner, key): target for owner in owners for key, target in targets.items()}
    return {**targets, **qualified}


def link_owner(match):
    if _group.get() is not None:
        return None
    owner = match['user'] or match['encoded_user']
    return re.sub('%2f', '/', owner, flags=re.I) if owner else None


def note_keys(note, owners=('1',)):
    return (m['key'] for m in note_pattern(_group.get()).finditer(note or '') if (owner := link_owner(m)) is None or owner in owners)


def qualified_links(note):
    return (m for m in note_pattern(_group.get()).finditer(note or '') if link_owner(m) is not None)


def link_id(match):
    return link_owner(match) + '/' + match['key']


def link_blocks(note, legacy=False):
    """Identify URI occurrences by the paragraph that moves with them, in Python and Node."""
    boundary = r'</?(?:p|div|li|h[1-6]|blockquote|pre|tr)\b'
    if legacy or not re.search(r'<[a-z][\w:-]*(?=[\s/>])', note, re.I):
        boundary += r'|[\r\n]'
    starts = [0, *(m.start() for m in re.finditer(boundary, note, re.I)), len(note)]
    blocks = defaultdict(list)
    for start, end in zip(starts, starts[1:]):
        block = note[start:end]
        digest = None
        for i, match in enumerate(qualified_links(block)):
            if digest is None:
                digest = hashlib.sha256(block.encode()).hexdigest()
            blocks[link_id(match)].append(f'{digest}:{i}')
    return blocks


def align_bits(record, blocks):
    bits, saved = record['bits'], record['blocks']
    if blocks == saved:
        return bits
    evidence = defaultdict(set)
    for block, bit in zip(saved, bits):
        evidence[block].add(bit)
    extra = Counter(blocks) - Counter(saved)
    aligned = [next(iter(evidence[b])) if b not in extra and len(evidence[b]) == 1 else '?' for b in blocks]
    if len(blocks) == len(saved):
        remaining = Counter(bits) - Counter(aligned)
        if len(remaining) == 1:
            bit, = remaining
            aligned = [bit if x == '?' else x for x in aligned]
    return ''.join(aligned)


def ownership_flags(note, order, accounts=()):
    """Classify each qualified URI. Older catalogs have only per-key account receipts."""
    ids = [link_id(m) for m in qualified_links(note)]
    counts = Counter(ids)
    order = dict(order)
    blocks = {}
    for key in counts:
        entry = order.get(key)
        if isinstance(entry, dict):
            legacy = entry.get('version') != 2
            if legacy not in blocks:
                blocks[legacy] = link_blocks(note, legacy)
            order[key] = align_bits(entry, blocks[legacy][key])
    seen = Counter()
    flags = []
    for key in ids:
        bits = order.get(key, '')
        if len(bits) == counts[key]:
            bit = bits[seen[key]]
            local = None if bit == '?' else bit == '1'
        else:
            local = key not in accounts if key.startswith('1/') else key in accounts
        flags.append(local)
        seen[key] += 1
    return flags


def stored_order(db, key):
    rows = previous(db, key, 'note-link-order')
    return json.loads(next(iter(rows))) if rows else {}


def note_flags(db, key, note):
    return ownership_flags(note, stored_order(db, key), previous(db, key, 'note-accounts'))


def save_note_flags(db, key, note, flags):
    # Store occurrence order for account-sensitive notes, including after keys converge.
    groups = defaultdict(list)
    for match, local in zip(qualified_links(note), flags, strict=True):
        groups[link_id(match)].append('?' if local is None else '1' if local else '0')
    order = {k: ''.join(bits) for k, bits in groups.items()}
    if not any(bits != ('1' if k.startswith('1/') else '0') * len(bits) for k,bits in order.items()) and not previous(db, key, 'note-accounts'):
        order = {}
    mixed = [k for k, bits in order.items() if len(set(bits)) > 1 or '?' in bits]
    if mixed:
        blocks = link_blocks(note)
        for k in mixed:
            order[k] = {'bits': order[k], 'blocks': blocks[k], 'version': 2}
    old = stored_order(db, key)
    if old != order:
        if old:
            db.execute("DELETE FROM zotero_import_values WHERE source=? AND field='note-link-order'", (key,))
        if order:
            remember(db, key, 'note-link-order', [json.dumps(order, sort_keys=True)])


def note_account_receipts(note, owners):
    for match in note_pattern(_group.get()).finditer(note or ''):
        owner = link_owner(match)
        if owner and ((owner == '1' and owner not in owners) or (owner != '1' and owner in owners)):
            yield owner + '/' + match['key']


def remember_note_accounts(db, key, note, owners, stored=None):
    if owners != {'1'} and note:
        remember(db, key, 'note-accounts', set(note_account_receipts(note, owners)))
        save_note_flags(db, key, note if stored is None else stored, [link_owner(m) in owners for m in qualified_links(note)])


def recover_note_accounts(db, key, source, stored, owners, redirects):
    """An older import can recover occurrence ownership only when its note still agrees with the source."""
    if not source or not stored or owners == {'1'} or not any(note_account_receipts(source, owners)):
        return
    if stored_order(db, key):
        return
    if stored != source:
        normalized = {'note': source}
        rewrite_note(normalized, redirects)
        if stored != normalized['note']:
            return
    remember_note_accounts(db, key, source, owners, stored)


def stored_note_targets(src, dst, library, owners, key, note, targets):
    """Resolve qualified links using their source note; NAS-authored notes use account 1."""
    links = {}
    original = None
    flags = iter(note_flags(dst, key, note)) if stored_order(dst, key) else None
    for match in note_pattern(_group.get()).finditer(note or ''):
        item = match['key']
        owner = link_owner(match)
        local = next(flags) if flags is not None and owner is not None else None
        if item not in targets:
            continue
        if flags is not None and owner is not None:
            if local is None:
                raise ValueError('Cannot identify the edited citation to ' + item + '.')
            if local:
                links[item] = targets[item]
                links[owner, item] = targets[item]
            continue
        if owner is None:
            links[item] = targets[item]
            continue
        if original is None:
            row = src.execute("""SELECT n.note FROM itemNotes n JOIN items i USING(itemID)
                WHERE i.libraryID=? AND i.key=?""", (library, key)).fetchone() if owners != {'1'} else None
            original = previous(dst, key, 'note-accounts')
            if row:
                original.update(note_account_receipts(row[0], owners))
        # Account 1 is local by default; its presence in a foreign source note makes it external.
        recorded = owner + '/' + item in original
        allowed = not recorded if owner == '1' else recorded
        if allowed:
            links[owner, item] = targets[item]
    return links


def rewrite_note(data, redirects, flags=None):
    original = data.get('note')
    if not isinstance(original, str) or not redirects:
        return False
    ownership = iter(flags) if flags is not None else None
    def replace(match):
        owner = link_owner(match)
        key = match['key']
        if owner is not None and ownership is not None:
            local = next(ownership)
            if local is None and key in redirects:
                raise ValueError('Cannot identify the edited citation to ' + key + '.')
            target = redirects.get(key) if local else None
        else:
            target = redirects.get(key if owner is None else (owner, key))
        if not target:
            return match[0]
        prefix = match[1]
        if owner not in (None, '1'):
            start, end = match.span('user' if match['user'] else 'encoded_user')
            prefix = prefix[:start-match.start()] + '1' + prefix[end-match.start():]
        return prefix + target
    rewritten = note_pattern(_group.get()).sub(replace, original)
    if rewritten == original:
        return False
    data['note'] = rewritten
    return True


def rewrite_stored_note(db, data, redirects, owner, *, embedded=False):
    original = data.get('note')
    key = data.get('key', owner) if embedded else owner
    flags = note_flags(db, key, original) if original and stored_order(db, key) else None
    if not rewrite_note(data, redirects, flags):
        return False
    if flags is not None:
        save_note_flags(db, key, data['note'], flags)
    if (embedded or data.get('itemType') == 'note') and has_table(db, 'connector_items'):
        keyed = any(r[1] == 'added_note_key' for r in db.execute('PRAGMA table_info(connector_items)'))
        if has_table(db, 'connector_promoted_notes'):
            binding = 'c.item_id=? AND n.session_id IS NULL' if embedded else 'n.note_key=?'
            params = [owner]
            if keyed and embedded:
                binding += ' AND (c.added_note_key IS NULL OR c.added_note_key=?)'
                params.append(data.get('key'))
            elif keyed:
                binding = '(CASE WHEN n.session_id IS NULL THEN c.added_note_key ELSE n.note_key END)=?'
            receipt = db.execute(f"""SELECT c.session_id,c.source FROM connector_items c
                LEFT JOIN connector_promoted_notes n USING(session_id,source)
                WHERE {binding} AND c.added_note=?""", (*params, original)).fetchone()
        else:
            receipt = db.execute('SELECT session_id,source FROM connector_items WHERE item_id=? AND added_note=?',
                                 (owner, original)).fetchone() if embedded else None
        if receipt:
            db.execute('UPDATE connector_items SET added_note=? WHERE session_id=? AND source=?',
                       (data['note'], *receipt))
            if not keyed:  # Older services use a single value for the client draft and the stored note.
                db.execute('UPDATE connector_sessions SET note=? WHERE id=? AND note=?',
                           (data['note'], receipt[0], original))
    return True


FILE_SCALARS = ('rights', 'url', 'accessDate')


def file_scalars(data):
    fields = {field: data[field] for field in FILE_SCALARS if data.get(field)}
    if data.get('title') and data['title'] not in (data.get('filename'), data.get('key')):
        fields['title'] = data['title']
    return fields


def file_edition(data):
    fields = file_scalars(data)
    if data.get('contentType'):
        fields['contentType'] = data['contentType']
    return fields


def collect_related(related, key, uri, scopes):
    if isinstance(uri, str):
        for scope in scopes:
            match = scoped_uri(scope).fullmatch(uri)
            if match and match[1] != key:
                other = match[1]
                related[key].add(other)
                related[other].add(key)
                break


def desktop_related_items(src, library, owners, keys):
    related = defaultdict(set)
    if keys and has_table(src, 'itemRelations'):
        scopes = {uri_scope()} if uri_scope().startswith('groups/') else {'users/' + owner for owner in owners}
        for key, uri in src.execute("""SELECT i.key,r.object FROM itemRelations r JOIN items i USING(itemID)
                JOIN relationPredicates p USING(predicateID) WHERE i.libraryID=? AND p.predicate='dc:relation'""", (library,)):
            if key in keys:
                collect_related(related, key, uri, scopes)
    return related


class FileCopies:
    """Find equal files for merged parents without scanning the library for each incoming file."""
    def __init__(self, db, owners, resolve, related):
        self.db = db
        self.owners = set(owners)
        self.resolve = resolve
        self.related = related
        self.by_owner = defaultdict(list)
        self.hashes = {}
        self.version = None

    def added(self, parent, key, relative):
        if parent in self.owners:
            self.by_owner[parent].append((key, relative))

    def edition(self, key):
        name, mime, raw, overlay = self.db.execute("""SELECT a.name,a.mime,i.data,f.data FROM attachments a
            LEFT JOIN items i ON i.id=a.id LEFT JOIN web_file_data f ON f.key=a.id WHERE a.id=?""", (key,)).fetchone()
        data = {'key': key, 'filename': name, 'contentType': mime, **json.loads(raw or '{}'), **json.loads(overlay or '{}')}
        edition = file_edition(data)
        # The writer fills an empty title. It preserves even a filename used as
        # an explicit NAS title, so retain that value for candidate comparison.
        if data.get('title'):
            edition['title'] = data['title']
        return edition

    def matching(self, parent, size, sha256, excluded):
        if parent not in self.owners:
            return
        version = self.db.execute('PRAGMA data_version').fetchone()[0]
        if self.version != version:
            self.by_owner.clear()
            rows = self.db.execute("""SELECT o.id,o.path,o.owner,
                    coalesce(f.data->'$."relations"."dc:relation"',i.data->'$."relations"."dc:relation"')
                FROM web_attachment_owners o JOIN attachments a ON a.id=o.id
                LEFT JOIN items i ON i.id=o.id LEFT JOIN web_file_data f ON f.key=o.id
                WHERE NOT o.deleted AND o.owner IN (SELECT value FROM json_each(?)) ORDER BY a.rowid""", (json.dumps(sorted(self.owners)),))
            for key, relative, owner, raw in rows:
                self.added(owner, key, relative)
                urls = json.loads(raw) if raw else []
                for uri in urls if isinstance(urls, list) else [urls]:
                    collect_related(self.related, key, uri, (uri_scope(),))
            self.version = version
        for key, relative in self.by_owner[parent]:
            if key in excluded:
                continue
            if not relative.startswith('files/'):
                raise ValueError('Invalid managed attachment path.')
            try:
                path = self.resolve(relative)
                if path.resolve() != path:
                    raise ValueError('Invalid managed attachment path.')
                info = path.stat()
                if info.st_size != size:
                    continue
                stamp = (relative, info.st_dev, info.st_ino, size, info.st_mtime_ns, info.st_ctime_ns)
                if stamp not in self.hashes:
                    digest = hashlib.sha256()
                    with path.open('rb') as handle:
                        while block := handle.read(1024 * 1024):
                            digest.update(block)
                    after = path.stat()
                    if (after.st_dev, after.st_ino, after.st_size, after.st_ctime_ns) != (info.st_dev, info.st_ino, size, info.st_ctime_ns):
                        raise ValueError('An attachment changed during comparison. Retry the import.')
                    self.hashes[stamp] = digest.hexdigest()
                if self.hashes[stamp] == sha256:
                    yield key, relative, stamp[1:]
            except FileNotFoundError:
                continue


def attachment_note_receipt(note, flags):
    if flags:
        scope = ''.join('?' if f is None else '1' if f else '0' for f in flags)
        return scalar_receipt('scoped-note', scope + '\0' + note)
    return scalar_receipt('note', note)


def contains_contribution(stored, note, stored_flags, addition):
    # Old merges joined complete notes with a newline. Match the ownership slice
    # at the same boundary as the text, including when the text occurs twice.
    joined = '\n' + stored + '\n'
    needle = '\n' + note + '\n'
    start = joined.find(needle)
    if start < 0 or not addition:
        return start >= 0
    offsets = [m.start() for m in qualified_links(stored)]
    while start >= 0:
        index = bisect_left(offsets, start)
        if stored_flags[index:index + len(addition)] == addition:
            return True
        start = joined.find(needle, start + len(needle) - 1)
    return False


def add_file_metadata(db, key, data, incoming, redirects, addition, stored_flags, *, from_source=True):
    received = previous(db, key, 'scalars') if from_source else set()
    for field, value in file_scalars(incoming).items():
        receipt = scalar_receipt(field, value)
        if not data.get(field) and receipt not in received:
            data[field] = value
        if data.get(field) == value:
            remember(db, key, 'scalars', [receipt])
    note = incoming.get('note')
    if note:
        # Identify the contribution by the source text, even if this library repairs its links.
        fingerprints = {attachment_note_receipt(note, addition)}
        legacy = {scalar_receipt('note', note)}
        if redirects:
            linked = {'note': note}
            rewrite_note(linked, redirects, addition)
            note = linked['note']
            fingerprints.add(attachment_note_receipt(note, addition))
            legacy.add(scalar_receipt('note', note))
        # Older manual merges joined whole notes with a newline before receipts existed.
        already_joined = contains_contribution(data.get('note') or '', note, stored_flags, addition)
        if not already_joined and (not from_source or (fingerprints | legacy).isdisjoint(previous(db, key, 'attachment-note'))):
            data['note'] = '\n'.join(filter(None, [data.get('note'), note]))
        remember(db, key, 'attachment-note', fingerprints)
    tags = list(data.get('tags') or [])
    seen = {identity('tags', tag) for tag in tags}
    if from_source:
        seen.update(t.casefold() for t in previous(db, key, 'tags'))
    for tag in incoming.get('tags') or []:
        value = identity('tags', tag)
        if value and value not in seen:
            tags.append(tag)
            seen.add(value)
    remember(db, key, 'tags', [identity('tags', t) for t in incoming.get('tags') or []])
    if tags:
        data['tags'] = tags


def baseline_file(db, key, incoming, redirects, owners):
    flags = [link_owner(m) in owners for m in qualified_links(incoming.get('note'))]
    add_file_metadata(db, key, {}, incoming, redirects, flags, [])
    remember(db, key, 'attachment-baseline', ['1'])


def remember_file(db, key, target, *contributions, redirects=None, owners=frozenset({'1'})):
    """Keep the survivor's identity and record replacement provenance for later snapshots."""
    if key == target:
        tracked = db.execute("SELECT 1 FROM zotero_imported WHERE kind='attachment' AND id=?", (key,)).fetchone()
        receipts = has_table(db, 'zotero_import_values') and db.execute("""SELECT 1 FROM zotero_import_values
            WHERE source=? AND field IN ('attachment-baseline','attachment-note','tags','scalars') LIMIT 1""", (key,)).fetchone()
        if tracked and not receipts:
            baseline_file(db, key, contributions[-1], redirects, owners)
            return
        remember(db, key, 'attachment-baseline', ['1'])
    row = db.execute('SELECT data,updated FROM items WHERE id=?', (target,)).fetchone()
    overlay = db.execute('SELECT data FROM web_file_data WHERE key=?', (target,)).fetchone()
    data = {**(json.loads(row[0]) if row else {}), **(json.loads(overlay[0]) if overlay else {})}
    original = dict(data)
    relations = dict(data.get('relations') or {})
    provenance = {'dc:replaces': 'http://zotero.org/' + uri_scope() + '/items/' + key} if key != target else {}
    for contribution in (*contributions, {'relations': provenance}):
        for name, urls in (contribution or {}).get('relations', {}).items():
            prior = relations.get(name, [])
            values = list(dict.fromkeys((prior if isinstance(prior, list) else [prior]) +
                                        (urls if isinstance(urls, list) else [urls])))
            if values:
                relations[name] = values[0] if len(values) == 1 else values
    if relations:
        data['relations'] = relations
    flags = note_flags(db, target, data.get('note'))
    for index, incoming in enumerate(contributions):
        if incoming:
            prior = data.get('note')
            raw = incoming.get('note')
            from_source = index == len(contributions) - 1
            addition = ([link_owner(m) in owners for m in qualified_links(raw)] if from_source else note_flags(db, key, raw))
            add_file_metadata(db, key, data, incoming, redirects, addition, flags, from_source=from_source)
            if data.get('note') != prior:
                flags.extend(addition)
                if from_source:
                    remember(db, target, 'note-accounts', set(note_account_receipts(raw, owners)))
    if key != target:
        remember(db, target, 'note-accounts', previous(db, key, 'note-accounts'))
    if data.get('note') != original.get('note'):
        save_note_flags(db, target, data['note'], flags)
    if data != original:
        data['dateModified'] = modification_time()
        if row:
            data['dateAdded'] = data.get('dateAdded') or row[1]
        encoded = encode_merged(data, 'attachment')
        if row:
            db.execute('INSERT INTO library_item_write VALUES(?,?,?,0,NULL)', (target, encoded, data['dateModified']))
            db.execute('DELETE FROM web_file_data WHERE key=?', (target,))
        else:
            db.execute('INSERT INTO library_file_metadata_write VALUES(?,?)', (target, encoded))
    db.execute("INSERT OR IGNORE INTO zotero_imported VALUES('attachment',?)", (key,))


def redirect_related(data, owner, redirects, survivors):
    relations = data.get('relations') or {}
    related = relations.get('dc:relation')
    if not related:
        return False
    original = related if isinstance(related, list) else [related]
    urls = []
    for url in original:
        match = scoped_uri(uri_scope()).fullmatch(url) if isinstance(url, str) else None
        if match and match[1] == owner and owner in survivors:
            continue
        if match and match[1] in redirects:
            target = redirects[match[1]]
            if target == owner:
                continue
            url = 'http://zotero.org/' + uri_scope() + '/items/' + target
        if url not in urls:
            urls.append(url)
    if urls == original:
        return False
    if urls:
        relations['dc:relation'] = urls[0] if len(urls) == 1 else urls
    else:
        del relations['dc:relation']
    return True


def route_stored_file_links(db, redirects, note_scope=None):
    if not redirects:
        return
    survivors = set(redirects.values())
    links = note_redirects(redirects)
    where = """instr(data,'"note"') OR instr(data,'"dc:relation"') OR instr(data,'"parentItem"')
               OR instr(data,'"annotations"')"""
    args = ()
    if len(redirects) == 1:
        where, args = 'instr(data,?)', tuple(redirects)
    for table, column in [('items', 'id'), ('web_file_data', 'key')]:
        # A single pass also fixes notes saved by a partial import before verification succeeded.
        rows = db.execute(f'SELECT {column},data FROM {table} WHERE {where} ORDER BY rowid', args)
        for key, raw in rows:
            data = json.loads(raw)
            changed = False
            for children, embedded in [([data], False), (data.get('annotations') or [], False), (data.get('notes') or [], True)]:
                for child in children:
                    if not isinstance(child, dict):
                        continue
                    parent = child.get('parentItem')
                    if parent in redirects:
                        child['parentItem'] = redirects[parent]
                        changed = True
                    scoped = note_scope(child.get('key', key) if embedded else key, child.get('note'), redirects) if note_scope else links
                    changed |= rewrite_stored_note(db, child, scoped, key, embedded=embedded)
                    changed |= redirect_related(child, child.get('key', key), redirects, survivors)
            if changed:
                version = ',version=version+1' if table == 'items' else ''
                db.execute(f'UPDATE {table} SET data=?{version} WHERE {column}=?', (json.dumps(data, ensure_ascii=False), key))
