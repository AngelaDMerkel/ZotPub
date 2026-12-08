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

module.exports = {resolvePublicIdentifier};
