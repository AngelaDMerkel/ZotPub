"""Package the pinned translator sources under their stable UUIDs."""
import json
import shutil
import sys
import re
from pathlib import Path

source, extension = map(Path, sys.argv[1:])
destination = extension / "nas-translators"
destination.mkdir()
metadata = []
for path in sorted(source.glob("*.js")):
    code = path.read_text(encoding="utf-8-sig")
    header, _ = json.JSONDecoder().raw_decode(code.lstrip())
    key = header["translatorID"]
    if not re.fullmatch(r"[a-zA-Z0-9 -]+", key):
        raise ValueError(f"Unsafe translator path in {path.name}")
    translator = destination / f"{key}.txt"
    if translator.exists():
        raise ValueError(f"Duplicate translator ID {key} in {path.name}")
    shutil.copyfile(path, translator)
    metadata.append(header)
if not any(item["label"] == "Embedded Metadata" for item in metadata):
    raise RuntimeError("Missing Embedded Metadata translator")
(destination / "index.json").write_text(json.dumps(metadata, ensure_ascii=False), encoding="utf-8")
print(f"Packaged {len(metadata)} Zotero translators")
