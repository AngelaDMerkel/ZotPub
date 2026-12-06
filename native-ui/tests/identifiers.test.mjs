import assert from 'node:assert/strict';
import test from 'node:test';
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
	assert.deepEqual(parsed, [isbn, pmid, doi]);
	assert.deepEqual(read('https://publisher.example/' + pmid), []);
	assert.deepEqual(read('https://doi.org/%'), []);
	assert.deepEqual(read('https://doi.org/' + pmid), []);
	assert.deepEqual(read('   \n'), []);
});
