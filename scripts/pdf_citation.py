"""Read bibliographic XMP and opening-page citation text from one stored PDF."""

import json
import re
import sys
import unicodedata
from xml.etree import ElementTree as ET

DOI = re.compile(r'\b10\.\d{4,9}/[-\w.;()/:+%]+', re.I)
YEAR = r'(?:18|19|20)\d{2}'
RANGE = r'[A-Za-z]?\d+\s*[-–—]\s*[A-Za-z]?\d+'
NUMBER = r'(?:no\.?|n\s*\.\s*[o°º]|n\s*[°º]|issue|number|núm\.?)'
DC = 'http://purl.org/dc/elements/1.1/'
RDF = '{http://www.w3.org/1999/02/22-rdf-syntax-ns#}'


def clean(value):
    return ' '.join(unicodedata.normalize('NFKC', value or '').split())


def words(value):
    return ' '.join(re.findall(r'[^\W_]+', clean(value).casefold()))


def identifier(value):
    match = DOI.search(value or '')
    if not match:
        return ''
    text = match[0].rstrip('.,;:')
    while text.endswith(')') and text.count(')') > text.count('('):
        text = text[:-1]
    return text


def xmp_fields(xml):
    fields = {}
    if not xml or len(xml) > 2_000_000 or '<!DOCTYPE' in xml.upper():
        return fields
    try:
        root = ET.fromstring(xml)
    except ET.ParseError:
        return fields
    prism = {'publicationname': 'publicationTitle', 'publicationdate': 'date', 'volume': 'volume',
             'number': 'issue', 'issn': 'ISSN', 'startingpage': 'first', 'endingpage': 'last', 'pagerange': 'pages'}
    def take(tag, values):
        ns, _, local = tag.rpartition('}')
        ns = ns.lstrip('{')
        values = [clean(v) for v in values if v and clean(v) and len(v) <= 2048]
        if not values:
            return
        local = local.lower()
        if ns == DC:
            if local in ('title', 'publisher'):
                fields.setdefault(local, values[0])
            elif local == 'creator':
                fields.setdefault('authors', values[:64])
            elif local == 'identifier' and identifier(values[0]):
                fields.setdefault('DOI', identifier(values[0]))
        elif ns.startswith(('http://prismstandard.org/namespaces/basic/', 'https://prismstandard.org/namespaces/basic/')) and local in prism:
            fields.setdefault(prism[local], values[0])
        elif local == 'doi' and identifier(values[0]):
            fields.setdefault('DOI', identifier(values[0]))
    for description in root.iter(RDF + 'Description'):
        for tag, value in description.attrib.items():
            take(tag, [value])
        for node in description:
            values = [li.text for li in node.iter(RDF + 'li')] or [node.text]
            take(node.tag, values)
    if 'first' in fields and 'last' in fields:
        fields.setdefault('pages', fields['first'] + '-' + fields['last'])
    fields.pop('first', None)
    fields.pop('last', None)
    return fields


def read_page(page):
    # Exclude embedded images when reading font sizes and positions.
    blocks = page.get_text('dict', flags=3)['blocks']
    lines = []
    for block in blocks:
        for line in block.get('lines', []):
            spans = line['spans']
            text = clean(''.join(s['text'] for s in spans))
            if text and spans:
                x, y, _, _ = line['bbox']
                lines.append((x, y, max(s['size'] for s in spans), text))
    return sorted(lines, key=lambda row: (round(row[1] / 3), row[0]))


def printed_title(lines, height, hint):
    # Use a heading in a consistent type size. Exclude running heads, repository
    # banners and the section headings commonly larger than an article's title.
    candidates = []
    for _, y, size, line in lines:
        if y > height * .65 or size < 11:
            continue
        if re.search(r'https?://|www\.|[©@]|\b(?:downloaded|metadata|abstract|references)\b', line, re.I):
            continue
        if candidates and abs(candidates[-1][0] - size) < .6 and 0 < y - candidates[-1][1] <= size * 1.9:
            candidates[-1] = (size, y, candidates[-1][2] + ' ' + line)
        elif re.search(r'[^\W\d_]', line):
            candidates.append((size, y, line))
    ranked = sorted(candidates, key=lambda row: -row[0])
    hint_words = words(hint)
    # A masthead can be larger than the article heading. Accept an exact
    # reference title among prominent front-matter headings, before prose
    # begins. Do not authenticate a PDF from a reference in a body paragraph.
    headings = [(size, y, text.strip(' *†‡')) for size, y, text in ranked
                if len(words(text)) >= 8 and len(text) <= 500]
    if not headings:
        return ''
    largest = headings[0][0]
    prose = next((y for _, y, size, line in lines if size < 14 and len(line.split()) >= 16), height)
    for size, y, text in headings:
        prominent = size >= 14 and size >= largest * .68
        first_line = y <= height * .20 and not any(py < y and ps > size + .6 for ps, py, _ in headings)
        if y > prose or not (prominent or first_line):
            continue
        normalized = words(text)
        if hint_words and (normalized == hint_words or len(hint_words) >= 12 and normalized.startswith(hint_words + ' ')):
            return text
    size, _, text = headings[0]
    if size >= 15 and 4 <= len(words(text).split()) <= 60:
        return text
    return ''


