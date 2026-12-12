import type { DatabaseSync } from 'node:sqlite';
import { fileRevisions } from './file-revisions.ts';
import { changeFeed } from './changes.ts';
import { retryFileCleanup } from './managed-files.ts';
import { createPdfNaming } from './pdf-naming.ts';
import { migratePdfBundles } from './pdf-bundle.ts';
import { repairParentedWrappers } from './legacy-parent-files.ts';
import { linkedPDFs } from './linked-pdfs.ts';
import { recoverConnectorCaptures } from './connector.ts';
import { automaticMerges } from './automatic-merge.ts';
import { automaticCitations } from './automatic-citations.ts';
import { metadataEvidence } from './metadata-evidence.ts';
import { metadataQueue } from './metadata-queue.ts';
import { createDesktopExports } from './desktop-export.ts';
import { attachmentSync, recoverSyncParts } from './zotero-files.ts';
import { createZoteroSync } from './zotero-sync.ts';
import type { SyncConfig } from './zotero-client.ts';

export async function libraryRuntime(db: DatabaseSync, root: string, config: SyncConfig | undefined,
  options: NonNullable<Parameters<typeof createZoteroSync>[3]> = {}, canMerge = () => true, authorizePDF = async () => true) {
  let stopped = false, timer: NodeJS.Timeout | undefined, recovery: Promise<void> | undefined;
  async function recover() {
    try { if (await recoverSyncParts(db,root)) return; }
    catch (error) { console.warn('Staged transfer recovery pending:', (error as Error).message.slice(0,400)); }
    if (!stopped) {
      timer = setTimeout(() => { recovery = recover(); },60_000);
      timer.unref();
    }
  }
  recoverConnectorCaptures(db,root);
  retryFileCleanup(db,root);
  await recover();
  const naming = await createPdfNaming(db,root);
  try { await migratePdfBundles(root); }
  catch (error) { console.warn('Working file migration pending:',(error as Error).message.slice(0,400)); }
  const flush = async () => {
    if (canMerge()) repairParentedWrappers(db,root);
    retryFileCleanup(db,root);
    await naming.flush();
  };
  await flush();
  const exports = await createDesktopExports(root,config?.groupID ? '/groups/' + config.groupID + '/api/desktop-exports' : undefined);
  const revisions = fileRevisions(db, root);
  const events = changeFeed(db, () => revisions.refresh());
  const pdfLinks = linkedPDFs(db,root,flush,canMerge,authorizePDF);
  const merge = automaticMerges(db,root,flush,3000,canMerge,authorizePDF);
  const evidence = metadataEvidence({db,dataDir:root},{allowed:canMerge});
  const citations = automaticCitations(db,root,flush,canMerge,authorizePDF,{pendingLink:pdfLinks.awaitingPublicAttempt,evidence});
  const metadataReview = metadataQueue(db,root,events.reviewChanged,{canReview:canMerge,authorize:authorizePDF,evidence});
  const sync = createZoteroSync(db,root,config,{...options, files:attachmentSync(db,root),afterWrite:flush});
  return { db,dataDir:root,naming,events,revisions,pdfLinks,citations,metadataReview,desktopExports:exports,zoteroSync:sync,
    async close() {
      stopped = true;
      clearTimeout(timer);
      events.close();
      await Promise.all([revisions.close(), exports.close(), merge.close(), citations.close(), metadataReview.close(), pdfLinks.close(), sync?.close(),recovery]);
    },
  };
}
export type LibraryRuntime = Awaited<ReturnType<typeof libraryRuntime>>;
