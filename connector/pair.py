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
parser.add_argument("origin", help="HTTP or HTTPS server address, such as http://nas.example.ts.net")
parser.add_argument("--token-file", type=Path, help="read the bearer token from this file")
args = parser.parse_args()
if not (args.directory / "manifest.json").is_file() or not (args.directory / "nas-translators/index.json").is_file():
    parser.error("select the compiled NAS extension directory")
try:
    url = urlsplit(args.origin)
    port = url.port
except ValueError:
    parser.error("enter a valid HTTP or HTTPS server address")
if url.scheme not in {"http", "https"} or not url.hostname or "\\" in url.netloc:
    parser.error("enter an HTTP or HTTPS server address")
host = url.hostname.encode("idna").decode().lower()
if ":" in host:
    host = f"[{host}]"
if port is not None and port != (443 if url.scheme == "https" else 80):
    host += f":{port}"
origin = f"{url.scheme}://{host}"
if (url.username is not None or url.password is not None or url.path not in ("", "/")
        or "?" in args.origin or "#" in args.origin):
    parser.error(f"use {origin} as the server address")
token = args.token_file.read_text().strip() if args.token_file else getpass.getpass("Connector token: ")
if not token or any(ord(c) <= 32 or ord(c) >= 127 for c in token):
    parser.error("token must use printable non-space ASCII")
with tempfile.NamedTemporaryFile(mode="w", dir=args.directory, delete=False) as file:
    json.dump({"origin": origin, "token": token}, file)
os.replace(file.name, args.directory / "nas-endpoint.json")
print(f"Paired unpacked Connector with {origin}. Reload the extension in Chrome.")
