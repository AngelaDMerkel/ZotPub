"""Pair an unpacked Chrome Connector with a private library."""
import argparse
import getpass
import ipaddress
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlsplit


def server_host(url):
    authority = url.netloc.rsplit("@", 1)[-1]
    if authority.startswith("["):
        if not re.fullmatch(r"\[[0-9a-fA-F:.]+\](?::[0-9]*)?", authority):
            raise ValueError("invalid IPv6 host")
        return f"[{ipaddress.IPv6Address(url.hostname)}]"

    # urlsplit().hostname already lowercases Unicode, which can change the IDNA result.
    decoded = unquote(authority.partition(":")[0], errors="strict")
    if decoded.isascii():
        host = decoded.lower()
    else:
        if sys.version_info < (3, 10):
            raise SystemExit("Unicode hostnames require Python 3.10+ or the hostname's ASCII spelling.")
        wheel = Path(__file__).resolve().parent / "vendor" / "uts46-0.2.0-py3-none-any.whl"
        sys.path.insert(0, str(wheel))
        from uts46.whatwg import domain_to_ascii

        host = domain_to_ascii(decoded, be_strict=False)
    if re.search(r"[\x00-\x20\x7f#%/:<>?@\[\]\\^|]", host):
        raise ValueError("invalid host character")

    # Browsers parse hosts ending in a number as IPv4, including shorthand such as 127.1.
    parts = host.split(".")
    if len(parts) > 1 and parts[-1] == "":
        parts.pop()
    if not re.fullmatch(r"[0-9]+|0x[0-9a-f]*", parts[-1]):
        return host
    if len(parts) > 4:
        raise ValueError("too many IPv4 address components")
    numbers = []
    for part in parts:
        if re.fullmatch(r"0x[0-9a-f]*", part):
            numbers.append(int(part[2:] or "0", 16))
        elif re.fullmatch(r"[0-9]+", part):
            numbers.append(int(part, 8 if part.startswith("0") else 10))
        else:
            raise ValueError("invalid IPv4 address component")
    # Each leading component occupies one byte. The last fills the remaining bytes.
    packed = bytes(numbers[:-1]) + numbers[-1].to_bytes(5 - len(parts), "big")
    return str(ipaddress.IPv4Address(packed))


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
    if url.scheme not in {"http", "https"} or not url.hostname or "\\" in url.netloc:
        parser.error("enter an HTTP or HTTPS server address")
    host = server_host(url)
except (ValueError, OverflowError):
    parser.error("enter a valid HTTP or HTTPS server address")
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
