import type { ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { webVersion } from './web-versions.ts';

/** Browser invalidations also cover commits made by a separate importer process. */
export function changeFeed(db: DatabaseSync, refresh?: () => Promise<void>) {
  const clients = new Set<ServerResponse>();
  const pendingReviews = new Set<ServerResponse>();
  const reviewEvent = 'event: metadata-review\ndata: changed\n\n';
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
    for (const client of pendingReviews) client.write(reviewEvent);
    pendingReviews.clear();
  }, 1000);
  timer.unref();
  return {
    add(res: ServerResponse) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
      // Results may have changed while the stream was disconnected, even
      // when no local item changed and the Zotero version stayed the same.
      res.write('retry: 1500\ndata: ' + webVersion(db) + '\n\n' + reviewEvent);
      clients.add(res);
      res.once('close', () => {
        clients.delete(res);
        pendingReviews.delete(res);
      });
    },
    reviewChanged() {
      for (const client of clients) pendingReviews.add(client);
    },
    close() {
      clearInterval(timer);
      pendingReviews.clear();
      for (const client of clients) client.end();
    },
  };
}
