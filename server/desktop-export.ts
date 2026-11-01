import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, open, readdir, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { RequestError } from './library.ts';

const run = promisify(execFile);
const worker = fileURLToPath(new URL('../scripts/export_zotero.py', import.meta.url));
const endpoint = '/api/desktop-exports';
const prefix = '.zotpub-desktop-export-';
const lifetime = 15 * 60_000;

export async function createDesktopExports(root: string) {
  const ready = new Map<string, { directory: string; timer: NodeJS.Timeout; readers: number; retired: boolean }>();
  let closing = false;
  let preparing: AbortController | undefined;
  // The single library service owns these private job directories. A restart invalidates its download URLs.
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && /^\.zotpub-desktop-export-[a-zA-Z0-9]{6}$/.test(entry.name)) {
      await rm(join(root, entry.name), { recursive: true, force: true });
    }
  }
  async function discard(id: string) {
    const job = ready.get(id);
    if (!job) return;
    job.retired = true;
    clearTimeout(job.timer);
    if (job.readers) return;
    ready.delete(id);
    await rm(job.directory, { recursive: true, force: true });
  }
  return {
    async handle(req: IncomingMessage, res: ServerResponse, path: string) {
      res.setHeader('Cache-Control', 'no-store');
      if (closing) throw new RequestError(503, 'The library service is shutting down.');
      if (path === endpoint && req.method === 'POST') {
        if (preparing) throw new RequestError(409, 'Another export is being prepared. Try again when it finishes.');
        if (ready.size >= 2) throw new RequestError(429, 'Download an existing export or wait for it to expire.');
        const controller = new AbortController();
        preparing = controller;
        const cancel = () => controller.abort();
        res.once('close', cancel);
        res.setTimeout(0);
        let directory;
        try {
          directory = await mkdtemp(join(root, prefix));
          const { stdout } = await run('python3', [worker, '--data', root, '--output', join(directory, 'archive.zip'),
            '--zip', '--json', '--work-dir', directory], { signal: controller.signal, maxBuffer: 16384 });
          controller.signal.throwIfAborted();
          const { missing } = JSON.parse(stdout);
          const id = randomUUID();
          const timer = setTimeout(() => { discard(id).catch(console.error); }, lifetime);
          timer.unref();
          ready.set(id, { directory, timer, readers: 0, retired: false });
          directory = undefined;
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ url: endpoint + '/' + id, missing }));
        } catch (err) {
          if (controller.signal.aborted) {
            if (res.destroyed) return;
            throw new RequestError(503, 'Export cancelled while the library service was shutting down.');
          }
          const detail = String((err as { stderr?: string }).stderr || '').trim();
          throw new RequestError(500, detail.startsWith('Export failed:') ? detail.slice(0, 600) : 'Could not prepare the Desktop export.');
        } finally {
          res.off('close', cancel);
          preparing = undefined;
          if (directory) await rm(directory, { recursive: true, force: true });
        }
        return;
      }
      if (!path.startsWith(endpoint + '/') || !['HEAD', 'GET'].includes(req.method || '')) {
        throw new RequestError(405, 'Use POST to prepare an export and GET to download it.');
      }
      const id = path.slice(endpoint.length + 1), job = ready.get(id);
      if (!job || job.retired) throw new RequestError(404, 'Export expired. Prepare a new download.');
      ++job.readers;
      try {
        const file = await open(join(job.directory, 'archive.zip'), 'r');
        try {
          res.setHeader('Content-Type', 'application/zip');
          res.setHeader('Content-Disposition', 'attachment; filename="Zotero Desktop.zip"');
          res.setHeader('Content-Length', (await file.stat()).size);
          if (req.method === 'HEAD') return res.end();
          await pipeline(file.createReadStream(), res);
          job.retired = true;
        } finally {
          await file.close();
        }
      } finally {
        --job.readers;
        if (job.retired) await discard(id);
      }
    },
    close() {
      closing = true;
      preparing?.abort();
      for (const job of ready.values()) clearTimeout(job.timer);
    },
  };
}
