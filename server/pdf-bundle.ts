import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { currentStamp, existingManagedFile, fileStamp, queueFileRemoval } from './managed-files.ts';
import { RequestError, RetryMergeError } from './catalog-storage.ts';

const run = promisify(execFile);
const worker = fileURLToPath(new URL('../scripts/pdf_bundle.py', import.meta.url));
type Member = { member: string; path: string; sha256: string };
type Working = { kind: 'working'; id: string; primary_path: string; source_sha256: string; source_md5: string; source_tree: string; members: Member[]; directory?: string; reserved?: string[] };
type Legacy = { kind: 'legacy'; id: string; primary_path: string; path: string; sha256: string; primary_md5: string };
export { inspectMissingFiles, restoreMissingFiles, type MissingFiles } from './attachment-recovery.ts';
export type PdfBundle = Working | Legacy;
export type ExtractedBundle = Omit<Working, 'kind' | 'id'> & { md5: string; sha256: string; pendingPlacement: boolean };
const recent = new Map<string, { stamp: string; sha: string; md5: string }>();

export function pdfBundle(db: DatabaseSync, id: string, root?: string): PdfBundle | undefined {
  const working = db.prepare('SELECT id,primary_path,source_sha256,source_md5,source_tree FROM zotero_pdf_working WHERE id=?').get(id);
  if (working) {
    const members = db.prepare('SELECT member,path,sha256 FROM zotero_pdf_members WHERE id=? ORDER BY member').all(id) as Member[];
    if (members.some(m => !/^files\/companions\/(?:\.incoming-)?[a-zA-Z0-9_-]+\/.+/.test(m.path))) {
      throw new Error('Invalid managed PDF companion path.');
    }
    let directory = db.prepare('SELECT path FROM zotero_pdf_directories WHERE id=?').get(id)?.path as string | undefined;
    if (root && !directory && members.length) {
      const candidate = members[0].path.split('/').slice(0, 3).join('/');
      if (members.every(m => m.path.startsWith(candidate + '/')) &&
          !db.prepare('SELECT 1 FROM zotero_pdf_members WHERE id<>? AND path GLOB ? LIMIT 1').get(id, candidate + '/*')) {
        db.prepare('INSERT INTO zotero_pdf_directories VALUES(?,?) ON CONFLICT(id) DO NOTHING').run(id, candidate);
        directory = String(db.prepare('SELECT path FROM zotero_pdf_directories WHERE id=?').get(id)!.path);
      }
    }
    if (directory && !/^files\/companions\/[a-zA-Z0-9_-]{1,128}$/.test(directory)) throw new Error('Invalid companion directory.');
    const pattern = directory + '/*';
    const reserved = directory && db.prepare(`SELECT path FROM attachments WHERE path GLOB ?
      UNION SELECT path FROM zotero_pdf_bundles WHERE path GLOB ?
      UNION SELECT path FROM zotero_pdf_members WHERE path GLOB ? AND id<>? ORDER BY path`)
      .all(pattern, pattern, pattern, id).map(r => String(r.path));
    const bundle = { ...working, kind: 'working', members, directory, reserved } as Working;
    if (root && directory) {
      const added = newMembers(root, bundle);
      if (added.length) {
        // An independent import can replace the manifest while the directory is being read.
        const insert = db.prepare(`INSERT INTO zotero_pdf_members SELECT ?,?,?,'' WHERE EXISTS
          (SELECT 1 FROM zotero_pdf_working w JOIN zotero_pdf_directories d USING(id)
           WHERE w.id=? AND w.source_sha256=? AND d.path=?)
          AND NOT EXISTS(SELECT 1 FROM attachments WHERE path=? UNION ALL SELECT 1 FROM zotero_pdf_bundles WHERE path=?)
          ON CONFLICT DO NOTHING`);
        db.exec('SAVEPOINT discover_companions');
        try {
          for (const m of added) insert.run(id, m.member, m.path, id, bundle.source_sha256, directory, m.path, m.path);
          db.exec('RELEASE discover_companions');
        } catch (error) {
          db.exec('ROLLBACK TO discover_companions; RELEASE discover_companions');
          throw error;
        }
        return pdfBundle(db, id);
      }
    }
    return bundle;
  }
  return db.prepare("SELECT 'legacy' AS kind,id,primary_path,path,sha256,primary_md5 FROM zotero_pdf_bundles WHERE id=?")
    .get(id) as Legacy | undefined;
}

