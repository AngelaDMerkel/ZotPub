import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../settings/connection.js', import.meta.url), 'utf8');
function connection(fetch) {
  return runInNewContext(source + '\nNasConnection', { URL, AbortSignal, fetch, crypto, TextEncoder });
}

test('matches the exact zotpub server identifier when choosing import rules', () => {
  const { isZotPub } = connection();
  assert.equal(isZotPub('zotpub'), true);
  assert.equal(isZotPub('NAS-legacy'), false);
  assert.equal(isZotPub('ZotPub'), false);
  assert.equal(isZotPub('7.0.0'), false);
  assert.equal(isZotPub(null), false);
});

test('accepts only server origins and printable bearer tokens', () => {
  const { validate } = connection();
  assert.equal(validate('https://LIBRARY.example:443/', 'test-token').origin, 'https://library.example');
  assert.equal(validate('http://[::1]:8080', 'test-token').origin, 'http://[::1]:8080');
  for (const value of ['http://nas.example', 'https://nas.example/library', 'https://a:b@nas.example', 'https://nas.example/?q=1']) {
    assert.throws(() => validate(value, 'test-token'));
  }
  for (const token of ['', 'two words', 'a\rb']) {
    assert.throws(() => validate('https://nas.example', token));
  }
});

test('checks the private ping without cookies or redirects and requires a connector response', async () => {
  const config = { origin: 'https://nas.example', token: 'test-token' };
  const ok = connection(async (url, options) => {
    assert.equal(url, 'https://nas.example/connector/ping');
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    return new Response(null, { headers: { 'X-Zotero-Connector-API-Version': '3' } });
  });
  await ok.check(config);
  await assert.rejects(connection(async () => new Response(null, { status: 401 })).check(config), /rejected/);
  await assert.rejects(connection(async () => new Response('<html>Sign in</html>')).check(config), /did not respond/);
});

test('a capture stays bound to one origin across worker restarts', async () => {
  const config = { origin: 'https://first.example', token: 'test-token' };
  const id = await connection().newSession(config);
  const restarted = connection();
  await restarted.checkSession(config.origin, id);
  await assert.rejects(restarted.checkSession('https://second.example', id), /connection changed/);
  await assert.rejects(restarted.checkSession(config.origin, 'unbound'), /connection changed/);
  assert.notEqual(await restarted.newSession(config), id);
});
