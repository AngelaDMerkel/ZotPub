import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, fstatSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RequestError } from './library.ts';
import { fileStamp } from './managed-files.ts';

const script = fileURLToPath(new URL('../scripts/sync_snapshot.py', import.meta.url));
function stamp(fd: number) {
  return fileStamp(fstatSync(fd, { bigint: true }));
}

// Keep one private, decompressed archive member for range reads. Callers receive independent
// descriptors, so replacing the cache cannot interrupt a response in progress.
export function archivedMemberReader() {
  let cached: { directory: string; path: string; identity: string; member: string } | undefined;
  let queue: Promise<void> = Promise.resolve();
  function clear() {
    if (cached) rmSync(cached.directory, { recursive: true, force: true });
    cached = undefined;
  }
  async function read(fd: number, member: string) {
    const identity = stamp(fd);
    if (cached?.identity === identity && cached.member === member) return openSync(cached.path, 'r');
    clear();
    const directory = mkdtempSync(join(tmpdir(), 'zotpub-member-'));
    const path = join(directory, 'member');
    try {
      const out = openSync(path, 'wx', 0o600);
      try {
        const child = spawn('python3', [script, '--read-member', member], {
          stdio: ['ignore', 'ignore', 'ignore', fd, out],
          env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1' },
        });
        const [code] = await once(child, 'close');
        if (code !== 0) throw new RequestError(422, 'Archive member missing or unreadable.');
      } finally {
        closeSync(out);
      }
      if (identity !== stamp(fd)) throw new RequestError(409, 'The attachment changed. Retry the download.');
      const result = openSync(path, 'r');
      cached = { directory, path, identity, member };
      return result;
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  }
  return {
    open(fd: number, member: string) {
      const request = queue.then(() => read(fd, member));
      queue = request.then(() => {}, () => {});
      return request;
    },
    async close() {
      await queue;
      clear();
    },
  };
}
