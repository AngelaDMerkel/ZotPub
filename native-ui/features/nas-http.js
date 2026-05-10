export class NasError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

export async function request(
  url,
  method,
  signal,
  body,
  fallback = 'The NAS could not complete the request.',
) {
  let res;
  try {
    res = await fetch(url, {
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
