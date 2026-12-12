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
    for name in ('compose.yaml', 'compose.volume.yaml', 'zotero-connector.zip'):
        matches = [asset for asset in assets if asset.get('name') == name]
        if len(matches) != 1 or matches[0].get('state') != 'uploaded':
            raise ValueError(f'Expected one completed upload for {name}.')
        asset = matches[0]
        path = directory / name
        size = path.stat().st_size
        if not size or asset.get('size') != size:
            raise ValueError(f'Unexpected asset size for {name}.')
        digest = hashlib.sha256()
        with path.open('rb') as source:
            for block in iter(lambda: source.read(1024 * 1024), b''):
                digest.update(block)
        if asset.get('digest') != 'sha256:' + digest.hexdigest():
            raise ValueError(f'Missing or incorrect asset digest for {name}.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('revision')
    parser.add_argument('directory', type=Path, help='directory containing the three tested files')
    args = parser.parse_args()
    try:
        verify(args.revision, args.directory, json.load(sys.stdin))
    except (OSError, ValueError) as error:
        parser.exit(1, f'{error}\n')
