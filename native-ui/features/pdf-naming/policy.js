const endpoint = '/api/settings/rename-source-files';
const batchKey = 'nas-pdf-naming-batch';
let pendingWrite = Promise.resolve();

async function policyRequest(method, enabled, signal) {
  const options = { method, signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error' };
  if (method === 'PUT') {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify({ enabled });
  }
  const response = await fetch(endpoint, options);
  if (!response.ok) {
    const details = await response.json().catch(() => ({}));
    throw new Error(
      typeof details.error === 'string' && details.error
        ? details.error
        : 'The NAS could not ' + (method === 'PUT' ? 'save' : 'read') + ' the filename setting.',
    );
  }
  const data = await response.json();
  if (typeof data.enabled !== 'boolean') throw new Error('Invalid filename setting from the NAS.');
  return data.enabled;
}

export async function readRenameSetting(signal) {
  // Reopening Settings or starting an import must see writes just sent by this tab.
  await pendingWrite;
  signal?.throwIfAborted();
  return policyRequest('GET', undefined, signal);
}

export function writeRenameSetting(enabled) {
  const save = pendingWrite.then(() => policyRequest('PUT', enabled));
  pendingWrite = save.catch(() => {});
  return save;
}

export function rememberedBatchSetting(jobId) {
  try {
    const choice = JSON.parse(sessionStorage.getItem(batchKey));
    return choice?.id === jobId && typeof choice.enabled === 'boolean' ? choice.enabled : null;
  } catch {
    return null;
  }
}

export function rememberBatchSetting(id, enabled) {
  try {
    sessionStorage.setItem(batchKey, JSON.stringify({ id, enabled }));
  } catch { /* The in-memory choice still covers this import. */ }
}
