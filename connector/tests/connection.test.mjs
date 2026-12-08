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

test('limits capture exclusion to the paired personal and group Web Library routes', () => {
  const { isLibraryPage } = connection();
  const origin = 'https://library.example:8443';
  for (const path of ['/', '/mylibrary', '/library?sort=date', '/library/collections/ABCD/items/EFGH#note',
    '/library/items/ABCD/reader', '/groups/72', '/groups/72/field/items/ABCD/attachment/EFGH/reader']) {
    assert.equal(isLibraryPage(origin + path, origin), true, path);
  }
  for (const url of [origin + '/library-news', origin + '/files/ABCD', origin + '/groups/72/files/ABCD',
    origin + '/groups/72/api/changes', origin + '/zapi/groups/72/items', origin + '/groups/72news',
    'https://library.example/library', 'http://library.example:8443/library',
    'https://publisher.example/library', 'about:blank', undefined]) {
    assert.equal(isLibraryPage(url, origin), false, url);
  }
  assert.equal(isLibraryPage(origin + '/library', null), false);
});

test('accepts only server origins and printable bearer tokens', () => {
  const { validate } = connection();
  assert.equal(validate('https://LIBRARY.example:443/', 'test-token').origin, 'https://library.example');
  assert.equal(validate('http://[::1]:8080', 'test-token').origin, 'http://[::1]:8080');
  assert.equal(validate('http://NAS:80/', 'test-token').origin, 'http://nas');
  for (const origin of ['http://nas.example.ts.net:8080', 'http://100.64.0.1', 'http://[fd7a:115c:a1e0::1]']) {
    assert.equal(validate(origin, 'test-token').origin, origin);
  }
  for (const value of ['http://nas:8080/library', 'http://a:b@nas:8080', 'http://nas:8080/?q=1', 'http://nas:8080/#item']) {
    assert.throws(() => validate(value, 'test-token'), { message: 'Use http://nas:8080 as the server address.' });
  }
  for (const value of ['nas', 'ftp://nas', 'file:///library']) {
    assert.throws(() => validate(value, 'test-token'), { message: 'Enter an HTTP or HTTPS server address.' });
  }
  for (const token of ['', 'two words', 'a\rb']) {
    assert.throws(() => validate('https://nas.example', token));
  }
});

test('checks the private ping without cookies or redirects and requires a connector response', async () => {
  const config = { origin: 'http://nas.example', token: 'test-token' };
  const ok = connection(async (url, options) => {
    assert.equal(url, 'http://nas.example/connector/ping');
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
