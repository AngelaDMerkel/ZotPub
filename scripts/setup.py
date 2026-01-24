"""Prepare bind mounts and a private library credential for the local Compose installation."""
import os
import secrets
from pathlib import Path

root = Path(__file__).resolve().parent.parent
os.umask(0o077)
(root / 'data').mkdir(exist_ok=True)
(root / 'secrets').mkdir(exist_ok=True)
token = root / 'secrets' / 'library-token'
try:
    with token.open('x') as handle:
        handle.write(secrets.token_hex(32) + '\n')
except FileExistsError:
    pass
env = root / '.env'
try:
    with env.open('x') as handle:
        handle.write(f'LIBRARY_UID={os.getuid()}\nLIBRARY_GID={os.getgid()}\n')
except FileExistsError:
    pass
print('Bind mounts prepared. Browser username: library. Password file:', token)
