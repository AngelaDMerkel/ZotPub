// Zotero can extract identifiers from prose. Only submit complete identifiers here.
function exactIdentifier(term, utilities, isLikeURL) {
	if (/^(?:https?:\/\/)?(?:dx\.)?doi\.org\//i.test(term)) {
		try {
			const url = new URL(/^https?:\/\//i.test(term) ? term : 'https://' + term);
			const path = decodeURIComponent(url.pathname.slice(1));
			const doi = utilities.cleanDOI(path);
			return doi && doi === path.replace(/[.,]+$/, '') ? doi : null;
		} catch {
			return null;
		}
	}
	const label = /^(doi|pmid|arxiv|ads):/i.exec(term);
	const value = label ? term.slice(label[0].length) : term;
	const [match] = utilities.extractIdentifiers(value);
	if (!match) return null;
	const [kind, id] = Object.entries(match)[0];
	if (label && label[1].toLowerCase() !== (kind === 'adsBibcode' ? 'ads' : kind.toLowerCase())) return null;
	if (kind === 'ISBN' && !label) return compactISBN(value) === id ? id : null;
	if (kind === 'arXiv') {
		// A dotted legacy archive class resembles a domain. Restrict this
		// exception to named arXiv archives so a publisher URL cannot slip in.
		if (isLikeURL(value) && !/^(astro-ph|cond-mat|cs|econ|eess|math|nlin|physics|q-bio|q-fin|stat)\./.test(value)) return null;
		return value.replace(/v\d+$/, '') === id ? id : null;
	}
	return value === id ? id : null;
}

function compactISBN(text) {
	return text.replace(/[\s\u002d\u00ad\u2010-\u2015\u2043\u2212]/g, '').toUpperCase();
}

export function lookupIdentifiers(input, utilities, isLikeURL) {
	const identifiers = new Set();
	for (const rawLine of input.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const isbnText = line.replace(/^ISBN(?:-1[03])?:?\s*/i, '').replace(/[,;.]$/, '');
		const isbn = utilities.cleanISBN(isbnText);
		if (isbn && isbn === compactISBN(isbnText)) {
			identifiers.add(isbn);
			continue;
		}
		// A malformed formatted ISBN must never turn into several PubMed IDs.
		const numericRuns = line.match(/(?:^|\s)\d+(?:\s+[\dX]+)+(?=\s|$)/gi) || [];
		if (/^ISBN\b/i.test(line) || numericRuns.some(run => [10, 13].includes(compactISBN(run).length))) return [];
		const terms = line.replace(/\b(doi|pmid|arxiv|ads):\s+/gi, '$1:').split(/\s+/);
		for (const term of terms) {
			const id = exactIdentifier(term, utilities, isLikeURL);
			if (!id) return [];
			identifiers.add(id);
		}
	}
	return [...identifiers];
}
