import type { DatabaseSync } from 'node:sqlite';
import { mergeItems } from './item-merge.ts';
import { RequestError } from './library.ts';
import { strictCandidates, automaticMergeEnabled } from './strict-duplicates.ts';
import { webVersion } from './web-versions.ts';

// Watch the database clock so Connector captures, browser edits and out-of-process imports
// all enter the same workflow. Wait for a quiet interval before starting a pass.
export function automaticMerges(db: DatabaseSync, dir: string, finish: () => Promise<void>, interval = 3000) {
  let observed = -1, scanned = -1, stopped = false, running: Promise<void> | undefined;
  async function scan(revision: number) {
    let retry = false;
    for (const pair of strictCandidates(db).eligible) {
      if (stopped || !automaticMergeEnabled(db)) break;
      try {
        await mergeItems(db, { items: pair.items }, dir, 'automatic');
        await finish();
      } catch (err) {
        if (!(err instanceof RequestError)) {
          retry = true;
          console.error('Automatic duplicate merge deferred:', err instanceof Error ? err.message : 'unknown error');
        }
      }
    }
    if (!retry) scanned = revision;
  }
  function tick() {
    if (stopped || running) return;
    if (!automaticMergeEnabled(db)) { scanned = -1; return; }
    const revision = webVersion(db);
    if (revision !== observed) { observed = revision; return; }
    if (revision === scanned) return;
    running = scan(revision).catch(err => console.error('Automatic duplicate scan deferred:', err.message))
      .finally(() => { running = undefined; });
  }
  const timer = setInterval(tick, interval);
  timer.unref();
  return { async close() { stopped = true; clearInterval(timer); await running; } };
}
