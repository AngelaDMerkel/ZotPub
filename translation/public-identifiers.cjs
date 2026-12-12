// Resolve an exact publisher or repository identifier before running Zotero's
// normal search translators. Both registries return the identifier they matched.
async function resolvePublicIdentifier(text, getJSON) {
	const pmc = /^PMCID:(PMC[1-9]\d*)$/i.exec(text);
	if (pmc) {
		const id = pmc[1].toUpperCase();
		const numeric = id.slice(3);
		const url = new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/elink.fcgi');
		url.search = new URLSearchParams({dbfrom:'pmc',db:'pubmed',id:numeric,retmode:'json'}).toString();
		const data = await getJSON(url.href);
		if (!Array.isArray(data?.linksets) || data.linksets.length !== 1) return null;
		const [set] = data.linksets;
		if (set.dbfrom !== 'pmc' || !Array.isArray(set.ids) || set.ids.length !== 1 || String(set.ids[0]) !== numeric) return null;
		// pmc_refs_pubmed points to the article's bibliography, not to the article itself.
		if (!Array.isArray(set.linksetdbs)) return null;
		const own = set.linksetdbs.filter(link => link.dbto === 'pubmed' && link.linkname === 'pmc_pubmed');
		if (own.length !== 1 || !Array.isArray(own[0].links) || own[0].links.length !== 1 || !/^[1-9]\d{0,8}$/.test(String(own[0].links[0]))) return null;
		return {identifier:{PMID:String(own[0].links[0])}, pmcid:id};
	}
	const pii = /^PII:([SB][A-Z0-9]{15,19})$/.exec(text);
	if (pii) {
		const url = new URL('https://api.crossref.org/works');
		url.search = new URLSearchParams({filter:'alternative-id:' + pii[1],rows:'2',select:'DOI,alternative-id'}).toString();
		const message = (await getJSON(url.href))?.message;
		const [row] = message?.items || [];
		if (message?.['total-results'] !== 1 || message.items?.length !== 1 ||
		    !Array.isArray(row?.['alternative-id']) || !row['alternative-id'].includes(pii[1]) || typeof row.DOI !== 'string' || !/^10\.\d{4,9}\/\S+$/i.test(row.DOI || '')) return null;
		return {identifier:{DOI:row.DOI}};
	}
	return undefined;
}

const workTypes = new Map([
	['journal-article', 'journalArticle'], ['proceedings-article', 'conferencePaper'],
	['posted-content', 'preprint'], ['report', 'report'], ['dissertation', 'thesis'],
	['book', 'book'], ['monograph', 'book'], ['book-chapter', 'bookSection'], ['dataset', 'dataset'],
]);
const clean = text => typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';

// These are candidates for local comparison, never records to save. Keep the
// ordered author list intact and leave the final lookup to Zotero's DOI translator.
async function crossrefTitleCandidates(text, getJSON) {
	const title = clean(text);
	if (!title || title.length > 512 || /[\x00-\x1f\x7f]|\S+@\S+/.test(title)) return [];
	const url = new URL('https://api.crossref.org/works');
	url.search = new URLSearchParams({
		'query.title': title, rows: '10', select: 'DOI,title,subtitle,author,type,issued',
	}).toString();
	const items = (await getJSON(url.href))?.message?.items;
	if (!Array.isArray(items)) return [];
	return items.slice(0, 10).flatMap(row => {
		const DOI = clean(row?.DOI).toLowerCase();
		let title = Array.isArray(row?.title) && clean(row.title[0]);
		if (!title || !/^10\.\d{4,9}\/[^\s\x00-\x1f\x7f]+$/.test(DOI)) return [];
		const subtitle = Array.isArray(row.subtitle) && clean(row.subtitle[0]);
		if (subtitle && !title.toLowerCase().endsWith(subtitle.toLowerCase())) title += ': ' + subtitle;
		const creators = Array.isArray(row.author) ? row.author.map(author => ({
			creatorType: 'author', firstName: clean(author?.given), lastName: clean(author?.family) || clean(author?.name),
		})) : [];
		const year = row.issued?.['date-parts']?.[0]?.[0];
		const itemType = workTypes.get(row.type);
		return [{DOI, title, creators, ...(itemType && {itemType}), ...(/^\d{4}$/.test(year) && {date: String(year)})}];
	});
}

module.exports = {resolvePublicIdentifier, crossrefTitleCandidates};
