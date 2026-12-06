import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { lookupIdentifiers } from '../features/identifiers.js';

test('identifier entry preserves spaced ISBNs, decodes DOI links and deduplicates mixed pasted lines', () => {
	const parsed = [];
	const isbn = '9780141439518', doi = '10.2307/4486062', pmid = '31452104';
	const values = new Map([[isbn, {ISBN: isbn}], [doi, {DOI: doi}], [pmid, {PMID: pmid}]]);
	const utilities = {
		cleanISBN: line => line.includes('978') ? isbn : null,
		cleanDOI: value => value === doi ? doi : null,
		extractIdentifiers(value) {
			parsed.push(value);
			return values.has(value) ? [values.get(value)] : [];
		},
	};
	const read = value => lookupIdentifiers(value, utilities, token => /^https?:/.test(token));
	assert.deepEqual(read('https://doi.org/10.2307%2F4486062\n  ISBN: 978 0 14 143951 8\n' + pmid + ' ' + doi),
		[doi, isbn, pmid]);
	assert.deepEqual(parsed, [pmid, doi]);
	assert.deepEqual(read('https://publisher.example/' + pmid), []);
	assert.deepEqual(read('https://doi.org/%'), []);
	assert.deepEqual(read('https://doi.org/' + pmid), []);
	assert.deepEqual(read('   \n'), []);
});

test('recognize complete identifiers with the packaged Zotero utilities', {
	skip: !process.env.ZOTERO_UTILITIES_PATH,
}, () => {
	const utilities = createRequire(import.meta.url)(process.env.ZOTERO_UTILITIES_PATH);
	globalThis.Zotero = { Utilities: utilities, debug() {} };
	try {
		const read = text => lookupIdentifiers(text, utilities, token => /^[\w.-]+\.[a-z]{2,}\b/i.test(token));
		assert.deepEqual(read('2021wfc..rept....8D\nmath.GT/0309136v2\n9780141439518'),
			['2021wfc..rept....8D', 'math.GT/0309136', '9780141439518']);
		assert.deepEqual(read('ISBN: 978 0 14 143951 8,'), ['9780141439518']);
		assert.deepEqual(read('PMID: 31452104 doi:10.2307/4486062'), ['31452104', '10.2307/4486062']);
		assert.deepEqual(read('31452104 10.2307/4486062'), ['31452104', '10.2307/4486062']);
		assert.deepEqual(read('https://doi.org/10.2307%2F4486062'), ['10.2307/4486062']);
		for (const text of ['TY  - BOOK\nPY  - 2024\nER  -', '978 0 14 143951 7',
			'prefix:31452104', 'publisher.example/1234567', 'https://publisher.example/10.2307/4486062',
			'https://doi.org/junk/10.2307/4486062', '31452104\narbitrary text']) {
			assert.deepEqual(read(text), [], text);
		}
	} finally {
		delete globalThis.Zotero;
	}
});
