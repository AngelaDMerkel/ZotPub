"""Compare a saved GitHub release response on stdin with the tested artifacts. No network access."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sys


def verify(revision, directory, release):
    if not re.fullmatch('[0-9a-f]{40}', revision):
        raise ValueError('Expected a full commit SHA.')
    if not isinstance(release, dict) or release.get('tag_name') != 'weekly-' + revision:
        raise ValueError('Missing release or unexpected revision.')
    if release.get('draft') is not False:
        raise ValueError('The release has not been published.')
    assets = release.get('assets') or []
    if not isinstance(assets, list) or not all(isinstance(asset, dict) for asset in assets):
        raise ValueError('Invalid release asset inventory.')
    fingerprint = hashlib.sha256(revision.encode())
    for name in ('compose.yaml', 'compose.volume.yaml', 'zotero-connector.zip'):
        matches = [asset for asset in assets if asset.get('name') == name]
        if len(matches) != 1 or matches[0].get('state') != 'uploaded':
            raise ValueError(f'Expected one completed upload for {name}.')
        asset = matches[0]
        expected = asset.get('digest') or ''
        if (not isinstance(expected, str) or not re.fullmatch(r'sha256:[0-9a-f]{64}', expected)
                or type(asset.get('size')) is not int or asset['size'] < 1):
            raise ValueError(f'Incomplete size or digest for {name}.')
        fingerprint.update(f"{name}:{asset['size']}:{expected}\n".encode())
        if directory is None:
            continue
        path = directory / name
        size = path.stat().st_size
        if not size or asset.get('size') != size:
            raise ValueError(f'Unexpected asset size for {name}.')
        digest = hashlib.sha256()
        with path.open('rb') as source:
            for block in iter(lambda: source.read(1024 * 1024), b''):
                digest.update(block)
        if expected != 'sha256:' + digest.hexdigest():
            raise ValueError(f'Missing or incorrect asset digest for {name}.')
    receipt = f'<!-- zotpub-verified-v1 {fingerprint.hexdigest()} -->'
    if directory is None and receipt not in (release.get('body') or '').splitlines():
        raise ValueError('Release verification or promotion is incomplete.')
    return receipt


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('revision')
    parser.add_argument('directory', nargs='?', type=Path, help='directory containing the three tested files')
    parser.add_argument('--check-receipt', action='store_true', help='validate a previous promotion without local artifacts')
    args = parser.parse_args()
    if args.check_receipt != (args.directory is None):
        parser.error('provide a tested directory or --check-receipt')
    try:
        receipt = verify(args.revision, args.directory, json.load(sys.stdin))
        if not args.check_receipt:
            print(receipt)
    except (OSError, ValueError) as error:
        parser.exit(1, f'{error}\n')
