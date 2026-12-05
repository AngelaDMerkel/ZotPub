import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { currentStamp, existingManagedFile, fileStamp, queueFileRemoval } from './managed-files.ts';
import { RetryMergeError } from './library.ts';

const run = promisify(execFile);
const worker = fileURLToPath(new URL('../scripts/pdf_bundle.py', import.meta.url));
export type PdfBundle = { primary_path: string; path: string; sha256: string; primary_md5: string };
const recent = new Map<string, { stamp: string; sha: string; md5: string }>();

export function pdfBundle(db: DatabaseSync, id: string) {
  return db.prepare('SELECT primary_path,path,sha256,primary_md5 FROM zotero_pdf_bundles WHERE id=?')
    .get(id) as PdfBundle | undefined;
}

export function queueBundleRemoval(db: DatabaseSync, root: string, id: string, expected?: string) {
  const bundle = pdfBundle(db, id);
  if (bundle) queueFileRemoval(db, root, bundle.path, expected);
  else if (expected) throw new RetryMergeError('The PDF companion archive changed. Retry the operation.');
}

export function splitBundle(archive: string, member: string, dest: string, signal: AbortSignal) {
  return run('python3', [worker, '--split', archive, member, dest], {signal})
    .then(({stdout}) => JSON.parse(stdout) as {md5: string; sha256: string});
}

export async function migratePdfBundles(root: string) {
  await run('python3', [worker, '--migrate', '--data', root]);
}

async function measure(path: string, signal?: AbortSignal) {
  const before = currentStamp(path), saved = recent.get(path);
  if (!before) throw new RetryMergeError('A managed PDF bundle file is missing.');
  if (saved?.stamp === before) return saved;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (fileStamp(await handle.stat({ bigint: true })) !== before) throw new RetryMergeError('The PDF bundle moved.');
    const md5 = createHash('md5'), sha = createHash('sha256');
    for await (const chunk of handle.createReadStream({autoClose:false,signal})) {
      md5.update(chunk);
      sha.update(chunk);
    }
    if (currentStamp(path) !== before || fileStamp(await handle.stat({ bigint: true })) !== before) {
      throw new RetryMergeError('The PDF bundle changed during verification.');
    }
    const result = {stamp:before, md5:md5.digest('hex'), sha:sha.digest('hex')};
    recent.delete(path);
    if (recent.size >= 256) recent.delete(recent.keys().next().value!);
    recent.set(path,result);
    return result;
  } finally {
    await handle.close();
  }
}

/** Pin a transport representation for one request/pass. The ordinary PDF owns
 * primary bytes; the registered archive owns the original companion members. */
export async function bundlePayload(root: string, primary: string, bundle: PdfBundle, signal?: AbortSignal) {
  const archive = existingManagedFile(root, bundle.path);
  const primaryInfo = await measure(primary, signal);
  const archiveInfo = await measure(archive, signal);
  if (archiveInfo.sha !== bundle.sha256) throw new Error('The stored PDF companion archive has changed.');
  const verify = () => {
    if (currentStamp(primary) !== primaryInfo.stamp || currentStamp(archive) !== archiveInfo.stamp) {
      throw new RetryMergeError('The PDF or its companion archive changed during use.');
    }
  };
  let path = archive, scratch: string | undefined;
  const close = async () => { if (scratch) await rm(scratch, {recursive:true,force:true}); };
  try {
    if (primaryInfo.md5 !== bundle.primary_md5) {
      scratch = await mkdtemp(join(tmpdir(), 'zotpub-bundle-'));
      path = join(scratch, 'current.zip');
      await run('python3', [worker,'--render',archive,bundle.primary_path,primary,path], {signal});
    }
    verify();
    return { path, primaryMd5: primaryInfo.md5, primaryStamp: primaryInfo.stamp, archiveStamp: archiveInfo.stamp, verify, close };
  } catch (error) {
    await close();
    throw error;
  }
}
