import type { ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { webVersion } from './web-versions.ts';

/** Browser invalidations also cover commits made by a separate importer process. */
export function changeFeed(db: DatabaseSync, refresh?: () => Promise<void>) {
  const clients = new Set<ServerResponse>();
  let revision = webVersion(db), ticks = 0;
  const timer = setInterval(() => {
    if (!clients.size) return;
    if (++ticks % 15 === 0) void refresh?.().catch(() => {});
    const next = webVersion(db);
    if (next !== revision) {
      revision = next;
      for (const client of clients) client.write('data: ' + revision + '\n\n');
    } else if (ticks % 15 === 0) {
      for (const client of clients) client.write(': keepalive\n\n');
    }
  }, 1000);
  timer.unref();
  return {
    add(res: ServerResponse) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 1500\ndata: ' + webVersion(db) + '\n\n');
      clients.add(res);
      res.once('close', () => clients.delete(res));
    },
    close() {
      clearInterval(timer);
      for (const client of clients) client.end();
    },
  };
}
