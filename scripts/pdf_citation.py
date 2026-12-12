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
NAME_PARTICLES = ('de', 'del', 'der', 'di', 'du', 'la', 'van', 'von')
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


def read_page(page, display_titles=None):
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
    if display_titles is not None:
        # Some journal PDFs start mid-issue. Gather typographically distinct
        # heading blocks for corroborating a known work, without treating the
        # surrounding article's imprint, authors or DOI as its metadata.
        from collections import Counter
        weights = Counter()
        for _, _, size, text in lines:
            weights[round(size)] += len(text)
        body = weights.most_common(1)[0][0] if weights else 0
        runs = []
        for block in blocks:
            for line in block.get('lines', []):
                spans = line['spans']
                size = max((s['size'] for s in spans), default=0)
                if size < max(12, body * 1.18):
                    continue
                text = clean(''.join(s['text'] for s in spans if s['size'] >= size * .85))
                if not text or len(text) > 320:
                    continue
                x, y, _, _ = line['bbox']
                if runs and abs(runs[-1][0] - x) <= 16 and abs(runs[-1][2] - size) < .6 and 0 < y - runs[-1][1] <= 1.8 * size:
                    runs[-1] = (x, y, size, runs[-1][3] + ' ' + text)
                else:
                    runs.append((x, y, size, text))
        display_titles.extend(t for _, _, _, t in runs if 4 <= len(words(t).split()) <= 60 and len(t) <= 500)
    return sorted(lines, key=lambda row: (round(row[1] / 3), row[0]))


def printed_title(lines, height, hint, authors=()):
    # Compare display headings before prose. A byline can distinguish an article
    # from a larger journal masthead or repository name at the top of the page.
    author_names = set()
    for author in authors:
        name = author.split(',', 1)
        author_names.add(words(' '.join(reversed(name))))
    author_names.discard('')
    bylines = []
    candidates = []
    separator = False
    for index, (_, y, size, line) in enumerate(lines):
        if y > height * .65:
            continue
        name = words(re.sub(r'[\d*†‡∗, ]+$', '', line))
        next_line = lines[index + 1] if index + 1 < len(lines) else None
        by_marker = (line.lower() == 'by' and next_line and 0 < next_line[1] - y < 50
                     and next_line[3][:1].isupper() and 2 <= len(next_line[3].split()) <= 8)
        if (by_marker or name in author_names or re.match(r'^(?:Author\(s\)|Authors?):\s*\S', line, re.I)
                or (line.startswith('By ') and line[3:4].isupper() and 3 <= len(line.split()) <= 18)):
            bylines.append(y)
            continue
        if size < 11:
            continue
        if re.fullmatch(r'[–—-]', line):
            separator = True
            continue
        if re.search(r'https?://|www\.|[©@]|\b(?:downloaded|metadata|abstract|references)\b', line, re.I):
            separator = False
            continue
        if candidates:
            prev_size, top, last, prev = candidates[-1]
            gap = y - last
            if separator and 0 < gap <= 5 * prev_size and size >= .72 * prev_size:
                candidates[-1] = (size, top, y, prev + ' — ' + line)
                separator = False
                continue
            if abs(prev_size - size) < .6 and 0 < gap <= size * 1.9:
                candidates[-1] = (size, top, y, prev + ' ' + line)
                separator = False
                continue
        separator = False
        if re.search(r'[^\W\d_]', line):
            candidates.append((size, y, y, line))

    headings = [(size, top, last, text.strip(' *†‡∗')) for size, top, last, text in candidates
                if len(words(text)) >= 8 and len(text) <= 500]
    if not headings:
        return ''
    headings.sort(key=lambda row: -row[0])
    largest = headings[0][0]
    prose = next((y for _, y, size, line in lines if size < 14 and len(line.split()) >= 16), height)
    hint_words = words(hint)
    for size, top, last, text in headings:
        prominent = size >= 14 and size >= largest * .68
        first_line = top <= height * .20 and not any(py < top and ps > size + .6 for ps, py, _, _ in headings)
        if last > prose or not (prominent or first_line):
            continue
        normalized = words(text)
        if hint_words and (normalized == hint_words or len(hint_words) >= 12 and normalized.startswith(hint_words + ' ')):
            return text
    # Use the heading immediately above a printed author. Intervening text
    # disqualifies an earlier masthead, even if it uses the largest font.
    credited = set()
    for byline in bylines:
        previous = [(last, text) for size, top, last, text in headings
                    if last < prose and 0 < byline - last <= max(70, 4 * size)
                    and 2 <= len(words(text).split()) <= 60
                    and not any(last + 2 < y < byline - 2 and words(t) for _, y, _, t in lines)]
        if previous:
            credited.add(max(previous)[1])
    if len(credited) == 1:
        return credited.pop()
    if credited:
        return ''
    # Many conference manuscripts use a 12–14 pt heading above a row of
    # names. Compare it with its byline, not an absolute font threshold.
    for size, top, last, title in headings:
        if (top <= height * .28 and last < prose and 4 <= len(words(title).split()) <= 60
                and academic_byline(lines, last, size)):
            return title
    size, top, last, text = headings[0]
    # Working papers often use a modest display size for a capitalized heading
    # before a smaller byline and a clearly marked abstract.
    if (text.isupper() and 4 <= len(words(text).split()) <= 50 and top <= height * .22
            and any(t.lower() == 'abstract' and last < y < height * .45 and size >= ps * 1.12
                    for _, y, ps, t in lines) and last < prose):
        return text
    if last <= prose and size >= 15 and 4 <= len(words(text).split()) <= 60:
        return text
    return ''


