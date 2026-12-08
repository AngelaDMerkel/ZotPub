// Read only stable, provider-defined article addresses. Query parameters and
// arbitrary digits in other URLs do not constitute bibliographic identifiers.
export function articleIdentifier(value?: string) {
  if (!value || !URL.canParse(value)) return;
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return;
  const host = url.hostname.toLowerCase(), path = url.pathname;
  let id: string | undefined;
  if (host === 'pubmed.ncbi.nlm.nih.gov' || host === 'www.ncbi.nlm.nih.gov') {
    id = (host === 'pubmed.ncbi.nlm.nih.gov' ? /^\/([1-9]\d{0,8})\/?$/ : /^\/pubmed\/([1-9]\d{0,8})\/?$/).exec(path)?.[1];
    if (id) return 'PMID:' + id;
  }
  if (host === 'pmc.ncbi.nlm.nih.gov' || host === 'www.ncbi.nlm.nih.gov') {
    id = (host === 'pmc.ncbi.nlm.nih.gov' ? /^\/articles\/(PMC[1-9]\d*)\/?$/i : /^\/pmc\/articles\/(PMC[1-9]\d*)\/?$/i).exec(path)?.[1];
    if (id) return 'PMCID:' + id.toUpperCase();
  }
  if (host === 'onlinelibrary.wiley.com' || host.endsWith('.onlinelibrary.wiley.com')) {
    id = /^\/doi\/(?:abs\/|full\/)?(10\.\d{4,9}\/[-\w.();:+]+)\/?$/i.exec(path)?.[1];
    if (id) return id.toLowerCase();
  }
  if (host === 'www.sciencedirect.com' || host === 'sciencedirect.com') {
    id = /^\/science\/article\/(?:abs\/)?pii\/([SB][A-Z0-9]{15,19})\/?$/.exec(path)?.[1];
    if (id) return 'PII:' + id;
  }
  if (host === 'papers.ssrn.com' || host === 'ssrn.com' || host === 'www.ssrn.com') {
    id = /^\/abstract=(\d+)\/?$/.exec(path)?.[1];
    if (!id && path.toLowerCase() === '/sol3/papers.cfm' && url.searchParams.getAll('abstract_id').length === 1)
      id = url.searchParams.get('abstract_id') || undefined;
    if (id && /^[1-9]\d*$/.test(id)) return '10.2139/ssrn.' + id;
  }
  if (host === 'arxiv.org' || host === 'www.arxiv.org') {
    id = /^\/abs\/(\d{4}\.\d{4,5}(?:v\d+)?|[a-z][a-z.-]*\/\d{7}(?:v\d+)?)\/?$/i.exec(path)?.[1];
    if (id) return 'arXiv:' + id;
  }
  if (host === 'doi.org' || host === 'dx.doi.org') {
    try { id = decodeURIComponent(path.slice(1)); } catch { return; }
    if (/^10\.\d{4,9}\/[^\s\x00-\x1f\x7f]+$/u.test(id)) return id.toLowerCase();
  }
}
