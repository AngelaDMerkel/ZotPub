#!/usr/bin/env bash
set -euo pipefail

: "${LIBRARY_IMAGE:?Set the built library image}"
secret=$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/zotpub-sync-key.XXXXXXXX")
container=
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null; fi
  rm -f -- "$secret"
}
trap cleanup EXIT

printf '%s\n' 'release-test-zotero-key' > "$secret"

check_secret() {
  local scenario=$1
  shift
  container=$(docker run -d --network none --user "$(id -u):$(id -g)" \
    -e APP_DATA=/tmp/library -e LIBRARY_TOKEN=release-test-library-token-for-loopback \
    "$@" "$LIBRARY_IMAGE")
  docker exec -i "$container" node --input-type=module - "$scenario" <<'JS'
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { syncConfig } from './server/zotero-client.ts';

const mounted = process.argv[2] === 'mounted';
assert.equal(syncConfig()?.apiKey, mounted ? 'release-test-zotero-key' : undefined);
const base = 'http://127.0.0.1:8080';
const headers = { Authorization: 'Bearer ' + process.env.LIBRARY_TOKEN };
let page;
for (let attempt = 0; ; attempt++) {
  try {
    page = await fetch(base + '/library', { headers, signal: AbortSignal.timeout(3000) });
    break;
  } catch (error) {
    if (attempt >= 29) throw error;
    await delay(250);
  }
}
assert.equal(page.status, 200);
const html = await page.text();
const settings = html.match(/<script[^>]* id="zotero-web-library-config"[^>]*>([^<]*)<\/script>/);
assert.ok(settings, 'Expected the Web Library configuration');
assert.equal(JSON.parse(settings[1]).zoteroSyncAvailable, mounted);
assert.ok(!html.includes('release-test-zotero-key'), 'The browser received the test key');
const status = await fetch(base + '/api/zotero-sync', { headers });
assert.equal(status.status, mounted ? 200 : 404);
if (mounted) assert.equal((await status.json()).enabled, false);
console.log('Default Zotero secret:', process.argv[2], 'passed');
JS
  docker rm -f "$container" >/dev/null
  container=
}

check_secret absent
check_secret mounted --mount "type=bind,source=$secret,target=/run/secrets/zotero-api-key,readonly"
