"""Read bibliographic meta elements from a saved HTML head without loading the page."""
import codecs
import re
from html.parser import HTMLParser
from fetch_linked_pdf import PDFLocation


class MetadataHead(HTMLParser):
    def __init__(self):
        super().__init__()
        self.values = {}
        self.finished = False

    def handle_starttag(self, tag, attrs):
        if tag == 'body':
            self.finished = True
        if tag != 'meta' or self.finished:
            return
        attrs = dict(attrs)
        key = (attrs.get('name') or attrs.get('property') or '').lower()
        value = ' '.join((attrs.get('content') or '').split())
        if key.startswith(('citation_', 'dc.', 'dcterms.', 'prism.')) and 0 < len(value) <= 16384:
            self.values.setdefault(key, []).append(value)

    def handle_endtag(self, tag):
        if tag == 'head':
            self.finished = True


def extract_snapshot(stream):
    raw = stream.read(2 * 1024 * 1024)
    encoding = re.search(br'''<meta\b[^>]{0,512}?\bcharset\s*=\s*["']?\s*([a-z0-9_-]+)''', raw[:8192], re.I)
    charset = encoding[1].decode('ascii').lower() if encoding else 'utf-8-sig'
    try:
        text = raw.decode(charset if codecs.lookup(charset).name in
                          ('utf-8', 'utf-8-sig', 'cp1252', 'iso8859-1', 'ascii') else 'utf-8', 'replace')
    except LookupError:
        text = raw.decode('utf-8', 'replace')
    head = MetadataHead()
    head.feed(text)
    fields = {}
    for field, keys in {
        'title': ('citation_title', 'dc.title', 'dcterms.title'),
        'publicationTitle': ('citation_journal_title', 'prism.publicationname'),
        'date': ('citation_publication_date', 'citation_date', 'dcterms.issued', 'dc.date'),
        'language': ('citation_language', 'dc.language', 'dcterms.language'),
        'publisher': ('citation_publisher', 'dc.publisher'),
        'volume': ('citation_volume', 'prism.volume'), 'issue': ('citation_issue', 'prism.number'),
        'ISSN': ('citation_issn', 'prism.issn'), 'abstractNote': ('citation_abstract', 'dc.description'),
    }.items():
        for key in keys:
            values = set(head.values.get(key, []))
            if len(values) == 1:
                fields[field] = values.pop()
                break
    if 'date' in fields:
        fields['date'] = re.sub(r'^(\d{4}-\d{2}-\d{2})(?:Z|T00:00:00Z)$', r'\1', fields['date'])
    identifiers = [value for key in ('citation_doi', 'dc.identifier', 'prism.doi') for value in head.values.get(key, [])]
    dois = {match[1].lower() for value in identifiers if (match := re.fullmatch(
        r'(?:doi:\s*|https?://(?:dx\.)?doi\.org/)?(10\.\d{4,9}/\S+)', value, re.I))}
    if len(dois) == 1:
        fields['DOI'] = dois.pop()
    if len(dois) > 1:
        fields.clear()
    if fields.get('title') or fields.get('DOI'):
        authors = head.values.get('citation_author') or head.values.get('dc.creator')
        if authors:
            fields['authors'] = list(dict.fromkeys(authors))[:64]
        first, last = (head.values.get('citation_' + k, []) for k in ('firstpage', 'lastpage'))
        if len(first) == len(last) == 1:
            fields['pages'] = first[0] + ('-' + last[0] if first != last else '')
    else:
        fields.clear()
    evidence = {'fields': fields, 'source': 'Saved snapshot', 'identifiers': {}, 'text': '',
                'structuredDOI': bool(fields.get('DOI'))}
    if fields:
        page = PDFLocation()
        try:
            page.feed(text)
            evidence['pdfURL'] = page.target('')
        except ValueError:
            pass
    return evidence
