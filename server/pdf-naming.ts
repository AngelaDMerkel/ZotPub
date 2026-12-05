import { execFile } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { RequestError } from './library.ts';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/pdf_naming.py', import.meta.url));
type Command = 'drain' | 'on' | 'off';
type Outcome = { renameSourceFiles: boolean; pending: number; errors: { key: string; error: string }[] };

/** Persist the merge's rename work in the same transaction as the new parentage. */
export function queueMergedFiles(db: DatabaseSync, owner: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='pdf_naming_settings'").get() ||
      !db.prepare('SELECT enabled FROM pdf_naming_settings WHERE id=1').get()?.enabled) return;
  const active = `FROM attachments a LEFT JOIN items i ON i.id=a.id LEFT JOIN web_file_data f ON f.key=a.id
    WHERE a.item_id=? AND coalesce(json_extract(f.data,'$.deleted'),json_extract(i.data,'$.deleted'),0)=0`;
  db.prepare('INSERT OR IGNORE INTO pdf_naming_originals SELECT a.id,a.name ' + active).run(owner);
  db.prepare('INSERT INTO pdf_naming_queue(id,enabled,existing) SELECT a.id,1,0 ' + active +
    ' ON CONFLICT(id) DO UPDATE SET enabled=1,existing=0').run(owner);
  // Supersede any plan made against the old parent. The worker retires an
  // interrupted plan's hard link before calculating a new destination.
  db.prepare('UPDATE pdf_naming_moves SET enabled=-1 WHERE id IN (SELECT a.id ' + active + ')').run(owner);
}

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
  if (initial.errors.length) console.error('Attachment filename recovery has pending files:', initial.errors.length);
  const setting = db.prepare('SELECT enabled FROM pdf_naming_settings WHERE id=1');
  const pending = db.prepare('SELECT 1 FROM pdf_naming_queue UNION ALL SELECT 1 FROM pdf_naming_moves UNION ALL SELECT 1 FROM pdf_naming_cleanup LIMIT 1');
  return {
    enabled: () => !!setting.get()?.enabled,
    async set(enabled: boolean) {
      const result = await run(enabled ? 'on' : 'off');
      if (result.errors.length) {
        throw new RequestError(
          409,
          'The setting was saved. Some attachment files could not be placed. Check free space and file permissions on the NAS.',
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
        if (result.errors.length) console.error('Attachments awaiting file placement:', result.errors.length);
      } catch {
        console.error('Attachment placement is pending. The next save or service restart will retry.');
      }
    },
  };
}