def author_names(value):
    names = []
    for raw in re.split(r'\s+(?:and|&)\s+|;\s*', value):
        raw = re.sub(r'(?:,\s*(?:Ph\.?D\.?|M\.?D\.?|DNP|RN))+$', '', raw.strip(), flags=re.I)
        tokens = raw.replace(',', ' ').split()
        if not 2 <= len(tokens) <= 7 or any(
                not re.fullmatch(r"[^\W\d_][^\W\d_.'’–-]*\.?(?:['’–-][^\W\d_]+)*", t)
                or not (t[0].isupper() or t.lower() in NAME_PARTICLES)
                for t in tokens):
            return []
        # A comma between two full names is ambiguous with an inverted
        # personal name. Do not combine multiple authors into one creator.
        if ',' in raw and all(len(part.split()) > 1 for part in raw.split(',')):
            return []
        if raw.count(',') == 1 or re.search(r'\b(?:council|committee|commission|university|institute|group|team|association|press|department|office|foundation)\b', raw, re.I):
            names.append(raw)
        elif ',' in raw:
            return []
        else:
            split = len(tokens) - 1
            while split > 1 and tokens[split - 1][0].islower():
                split -= 1
            names.append(' '.join(tokens[split:]) + ', ' + ' '.join(tokens[:split]))
    return names


def credited_authors(lines, heading):
    """Read an explicitly labelled byline immediately below the selected title."""
    title = words(heading)
    for index in range(1, len(lines)):
        _, y, _, line = lines[index]
        _, previous_y, size, previous = lines[index - 1]
        if not (0 < y - previous_y <= max(70, size * 4) and
                (' ' + title).endswith(' ' + words(previous))):
            continue
        marker = re.fullmatch(r'(?:by\b|authors?(?:\(s\))?:)\s*(.*)', line, re.I)
        if not marker:
            # A single byline between a distinct heading and the abstract.
            # A longer list of lines may include institutions or affiliations.
            if index + 1 < len(lines) and lines[index + 1][3].strip(':').lower() == 'abstract' and lines[index][2] < size:
                return author_names(line.strip(' *†‡∗'))
            marker = re.fullmatch(r'(?:Dr|Prof)\.?\s+([^,]+),\s*(?:[A-Za-z.]+,\s*)*(?:PhD|MD|LLD|Attorney at Law)', line)
            if not marker:
                continue
        value = marker[1]
        if not value and index + 1 < len(lines) and 0 < lines[index + 1][1] - y < 50:
            value = lines[index + 1][3]
        return author_names(value)
    return []


def academic_byline(lines, last, size):
    """Read one row of names between a display title and a labelled abstract."""
    following = [row for row in lines if row[1] > last + 2][:16]
    abstract = next((i for i, row in enumerate(following) if row[3].rstrip(':').lower() == 'abstract'), None)
    if not abstract or following[0][1] - last > 4 * size:
        return
    first = following[0][1]
    names = []
    for _, y, font, text in following[:abstract]:
        if y > first + 3:
            break
        # Explicit credits use credited_authors, which understands labels,
        # honorifics and ambiguous inverted names.
        if not size * .55 <= font <= size * .95 or re.match(r'^(?:by\b|authors?(?:\(s\))?:|dr\.?\s|prof\.?\s)', text, re.I):
            return
        if re.search(r'\b(?:institute|university|research|department|laboratory|college|school|faculty|centre|center|'
                     r'conference|proceedings|journal|division|foundation|society|press|association|group|abstract)\b', text, re.I):
            return
        for person in chapter_creators(text.strip(' *†‡∗'), 'author'):
            if not person.get('lastName') or not person.get('firstName'):
                return
            names.append(person['lastName'] + ', ' + person['firstName'])
    if not names or len(names) != len(set(names)):
        return
    return names, following[abstract][1]


