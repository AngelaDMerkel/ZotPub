"""Match incoming bibliographic references to the single-user NAS library."""

from collections import defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path
import re

from pdf_naming import has_table


CHILD_TYPES = {'note', 'attachment', 'annotation'}
MODES = ('skip', 'fill-missing')
SCHEMA = json.loads((Path(__file__).resolve().parents[1] / 'server' / 'web-schema.json').read_text())['itemTypes']
ITEM_URI = re.compile(r'https?://zotero\.org/users/1/items/([A-Za-z0-9_-]+)$')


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
    fields = dict.fromkeys(['title', 'creators', *schema.get('fields', [])])
    return {f: incoming[f] for f in fields if populated(incoming, f) and (not populated(existing, f) or (f == 'title' and existing.get(f) == target))
            and not (f == 'title' and incoming[f] == key)}


def field_preview(value):
    if isinstance(value, list):
        value = ', '.join(c.get('name') or ' '.join(filter(None, (c.get('firstName'), c.get('lastName'))))
                          for c in value if isinstance(c, dict))
    text = str(value)
    return text if len(text) <= 180 else text[:179] + '…'


class MatchIndex:
    def __init__(self, db):
        self.db = db
        self.refs = {}
        self.dois = defaultdict(set)
        self.replaced = defaultdict(set)
        self.reserved = {row[0] for row in db.execute('SELECT id FROM items UNION ALL SELECT id FROM attachments')}
        self.aliases = (dict(db.execute('SELECT source,target FROM zotero_import_matches'))
                        if has_table(db, 'zotero_import_matches') else {})
        active = """SELECT id,json_extract(data,'$.itemType'),json_extract(data,'$.DOI'),
                    data->'$.relations."dc:replaces"' FROM items
                    WHERE NOT coalesce(json_extract(data,'$.deleted'),0)
                    AND coalesce(json_extract(data,'$.parentItem'),'') IN ('',0)
                    AND json_extract(data,'$.itemType') NOT IN ('attachment','note','annotation')"""
        for key, kind, raw_doi, replaced in db.execute(active):
            self.refs[key] = kind
            identifier = doi(raw_doi)
            if identifier:
                self.dois[kind, identifier].add(key)
            urls = json.loads(replaced) if replaced else []
            for url in urls if isinstance(urls, list) else [urls]:
                match = ITEM_URI.fullmatch(url) if isinstance(url, str) else None
                if match:
                    self.replaced[match[1]].add(key)
        if has_table(db, 'web_deleted'):
            self.reserved.update(r[0] for r in db.execute("SELECT key FROM web_deleted WHERE kind='items'"))
        if has_table(db, 'zotero_imported'):
            self.reserved.update(r[0] for r in db.execute("SELECT id FROM zotero_imported WHERE kind='item'"))

    def match(self, key, incoming):
        kind = incoming['itemType']
        if kind in CHILD_TYPES or incoming.get('parentItem'):
            return None
        prior = self.aliases.get(key, key)
        if key in self.refs:
            target, reason = key, 'key'
        elif prior in self.refs:
            target, reason = prior, 'previous'
        elif len(self.replaced.get(prior, ())) == 1:
            target, reason = next(iter(self.replaced[prior])), 'merge'
        elif key in self.reserved or key in self.aliases or prior in self.replaced:
            return None  # Local deletion, conflicting key, or ambiguous replacement.
        else:
            candidates = self.dois.get((kind, doi(incoming.get('DOI'))), ())
            if len(candidates) != 1:
                return None
            target, reason = next(iter(candidates)), 'doi'
        if self.refs[target] != kind:
            return None
        local = json.loads(self.db.execute('SELECT data FROM items WHERE id=?', (target,)).fetchone()[0])
        fields = missing_fields(incoming, local, key, target)
        return dict(key=key, target=target, reason=reason, title=local.get('title') or target,
                    incomingTitle=incoming.get('title') or key,
                    identifier=doi(incoming.get('DOI')) if reason == 'doi' else None,
                    fields={name: field_preview(value) for name, value in fields.items()})


def apply_match(db, incoming, match, mode, allowed_fields=None):
    key, target = match['key'], match['target']
    if key != target:
        db.execute('CREATE TABLE IF NOT EXISTS zotero_import_matches(source TEXT PRIMARY KEY,target TEXT NOT NULL)')
        db.execute('INSERT INTO zotero_import_matches VALUES(?,?) ON CONFLICT(source) DO UPDATE SET target=excluded.target',
                   (key, target))
    db.execute("INSERT OR IGNORE INTO zotero_imported VALUES('item',?)", (key,))
    if mode == 'skip':
        return []
    data = json.loads(db.execute('SELECT data FROM items WHERE id=?', (target,)).fetchone()[0])
    fields = missing_fields(incoming, data, key, target)
    if allowed_fields is not None:
        fields = {k: v for k, v in fields.items() if k in allowed_fields}
    if fields:
        now = datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        data.update(fields, dateModified=now)
        db.execute('UPDATE items SET data=?,updated=?,version=version+1 WHERE id=?',
                   (json.dumps(data, ensure_ascii=False), now, target))
    return list(fields)
