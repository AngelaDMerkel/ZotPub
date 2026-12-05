import assert from 'node:assert/strict';
import test from 'node:test';
import { snapshotReaderData } from '../features/snapshot-reader.js';

test('nested snapshot resources resolve within the selected personal or group attachment', () => {
  const origin = 'https://library.example';
  for (const root of ['/files/FILE0001/snapshot/', '/groups/75/files/FILE0001/snapshot/']) {
    let meta;
    const doc = {location:{origin}, createElement:() => ({}), head:{append:node => {meta = node;}}};
    const {url} = snapshotReaderData('text/html', root + 'site/index.html', doc);
    assert.equal(new URL('../assets/style.css', url).href, origin + root + 'assets/style.css');
    assert.equal(meta.httpEquiv, 'Content-Security-Policy');
    const rules = Object.fromEntries(meta.content.split('; ').map(rule => {
      const [name, ...sources] = rule.split(' ');
      return [name, sources];
    }));
    assert.deepEqual(rules['style-src'], [origin + '/static/web-library/', origin + root, "'unsafe-inline'"]);
    assert.deepEqual(rules['base-uri'], [origin + root]);
  }
  assert.deepEqual(snapshotReaderData('text/html', '/files/FILE0001'), {});
  assert.deepEqual(snapshotReaderData('application/epub+zip', '/files/FILE0001'), {});
});
