"""Regenerate the local subset of Zotero's schema from the Web Library submodule."""
import argparse
import json
from pathlib import Path
import subprocess

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('checkout', type=Path, help='pinned modules/zotero-schema checkout')
parser.add_argument('--check', action='store_true', help='compare the generated schema without writing it')
args = parser.parse_args()
checkout = args.checkout.resolve()
revision = subprocess.check_output(['git', '-C', str(checkout), 'rev-parse', 'HEAD'], text=True).strip()
schema = json.loads((checkout / 'schema.json').read_text())
subset = {
    'source': f'https://github.com/zotero/zotero-schema/blob/{revision}/schema.json',
    'version': schema['version'],
    'itemTypes': {
        item['itemType']: {
            'fields': [f['field'] for f in item['fields']],
            **({'baseFields': bases} if (bases := {f['field']: f['baseField'] for f in item['fields'] if 'baseField' in f}) else {}),
            **{'titleField': f['field'] for f in item['fields'] if f.get('baseField') == 'title'},
            **({'nativeDates': dates} if (dates := [f['field'] for f in item['fields']
                if f.get('baseField') == 'date' or f['field'] == 'filingDate']) else {}),
            'creators': [c['creatorType'] for c in item['creatorTypes']],
        } for item in schema['itemTypes']
    },
    'labels': schema['locales']['en-US'],
}
dest = Path(__file__).resolve().parents[1] / 'server' / 'web-schema.json'
generated = json.dumps(subset, indent=2, ensure_ascii=False) + '\n'
if args.check:
    if dest.read_text(encoding='utf8') != generated:
        raise SystemExit(f'Server schema differs from Zotero schema {revision}. '
                         'Run scripts/update-web-schema.py against the pinned schema and review the diff.')
else:
    dest.write_text(generated, encoding='utf8')
