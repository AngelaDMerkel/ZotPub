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

export async function translateCitationText(text: string, clientSignal: AbortSignal): Promise<Record<string, unknown>[]> {
  if (!text.trim()) throw new CitationTranslationError('EMPTY_CITATION_FILE', 400);

  const signal = AbortSignal.any([clientSignal, AbortSignal.timeout(30000)]);
  let records: unknown;
  try {
    const endpoint = new URL('/import', process.env.TRANSLATION_SERVER_URL || 'http://127.0.0.1:1969');
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: text,
      redirect: 'error', signal,
    });
    if (!response.ok) {
      if (response.status === 413) throw new CitationTranslationError('CITATION_FILE_TOO_LARGE', 413);
      if ((await response.text()).includes('No suitable translators found')) {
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
  return records;
}
