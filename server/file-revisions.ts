import type { DatabaseSync } from 'node:sqlite';
import { transaction, verifyLibraryMount } from './library.ts';
import { currentStamp, existingManagedFile } from './managed-files.ts';
import { bundleFiles, inspectBundle, measureWorkingFile, MissingCompanionError, pdfBundle } from './pdf-bundle.ts';
import { measureArchivedFile, storedArchive } from './web-upload.ts';
import { objectVersion, setWebFileHash } from './web-versions.ts';

/** Observe edits to the working files independently of the last cloud or Desktop agreement. */
export function fileRevisions(db: DatabaseSync, root: string) {
  const query = `SELECT a.id,a.path,h.md5,o.stamp,o.contents FROM attachments a
    LEFT JOIN web_file_hashes h ON h.item=a.id AND h.path=a.path
    LEFT JOIN web_file_observations o ON o.item=a.id AND o.path=a.path`;
  const all = db.prepare(query), one = db.prepare(query + ' WHERE a.id=?');
  const save = db.prepare(`INSERT INTO web_file_observations VALUES(?,?,?,?)
    ON CONFLICT(item) DO UPDATE SET path=excluded.path,stamp=excluded.stamp,contents=excluded.contents`);
  const cancel = new AbortController();
  let sweep: Promise<void> | undefined;
  async function scan(key?: string) {
    verifyLibraryMount(db, root);
    for (const row of key ? one.all(key) : all.all()) {
      cancel.signal.throwIfAborted();
      const id = String(row.id), path = String(row.path), version = objectVersion(db, 'items', id);
      try {
        const absolute = existingManagedFile(root, path);
        const bundle = pdfBundle(db, id, root);
        const stamp = bundle ? bundleFiles(root, absolute, bundle).stamp : currentStamp(absolute);
        if (!stamp || stamp === row.stamp && row.md5) continue;
        let md5: string, contents: string;
        if (bundle) {
          const info = await inspectBundle(root, absolute, bundle, cancel.signal);
          if (info.stamp !== stamp) continue;
          md5 = info.primaryMd5;
          contents = info.tree;
        } else {
          const archived = storedArchive(db, id);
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
        verifyLibraryMount(db, root);
        transaction(db, () => {
          if (objectVersion(db, 'items', id) !== version || existingManagedFile(root, path) !== absolute) return;
          const current = bundle ? bundleFiles(root, absolute, pdfBundle(db,id,root)!).stamp : currentStamp(absolute);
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
    refresh(key?: string) {
      if (sweep || key === undefined) {
        sweep ??= scan().finally(() => { sweep = undefined; });
        return sweep;
      }
      return scan(key);
    },
    async close() { cancel.abort(); await sweep?.catch(() => {}); },
  };
}
