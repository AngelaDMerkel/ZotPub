import { setImmediate as yieldToRequests } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { transaction, verifyLibraryMount } from './library.ts';
import { currentStamp, existingManagedFile } from './managed-files.ts';
import { bundleFiles, inspectBundle, measureWorkingFile, MissingCompanionError, pdfBundle } from './pdf-bundle.ts';
import { measureArchivedFile, storedArchive } from './web-upload.ts';
import { ensureWebVersions, objectVersion, setWebFileHash, webVersion } from './web-versions.ts';

/** Observe edits to the working files independently of the last cloud or Desktop agreement. */
export function fileRevisions(db: DatabaseSync, root: string) {
  ensureWebVersions(db);
  const query = `SELECT a.id,a.path,a.mime,h.md5,o.stamp,o.contents,coalesce(v.version,1) AS version,
    coalesce(w.id,b.id) AS bundle FROM attachments a
    LEFT JOIN web_versions v ON v.kind='items' AND v.key=a.id
    LEFT JOIN zotero_pdf_working w ON w.id=a.id LEFT JOIN zotero_pdf_bundles b ON b.id=a.id
    LEFT JOIN web_file_hashes h ON h.item=a.id AND h.path=a.path
    LEFT JOIN web_file_observations o ON o.item=a.id AND o.path=a.path`;
  const all = db.prepare(query), one = db.prepare(query + ' WHERE a.id=?');
  const save = db.prepare(`INSERT INTO web_file_observations VALUES(?,?,?,?)
    ON CONFLICT(item) DO UPDATE SET path=excluded.path,stamp=excluded.stamp,contents=excluded.contents`);
  const registered = db.prepare('SELECT path FROM attachments WHERE id=?');
  const cancel = new AbortController();
  let sweep: Promise<void> | undefined;
  let scannedVersion = -1, validUntil = 0;
  async function scan(key?: string) {
    verifyLibraryMount(db, root);
    const rows = key ? one.all(key) : all.all();
    for (const [index, row] of rows.entries()) {
      if (index && index % 128 === 0) await yieldToRequests();
      cancel.signal.throwIfAborted();
      const id = String(row.id), path = String(row.path);
      try {
        const absolute = existingManagedFile(root, path);
        const bundle = row.bundle ? pdfBundle(db, id, root) : undefined;
        let stamp: string | undefined;
        try {
          stamp = bundle ? bundleFiles(root, absolute, bundle).stamp : currentStamp(absolute);
        } catch (error) {
          if (!(error instanceof MissingCompanionError)) throw error;
          // A lost companion does not retire its receipt or hide edits to the surviving primary.
          const observed = await measureWorkingFile(absolute, cancel.signal);
          verifyLibraryMount(db, root);
          transaction(db, () => {
            if (registered.get(id)?.path === path && objectVersion(db, 'items', id) === row.version
                && currentStamp(absolute) === observed.stamp) setWebFileHash(db, id, path, observed.md5);
          });
          continue;
        }
        if (!stamp || stamp === row.stamp && row.md5) continue;
        let md5: string, contents: string;
        if (bundle) {
          const info = await inspectBundle(root, absolute, bundle, cancel.signal);
          if (info.stamp !== stamp) continue;
          md5 = info.primaryMd5;
          contents = info.tree;
        } else {
          const archived = row.mime === 'application/zip' && storedArchive(db, id);
          if (archived) {
            const info = await measureArchivedFile(root, id, path, archived, cancel.signal);
            md5 = info.md5;
            contents = info.archive_sha256;
          } else {
            const info = await measureWorkingFile(absolute, cancel.signal);
            md5 = info.md5;
            contents = info.sha;
          }
        }
        cancel.signal.throwIfAborted();
        verifyLibraryMount(db, root);
        transaction(db, () => {
          if (objectVersion(db, 'items', id) !== row.version || registered.get(id)?.path !== path) return;
          const active = bundle && pdfBundle(db, id, root);
          const current = active ? bundleFiles(root, absolute, active).stamp : currentStamp(absolute);
          if (current !== stamp) return;
          const priorContents = row.contents ?? (bundle?.kind === 'working' ? bundle.source_tree : null);
          if (row.md5 === md5 && priorContents && priorContents !== contents) {
            // A companion-only edit keeps the primary MD5. The existing hash trigger advances the item version.
            db.prepare('UPDATE web_file_hashes SET md5=md5 WHERE item=?').run(id);
          } else setWebFileHash(db, id, path, md5);
          save.run(id, path, stamp, contents);
        });
      } catch (error) {
        cancel.signal.throwIfAborted();
        verifyLibraryMount(db, root);
        // Missing or inaccessible bytes remain registered for recovery. Other items can still be read.
        if (error instanceof MissingCompanionError || ['ENOENT','EACCES','EPERM'].includes((error as NodeJS.ErrnoException).code || '')) continue;
        if (key) throw error;
        console.warn('Attachment revision check deferred:', id, (error as Error).message);
      }
    }
  }
  return {
    async refresh(key?: string, immediate = false) {
      if (key !== undefined) return scan(key);
      if (sweep) return sweep;
      // A single library view loads several lists in sequence. Reuse only a
      // completed sweep of the same catalog revision, never a failed check.
      const version = webVersion(db);
      if (!immediate && scannedVersion === version && performance.now() < validUntil) {
        verifyLibraryMount(db, root);
        return;
      }
      validUntil = 0;
      sweep = scan().then(() => {
        // A write during the scan may have introduced files outside its snapshot.
        scannedVersion = version;
        validUntil = performance.now() + 1000;
      }).finally(() => { sweep = undefined; });
      return sweep;
    },
    async close() { cancel.abort(); await sweep?.catch(() => {}); },
  };
}