function newMembers(root: string, bundle: Working): Member[] {
  const folder = bundle.directory;
  if (!folder) return [];
  if (!/^files\/companions\/[a-zA-Z0-9_-]{1,128}$/.test(folder)) throw new Error('Invalid companion directory.');
  const known = new Set([...bundle.members.map(m => m.path), ...bundle.reserved || []].map(path => path.normalize()));
  const names = new Set([bundle.primary_path, ...bundle.members.map(m => m.member)].map(s => s.normalize()));
  const added: Member[] = [];
  const base = join(realpathSync(root), folder);
  function visit(prefix: string) {
    const path = join(base, prefix || '.').replace(/\/$/, '');
    if (realpathSync(path) !== path) throw new Error('Invalid managed companion directory.');
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const name = prefix + entry.name, relative = folder + '/' + name;
      if (known.has(relative.normalize())) continue;
      if (entry.isDirectory()) visit(name + '/');
      else if (entry.isFile()) {
        if (/[\\\x00-\x1f]/.test(name) || /^[A-Za-z]:/.test(name) || names.has(name.normalize())) {
          throw new RequestError(409, 'Invalid or conflicting companion filename for ' + bundle.id + ': ' + name);
        }
        names.add(name.normalize());
        if (names.size > 100000) throw new RequestError(413, 'Too many companion files.');
        added.push({ member: name, path: relative, sha256: '' });
      }
    }
  }
  try { visit(''); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (added.length) {
    const directories = new Map<string, string>();
    for (const name of [bundle.primary_path, ...bundle.members.map(m => m.member), ...added.map(m => m.member)]) {
      for (let end = name.indexOf('/'); end !== -1; end = name.indexOf('/', end + 1)) {
        const raw = name.slice(0, end), normalized = raw.normalize();
        if (names.has(normalized) || directories.has(normalized) && directories.get(normalized) !== raw) {
          throw new RequestError(409, 'Conflicting companion path for ' + bundle.id + ': ' + name);
        }
        directories.set(normalized, raw);
      }
    }
  }
  return added;
}

export function queueBundleRemoval(db: DatabaseSync, root: string, id: string, expected?: ReadonlyMap<string, string>) {
  const bundle = pdfBundle(db, id, root);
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
    if (failure.code === 3) return failure.stderr?.trim() || 'Unverified attachment staging directory for ' + stage;
    throw error;
  }
}

export function remoteBundleTree(archive: string, primary: string, logicalPrimary: string, signal: AbortSignal) {
  return workerJSON<{ tree: string; companions: string[]; hashes: Record<string,string> }>(['--inspect', archive, primary, '--as-primary', logicalPrimary], signal);
}

export async function placeCompanions(root: string, id: string) {
  await workerJSON(['--place', root, id]);
}

export async function migratePdfBundles(root: string) {
  await run('python3', [worker, '--migrate', '--data', root]);
}

export async function measureWorkingFile(path: string, signal?: AbortSignal) {
  const before = currentStamp(path), saved = recent.get(path);
  if (!before) throw new RetryMergeError('A managed attachment file is missing.');
  if (saved?.stamp === before) return saved;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (fileStamp(await handle.stat({ bigint: true })) !== before) throw new RetryMergeError('The attachment moved.');
    const md5 = createHash('md5'), sha = createHash('sha256');
    for await (const chunk of handle.createReadStream({autoClose:false,signal})) {
      md5.update(chunk);
      sha.update(chunk);
    }
    if (currentStamp(path) !== before || fileStamp(await handle.stat({ bigint: true })) !== before) {
      throw new RetryMergeError('The attachment changed during verification.');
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

export class MissingCompanionError extends RequestError {
  constructor(id: string, member: string, path: string) {
    super(409, 'Missing companion for ' + id + ': ' + member + '. Sync can restore a verified copy. '
      + 'You can also restore it from a NAS backup at ' + path + '.');
  }
}

/** Stat all working files, including their logical names, for review and retirement receipts. */
export function bundleFiles(root: string, primary: string, bundle: PdfBundle) {
  const primaryInfo = lstatSync(primary, { bigint: true });
  const primaryStamp = fileStamp(primaryInfo);
  const entries = bundle.kind === 'working' ? bundle.members : [{ member: '', path: bundle.path }];
  const members = entries.map(({ member, path }) => {
    try {
      const absolute = existingManagedFile(root, path), stat = lstatSync(absolute, { bigint: true });
      return { member, path, absolute, stamp: fileStamp(stat), size: Number(stat.size) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      throw new MissingCompanionError(bundle.id, member, path);
    }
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
    if (bundle.kind === 'working' && newMembers(root, bundle).length || currentStamp(primary) !== files.primaryStamp ||
      files.members.some(m => currentStamp(m.absolute) !== m.stamp || existingManagedFile(root, m.path) !== m.absolute)) {
      throw new RetryMergeError('The primary or a companion file changed during use.');
    }
  };
  if (bundle.kind === 'working' && cached?.stamp === files.stamp) {
    return { ...files, primaryMd5: cached.md5, tree: cached.sha, archiveMd5: undefined, hashes: undefined, verify };
  }
  const pdf = await measureWorkingFile(primary, signal);
  const records = [{ name: Buffer.from(bundle.primary_path), sha: pdf.sha }];
  let archiveMd5: string | undefined;
  for (const member of files.members) {
    const info = await measureWorkingFile(member.absolute, signal);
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
  const hashes = new Map(records.map(({name, sha}) => [name.toString('utf8'), sha]));
  return { ...files, primaryMd5: pdf.md5, hashes, tree: tree.digest('hex'), archiveMd5, verify };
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
