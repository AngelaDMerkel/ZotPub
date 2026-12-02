import { request } from '../nas-http.js';

const endpoint = '/api/settings/rename-source-files';
let pendingWrite = Promise.resolve();

async function policyRequest(method, enabled, signal) {
  const fallback = 'The NAS could not ' + (method === 'PUT' ? 'save' : 'read') + ' the filename setting.';
  const data = await request(endpoint, method, signal, method === 'PUT' ? { enabled } : undefined, fallback);
  if (typeof data?.enabled !== 'boolean') throw new Error('Invalid filename setting from the NAS.');
  return data.enabled;
}

// A reopened Settings dialog and an import started in this tab both wait for any save already sent.
export function waitForRenameSettingSave() {
  return pendingWrite;
}

export async function readRenameSetting(signal) {
  await waitForRenameSettingSave();
  signal?.throwIfAborted();
  return policyRequest('GET', undefined, signal);
}

export function writeRenameSetting(enabled) {
  const save = pendingWrite.then(() => policyRequest('PUT', enabled));
  pendingWrite = save.catch(() => {});
  return save;
}
