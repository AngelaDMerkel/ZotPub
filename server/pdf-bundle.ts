import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { currentStamp, existingManagedFile, fileStamp, queueFileRemoval } from './managed-files.ts';
import { RetryMergeError } from './library.ts';

const run = promisify(execFile);
const worker = fileURLToPath(new URL('../scripts/pdf_bundle.py', import.meta.url));
type Member = { member: string; path: string; sha256: string };
type Working = { kind: 'working'; id: string; primary_path: string; source_sha256: string; source_md5: string; source_tree: string; members: Member[] };
type Legacy = { kind: 'legacy'; id: string; primary_path: string; path: string; sha256: string; primary_md5: string };
export type PdfBundle = Working | Legacy;
export type ExtractedBundle = Omit<Working, 'kind' | 'id'> & { md5: string; sha256: string };
const recent = new Map<string, { stamp: string; sha: string; md5: string }>();

export function pdfBundle(db: DatabaseSync, id: string): PdfBundle | undefined {
  const working = db.prepare('SELECT id,primary_path,source_sha256,source_md5,source_tree FROM zotero_pdf_working WHERE id=?').get(id);
  if (working) {
    const members = db.prepare('SELECT member,path,sha256 FROM zotero_pdf_members WHERE id=? ORDER BY member').all(id) as Member[];
    if (members.some(m => !/^files\/companions\/[a-zA-Z0-9_-]+\/.+/.test(m.path))) {
      throw new Error('Invalid managed PDF companion path.');
    }
    return { ...working, kind: 'working', members } as Working;
  }
  return db.prepare("SELECT 'legacy' AS kind,id,primary_path,path,sha256,primary_md5 FROM zotero_pdf_bundles WHERE id=?")
    .get(id) as Legacy | undefined;
}

export function queueBundleRemoval(db: DatabaseSync, root: string, id: string, expected?: ReadonlyMap<string, string>) {
  const bundle = pdfBundle(db, id);
  const paths = bundle?.kind === 'working' ? bundle.members.map(m => m.path) : bundle ? [bundle.path] : [];
  if (expected && (expected.size !== paths.length || paths.some(path => !expected.has(path)))) {
    throw new RetryMergeError('The PDF companion files changed. Retry the operation.');
  }
  for (const path of paths) queueFileRemoval(db, root, path, expected?.get(path));
}

