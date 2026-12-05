#!/usr/bin/env bash
set -euo pipefail

: "${LIBRARY_IMAGE:?Set the built library image}" "${TRANSLATION_IMAGE:?Set the built translation image}"
translator=
library=
cleanup() {
  if [[ -n "$library" ]]; then docker rm -f "$library" >/dev/null; fi
  if [[ -n "$translator" ]]; then docker rm -f "$translator" >/dev/null; fi
}
trap cleanup EXIT

# Share a private loopback interface. The candidate services need no host ports,
# production credentials, or persistent data to exercise the shipping images.
translator=$(docker run -d --network none "$TRANSLATION_IMAGE")
export TRANSLATION_SERVER_URL=http://127.0.0.1:1969
export LIBRARY_TOKEN
LIBRARY_TOKEN=$(openssl rand -hex 32)
library=$(docker run -d --network "container:$translator" -e LIBRARY_TOKEN -e TRANSLATION_SERVER_URL "$LIBRARY_IMAGE")
docker exec -i "$library" node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
const base = 'http://127.0.0.1:8080';
for (let attempt = 0; ; attempt++) {
  try {
    assert.equal((await fetch(base + '/health')).status, 200);
    await (await fetch(process.env.TRANSLATION_SERVER_URL)).arrayBuffer();
    break;
  } catch (err) {
    if (attempt >= 59) throw err;
    await delay(1000);
  }
}
const headers = {Authorization: 'Bearer ' + process.env.LIBRARY_TOKEN};
for (const file of ['zotero-web-library.js', 'zotero-web-library.css', 'reader/reader.html', 'note-editor/editor.html']) {
  const res = await fetch(base + '/static/web-library/' + file, {method: 'HEAD', headers});
  assert.equal(res.status, 200, file);
  assert.ok(Number(res.headers.get('Content-Length')) > 0, file);
}
const imported = await fetch(base + '/connector/import?session=release-check', {
  method: 'POST', headers, body: 'TY  - JOUR\nTI  - Release check\nER  -\n',
});
assert.equal(imported.status, 201);
const rows = await (await fetch(base + '/zapi/users/1/items/top', {headers})).json();
assert.equal(rows[0].data.title, 'Release check');
const prepared = await fetch(base + '/api/desktop-exports', {method: 'POST', headers});
assert.equal(prepared.status, 201);
const archive = await fetch(new URL((await prepared.json()).url, base), {headers});
assert.equal(archive.status, 200);
assert.ok(Buffer.from(await archive.arrayBuffer()).includes(Buffer.from('Zotero/zotero.sqlite')));
JS

docker run --rm --network "container:$translator" -e TRANSLATION_SERVER_URL \
  -v "$PWD:/src:ro" -w /src "$LIBRARY_IMAGE" \
  sh -ec 'node --test server/*.test.ts native-ui/tests/*.test.mjs connector/tests/*.test.mjs'
# The release workflow fixtures invoke Git, which is installed on the runner.
export PYTHONDONTWRITEBYTECODE=1
python3 -m unittest discover -s scripts -p 'test_*.py'
python3 scripts/test-desktop-compat.py
