import { execFile } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { RequestError } from './library.ts';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/pdf_naming.py', import.meta.url));
type Command = 'drain' | 'on' | 'off';
type Outcome = { renameSourceFiles: boolean; pending: number; errors: { key: string; error: string }[] };

/** The same worker places browser uploads, Connector captures and directory imports. */
export async function createPdfNaming(db: DatabaseSync, dataDir: string) {
  let last = Promise.resolve();
  function run(command: Command) {
    const task = last.then(async () => {
      const { stdout } = await execute('python3', [script, '--data', dataDir, command], {
        maxBuffer: 16 * 1024 * 1024,
        env: { PATH: process.env.PATH, LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1' },
      });
      return JSON.parse(stdout) as Outcome;
    });
    last = task.then(() => {}, () => {});
    return task;
  }
  const initial = await run('drain');
  if (initial.errors.length) console.error('PDF filename recovery has pending files:', initial.errors.length);
  const setting = db.prepare('SELECT enabled FROM pdf_naming_settings WHERE id=1');
  const pending = db.prepare('SELECT 1 FROM pdf_naming_queue LIMIT 1');
  return {
    enabled: () => !!setting.get()?.enabled,
    async set(enabled: boolean) {
      const result = await run(enabled ? 'on' : 'off');
      if (result.errors.length) {
        throw new RequestError(
          409,
          'The setting was saved. Some PDFs could not be placed. Check free space and file permissions on the NAS.',
        );
      }
      return { enabled: result.renameSourceFiles };
    },
    async flush() {
      if (!pending.get()) return;
      // Content and the naming request have already committed. A placement failure
      // must not turn a successful file save into a duplicate upload on retry.
      try {
        const result = await run('drain');
        if (result.errors.length) console.error('PDFs awaiting file placement:', result.errors.length);
      } catch {
        console.error('PDF placement is pending. The next save or service restart will retry.');
      }
    },
  };
}
