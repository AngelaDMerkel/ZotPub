// Normalize the Web Library input, then use the pinned Zotero utilities to recognize identifiers.
export function lookupIdentifiers(input, utilities, isLikeURL) {
	const identifiers = new Set();
	for (const rawLine of input.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		// A formatted ISBN may contain spaces. Keep it together before splitting a mixed list.
		const compact = line.replace(/^ISBN(?:-1[03])?:?\s*/i, '').replace(/[\s\u002d\u00ad\u2010-\u2015\u2043\u2212]/g, '').toUpperCase();
		const terms = compact && utilities.cleanISBN(line) === compact ? [compact] : line.split(/\s+/);
		for (const term of terms) {
			const link = /^(?:https?:\/\/)?(?:dx\.)?doi\.org\//i.test(term);
			if (link) {
				try {
					const url = new URL(/^https?:\/\//i.test(term) ? term : 'https://' + term);
					const doi = utilities.cleanDOI(decodeURIComponent(url.pathname.slice(1)));
					if (!doi) return [];
					identifiers.add(doi);
				} catch {
					return [];
				}
			} else {
				if (isLikeURL(term) || /^\w+:\/\//.test(term)) return [];
				for (const match of utilities.extractIdentifiers(term)) {
					identifiers.add(Object.values(match)[0]);
				}
			}
		}
	}
	return [...identifiers];
}