def paper_front_matter(lines, heading, fields):
    """Keep the byline separate from affiliations, correspondence and prose."""
    for i, (_, y, size, text) in enumerate(lines[:14]):
        if not words(text) or not (' ' + words(heading)).endswith(' ' + words(text)):
            continue
        if not words(' '.join(row[3] for row in lines[:i+1])).endswith(words(heading)):
            continue
        byline = academic_byline(lines, y, size)
        if not byline:
            continue
        names, abstract = byline
        fields.setdefault('authors', names)
        # Stop at an explicit section heading. Never consume the first
        # paragraph of the paper in lieu of an identifiable abstract.
        body = []
        for _, top, _, line in lines:
            if top <= abstract + 2:
                continue
            if re.fullmatch(r'(?:(?:1|I)[.]?\s*)?Introduction|(?:Index terms|Key[ -]?words)\b.*', line, re.I):
                if body and re.fullmatch(r'(?:1|I)\.?', body[-1]):
                    body.pop()
                summary = clean(re.sub(r'(?<=[a-z])-\n(?=[a-z])', '', '\n'.join(body)))
                if 100 <= len(summary) <= 5000 and summary.endswith(('.', '!', '?')):
                    fields.setdefault('abstractNote', summary)
                break
            body.append(line)
        # Two independently corroborated names allow creation of an untyped
        # document without guessing a publication or sending text off the NAS.
        contact = ' '.join(t for _, top, _, t in lines if y < top < abstract and '@' in t)
        accounts = set()
        for match in re.finditer(r'(\{[^{}@]{1,250}\}|[\w.+-]+)@[\w.-]+\.\w+', contact.lower()):
            accounts.update(a.strip() for a in match[1].strip('{}').split(','))
        confirmed = set()
        for name in names:
            last, first = name.lower().split(', ')
            first = first.split()[0]
            if len(last) >= 3 and len(first) >= 2 and accounts.intersection(
                    (first[0] + last, first + '.' + last, first + last, last)):
                confirmed.add(last)
        return len(confirmed) >= 2 and fields['authors'] == names and bool(fields.get('abstractNote'))
    return False


def chapter_creators(credit, role):
    """Parse a labelled list, keeping inverted names and organizations together."""
    for group in re.split(r'\s*;\s*', credit):
        if not group:
            continue
        # Only split a comma list if each component is itself a full personal name.
        pieces = re.split(r',\s*(?:(?:and|&)\s+)?|\s+(?:and|&)\s+', group)
        parts = [author_names(piece.strip()) for piece in pieces]
        if len(pieces) == 2 and ',' in group and pieces[0].partition(' ')[0].lower() in NAME_PARTICLES:
            # An inverted family name such as "van Dijk, Ada Marie" can look like two full names.
            names = [', '.join(pieces)]
        elif len(parts) > 1 and all(len(part) == 1 and ', ' in part[0] for part in parts):
            names = [part[0] for part in parts]
        else:
            names = author_names(group)
        if not names:
            yield {'creatorType': role, 'name': group}
        for name in names:
            if ', ' in name and name.count(',') == 1:
                last, first = name.split(', ', 1)
                yield {'creatorType': role, 'lastName': last, 'firstName': first}
            else:
                yield {'creatorType': role, 'name': name}


def chapter_xmp(fields, stable_id, embedded):
    """Keep chapter-level fields when the embedded record agrees with the cover."""
    doi = embedded.get('DOI', '').lower()
    suffix = doi.partition('/')[2]
    if doi and fields.get('DOI') and doi != fields['DOI'].lower():
        return {}
    if suffix.startswith('j.') and suffix != stable_id.lower():
        return {}
    title_matches = words(embedded.get('title')) == words(fields['title'])
    id_matches = suffix == stable_id.lower()
    if not id_matches and (doi or embedded.get('title')) and not title_matches:
        return {}
    additions = {key: embedded[key] for key in ('DOI', 'pages', 'date', 'publisher', 'volume', 'ISSN')
                 if key not in fields and embedded.get(key)}
    if 'date' in additions:
        additions['date'] = additions['date'].split('T')[0]
    return additions


