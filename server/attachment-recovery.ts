import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { libraryMount, RetryMergeError } from './library.ts';

const worker = fileURLToPath(new URL('../scripts/attachment_recovery.py', import.meta.url));
export type MissingFiles = {
  key: string; kind: 'plain' | 'working' | 'legacy'; primaryMember: string | null;
  missing: { member: string | null; path: string }[];
  revision: string; directories: Record<string, string | null>; archiveSHA: string | null;
};
type Source = { path: string; md5: string; sha256?: string; archivePrimary?: string; paths?: string[] };

async function recovery<T>(db: DatabaseSync, root: string, request: object, signal?: AbortSignal, verify?: () => void, recheck?: () => Promise<void>) {
  signal?.throwIfAborted();
  const input = JSON.stringify({ ...request, root, mount: libraryMount(db) });
  const child = spawn('python3', [worker], { signal, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  let errorText = '', failure: unknown, result: T | undefined;
  const finished = new Promise<T>((resolve, reject) => {
    child.on('error', reject);
    child.stdin.on('error', err => { failure ??= err; });
    child.stderr.setEncoding('utf8').on('data', chunk => { errorText = (errorText + chunk).slice(-4096); });
    const lines = createInterface({input: child.stdout});
    lines.on('line', async line => {
      try {
        const message = JSON.parse(line);
        if (message.guard) {
          signal?.throwIfAborted();
          if (message.guard === 'recheck') await recheck?.();
          else verify?.();
          signal?.throwIfAborted();
          child.stdin.write('publish\n');
        } else result = message.result;
      } catch (error) { failure = error; child.stdin.end(); }
    });
    child.on('close', code => {
      if (failure) reject(failure);
      else if (code !== 0 || result === undefined) reject(new RetryMergeError(errorText.trim() || 'Attachment recovery was interrupted.'));
      else resolve(result);
    });
  });
  child.stdin.write(input + '\n');
  return finished;
}

export function inspectMissingFiles(db: DatabaseSync, root: string, key: string, signal?: AbortSignal) {
  return recovery<MissingFiles | null>(db, root, { key }, signal);
}

export async function restoreMissingFiles(db: DatabaseSync, root: string, plan: MissingFiles, source: Source,
  signal?: AbortSignal, verify?: () => void, recheck?: () => Promise<void>) {
  await recovery<null>(db, root, { plan, source }, signal, verify, recheck);
}
