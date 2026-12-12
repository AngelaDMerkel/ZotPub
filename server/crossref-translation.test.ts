import assert from 'node:assert/strict';
import test from 'node:test';
import { crossrefTitleCandidates } from './citation-translation.ts';

test('manual discovery requests only a plain title and never retries as a general search', async t => {
  const title = 'Migration in coastal environments';
  const record = {DOI:'10.5555/coast', title, creators:[{creatorType:'author',firstName:'Ada',lastName:'Lee'}]};
  const requests: {path:string; body:unknown; method?:string; headers:unknown}[] = [];
  const read = t.mock.method(globalThis, 'fetch', async (url:URL, options:RequestInit) => {
    requests.push({path:url.pathname + url.search, body:options.body, method:options.method, headers:options.headers});
    return Response.json([record]);
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await crossrefTitleCandidates('  Migration in\ncoastal  environments ', signal), [record]);
  assert.deepEqual(requests, [{path:'/search?text=0&crossref=title', body:title, method:'POST', headers:{'Content-Type':'text/plain'}}]);
  for (const text of [' ', 'Author contact ada@example.org', 'x'.repeat(513)]) {
    assert.deepEqual(await crossrefTitleCandidates(text, signal), []);
  }
  assert.equal(read.mock.callCount(), 1);
  for (const fail of [() => Response.json([], {status:503}), () => Response.json([{}]), () => new Response('invalid'),
    () => Response.json(Array(11).fill(record)), () => {throw new Error('offline');}]) {
    const calls = read.mock.callCount();
    read.mock.mockImplementation(async () => fail());
    assert.deepEqual(await crossrefTitleCandidates(title, signal), []);
    assert.equal(read.mock.callCount(), calls + 1);
  }
  const caller = new AbortController();
  read.mock.mockImplementation(async () => { caller.abort(); return Response.json([record]); });
  await assert.rejects(crossrefTitleCandidates(title, caller.signal), {name:'AbortError'});
});