def jstor_chapter(lines, embedded):
    """Use the labelled citation before the JSTOR stable URL, including wrapped titles."""
    values = {}
    current = None
    for _, _, _, line in lines[:35]:
        label = re.match(r'^(Chapter Title|Chapter Author(?:\(s\))?|Book Title|Book Subtitle|'
                         r'Book (?:Author|Editor)(?:\(s\))?|Published by|Stable URL):\s*(.*)', line, re.I)
        if label:
            current = label[1].lower().replace('(s)', '')
            if current in values:
                return
            values[current] = label[2]
            if current == 'stable url':
                break
        elif current:
            if re.match(r'^[A-Z][^:]{1,32}:', line):
                current = None
            else:
                values[current] += ' ' + line
    stable = re.fullmatch(r'https?://(?:www\.)?jstor\.org/stable/(10\.\d{4,9}/)?(j\.[a-z0-9]+\.\d+)',
                          values.get('stable url', ''), re.I)
    if not stable or not values.get('chapter title') or not values.get('book title'):
        return
    fields = {'title': values['chapter title'], 'bookTitle': values['book title'], 'url': values['stable url']}
    if values.get('book subtitle'):
        fields['bookTitle'] += ': ' + values['book subtitle']
    if stable[1]:
        fields['DOI'] = stable[1] + stable[2]
    imprint = re.fullmatch(r'(.+?)\.?\s*\((' + YEAR + r')\)\.?', values.get('published by', ''))
    if imprint:
        fields.update(publisher=imprint[1], date=imprint[2])
    elif values.get('published by'):
        fields['publisher'] = values['published by']
    creators = []
    for label, role in [('chapter author', 'author'), ('book author', 'bookAuthor'), ('book editor', 'editor')]:
        credit = values.get(label, '')
        if not credit:
            continue
        creators.extend(chapter_creators(credit, role))
    if creators:
        fields['creators'] = creators
    additions = chapter_xmp(fields, stable[2], embedded)
    fields.update(additions)
    return {'fields': fields, 'embeddedFields': list(additions),
            'itemType': 'bookSection', 'structuredDOI': bool(fields.get('DOI')),
            'source': 'PDF cover', 'text': '', 'identifiers': {}}


