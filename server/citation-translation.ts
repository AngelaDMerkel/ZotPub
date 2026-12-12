export const citationFileLimit = 5 * 1024 * 1024;

export class CitationTranslationError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

// The formats exposed by the pinned Web Library's Export menu.
export const citationExportFormats = new Set([
  'biblatex', 'rdf_bibliontology', 'bibtex', 'coins', 'csljson', 'csv', 'endnote_xml', 'mods',
  'bookmarks', 'refer', 'refworks_tagged', 'ris', 'tei', 'rdf_dc', 'wikipedia', 'rdf_zotero',
]);

function translationEndpoint(path: string) {
  return new URL(path, process.env.TRANSLATION_SERVER_URL || 'http://127.0.0.1:1969');
}

type CrossrefCandidate = {
  DOI: string; title: string; date?: string; itemType?: string;
  creators: {creatorType:'author'; firstName:string; lastName:string}[];
};

/** Manual review only. Send the title, then compare the returned authors locally. */
export async function crossrefTitleCandidates(title: string, signal: AbortSignal): Promise<CrossrefCandidate[]> {
  signal.throwIfAborted();
  const body = title.replace(/\s+/g, ' ').trim();
  if (!body || body.length > 512 || /[\x00-\x1f\x7f]|\S+@\S+/.test(body)) return [];
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    const response = await fetch(translationEndpoint('/search?text=0&crossref=title'), {
      method: 'POST', headers: {'Content-Type':'text/plain'}, body, redirect: 'error', signal: deadline,
    });
    if (!response.ok) {
      await response.body?.cancel();
      signal.throwIfAborted();
      return [];
    }
    const rows = await response.json();
    deadline.throwIfAborted();
    if (!Array.isArray(rows) || rows.length > 10 || !rows.every(row =>
      typeof row?.DOI === 'string' && typeof row.title === 'string' &&
      Array.isArray(row.creators) && row.creators.every((c: CrossrefCandidate['creators'][number]) =>
        c?.creatorType === 'author' && typeof c.firstName === 'string' && typeof c.lastName === 'string') &&
      (row.itemType === undefined || typeof row.itemType === 'string') &&
      (row.date === undefined || typeof row.date === 'string'))) return [];
    return rows;
  } catch {
    signal.throwIfAborted();
    return [];
  }
}

export async function exportCitationItems(format: string, items: Record<string, unknown>[], clientSignal: AbortSignal) {
  // Zotero Data Server returns an empty text page without invoking the translator.
  if (!items.length) return {bytes: new ArrayBuffer(0), contentType: 'text/plain'};
  const endpoint = translationEndpoint('/export');
  endpoint.searchParams.set('format', format);
  const signal = AbortSignal.any([clientSignal, AbortSignal.timeout(30000)]);
  try {
    const result = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(items), redirect: 'error', signal,
    });
    if (!result.ok) {
      await result.body?.cancel();
      if (result.status === 413) throw new CitationTranslationError('The selected records exceed the translator’s size limit.', 413);
      throw new CitationTranslationError('The citation translator could not export this selection.', 502);
    }
    return { bytes: await result.arrayBuffer(), contentType: result.headers.get('Content-Type') || 'application/octet-stream' };
  } catch (error) {
    if (error instanceof CitationTranslationError) throw error;
    throw new CitationTranslationError('The citation translator is unavailable. Retry the export.', 503);
  }
}

export async function translateCitationText(
  text: string, clientSignal: AbortSignal, operation: 'import' | 'search' | 'web' = 'import',
): Promise<Record<string, unknown>[]> {
  if (!text.trim()) throw new CitationTranslationError(operation === 'search' ? 'EMPTY_IDENTIFIER' : 'EMPTY_CITATION_FILE', 400);

  const signal = AbortSignal.any([clientSignal, AbortSignal.timeout(30000)]);
  let records: unknown;
  try {
    const endpoint = translationEndpoint('/' + operation);
    // Let Zotero parse identifiers. Disable its optional general-purpose text search.
    if (operation === 'search') endpoint.searchParams.set('text', '0');
    // The legacy arXiv subject class is optional. The OAI lookup used by
    // Zotero expects the archive/number form, including for parent lookups.
    const body = operation === 'search'
      ? text.trim().replace(/^pmid:\s*([1-9]\d{0,8})$/i, '$1')
        .replace(/^(?:arxiv:\s*)?(math|cs|nlin|q-bio)\.[a-z]{2}\/(\d{7})(?:v\d+)?$/i, '$1/$2')
      : text;
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body,
      redirect: 'error', signal,
    });
    if (!response.ok) {
      if (operation === 'web' && response.status === 300) {
        await response.body?.cancel();
        throw new CitationTranslationError('MULTIPLE_PAGE_ITEMS', 422);
      }
      if (response.status === 413) {
        await response.body?.cancel();
        throw new CitationTranslationError('CITATION_FILE_TOO_LARGE', 413);
      }
      const reason = (await response.text()).trim();
      if (operation === 'search' && response.status === 501) {
        // With text=0 only this reply means the input contained no identifier.
        // Zotero also reports 501 when every provider fails for a valid ID.
        if (reason === 'No identifiers found') throw new CitationTranslationError('NO_CITATIONS_FOUND', 422);
        throw new CitationTranslationError('IDENTIFIER_LOOKUP_INCONCLUSIVE', 503);
      }
      if (operation === 'import' && reason.includes('No suitable translators found')) {
        throw new CitationTranslationError('UNRECOGNIZED_CITATION_FILE', 422);
      }
      throw new CitationTranslationError('CITATION_TRANSLATION_FAILED', 502);
    }
    records = await response.json();
    signal.throwIfAborted();
  } catch (error) {
    if (error instanceof CitationTranslationError) throw error;
    throw new CitationTranslationError('CITATION_TRANSLATOR_UNAVAILABLE', 503);
  }

  if (!Array.isArray(records)) throw new CitationTranslationError('INVALID_TRANSLATOR_RESPONSE', 502);
  if (!records.length) throw new CitationTranslationError('NO_CITATIONS_FOUND', 422);
  if (records.some(record => !record || typeof record !== 'object' || Array.isArray(record))) {
    throw new CitationTranslationError('OBJECT_REQUIRED', 400);
  }
  if (operation !== 'import' && records.some(record => typeof record.itemType !== 'string')) {
    throw new CitationTranslationError('INVALID_TRANSLATOR_RESPONSE', 502);
  }
  return records;
}