def extract(doc, hint=''):
    if doc.needs_pass or not doc.is_pdf or not len(doc):
        raise ValueError('A readable, unlocked PDF is required.')
    fields = xmp_fields(doc.get_xml_metadata())
    # A repository or publisher may prepend a cover. Prefer the first page that
    # contains the reference title; do not pool DOIs across unrelated pages.
    hint_words = words(hint)
    page = doc[0]
    lines = read_page(page)
    text = '\n'.join(row[3] for row in lines)
    for number in range(1, min(3, len(doc))):
        if (hint_words and hint_words in words(text)) or (not hint_words and len(words(text)) > 100):
            break
        candidate = doc[number]
        next_lines = read_page(candidate)
        next_text = '\n'.join(row[3] for row in next_lines)
        if (hint_words and hint_words in words(next_text)) or (not words(text) and words(next_text)):
            page, lines, text = candidate, next_lines, next_text
    # Stop before a bibliography so reference-list DOIs cannot identify this PDF.
    front = re.split(r'^\s*(?:references|bibliography|literature cited)\s*$', text, maxsplit=1, flags=re.I | re.M)[0]
    visible = words(front)
    # Repository wrappers may credit their institution as dc:publisher.
    # Require the document to corroborate this generic packaging field.
    if fields.get('publisher') and words(fields['publisher']) not in visible:
        fields.pop('publisher')
    heading = printed_title(lines, page.rect.height, hint)
    embedded = fields.pop('title', '') or clean((doc.metadata or {}).get('title'))
    if (embedded and len(embedded) <= 500 and len(words(embedded)) >= 6
            and (words(embedded) in visible or words(embedded) == words(hint))):
        fields['title'] = embedded
    elif heading:
        fields['title'] = heading
    # On a report cover, a publication date can stand alone. Require a short
    # cover and a unique, fully written date, distinct from file timestamps.
    if len(visible.split()) <= 120:
        month = r'(?:January|February|March|April|May|June|July|August|September|October|November|December)'
        day = r'(?:[1-9]|[12]\d|3[01])'
        full_date = rf'(?:{day} {month} {YEAR}|{month} {day},? {YEAR})'
        cover_dates = {line for _, _, _, line in lines if re.fullmatch(full_date, line, re.I)}
        if len(cover_dates) == 1:
            fields.setdefault('date', cover_dates.pop())
        subject = clean((doc.metadata or {}).get('subject'))
        for _, y, _, line in lines:
            if y > page.rect.height * .25:
                continue
            numbered = re.fullmatch(r'(?:Report|Technical Report|Working Paper)\s+(?:No(?:\.|:)?)?\s*'
                                    r'([A-Z\d][\w./-]*\d)', line, re.I)
            if numbered:
                fields.setdefault('reportNumber', numbered[1])
            elif line in subject.split(';') and re.fullmatch(r'[A-Z][A-Za-z]{1,12} \(\d{2,4}\) \d{1,6}', line):
                fields.setdefault('reportNumber', line)

    author = clean((doc.metadata or {}).get('author'))
    if author and len(author) <= 200 and words(author) and (' ' + words(author) + ' ') in (' ' + visible + ' '):
        fields.setdefault('authors', [author])
    # Office and publishing tools also store workstation usernames as creators.
    # Keep one-word names only when printed, and omit account-like strings.
    if 'authors' in fields:
        authors = [name for name in fields['authors'] if ' ' in name or
                   (not re.search(r'[.@/\\]', name) and ' ' + words(name) + ' ' in ' ' + visible + ' ')]
        if authors:
            fields['authors'] = authors
        else:
            fields.pop('authors')
    titles = []
    if heading:
        titles.append({'source': 'PDF cover', 'value': heading})
    if (embedded and len(embedded) <= 500 and not re.search(r'\.(?:pdf|docx?)$', embedded, re.I)
            and (fields.get('title') == embedded or
                 len(set(words(embedded).split()) & set(words(heading).split())) >= 4)):
        titles.append({'source': 'Embedded metadata', 'value': embedded})
    embedded_doi = fields.get('DOI', '')
    ids = {identifier(m[0]).lower() for m in DOI.finditer(front)}
    if not embedded_doi and len(ids) == 1:
        fields['DOI'] = next(iter(ids))
    # The PDF can contain stale production metadata from another article.
    if embedded_doi and ids and embedded_doi.lower() not in ids:
        fields.pop('DOI', None)
    apa = re.search(r'^APA(?:\s+\d+\w*\s+ed\.?)?\s*\n(.{1,1200}?)(?=\n(?:Chicago|MLA|Bluebook|McGill|OSCOLA)\b|\Z)',
                    front, re.I | re.M | re.S)
    if apa:
        citation = re.search(r'\((' + YEAR + r')\)\.\s+(.+?)\.\s+([^.;]+?),\s*(\d+)'
                             r'(?:\(([^)]+)\))?,\s*(' + RANGE + r')', clean(apa[1]))
        if citation:
            for key, value in zip(('date', 'title', 'publicationTitle', 'volume', 'issue', 'pages'), citation.groups()):
                if value:
                    fields.setdefault(key, value)
    # Look for publication labels, never the PDF's creation time, download time,
    # a year in an abstract or a year in a copyright notice.
    match = re.search(r'\b(?:published(?:\s+online)?|publication date|first published)\s*[:：]?\s*'
                      r'(?:\d{1,2}\s+\w+\s+|\w+\s+\d{1,2},?\s+)?(' + YEAR + r')\b', front, re.I)
    if match:
        fields.setdefault('date', match[1])
    for line in front.splitlines()[:50]:
        # Publication headers such as "Journal, 34 (2008): 151-174" and
        # "Volume 13: 1–15" occur even on PDFs without bibliographic XMP.
        imprint = re.fullmatch(r'([^,]{3,110}),\s*(\d+)\s*\((' + YEAR + r')\)\s*:\s*(' + RANGE + ')', line)
        if imprint:
            for key, value in zip(('publicationTitle','volume','date','pages'), imprint.groups()):
                fields.setdefault(key, value)
        volume_pages = re.fullmatch(r'Vol(?:ume|\.)?\s+(\d+)\s*:\s*(' + RANGE + ')', line, re.I)
        if volume_pages:
            fields.setdefault('volume', volume_pages[1])
            fields.setdefault('pages', volume_pages[2])
        # Common compact mastheads and "Source:" citation covers.
        match = re.match(r'^(?:Source:\s*)?(.{3,120}?)\s*[, (]+(' + YEAR + r')\)?\s*[,.;]?\s*Vol(?:ume)?\.?\s*(\d+)\b(.*)$', line, re.I)
        if match:
            name = re.sub(r',\s*(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|'
                          r'Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?$', '',
                          match[1].strip(' ,'), flags=re.I)
            fields.setdefault('publicationTitle', name.strip(' ,'))
            fields.setdefault('date', match[2])
            fields.setdefault('volume', match[3])
            issue = re.search(r'\b' + NUMBER + r'\s*(\d+)\b', match[4], re.I)
            if issue:
                fields.setdefault('issue', issue[1])
            pages = re.search(r'\bpp?\.\s*(' + RANGE + ')', match[4], re.I)
            if pages:
                fields.setdefault('pages', pages[1])
    # A printed issue imprint often puts year, issue and page range on separate
    # lines at lower left, and the journal name beside the printed folio.
    footer = [row for row in lines if row[1] > page.rect.height * .82]
    years = {s for _, _, _, s in footer if re.fullmatch(YEAR, s)}
    issues = [m[1] for _, _, _, s in footer if (m := re.fullmatch(NUMBER + r'\s*(\d+)', s, re.I))]
    ranges = [m[1] for _, _, _, s in footer if (m := re.fullmatch(r'pp?\.\s*(' + RANGE + ')', s, re.I))]
    if len(years) == len(issues) == len(ranges) == 1:
        fields.setdefault('date', years.pop())
        fields.setdefault('issue', issues[0])
        fields.setdefault('pages', ranges[0])
        start = re.split('[-–—]', ranges[0])[0].strip()
        folios = [(x, y) for x, y, _, s in footer if s == start]
        names = [s for x, y, _, s in footer if 3 <= len(s) <= 90 and not re.search(r'[\d©@/]', s)
                 and any(x > px and abs(y - py) < 6 for px, py in folios)]
        if len(names) == 1:
            fields.setdefault('publicationTitle', names[0])
    if 'date' in fields:
        fields['date'] = fields['date'].split('T')[0]
    identifiers = {}
    for kind, pattern in [('arXiv', r'\barXiv:\s*(\d{4}\.\d{4,5}(?:v\d+)?)'),
                          ('PMID', r'\bPMID:\s*(\d{4,9})\b'),
                          ('ISBN', r'\bISBN(?:-1[03])?[:\s]+([0-9X][0-9X -]{8,23}[0-9X])')]:
        hits = set(re.findall(pattern, front, re.I))
        if len(hits) == 1:
            identifiers[kind] = hits.pop()
    return {'fields': fields, 'titles': titles, 'identifiers': identifiers, 'text': visible[:24000],
            'structuredDOI': bool(embedded_doi and fields.get('DOI'))}


if __name__ == '__main__':
    import fitz
    import resource
    resource.setrlimit(resource.RLIMIT_CPU, (12, 12))
    resource.setrlimit(resource.RLIMIT_AS, (768 * 1024**2, 768 * 1024**2))
    # The server passed an opened managed file descriptor, not a client path.
    with fitz.open('/dev/fd/3') as document:
        print(json.dumps(extract(document, sys.argv[1]), ensure_ascii=False))