async function workerJSON<T>(args: string[], signal?: AbortSignal) {
  const { stdout } = await run('python3', [worker, ...args], { signal, maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(stdout) as T;
}

export function extractBundle(archive: string, member: string, dest: string, root: string, id: string, stage: string, signal: AbortSignal) {
  return workerJSON<ExtractedBundle>(['--extract', archive, member, dest, root, id, '--stage-dir', stage], signal);
}

export async function discardBundleStage(root: string, stage: string) {
  try {
    await run('python3', [worker, '--discard-stage', root, stage]);
  } catch (error) {
    const failure = error as { code?: number; stderr?: string };
    // The worker leaves an unverified directory intact for the administrator.
    if (failure.code === 3) return failure.stderr?.trim() || 'Unverified PDF staging directory for ' + stage;
    throw error;
  }
}

export function remoteBundleTree(archive: string, primary: string, logicalPrimary: string, signal: AbortSignal) {
  return workerJSON<{ tree: string }>(['--inspect', archive, primary, '--as-primary', logicalPrimary], signal);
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

/** Stat all working files, including their logical names, for review and retirement receipts. */
export function bundleFiles(root: string, primary: string, bundle: PdfBundle) {
  const primaryInfo = lstatSync(primary, { bigint: true });
  const primaryStamp = fileStamp(primaryInfo);
  const entries = bundle.kind === 'working' ? bundle.members : [{ member: '', path: bundle.path }];
  const members = entries.map(({ member, path }) => {
    const absolute = existingManagedFile(root, path), stat = lstatSync(absolute, { bigint: true });
    return { member, path, absolute, stamp: fileStamp(stat), size: Number(stat.size) };
  });
  const stamp = createHash('sha256').update(JSON.stringify([
    bundle.kind, bundle.primary_path, primaryStamp, members.map(m => [m.member, m.path, m.stamp]),
  ])).digest('hex');
  return { primaryStamp, members, stamp, bytes: Number(primaryInfo.size) + members.reduce((n, m) => n + m.size, 0) };
}

export type BundleDigest = { stamp: string; md5: string; sha: string };

export async function inspectBundle(root: string, primary: string, bundle: PdfBundle, signal?: AbortSignal, cached?: BundleDigest) {
  const files = bundleFiles(root, primary, bundle);
  const verify = () => {
    if (currentStamp(primary) !== files.primaryStamp ||
      files.members.some(m => currentStamp(m.absolute) !== m.stamp || existingManagedFile(root, m.path) !== m.absolute)) {
      throw new RetryMergeError('The PDF or its companion files changed during use.');
    }
  };
  if (bundle.kind === 'working' && cached?.stamp === files.stamp) {
    return { ...files, primaryMd5: cached.md5, tree: cached.sha, archiveMd5: undefined, verify };
  }
  const pdf = await measure(primary, signal);
  const records = [{ name: Buffer.from(bundle.primary_path), sha: pdf.sha }];
  let archiveMd5: string | undefined;
  for (const member of files.members) {
    const info = await measure(member.absolute, signal);
    if (info.stamp !== member.stamp) throw new RetryMergeError('The PDF companion files changed.');
    if (bundle.kind === 'legacy') {
      if (info.sha !== bundle.sha256) throw new Error('The stored PDF companion archive has changed.');
      archiveMd5 = info.md5;
    }
    records.push({ name: Buffer.from(member.member), sha: info.sha });
  }
  const tree = createHash('sha256');
  for (const { name, sha } of records.sort((a,b) => Buffer.compare(a.name,b.name))) {
    tree.update(name).update('\0').update(sha).update('\n');
  }
  verify();
  return { ...files, primaryMd5: pdf.md5, tree: tree.digest('hex'), archiveMd5, verify };
}

/** A transport ZIP exists only while the attachment is being served or uploaded. */
export async function bundlePayload(root: string, primary: string, bundle: PdfBundle, signal?: AbortSignal, filename?: string) {
  const info = await inspectBundle(root, primary, bundle, signal);
  let scratch: string | undefined;
  const close = async () => { if (scratch) await rm(scratch, {recursive:true,force:true}); };
  try {
    let path: string, md5: string, sha256: string;
    if (bundle.kind === 'legacy' && info.primaryMd5 === bundle.primary_md5) {
      path = info.members[0].absolute;
      md5 = info.archiveMd5!;
      sha256 = bundle.sha256;
    } else {
      scratch = await mkdtemp(join(tmpdir(), 'zotpub-bundle-'));
      path = join(scratch, 'current.zip');
      if (bundle.kind === 'working') {
        const args = ['--pack', root, bundle.id, path];
        if (filename && filename !== basename(bundle.primary_path)) args.push('--filename', filename);
        const rendered = await workerJSON<{ tree: string; primaryMd5: string; md5: string; sha256: string }>(args, signal);
        ({ md5, sha256 } = rendered);
        if (rendered.tree !== info.tree || rendered.primaryMd5 !== info.primaryMd5) {
          throw new RetryMergeError('The working files changed while packaging the PDF.');
        }
      } else {
        ({ md5, sha256 } = await workerJSON<{ md5: string; sha256: string }>(
          ['--render', info.members[0].absolute, bundle.primary_path, primary, path], signal));
      }
    }
    info.verify();
    return { path, md5, sha256, primaryMd5: info.primaryMd5, verify: info.verify, close };
  } catch (error) {
    await close();
    throw error;
  }
}
