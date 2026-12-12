import assert from 'node:assert/strict';

const library = new URL(process.env.WEB_API_LIBRARY_URL || 'http://127.0.0.1:8080/zapi/users/1');
assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(library.hostname), 'Use a disposable local Zotero library');
const auth = process.env.ZOTERO_API_KEY
  ? { 'Zotero-API-Key': process.env.ZOTERO_API_KEY }
  : { Authorization: 'Bearer ' + process.env.LIBRARY_TOKEN };
const headers = { ...auth, 'Zotero-API-Version': '3' };
const path = (resource, key) => `/${resource}/${key}`;
const item = key => path('items', key);
const ifVersion = version => ({ 'If-Unmodified-Since-Version': String(version) });

async function request(method, path, body, expected = 200, extra = {}) {
  const response = await fetch(library.href.replace(/\/$/, '') + path, {
    method, headers: { ...headers, ...extra, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.text();
  assert.equal(response.status, expected, `${method} ${path}: ${result.slice(0, 400)}`);
  if (result && response.headers.get('content-type')?.startsWith('application/json')) return JSON.parse(result);
}

async function create(resource, data) {
  const result = await request('POST', '/' + resource, [data]);
  assert.deepEqual(Object.entries(result.failed), [], 'Unexpected batch failure');
  const obj = result.successful[0];
  assert.equal(obj.key, result.success[0]);
  assert.equal(obj.data.key, obj.key);
  assert.ok(obj.version > 0);
  return obj;
}

async function rejectedCreate(data) {
  const result = await request('POST', '/items', [data]);
  assert.equal(result.failed[0].code, 400);
  assert.equal(Object.keys(result.successful).length, 0);
}

const collection = await create('collections', { name: 'Web API conformance' });
const discardedTag = 'conformance-' + collection.key;
const book = await create('items', {
  itemType: 'book', title: 'Field observations', collections: [collection.key],
  creators: [{ creatorType: 'author', firstName: 'Dana', lastName: 'Lee' }],
  tags: [{tag: discardedTag, type: 1}, {tag:'Field notes'}],
});
const deleteTag = '/tags?' + new URLSearchParams({tag: discardedTag});
await request('DELETE', deleteTag, undefined, 428);
await request('DELETE', deleteTag, undefined, 412, ifVersion(book.version - 1));
await request('DELETE', deleteTag, undefined, 204, ifVersion(book.version));
const retagged = await request('GET', item(book.key));
assert.deepEqual(retagged.data.tags, [{tag:'Field notes'}]);
assert(retagged.version > book.version);
assert((await request('GET','/deleted?since='+book.version)).tags.includes(discardedTag));

const note = await create('items', { itemType: 'note', parentItem: book.key, note: '<p>Notebook</p>' });
const pdf = await create('items', {
  itemType: 'attachment', linkMode: 'linked_file', parentItem: book.key,
  title: 'Full text', path: '/fixtures/field.pdf', contentType: 'application/pdf',
});
const link = await create('items', {
  itemType: 'attachment', linkMode: 'linked_url', parentItem: book.key,
  title: 'Link', url: 'https://example.org/field.pdf', contentType: 'application/pdf',
});
const highlight = {
  itemType: 'annotation', annotationType: 'highlight', annotationText: 'Field observation',
  annotationColor: '#ffff00', annotationPageLabel: '1', annotationSortIndex: '00000|000000|00000',
  annotationPosition: '{"pageIndex":0,"rects":[[1,1,2,2]]}',
};
const annotation = await create('items', { ...highlight, parentItem: pdf.key });
await rejectedCreate({ ...highlight, parentItem: link.key });
await rejectedCreate({ ...highlight, parentItem: book.key });
await request('PATCH', item(annotation.key), { parentItem: link.key }, 400, ifVersion(annotation.version));
const children = await request('GET', item(book.key) + '/children');
assert.deepEqual(children.map(child => child.key).sort(), [note.key, pdf.key, link.key].sort());
assert.ok(children.every(child => child.data.parentItem === book.key));
const annotationChildren = await request('GET', item(pdf.key) + '/children');
assert.deepEqual(annotationChildren.map(child => child.key), [annotation.key]);
assert.equal(annotationChildren[0].data.parentItem, pdf.key);
assert.equal(annotationChildren[0].data.annotationText, highlight.annotationText);

const before = await request('GET', item(book.key));
await request('PATCH', item(book.key), { title: 'Revised field observations' }, 204, ifVersion(before.version));
await request('PATCH', item(book.key), { title: 'Stale edit' }, 412, ifVersion(before.version));
const after = await request('GET', item(book.key));
assert.equal(after.data.title, 'Revised field observations');
assert.equal(after.data.creators[0].lastName, 'Lee');
assert.deepEqual(after.data.collections, [collection.key]);
assert.ok(after.version > before.version);
await request('DELETE', item(book.key), undefined, 412, ifVersion(before.version));
await request('DELETE', item(book.key), undefined, 204, ifVersion(after.version));
for (const key of [book.key, note.key, pdf.key, link.key, annotation.key]) {
  await request('GET', item(key), undefined, 404);
}
const currentCollection = await request('GET', path('collections', collection.key));
await request('DELETE', path('collections', collection.key), undefined, 204, ifVersion(currentCollection.version));
const batch = await create('items', { itemType: 'book', title: 'Batch version check' });
const batchPath = '/items?itemKey=' + batch.key + ',0aB1cDeF,tZ37uYyQ,8ECE13BC';
// ZotPub requires a version on nonempty batches. Upstream currently tolerates omission.
if (!process.env.WEB_API_LIBRARY_URL) await request('DELETE', batchPath, undefined, 428);
await request('DELETE', batchPath, undefined, 412, ifVersion(batch.version - 1));
await request('GET', item(batch.key));
await request('DELETE', batchPath, undefined, 204, ifVersion(batch.version));
await request('GET', item(batch.key), undefined, 404);
console.log('Web API create, child parentage, edit versions, and cascading delete passed.');
