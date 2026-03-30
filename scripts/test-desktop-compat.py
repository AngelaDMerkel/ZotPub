"""Run the importer tests with Zotero Desktop's release schema instead of the reduced fixture."""
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from urllib.request import urlopen

REV = "3b17983092c48dba35588ae088d09ea360252a34"  # Zotero 10.0.8
SHA256 = "c71dd77a9af3d36eb886e0e9f67832159b99ac6b9df74dc4d6811efe7d49cedb"
url = f"https://raw.githubusercontent.com/zotero/zotero/{REV}/resource/schema/userdata.sql"
with tempfile.TemporaryDirectory() as temp:
    schema = Path(temp) / "userdata.sql"
    with urlopen(url, timeout=30) as response:
        contents = response.read()
    if hashlib.sha256(contents).hexdigest() != SHA256:
        sys.exit("Unexpected upstream schema checksum")
    schema.write_bytes(contents)
    subprocess.run([sys.executable, "-m", "unittest", "discover", "-s", str(Path(__file__).parent),
                    "-p", "test_import_zotero.py"], env={**os.environ, "ZOTERO_TEST_SCHEMA": str(schema)}, check=True)
