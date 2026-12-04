import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../pair.py', import.meta.url));

test('CLI pairs with valid server origins and preserves the previous pairing on invalid input', t => {
  const dir = mkdtempSync(join(tmpdir(), 'connector-pair-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'nas-translators'));
  writeFileSync(join(dir, 'nas-translators', 'index.json'), '{}');
  writeFileSync(join(dir, 'manifest.json'), '{}');
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, 'sample-token');
  const endpoint = join(dir, 'nas-endpoint.json');
  const pair = address => spawnSync('python3', [script, dir, address, '--token-file', tokenFile], { encoding: 'utf8' });

  for (const address of [
    'http://NAS.example.ts.net:80/', 'http://100.64.0.10:51234', 'http://[fd7a:115c:a1e0::1]:8080',
    'https://library.example:443/', 'http://127.1', 'http://0x7f.0.0.1', 'http://bücher.example',
    'http://fa%C3%9F.example', 'https://ΟΣ.example', 'http://☕.example',
    'http://क्\u200dष.example', 'http://نامه\u200cای.example', 'http://1.2.3.4..',
  ]) {
    const result = pair(address);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(endpoint)).origin, new URL(address).origin);
  }

  const saved = readFileSync(endpoint);
  for (const address of [
    'http://100.64.0.999', 'http://4294967297', 'http://nas.123', 'http://100.64.0.08',
    'http://bad host', 'http://bad%20host', 'http://[fd7a::1%25eth0]', 'http://[::1]extra',
    'http://nas.example.ts.net:65536', 'https://nas.example.ts.net/library',
    'http://na%E2%80%8Ds.example', 'http://1%E2%80%8D.2.3.4', 'http://na\u200cs.example',
    'http://\u0301nas.example', 'http://\u00ad',
  ]) {
    const result = pair(address);
    assert.equal(result.status, 2, address);
    assert.doesNotMatch(result.stderr, /Traceback/);
    assert.deepEqual(readFileSync(endpoint), saved, address);
  }
});
