export class NasError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

export function libraryURL(url, libraryKey) {
  const fromPage = /^\/groups\/([1-9]\d*)(?:\/|$)/.exec(globalThis.location?.pathname || '');
  if (!libraryKey && !fromPage && /^\/groups(?:\/|$)/.test(globalThis.location?.pathname || '')) throw new NasError('Invalid group library.');
  const id = libraryKey ? /^g([1-9]\d*)$/.exec(libraryKey)?.[1] : fromPage?.[1];
  if (libraryKey && !id && libraryKey !== 'u1') throw new NasError('Unknown library.');
  if (!id) return url;
  if (/^\/api\/(?:items|collections|duplicates|desktop-exports|settings|zotero-sync|changes)(?:[/?]|$)/.test(url)) return '/groups/' + id + url;
  return url.replace(/^\/zapi\/users\/1(?=\/)/,'/zapi/groups/' + id);
}

export async function request(
  url,
  method,
  signal,
  body,
  fallback = 'The NAS could not complete the request.',
  libraryKey,
) {
  let res;
  try {
    res = await fetch(libraryURL(url, libraryKey), {
      method,
      signal,
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new NasError('Reconnect to the NAS and retry.');
  }
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}));
    throw new NasError(
      typeof payload.error === 'string' && payload.error ? payload.error : fallback,
      res.status,
    );
  }
  return res.status === 204 ? null : res.json();
}
