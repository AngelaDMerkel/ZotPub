import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

test('HTTP authenticates Connector saves and protects browser writes across container-style restarts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nas-http-'));
  const token = randomBytes(32).toString('hex');
  const basic = 'Basic ' + Buffer.from('library:' + token).toString('base64');
  const bearer = 'Bearer ' + token;
  const entry = fileURLToPath(new URL('./http.ts', import.meta.url));
  async function start() {
    const child = spawn(process.execPath, [entry], {
      env: { ...process.env, APP_DATA: root, LIBRARY_TOKEN: token, APP_ORIGIN: '', PORT: '0' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const line = String((await once(child.stdout, 'data'))[0]);
    const port = /port (\d+)/.exec(line);
    if (!port) {
      child.kill();
      throw new Error('Unexpected server output');
    }
    const origin = 'http://127.0.0.1:' + port[1];
    return {
      origin,
      stop: async () => {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      },
    };
  }
  let live = await start();
  try {
    assert.equal((await fetch(live.origin + '/health')).status, 200);
    assert.equal((await fetch(live.origin + '/api/items')).status, 401);
    const denial = await fetch(live.origin + '/connector/ping', { headers: { authorization: basic } });
    assert.equal(denial.status, 401);
    assert.equal(denial.headers.get('X-Zotero-Connector-API-Version'), '3');
    const httpPost = (path: string, auth: string, input: unknown, origin?: string) =>
      fetch(live.origin + path, {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/json', ...(origin ? { origin } : {}) },
        body: JSON.stringify(input),
      });
    assert.equal(
      (await httpPost('/api/collections', basic, { name: 'foreign' }, 'https://other.example')).status,
      403,
    );
    assert.equal((await httpPost('/api/collections', basic, { name: 'Research' }, live.origin)).status, 201);
    const save = await httpPost('/connector/saveItems', bearer, {
      sessionID: 'browser',
      uri: 'https://example.org/paper',
      items: [{ id: '1', title: 'Canopy study', itemType: 'journalArticle' }],
    });
    assert.equal(save.status, 201);
    await live.stop();
    live = await start();
    const response = await fetch(live.origin + '/zapi/users/1/items/top', {
      headers: { authorization: basic },
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json())[0].data.title, 'Canopy study');
  } finally {
    await live.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