def extract(doc, hint=''):
    if doc.needs_pass or not doc.is_pdf or not len(doc):
        raise ValueError('A readable, unlocked PDF is required.')
    fields = xmp_fields(doc.get_xml_metadata())
    # A repository or publisher may prepend a cover. Prefer the first page that
    # contains the reference title; do not pool DOIs across unrelated pages.
    hint_words = words(hint)
    page = doc[0]
    display_titles = []
    lines = read_page(page, display_titles)
    chapter = jstor_chapter(lines, fields)
    if chapter:
        return chapter
    text = '\n'.join(row[3] for row in lines)
    page_number = 0
    authors = fields.get('authors', []) + [clean((doc.metadata or {}).get('author'))]
    embedded_title = words(fields.get('title') or (doc.metadata or {}).get('title'))
    for number in range(1, min(3, len(doc))):
        visible = words(text)
        cover_label = re.fullmatch(r'(?:repository|publisher) cover(?: page| sheet)?', visible)
        sparse_cover = (not hint_words and len(visible) <= 100 and
                        not (embedded_title and embedded_title in visible) and
                        not re.search(r'\b(?:doi|isbn|pmid|arxiv|published)\b|10\.\d{4,9}/', text, re.I) and
                        (cover_label or not printed_title(lines, page.rect.height, '', authors)))
        if (hint_words and hint_words in visible) or (not hint_words and not sparse_cover):
            break
        candidate = doc[number]
        next_headings = []
        next_lines = read_page(candidate,next_headings)
        next_text = '\n'.join(row[3] for row in next_lines)
        next_title = printed_title(next_lines, candidate.rect.height, '', authors) if sparse_cover else ''
        if (hint_words and hint_words in words(next_text)) or (not visible and words(next_text)) or next_title:
            page, lines, text = candidate, next_lines, next_text
            page_number = number
            display_titles = next_headings
    # Stop before a bibliography so reference-list DOIs cannot identify this PDF.
    front = re.split(r'^\s*(?:references|bibliography|literature cited)\s*$', text, maxsplit=1, flags=re.I | re.M)[0]
    visible = words(front)
    # Repository wrappers may credit their institution as dc:publisher.
    # Require the document to corroborate this generic packaging field.
    if fields.get('publisher') and words(fields['publisher']) not in visible:
        fields.pop('publisher')
    heading = printed_title(lines, page.rect.height, hint, authors)
    # Repository slips often abbreviate the article title but print a full
    # citation and author. Keep those fields while checking the immediately
    # following title page for an explicitly subtitled form of the same title.
    cover_author = re.search(r'^Author(?:\(s\)|s)?:\s*(.{2,200})$', front, re.I | re.M)
    if cover_author and re.search(r'^Source:\s*\S', front, re.I | re.M) and re.search(r'^Stable URL:\s*https?://',front,re.I | re.M):
        names = [name.strip() for name in cover_author[1].split(';')]
        if all(name and name.count(',') <= 1 and not re.search(r'\band\b|&|\bet al\.',name,re.I) for name in names):
            fields.setdefault('authors', names)
        short = heading or clean((doc.metadata or {}).get('title'))
        if len(doc) > 1 and page_number == 0 and len(words(short).split()) >= 2:
            following = doc[1]
            extended = printed_title(read_page(following), following.rect.height, '', [cover_author[1]])
            if ':' in extended and words(extended.split(':',1)[0]) == words(short):
                heading = extended

    embedded = fields.pop('title', '') or clean((doc.metadata or {}).get('title'))
    if (embedded and len(embedded) <= 500 and len(words(embedded)) >= 6
            and (words(embedded) in visible or words(embedded) == words(hint))):
        fields['title'] = heading if heading and ':' in heading and words(heading.split(':',1)[0]) == words(embedded) else embedded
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

        series = re.search(r'^([^\n]{0,96}\b(?:paper series|(?:working|research|discussion) paper))'
                           r'\s+(?:no[.:]?\s*)?(\d{2,4}[-/]\d{1,5})$', front, re.I | re.M)
        if series:
            fields.setdefault('seriesTitle', series[1])
            fields.setdefault('reportNumber', series[2])
            issue_dates = {t for _, _, _, t in lines if re.fullmatch(month + ' ' + YEAR,t,re.I)}
            if len(issue_dates) == 1:
                fields.setdefault('date', issue_dates.pop())

    # An isolated date between an article heading and its abstract is a
    # common working-paper imprint. Ignore copyright and dates inside prose.
    abstract = next((i for i, row in enumerate(lines) if row[3].strip(':').lower() == 'abstract'), 0)
    if heading and 2 <= abstract <= 12:
        before = [row[3] for row in lines[:abstract]]
        if (words(heading) in words(' '.join(before[:-1])) and re.fullmatch(YEAR, before[-1])
                and not re.search(r'\b(?:received|revised|accepted|accessed|downloaded|copyright)\b|©',before[-2],re.I)):
            fields.setdefault('date', before[-1])

    author = clean((doc.metadata or {}).get('author'))
    if author and len(author) <= 200 and words(author) and (' ' + words(author) + ' ') in (' ' + visible + ' '):
        fields.setdefault('authors', [author])
    confirmed_byline = bool(heading and heading == fields.get('title') and paper_front_matter(lines, heading, fields))
    if heading and not fields.get('authors'):
        byline = credited_authors(lines, heading)
        if byline:
            fields['authors'] = byline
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
    ssrn = {m[1] for _, _, _, line in lines if (m := re.fullmatch(
        r'Electronic copy available at:\s*https?://(?:www\.)?ssrn\.com/abstract=([1-9]\d*)/?', line, re.I))}
    if len(ssrn) == 1:
        fields.setdefault('url', 'https://ssrn.com/abstract=' + ssrn.pop())
    return {'fields': fields, 'titles': titles, 'headings': display_titles[:24], 'identifiers': identifiers, 'text': visible[:24000],
            'confirmedByline': confirmed_byline,
            'structuredDOI': bool(embedded_doi and fields.get('DOI'))}


if __name__ == '__main__':
    import resource
    resource.setrlimit(resource.RLIMIT_CPU, (12, 12))
    resource.setrlimit(resource.RLIMIT_AS, (768 * 1024**2, 768 * 1024**2))
    # The server passed an opened managed file descriptor, not a client path.
    if sys.argv[2:] == ['snapshot']:
        from snapshot_citation import extract_snapshot
        with open(3, 'rb') as snapshot:
            result = extract_snapshot(snapshot)
    else:
        import fitz
        # Check an in-flight open-access download before it becomes a library file.
        source = {'stream': sys.stdin.buffer.read(), 'filetype': 'pdf'} if sys.argv[2:] == ['download'] else {'filename': '/dev/fd/3'}
        with fitz.open(**source) as document:
            result = extract(document, sys.argv[1])
    print(json.dumps(result, ensure_ascii=False))
