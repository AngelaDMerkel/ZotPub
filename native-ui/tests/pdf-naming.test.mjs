import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readRenameSetting,
  writeRenameSetting,
} from '../features/pdf-naming/policy.js';

test('Settings reads the saved library preference', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, req) => {
    assert.equal(url, '/api/settings/rename-source-files');
    assert.equal(req.method, 'GET');
    assert.equal(req.credentials, 'same-origin');
    return Response.json({ enabled: false });
  });
  assert.equal(await readRenameSetting(), false);
});

test('reads made after a settings click wait for the acknowledged NAS write', async (t) => {
  let done;
  const held = new Promise((resolve) => {
    done = resolve;
  });
  const trace = [];
  t.mock.method(globalThis, 'fetch', async (url, req) => {
    trace.push(req.method);
    if (req.method === 'PUT') {
      assert.deepEqual(JSON.parse(req.body), { enabled: false });
      assert.equal(req.credentials, 'same-origin');
      await held;
    }
    return Response.json({ enabled: false });
  });
  const write = writeRenameSetting(false), read = readRenameSetting();
  await Promise.resolve();
  assert.deepEqual(trace, ['PUT']);
  done();
  assert.equal(await write, false);
  assert.equal(await read, false);
  assert.deepEqual(trace, ['PUT', 'GET']);
});

test('failed writes preserve actionable NAS errors and allow fresh reads', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    async (_url, req) =>
      req.method === 'PUT'
        ? Response.json({ enabled: true, error: 'Setting saved. Some files could not be renamed.' }, {
          status: 409,
        })
        : Response.json({ enabled: true }),
  );
  await assert.rejects(writeRenameSetting(true), /Some files could not be renamed/);
  assert.equal(await readRenameSetting(), true);
});

test('a malformed server response cannot become an implicit naming policy', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ enabled: 'false' }));
  await assert.rejects(readRenameSetting(), /Invalid filename setting/);
});
