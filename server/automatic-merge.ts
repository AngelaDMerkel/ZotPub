import type { DatabaseSync } from 'node:sqlite';
import { consolidateAttachments, mergeItems, trashDuplicateFilesEnabled } from './item-merge.ts';
import { RequestError, RetryMergeError } from './library.ts';
import type { FileDigests } from './merge-files.ts';
import { strictCandidates, automaticMergeEnabled, checkMountedImport } from './strict-duplicates.ts';
import { webVersion } from './web-versions.ts';

// Watch the database clock so Connector captures, browser edits and external imports share
// a workflow. Filesystem failures and upload expiry can also clear without a library write.
export function automaticMerges(db: DatabaseSync, dir: string, finish: () => Promise<void>, interval = 3000,
  canWrite = () => true, authorize = async () => true) {
  const controller = new AbortController();
  async function permitted() {
    if (stopped || !await authorize() || stopped || !canWrite())
      throw new RetryMergeError('Waiting for library write permission.');
    return true;
  }
  let observed = -1, scanned = -1, stopped = false, running: Promise<void> | undefined;
  let retryAt = 0, backoff = interval;
  let previous: FileDigests['previous'] = new Map();

  async function scan() {
    checkMountedImport(dir);
    const digests: FileDigests = { previous, current: new Map() };
    let retry = false;
    if (!canWrite()) await permitted();
    for (const pair of automaticMergeEnabled(db) ? strictCandidates(db).eligible : []) {
      if (stopped || !automaticMergeEnabled(db)) break;
      if (!canWrite()) { retry = true; break; }
      try {
        await mergeItems(db, { items: pair.items }, dir, 'automatic', digests, permitted);
        await finish();
      } catch (err) {
        if (err instanceof RetryMergeError) retry = true;
        else if (!(err instanceof RequestError)) {
          retry = true;
          console.error('Automatic duplicate merge deferred:', err instanceof Error ? err.message : 'unknown error');
        }
      }
    }
    if (!stopped && trashDuplicateFilesEnabled(db)) {
      const owners = db.prepare(`SELECT owner FROM web_attachment_owners a JOIN items i ON i.id=a.owner
        WHERE a.deleted=0 AND a.id!=a.owner AND NOT coalesce(i.data->>'$.deleted',0)
        AND i.data->>'$.itemType' NOT IN ('note','attachment','annotation')
        GROUP BY owner HAVING count(*)>1`).all();
      for (const {owner} of owners) {
        if (stopped || !trashDuplicateFilesEnabled(db)) break;
        if (!canWrite()) { retry = true; break; }
        try {
          if (await consolidateAttachments(db,dir,String(owner),permitted,digests,controller.signal)) await finish();
        } catch (err) {
          if (err instanceof RetryMergeError) retry = true;
          else if (!(err instanceof RequestError)) throw err;
        }
      }
    }
    previous = digests.current;
    return retry;
  }

  function defer() {
    retryAt = Date.now() + backoff;
    backoff = Math.min(300_000, backoff * 2);
  }

  function tick() {
    if (stopped || running) return;
    try {
      if (!automaticMergeEnabled(db) && !trashDuplicateFilesEnabled(db)) { scanned = -1; retryAt = 0; backoff = interval; return; }
      const revision = webVersion(db);
      if (revision !== observed) { observed = revision; return; }
      if (revision === scanned && (!retryAt || Date.now() < retryAt)) return;
      scanned = revision;
      running = scan().then(retry => {
        if (retry) defer();
        else { retryAt = 0; backoff = interval; }
      }).catch(err => {
        if (!(err instanceof RetryMergeError)) console.error('Automatic duplicate scan deferred:', err.message);
        defer();
      }).finally(() => { running = undefined; });
    } catch (err) {
      console.error('Could not read automatic merge settings:', err);
    }
  }
  const timer = setInterval(tick, interval);
  timer.unref();
  return { async close() { stopped = true; controller.abort(); clearInterval(timer); await running; } };
}
