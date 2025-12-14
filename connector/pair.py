"""Pair an unpacked Chrome Connector with a private library."""
import argparse
import getpass
import json
import os
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("directory", type=Path, help="unpacked extension directory")
parser.add_argument("origin", help="NAS HTTPS origin, or loopback HTTP for local testing")
parser.add_argument("--token-file", type=Path, help="read the bearer token from this file")
args = parser.parse_args()
if not (args.directory / "manifest.json").is_file() or not (args.directory / "nas-translators/index.json").is_file():
    parser.error("select the compiled NAS extension directory")
url = urlsplit(args.origin)
local = url.hostname in {"localhost", "127.0.0.1", "::1"}
if ((url.scheme != "https" and not (url.scheme == "http" and local))
        or not url.hostname or url.username is not None or url.password is not None
        or url.path not in ("", "/") or url.query or url.fragment):
    parser.error("supply an HTTPS origin (HTTP allowed on loopback only)")
host = url.hostname.encode("idna").decode().lower()
if ":" in host:
    host = f"[{host}]"
port = url.port
if port and port != (443 if url.scheme == "https" else 80):
    host += f":{port}"
origin = f"{url.scheme}://{host}"
token = args.token_file.read_text().strip() if args.token_file else getpass.getpass("Connector token: ")
if not token or any(ord(c) <= 32 or ord(c) >= 127 for c in token):
    parser.error("token must use printable non-space ASCII")
with tempfile.NamedTemporaryFile(mode="w", dir=args.directory, delete=False) as file:
    json.dump({"origin": origin, "token": token}, file)
os.replace(file.name, args.directory / "nas-endpoint.json")
print(f"Paired unpacked Connector with {origin}. Reload the extension in Chrome.")
