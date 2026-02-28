"""Prepare the NAS's offline CSL style catalog from the verified CSL release archive."""
import json
import hashlib
from pathlib import Path, PurePosixPath
import re
import sys
import tarfile
from xml.etree import ElementTree as ET

archive, checkout = Path(sys.argv[1]), Path(sys.argv[2])
if hashlib.sha256(archive.read_bytes()).hexdigest() != sys.argv[3]:
    sys.exit('Pinned CSL archive digest mismatch')
dest = checkout / 'src/static/styles'
dest.mkdir(parents=True, exist_ok=True)
catalog = []
ns = {'csl': 'http://purl.org/net/xbiblio/csl'}
with tarfile.open(archive) as tar:
    for member in tar:
        if not member.isfile():
            continue
        path = PurePosixPath(member.name)
        parts = path.parts[1:]
        if parts == ('README.md',):
            (dest / 'CSL-README.md').write_bytes(tar.extractfile(member).read())
        if len(parts) == 2 and parts[0] != 'dependent':
            continue
        if len(parts) not in (1, 2) or path.suffix != '.csl':
            continue
        style = path.stem
        if not re.fullmatch('[a-zA-Z0-9._+-]+', style):
            raise ValueError(f'Unexpected CSL name {style!r}')
        content = tar.extractfile(member).read()
        info = ET.fromstring(content).find('csl:info', ns)
        if info is None:
            raise ValueError(f'Missing CSL metadata for {style}')
        fields = []
        category = None
        for node in info.findall('csl:category', ns):
            if node.get('field'):
                fields.append(node.get('field'))
            if node.get('citation-format'):
                category = node.get('citation-format')
        catalog.append({'name': style, 'title': info.findtext('csl:title', '', ns),
                        'titleShort': info.findtext('csl:title-short', '', ns),
                        'dependent': int(len(parts) == 2), 'categories': {'fields': fields, 'format': category},
                        'updated': info.findtext('csl:updated', '', ns),
                        'href': '/static/web-library/styles/' + style})
        (dest / style).write_bytes(content)
catalog.sort(key=lambda row: row['title'].casefold())
encoded = json.dumps(catalog, ensure_ascii=False, separators=(',', ':'))
(dest / 'styles.json').write_text(encoded, encoding='utf-8')
(checkout / 'data').mkdir(exist_ok=True)
(checkout / 'data/styles.json').write_text(encoded, encoding='utf-8')
print('Prepared',len(catalog),'local citation styles')
