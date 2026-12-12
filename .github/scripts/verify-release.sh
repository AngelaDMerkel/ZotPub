#!/usr/bin/env bash
set -euo pipefail

: "${LIBRARY_IMAGE:?Set the built library image}" "${TRANSLATION_IMAGE:?Set the built translation image}"
bash .github/scripts/verify-sync-secret.sh
translator=
library=
data=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/zotpub-release-data.XXXXXXXX")
cleanup() {
  if [[ -n "$library" ]]; then docker rm -fv "$library" >/dev/null; fi
  if [[ -n "$translator" ]]; then docker rm -f "$translator" >/dev/null; fi
  rm -rf -- "$data"
}
trap cleanup EXIT

# Share a private loopback interface. The candidate services need no host ports,
# production credentials, or persistent data to exercise the shipping images.
translator=$(docker run -d --network none "$TRANSLATION_IMAGE")
export TRANSLATION_SERVER_URL=http://127.0.0.1:1969
export LIBRARY_TOKEN
LIBRARY_TOKEN=$(openssl rand -hex 32)
touch "$data/.zotpub-new-library"
mount=(--user "$(id -u):$(id -g)" --mount "type=bind,source=$data,target=/data")
run=(docker run -d --network "container:$translator" -e LIBRARY_TOKEN -e TRANSLATION_SERVER_URL)
volume=false
result=0
docker run --rm --network none "${mount[@]}" "$LIBRARY_IMAGE" node server/sqlite-storage.ts || result=$?
if (( result != 0 )); then
  # Only a demonstrated locking failure on a local Mac permits the volume
  # test. Linux release runners must always pass on the actual bind mount.
  [[ "$result" == 78 && "$(uname -s)" == Darwin ]] || exit "$result"
  volume=true
fi
if "$volume"; then
  echo 'Testing Docker-managed storage after checking rejection of the unsafe Mac mount.'
  docker run --rm --network none "${mount[@]}" "$LIBRARY_IMAGE" node --input-type=module -e '
    import assert from "node:assert/strict";
    import { openBoundLibrary } from "./server/bind-library.ts";
    import { UnsafeStorage } from "./server/sqlite-storage.ts";
    assert.throws(()=>openBoundLibrary("/data"), UnsafeStorage);
  '
  test -f "$data/.zotpub-new-library"
  test ! -e "$data/library.sqlite"
  library=$("${run[@]}" -v /data "$LIBRARY_IMAGE" sh -ec 'touch /data/.zotpub-new-library; exec node server/http.ts --require-library-directory')
else
  library=$("${run[@]}" "${mount[@]}" "$LIBRARY_IMAGE" node server/http.ts --require-library-directory)
fi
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
// Exercise the packaged identifier route offline. Zotero's general text search is disabled.
const missing = await fetch(base + '/search', {method:'POST', headers:{...headers, 'Content-Type':'text/plain'}, body:'not an identifier'});
assert.equal(missing.status, 200);
assert.deepEqual(await missing.json(), []);
const offline = await fetch(base + '/search', {method:'POST', headers:{...headers, 'Content-Type':'text/plain'}, body:'10.2307/4486062'});
assert.equal(offline.status, 503);
const imported = await fetch(base + '/connector/import?session=release-check', {
  method: 'POST', headers, body: 'TY  - JOUR\nTI  - Release check\nER  -\n',
});
assert.equal(imported.status, 201);
const rows = await (await fetch(base + '/zapi/users/1/items/top', {headers})).json();
assert.equal(rows[0].data.title, 'Release check');
// Follow the pinned Web Library's file import request and subsequent Web API write.
const browserHeaders = {
  Authorization: 'Basic ' + Buffer.from('library:' + process.env.LIBRARY_TOKEN).toString('base64'),
  Origin: base,
};
const citationText = 'TY  - JOUR\nTI  - Web Library release check\nAU  - Lee, Dana\n' +
  'N1  - Release note\nL1  - https://example.org/article.pdf\nER  -\n';
const converted = await fetch(base + '/import', {
  method: 'POST', headers: {...browserHeaders, 'Content-Type': 'text/plain'},
  body: new TextEncoder().encode(citationText),
});
assert.equal(converted.status, 200);
const citations = await converted.json();
assert.deepEqual(citations.map(item => item.itemType).sort(), ['attachment', 'journalArticle', 'note']);
const savedBeforeWrite = await fetch(base + '/zapi/users/1/items', {headers: browserHeaders});
assert.equal(savedBeforeWrite.status, 200);
assert.equal((await savedBeforeWrite.json()).length, 1);

const collection = await fetch(base + '/zapi/users/1/collections', {
  method: 'POST', headers: {...browserHeaders, 'Content-Type': 'application/json'},
  body: JSON.stringify([{name: 'Web Library imports'}]),
});
assert.equal(collection.status, 200);
const collectionKey = (await collection.json()).success[0];
assert.ok(collectionKey);
citations.find(item => !item.parentItem).collections = [collectionKey];
citations.sort((a, b) => Number(Boolean(a.parentItem)) - Number(Boolean(b.parentItem)));
const saved = await fetch(base + '/zapi/users/1/items', {
  method: 'POST', headers: {...browserHeaders, 'Content-Type': 'application/json'},
  body: JSON.stringify(citations),
});
assert.equal(saved.status, 200);
const receipt = await saved.json();
assert.deepEqual(receipt.failed, {});
const parentKey = receipt.success[0];
assert.equal(citations[0].key, parentKey);
const parent = await fetch(base + '/zapi/users/1/items/' + parentKey, {headers: browserHeaders});
assert.equal(parent.status, 200);
const {data} = await parent.json();
assert.equal(data.title, 'Web Library release check');
assert.deepEqual(data.collections, [collectionKey]);
assert.equal(data.creators[0].lastName, 'Lee');
const children = await fetch(base + '/zapi/users/1/items/' + parentKey + '/children', {headers: browserHeaders});
assert.equal(children.status, 200);
const childItems = await children.json();
assert.deepEqual(childItems.map(item => item.key).sort(), [receipt.success[1], receipt.success[2]].sort());
assert.ok(childItems.every(item => item.data.parentItem === parentKey));
const note = childItems.find(item => item.data.itemType === 'note');
const attachment = childItems.find(item => item.data.itemType === 'attachment');
assert.match(note.data.note, /Release note/);
assert.equal(attachment.data.linkMode, 'linked_url');
assert.equal(attachment.data.url, 'https://example.org/article.pdf');

// Exercise the same selected-key request used by desktop and touch clients.
const exportTitles = ['Canopy survey', 'Orchard survey', 'Marsh survey'];
const exportItems = exportTitles.map((title, i) => ({
  itemType: 'book', title, date: '2024', dateAdded: '2004-02-03T10:20:30Z', url: 'https://example.org/study/' + i,
  creators: [{creatorType: 'author', firstName: 'Ada', lastName: 'Chen'}],
}));
const seeded = await fetch(base + '/zapi/users/1/items', {
  method: 'POST', headers: {...headers, 'Content-Type': 'application/json'}, body: JSON.stringify(exportItems),
});
assert.equal(seeded.status, 200);
const keys = (await seeded.json()).success;
assert.ok(keys[0] && keys[1] && keys[2]);
const formats = ['biblatex', 'rdf_bibliontology', 'bibtex', 'coins', 'csljson', 'csv', 'endnote_xml', 'mods',
  'bookmarks', 'refer', 'refworks_tagged', 'ris', 'tei', 'rdf_dc', 'wikipedia', 'rdf_zotero'];
for (const format of formats) {
  const query = new URLSearchParams({itemKey: [keys[0],keys[1]].join(','), includeTrashed: '1', format});
  const download = await fetch(base + '/zapi/users/1/items?' + query, {headers: browserHeaders});
  assert.equal(download.status, 200, format);
  assert.equal(download.headers.get('Total-Results'), '2', format);
  const contents = await download.text();
  assert.match(contents, /canopy/i, format);
  assert.match(contents, /orchard/i, format);
  assert.doesNotMatch(contents, /marsh/i, format);
  if (format === 'csv') assert.equal((contents.match(/2004-02-03 10:20:30/g) || []).length, 2);
  if (format === 'csljson') {
    const records = JSON.parse(contents);
    assert.deepEqual(records.map(item => item.title).sort(), exportTitles.slice(0,2));
    for (const {id} of records) assert.match(id, /^http:\/\/zotero\.org\/users\/local\/[A-Z2-9]{8}\/items\/[A-Z2-9]{8}$/);
    const empty = await fetch(base + '/zapi/users/1/items?' + query + '&start=2', {headers: browserHeaders});
    assert.equal(empty.status, 200);
    assert.equal(empty.headers.get('Total-Results'), '2');
    assert.equal(await empty.text(), '');
  }
}

const prepared = await fetch(base + '/api/desktop-exports', {method: 'POST', headers});
assert.equal(prepared.status, 201);
const archive = await fetch(new URL((await prepared.json()).url, base), {headers});
assert.equal(archive.status, 200);
assert.ok(Buffer.from(await archive.arrayBuffer()).includes(Buffer.from('Zotero/zotero.sqlite')));
JS

docker exec -i "$library" node --input-type=module < .github/scripts/verify-web-api.mjs
docker exec -i "$library" python3 -B - < .github/scripts/verify-managed-library.py
if "$volume"; then
  docker exec "$library" test -s "/data/files/2024/Chen - 2024 - Release bundle.pdf"
else
  test -s "$data/files/2024/Chen - 2024 - Release bundle.pdf"
fi
docker exec -i "$library" python3 -B - < .github/scripts/verify-stored-formats.py

docker run --rm --network "container:$translator" -e TRANSLATION_SERVER_URL \
  -v "$PWD:/src:ro" -w /src "$LIBRARY_IMAGE" \
  sh -ec 'node --test server/*.test.ts native-ui/tests/*.test.mjs connector/tests/*.test.mjs translation/*.test.cjs'
# The release workflow fixtures invoke Git, which is installed on the runner.
export PYTHONDONTWRITEBYTECODE=1
python3 -m unittest discover -s scripts -p 'test_*.py'
python3 scripts/test-desktop-compat.py
