import { syncDirectory } from './managed-files.ts';
import { BodyError, readJsonObject } from './http-body.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transaction } from './library.ts';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import type { GroupTarget } from './zotero-client.ts';

const BASE = '/api/directory-imports';
const GiB = 1024 ** 3;
function integerSetting(name: string, fallback: number, max: number) {
  const setting = process.env[name];
  if (!setting) return fallback;
  const value = Number(setting);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(name + ' must be a positive integer up to ' + max + '.');
  }
  return value;
}
const ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const KEY = /^[A-Z0-9]{8}$/;
const phases = [
  'source',
  'scanning',
  'review',
  'importing',
  'done',
  'error',
] as const;
type Phase = typeof phases[number];
type FileEntry = { path: string; size: number };
type SourceFile = FileEntry & { sha: string | null };
type Missing = {
  key: string;
  scopeKey?: string;
  groupID?: number;
  name: string;
  kind: 'linked' | 'webdav';
  sharedStorage?: boolean;
  parentTitle: string;
  parent?: string | null;
  relativePath?: string;
};
type Inventory = {
  collections: number;
  references: number;
  notes: number;
  documents: number;
  images: number;
  annotations: number;
};
type DuplicateMode = 'skip' | 'fill-missing';
type StartOptions = { reviewToken?: string; allowMissing?: boolean; renameSourceFiles?: boolean; duplicateMode?: DuplicateMode };
type GroupAccess = { account: number; groups: { id:number; name:string; importRestriction?:string; read:boolean; write:boolean; filesRead:boolean; filesWrite:boolean }[] };
type ReviewedGroup = {
  id:number; account:number; counts:Record<string, number>; deduplicateImports:boolean; renameSourceFiles:boolean;
};
type Job = {
  review_context: string | null;
  approval: string | null;
  reviewed_groups: string | null;
  review_libraries: string | null;
  rename_source_files: number | null;
  duplicate_mode: DuplicateMode | null;
  deduplicate_imports: number | null;
  id: string;
  folder: string;
  phase: Phase;
  inventory: string | null;
  missing: string;
  repeated: number;
  fault: string | null;
  summary: string | null;
  updated: number;
  created: number;
};
class Problem extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const bad = (message: string): never => {
  throw new Problem(400, 'invalid', message);
};
const conflict = (message: string): never => {
  throw new Problem(409, 'conflict', message);
};

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return bad('Expected a JSON object.');
  }
  return value as Record<string, unknown>;
}
function safePath(value: unknown): string {
  const path = text(value).normalize('NFC'), parts = path.split('/');
  if (
    !path || path.length > 2048 || parts.length > 64 ||
    /[\\\x00-\x1f\x7f]/.test(path) ||
    parts.some((p) =>
      !p || p === '.' || p === '..' || Buffer.byteLength(p) > 255 ||
      /^[a-z]:/i.test(p)
    )
  ) return bad('Invalid relative file path.');
  return path;
}
function number(value: unknown, max: number, description: string): number {
  if (
    typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 ||
    value > max
  ) {
    throw new Problem(413, 'limit', description);
  }
  return value;
}
function filesFrom(values: unknown, maxEntries: number, maxGiB: number): FileEntry[] {
  if (!Array.isArray(values) || values.length > maxEntries) {
    throw new Problem(413, 'limit', 'The manifest exceeds the configured limit of ' + maxEntries + ' files.');
  }
  let total = 0;
  const names = new Set<string>(), directories = new Set<string>();
  const result = values.map((value) => {
    const f = obj(value),
      path = safePath(f.path),
      size = number(
        f.size,
        path === 'zotero.sqlite' ? 8 * GiB : GiB,
        'A source file exceeds the configured size limit.',
      );
    if (
      (path === 'zotero.sqlite-wal' || path === 'zotero.sqlite-journal') &&
      size > 0
    ) {
      throw new Problem(
        422,
        'source_open',
        'Quit Zotero, then select a fresh copy of the data folder.',
      );
    }
    if (
      !/^storage\/[A-Z0-9]{8}\/.+/.test(path) &&
      ![
        'zotero.sqlite',
        'zotero.sqlite-wal',
        'zotero.sqlite-journal',
        'zotero.sqlite-shm',
      ].includes(path)
    ) {
      return bad(
        'The manifest must contain only the Zotero database, journal markers, and storage files.',
      );
    }
    const lower = path.toLowerCase();
    if (names.has(lower) || directories.has(lower)) {
      return bad('Two source files use conflicting paths.');
    }
    for (let i = lower.indexOf('/'); i !== -1; i = lower.indexOf('/', i + 1)) {
      const parent = lower.slice(0, i);
      if (names.has(parent)) {
        return bad('A source file conflicts with a directory.');
      }
      directories.add(parent);
    }
    names.add(lower);
    total += size;
    if (total > maxGiB * GiB) {
      throw new Problem(
        413,
        'limit',
        'The selected data exceeds the configured limit of ' + maxGiB + ' GiB.',
      );
    }
    return { path, size };
  });
  if (!result.some((f) => f.path === 'zotero.sqlite' && f.size >= 100)) {
    throw new Problem(
      422,
      'invalid',
      'Choose a folder containing zotero.sqlite.',
    );
  }
  return result;
}

async function importOptions(req: IncomingMessage): Promise<StartOptions> {
  const options = await readJsonObject(req, 1024, true);
  for (const [name, value] of Object.entries(options)) {
    if (name === 'reviewToken' && typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) continue;
    if (name === 'duplicateMode' && (value === 'skip' || value === 'fill-missing')) continue;
    if ((name !== 'allowMissing' && name !== 'renameSourceFiles') || typeof value !== 'boolean') {
      return bad('Invalid import option. Use boolean file settings and skip or fill-missing for duplicateMode.');
    }
  }
  return options as StartOptions;
}
function reply(res: ServerResponse, status: number, data?: unknown) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(data === undefined ? undefined : JSON.stringify(data));
}
function atomicJson(file: string, data: unknown) {
  const part = file + '.tmp';
  writeFileSync(part, JSON.stringify(data), { mode: 0o600, flush: true });
  renameSync(part, file);
  syncDirectory(dirname(file));
}
function privateDir(path: string) {
  const first = mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) {
    throw new Error('Unexpected staging directory.');
  }
  if (first) {
    for (let created = path; ; created = dirname(created)) {
      syncDirectory(dirname(created));
      if (created === first) break;
    }
  }
}
function inventory(raw: unknown): Inventory {
  const c = obj(raw);
  const count = (k: string) => number(c[k], Number.MAX_SAFE_INTEGER, 'Invalid import count.');
  return {
    collections: count('collections'),
    references: count('references'),
    notes: count('notes'),
    documents: count('documents'),
    images: count('embeddedImages'),
    annotations: count('annotations'),
  };
}
function importKey(key: string, group: unknown) {
  if (group === undefined) return key;
  if (typeof group !== 'number' || !Number.isSafeInteger(group) || group <= 0) return bad('Invalid group identity.');
  return 'g' + group + '.' + key;
}

function missingFrom(raw: unknown): Missing[] {
  if (!Array.isArray(raw)) return bad('Invalid source report.');
  const seen = new Set<string>();
  return raw.map((row) => {
    const f = obj(row), key = text(f.key), name = text(f.name);
    const scopeKey = importKey(key, f.groupID);
    if (
      !KEY.test(key) || seen.has(scopeKey) || !name || !['linked', 'webdav'].includes(text(f.kind)) ||
      (f.parent != null && !KEY.test(text(f.parent)))
    ) return bad('Invalid source attachment.');
    seen.add(scopeKey);
    return {
      key,
      ...(f.groupID ? {groupID:Number(f.groupID),scopeKey} : {}),
      name,
      parent: f.parent == null ? null : String(f.parent),
      parentTitle: (f.groupID && f.libraryName ? text(f.libraryName) + ' — ' : '') + text(f.item),
      kind: f.kind as Missing['kind'],
      ...(f.sharedStorage === true ? { sharedStorage: true } : {}),
      ...(f.relativePath ? { relativePath: text(f.relativePath) } : {}),
    };
  });
}

export function createDirectoryImports(
  dataDir: string,
  options: { script?: string; python?: string; libraryMount?: string[]; getDeduplicateImports?: () => boolean; getRenameSourceFiles?: () => boolean; getVerifiedGroups?: (target?:GroupTarget) => Promise<GroupAccess | undefined> } = {},
) {
  const maxGiB = integerSetting('DIRECTORY_IMPORT_MAX_GIB', 32, Math.floor(Number.MAX_SAFE_INTEGER / GiB));
  const maxEntries = integerSetting('DIRECTORY_IMPORT_MAX_ENTRIES', 100000, 1000000);
  const root = join(realpathSync(dataDir), 'directory-imports');
  privateDir(root);
  const catalog = join(root, 'jobs.sqlite');
  if (existsSync(catalog) && !lstatSync(catalog).isFile()) {
    throw new Error('Unexpected import catalog path.');
  }
  const db = new DatabaseSync(catalog);
  chmodSync(catalog, 0o600);
  db.exec(
    `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, folder TEXT NOT NULL, phase TEXT NOT NULL,
      rename_source_files INTEGER CHECK(rename_source_files IN (0,1)),
      inventory TEXT, missing TEXT NOT NULL DEFAULT '[]', repeated INTEGER NOT NULL DEFAULT 0, fault TEXT, summary TEXT,
      created INTEGER NOT NULL DEFAULT(unixepoch()), updated INTEGER NOT NULL DEFAULT(unixepoch()));
    CREATE TABLE IF NOT EXISTS files(job TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, path TEXT NOT NULL,
      size INTEGER NOT NULL, sha TEXT, needed INTEGER NOT NULL DEFAULT 0, resolution TEXT, kind TEXT, PRIMARY KEY(job,path));
    CREATE TABLE IF NOT EXISTS job_duplicates(job TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      source TEXT NOT NULL,target TEXT NOT NULL,detail TEXT NOT NULL,PRIMARY KEY(job,source));
    CREATE INDEX IF NOT EXISTS by_job_needed ON files(job,needed);
    UPDATE jobs SET phase='error',fault='{"code":"interrupted","message":"The service restarted. Retry the operation."}'
      WHERE phase IN('scanning','importing');`,
  );
  // Catalogs from older builds may have reviewed or interrupted jobs on disk.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='rename_source_files'").get()) {
    db.exec('ALTER TABLE jobs ADD COLUMN rename_source_files INTEGER CHECK(rename_source_files IN (0,1))');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='duplicate_mode'").get()) {
    db.exec("ALTER TABLE jobs ADD COLUMN duplicate_mode TEXT CHECK(duplicate_mode IN('skip','fill-missing'))");
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='deduplicate_imports'").get()) {
    db.exec('ALTER TABLE jobs ADD COLUMN deduplicate_imports INTEGER CHECK(deduplicate_imports IN (0,1))');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='reviewed_groups'").get()) {
    db.exec('ALTER TABLE jobs ADD COLUMN reviewed_groups TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='review_libraries'").get()) {
    db.exec(`ALTER TABLE jobs ADD COLUMN review_libraries TEXT;
      UPDATE jobs SET phase='error',fault='{"code":"interrupted","message":"Rescan the folder to review each library."}'
      WHERE phase='review'`);
  }
  for (const column of ['review_context', 'approval']) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name=?").get(column)) {
      db.exec('ALTER TABLE jobs ADD COLUMN ' + column + ' TEXT');
    }
  }
  // Reviews created before group-specific policies need a fresh scan. Never
  // publish a group under the personal catalog's switches after an upgrade.
  // Retrying an interrupted scan preserves staged bytes, including located files.
  const oldCollectionConflict = `phase='error' AND fault->>'$.code'='verification'
    AND fault->>'$.message' GLOB 'A NAS collection already uses source key ${'[A-Z0-9]'.repeat(8)}.'`;
  const completeReview = `json_type(reviewed_groups)='array' AND json_type(review_libraries)='array'
    AND NOT EXISTS (SELECT 1 FROM json_each(reviewed_groups)
      WHERE coalesce(json_type(value,'$.deduplicateImports'),'') NOT IN ('true','false')
        OR coalesce(json_type(value,'$.renameSourceFiles'),'') NOT IN ('true','false'))
    AND EXISTS (SELECT 1 FROM json_each(review_libraries)
      WHERE value->>'$.groupID' IS NULL AND json_type(value,'$.counts')='object')
    AND NOT EXISTS (SELECT value->>'$.id' FROM json_each(reviewed_groups)
      EXCEPT SELECT value->>'$.groupID' FROM json_each(review_libraries) WHERE json_type(value,'$.counts')='object')`;
  db.exec(`UPDATE jobs SET phase='review',fault=NULL WHERE ${oldCollectionConflict}
      AND inventory IS NOT NULL AND (${completeReview});
    UPDATE jobs SET phase='error',inventory=NULL,
      fault='{"code":"interrupted","message":"Rescan the folder to review each library."}'
      WHERE (${oldCollectionConflict}) OR
        (phase IN ('review','error') AND inventory IS NOT NULL AND json_array_length(reviewed_groups)>0
          AND (${completeReview}) IS NOT TRUE)
        OR (phase='error' AND fault->>'$.message'='Rescan the folder to review each library.');`);
  const countDuplicates = db.prepare('SELECT count(*) n FROM job_duplicates WHERE job=?');
  const script = options.script ??
    fileURLToPath(new URL('../scripts/directory_import.py', import.meta.url));
  const python = options.python ?? 'python3';
  const workers = new Map<string, ChildProcess>(),
    uploads = new Map<string, Set<string>>();
  let closing = false, requests = 0, closed = false;
  function job(id: string): Job {
    const result = ID.test(id) &&
      db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
    if (!result) throw new Problem(404, 'not_found', 'Import job not found.');
    return result as Job;
  }
  function paths(id: string) {
    const dir = join(root, id);
    return {
      dir,
      source: join(dir, 'source'),
      temp: join(dir, 'temp'),
      manifest: join(dir, 'manifest.json'),
      report: join(dir, 'report.json'),
    };
  }
  function summary(j: Job) {
    return {
      id: j.id,
      folder: j.folder,
      phase: j.phase,
      updated: j.updated,
      created: j.created,
      inventory: j.inventory ? JSON.parse(j.inventory) : null,
      ...(j.phase === 'review' && j.review_libraries ? {libraries: JSON.parse(j.review_libraries)} : {}),
      previouslyImported: !!j.repeated,
      duplicateCount: Number(countDuplicates.get(j.id)!.n),
      ...(j.duplicate_mode ? { duplicateMode: j.duplicate_mode } : {}),
      ...(j.rename_source_files === null ? {} : { renameSourceFiles: !!j.rename_source_files }),
      ...(j.fault ? { error: JSON.parse(j.fault) } : {}),
    };
  }
  function reviewedDuplicates(id: string) {
    return Object.fromEntries(
      db.prepare('SELECT source,target,detail FROM job_duplicates WHERE job=?').all(id).map(row => [
        row.source, { target: row.target, fields: Object.keys(JSON.parse(String(row.detail)).fields) },
      ]),
    );
  }
  // The job already pins the uploaded database and folder inventory. Bind
  // approval to the material scan decisions as well, including group accounts.
  function review(j: Job, missing: Missing[]) {
    const groups: ReviewedGroup[] = JSON.parse(j.reviewed_groups || '[]');
    let context = j.review_context;
    if (!context) {
      const hash = createHash('sha256');
      hash.update(JSON.stringify([j.id, j.inventory, j.deduplicate_imports, groups.sort((a,b) => a.id-b.id)]));
      for (const row of db.prepare('SELECT source,target,detail FROM job_duplicates WHERE job=? ORDER BY source').iterate(j.id)) {
        const detail = JSON.parse(String(row.detail));
        hash.update(JSON.stringify([row.source, row.target, detail.reason, Object.entries(detail.fields).sort()]));
      }
      context = hash.digest('hex');
      db.prepare('UPDATE jobs SET review_context=? WHERE id=?').run(context,j.id);
    }
    const accounts = new Map(groups.map(g => [g.id,g.account]));
    const identities = missing.map(f => JSON.stringify([
      f.scopeKey || f.key, f.groupID ? accounts.get(f.groupID) : null, f.kind, f.name, f.relativePath, f.parent,
    ]));
    const previous: { context: string; skipped: string[] } | null = j.approval ? JSON.parse(j.approval) : null;
    const skipped = new Set<string>(previous?.skipped);
    const pendingMissing = missing.filter((_, i) => !skipped.has(identities[i])).map(f => f.scopeKey || f.key);
    const token = createHash('sha256').update(JSON.stringify([context, [...identities].sort()])).digest('hex');
    return { context, token, approved: previous?.context === context && !pendingMissing.length, pendingMissing,
      skipped, identities };
  }
  function saveApproval(id: string, decision: ReturnType<typeof review>) {
    for (const identity of decision.identities) decision.skipped.add(identity);
    db.prepare('UPDATE jobs SET approval=?,updated=unixepoch() WHERE id=?')
      .run(JSON.stringify({ context:decision.context, skipped:[...decision.skipped] }),id);
  }
  function approve(id: string, requested: StartOptions) {
    const j = job(id);
    if (requested.duplicateMode !== undefined || requested.renameSourceFiles !== undefined) bad('Unexpected review approval option.');
    if (j.phase !== 'review' || !j.inventory) conflict('Scan the source before approving the import.');
    const decision = review(j, JSON.parse(j.missing));
    if (requested.reviewToken !== decision.token) conflict('The import review changed. Review the current inventory.');
    if (decision.pendingMissing.length && requested.allowMissing !== true) conflict('Choose whether to skip the missing files.');
    saveApproval(id, decision);
  }
  function state(id: string, polling = false) {
    const j = job(id);
    // A browser polling a running worker needs its phase, not the library's complete file inventory.
    if (polling && (j.phase === 'scanning' || j.phase === 'importing')) return summary(j);
    const files = db.prepare(
      'SELECT path,size,sha FROM files WHERE job=? AND needed=1 ORDER BY path',
    ).all(id) as SourceFile[];
    const info = (f: FileEntry) => ({ path: f.path, size: f.size });
    const missing: Missing[] = JSON.parse(j.missing);
    const decision = j.phase === 'review' && j.inventory ? review(j, missing) : null;
    return {
      ...summary(j),
      missing,
      ...(decision && { reviewToken:decision.token, approved:decision.approved, pendingMissing:decision.pendingMissing }),
      required: files.map(info),
      remaining: files.filter((f) => !f.sha).map(info),
      databaseUploaded: !!db.prepare(
        "SELECT sha FROM files WHERE job=? AND path='zotero.sqlite'",
      ).get(id)?.sha,
      ...(j.summary ? { report: JSON.parse(j.summary) } : {}),
    };
  }
  function clearWorkerScratch(id: string) {
    const scratch = join(paths(id).temp, 'worker'), records = join(scratch, 'external');
    try {
      if (existsSync(records) || existsSync(join(scratch, 'publications'))) {
        const cleanup = fileURLToPath(new URL('../scripts/import_scratch.py', import.meta.url));
        execFileSync(python, [cleanup, realpathSync(dataDir), scratch], {stdio:['ignore','ignore','inherit']});
      }
      rmSync(scratch, {recursive:true, force:true});
      return true;
    } catch {
      console.warn('Import scratch cleanup awaits retry:', id);
      return false;
    }
  }
  function erase(id: string) {
    if (!clearWorkerScratch(id)) return false;
    rmSync(paths(id).dir, { recursive: true, force: true });
    db.prepare('DELETE FROM jobs WHERE id=?').run(id);
    return true;
  }
  // Old incomplete jobs are disposable; completed reports retain no staged research files.
  function prune() {
    for (
      const row of db.prepare(
        'SELECT id FROM jobs WHERE updated<unixepoch()-7*86400',
      ).all()
    ) {
      const id = String(row.id);
      if (!workers.has(id) && !uploads.has(id)) erase(id);
    }
  }
  for (const row of db.prepare('SELECT id,phase FROM jobs').all()) {
    const id = String(row.id);
    if (row.phase === 'done') removeStaging(id);
    else if (clearWorkerScratch(id)) rmSync(paths(id).temp, {recursive:true, force:true});
  }
  prune();
  // Old clients recorded explicit partial-import consent in the worker
  // manifest at /start. Recover only a manifest belonging to this exact review.
  for (const j of db.prepare(`SELECT * FROM jobs WHERE phase IN ('error','review')
      AND inventory IS NOT NULL AND approval IS NULL AND duplicate_mode IS NOT NULL`).all() as Job[]) {
    const manifest = paths(j.id).manifest;
    if (!existsSync(manifest)) continue;
    let m: Record<string, unknown>;
    try { m = obj(JSON.parse(readFileSync(manifest, 'utf8'))); } catch { continue; }
    const sha = db.prepare("SELECT sha FROM files WHERE job=? AND path='zotero.sqlite'").get(j.id)?.sha;
    if (m.allowMissing !== true || !sha || m.sourceSHA256 !== sha || m.duplicateMode !== j.duplicate_mode ||
        !isDeepStrictEqual(m.reviewedGroups, JSON.parse(j.reviewed_groups || '[]')) ||
        !isDeepStrictEqual(m.duplicateReview, reviewedDuplicates(j.id))) continue;
    saveApproval(j.id, review(j, JSON.parse(j.missing)));
  }
  function ensureIdle(id: string) {
    if (workers.has(id) || uploads.has(id)) {
      conflict('Another operation is running for this import.');
    }
  }
  function ensureSourcePhase(j: Job) {
    if (!['source', 'review', 'error'].includes(j.phase)) {
      conflict('This import cannot accept files in its current state.');
    }
  }
  function create(folder: unknown, rawFiles: unknown) {
    const name = safePath(folder);
    if (name.includes('/')) return bad('Select one source folder.');
    const manifest = filesFrom(rawFiles, maxEntries, maxGiB);
    prune();
    if (
      Number(
        db.prepare("SELECT count(*) AS n FROM jobs WHERE phase!='done'").get()!
          .n,
      ) >= 4
    ) {
      throw new Problem(
        429,
        'limit',
        'Finish or discard an earlier import before starting another.',
      );
    }
    const id = randomUUID(), p = paths(id);
    privateDir(p.source);
    privateDir(p.temp);
    try {
      transaction(db, () => {
        db.prepare("INSERT INTO jobs(id,folder,phase) VALUES(?,?,'source')")
          .run(id, name);
        const add = db.prepare(
          'INSERT INTO files(job,path,size) VALUES(?,?,?)',
        );
        for (const f of manifest) add.run(id, f.path, f.size);
      });
    } catch (e) {
      rmSync(p.dir, { recursive: true, force: true });
      throw e;
    }
    return state(id);
  }
  const cancelling = new Set<string>();
  async function cancel(j: Job) {
    if (j.phase === 'importing' || uploads.has(j.id)) {
      conflict('The active transfer or import must finish before discarding this job.');
    }
    cancelling.add(j.id);
    try {
      const child = workers.get(j.id);
      if (child) {
        const stopped = new Promise<void>((done) => child.once('close', () => done()));
        workers.delete(j.id);
        child.kill('SIGTERM');
        const timeout = setTimeout(() => child.kill('SIGKILL'), 4000);
        timeout.unref();
        try {
          await stopped;
        } finally {
          clearTimeout(timeout);
        }
      }
      if (!erase(j.id)) conflict('Import scratch cleanup is pending. Check the service log and retry.');
    } finally {
      cancelling.delete(j.id);
    }
  }
  function lockUpload(id: string, path: string) {
    const active = uploads.get(id) ?? new Set<string>();
    if (active.has(path) || active.size >= 4) {
      conflict('Another file upload is in progress. Retry this file.');
    }
    active.add(path);
    uploads.set(id, active);
    return () => {
      active.delete(path);
      if (active.size === 0) uploads.delete(id);
    };
  }
  async function put(
    req: IncomingMessage,
    j: Job,
    path: string,
    size: number,
    meta?: { key: string; kind: string },
  ) {
    ensureSourcePhase(j);
    const p = paths(j.id),
      release = lockUpload(j.id, path),
      part = join(p.temp, randomUUID());
    try {
      if (
        req.headers['content-length'] !== undefined &&
        Number(req.headers['content-length']) !== size
      ) {
        throw new Problem(
          422,
          'size',
          'The file size differs from the manifest.',
        );
      }
      privateDir(p.temp);
      const room = statfsSync(p.temp);
      if (Number(room.bavail) * Number(room.bsize) < size) {
        throw new Problem(507, 'disk', 'Insufficient space to stage the file.');
      }
      const output = await open(part, 'wx', 0o600);
      const hash = createHash('sha256');
      let length = 0;
      try {
        for await (const value of req.iterator({ destroyOnReturn: false })) {
          if (closing) {
            throw new Problem(503, 'interrupted', 'Transfer interrupted.');
          }
          const bytes = Buffer.from(value);
          length += bytes.length;
          if (length > size) {
            throw new Problem(413, 'size', 'Too many file bytes.');
          }
          hash.update(bytes);
          await output.writeFile(bytes);
        }
        if (length !== size) {
          throw new Problem(422, 'size', 'The transfer ended early.');
        }
        await output.sync();
      } finally {
        await output.close();
      }
      if (closing) {
        throw new Problem(503, 'interrupted', 'Transfer interrupted.');
      }
      const sha = hash.digest('hex'),
        old = db.prepare('SELECT sha FROM files WHERE job=? AND path=?').get(
          j.id,
          path,
        );
      if (old?.sha) {
        if (old.sha !== sha) {
          conflict(
            'The selected file changed. Choose the original source or start a new import.',
          );
        }
        return;
      }
      if (path === 'zotero.sqlite' || meta?.kind === 'webdav') {
        const handle = await open(part, 'r');
        const prefix = Buffer.alloc(16);
        try {
          await handle.read(prefix, 0, 16, 0);
        } finally {
          await handle.close();
        }
        if (
          path === 'zotero.sqlite' &&
          prefix.toString('latin1') !== 'SQLite format 3\0'
        ) {
          throw new Problem(
            422,
            'invalid',
            'Choose a valid zotero.sqlite file.',
          );
        }
        if (
          meta?.kind === 'webdav' &&
          ![0x04034b50, 0x06054b50].includes(prefix.readUInt32LE(0))
        ) {
          throw new Problem(
            422,
            'invalid',
            'Choose the keyed WebDAV ZIP archive.',
          );
        }
      }
      const target = join(p.source, path);
      privateDir(dirname(target));
      transaction(db, () => {
        if (meta) {
          const total = Number(
            db.prepare(
              'SELECT coalesce(sum(size),0) AS n FROM files WHERE job=?',
            ).get(j.id)!.n,
          );
          if (total + size > maxGiB * GiB) {
            throw new Problem(
              413,
              'limit',
              'The staged data exceeds the configured limit of ' + maxGiB + ' GiB.',
            );
          }
          db.prepare(
            'INSERT INTO files(job,path,size,sha,resolution,kind) VALUES(?,?,?,?,?,?)',
          ).run(j.id, path, size, sha, meta.key, meta.kind);
        } else {db.prepare('UPDATE files SET sha=? WHERE job=? AND path=?').run(
            sha,
            j.id,
            path,
          );}
        renameSync(part, target);
        syncDirectory(dirname(target));
        db.prepare('UPDATE jobs SET updated=unixepoch() WHERE id=?').run(j.id);
      });
    } finally {
      rmSync(part, { force: true });
      release();
    }
  }
  function finishScan(id: string, r: Record<string, unknown>) {
    const counts = inventory(r.counts), missing = missingFrom(r.missing);
    if (!Array.isArray(r.needed)) return bad('Invalid scan manifest.');
    const needed = r.needed as unknown[];
    transaction(db, () => {
      db.prepare('UPDATE files SET needed=0 WHERE job=?').run(id);
      const mark = db.prepare(
        'UPDATE files SET needed=1 WHERE job=? AND path=? AND size=?',
      );
      for (const item of needed) {
        const f = obj(item),
          path = safePath(f.path),
          size = number(f.size, GiB, 'Invalid scanned file size.');
        if (path === 'zotero.sqlite') continue;
        if (!mark.run(id, path, size).changes) {
          throw new Error('Scan requested a file outside the manifest.');
        }
      }
      db.prepare('DELETE FROM job_duplicates WHERE job=?').run(id);
      const insert = db.prepare('INSERT INTO job_duplicates VALUES(?,?,?,?)');
      const duplicates = r.duplicates ?? [];
      if (!Array.isArray(duplicates) || duplicates.length > counts.references) return bad('Invalid duplicate inventory.');
      for (const entry of duplicates) {
        const d = obj(entry);
        const key = text(d.key), target = text(d.target);
        if (!/^[A-Z0-9]{8}$/.test(key) || (!target && !['ambiguous', 'deleted'].includes(text(d.reason))) || typeof d.title !== 'string' ||
            typeof d.incomingTitle !== 'string' || !['key', 'doi', 'merge', 'previous', 'ambiguous', 'deleted'].includes(text(d.reason)) ||
            Object.values(obj(d.fields)).some(value => typeof value !== 'string')) {
          return bad('Invalid duplicate review record.');
        }
        insert.run(id, importKey(key, d.groupID), target, JSON.stringify(d));
      }
      db.prepare(
        "UPDATE jobs SET phase='review',updated=unixepoch(),review_context=NULL,inventory=?,missing=?,repeated=?,reviewed_groups=?,review_libraries=?,fault=NULL WHERE id=?",
      )
        .run(
          JSON.stringify(counts),
          JSON.stringify(missing),
          r.previouslyImported ? 1 : 0,
          JSON.stringify(r.groupReview ?? []),
          JSON.stringify(Array.isArray(r.libraries) ? r.libraries.map(lib =>
            lib.status === 'excluded' ? lib : {...lib, counts: inventory(lib.counts)}) : null),
          id,
        );
    });
  }
  function finishImport(id: string, r: Record<string, unknown>) {
    const inv = inventory(r.counts);
    const j = job(id);
    const reviewedInventory: Inventory = JSON.parse(j.inventory!);
    const excluded = new Set((Array.isArray(r.excludedLibraries) ? r.excludedLibraries : []).map(g => g.groupID));
    for (const group of JSON.parse(j.reviewed_groups || '[]') as ReviewedGroup[]) {
      if (!excluded.has(group.id)) continue;
      const prior = inventory(group.counts);
      for (const key of Object.keys(prior) as (keyof Inventory)[]) reviewedInventory[key] -= prior[key];
    }
    const expected = new Map((JSON.parse(j.missing) as Missing[]).filter(f => !f.groupID || !excluded.has(f.groupID))
      .map((f) => [f.scopeKey || f.key, f]));
    const missing = missingFrom(r.missing);
    if (
      Object.keys(inv).some((k) => inv[k as keyof Inventory] !== reviewedInventory[k as keyof Inventory]) ||
      missing.length !== expected.size || missing.some((f) => {
        const seen = expected.get(f.scopeKey || f.key);
        return !seen || seen.name !== f.name || seen.kind !== f.kind || seen.parentTitle !== f.parentTitle ||
          seen.relativePath !== f.relativePath || (seen.parent !== undefined && seen.parent !== f.parent);
      })
    ) {
      throw new Error('The verification report differs from the reviewed inventory.');
    }

    const v = obj(r.verified), p = obj(r.preserved ?? {});
    const checked = (x: unknown) => number(x, Number.MAX_SAFE_INTEGER, 'Invalid verification count.');
    const checks = {
      notes: checked(v.notes),
      files: checked(v.files),
      annotations: checked(v.annotations),
      missing: missing.length,
    };
    const outcomeCounts = (values: Record<string, unknown>) => ({
      notes: checked(values.notes ?? 0),
      files: checked(values.files ?? 0),
      annotations: checked(values.annotations ?? 0),
    });
    const preserved = outcomeCounts(p);
    const skipped = outcomeCounts(obj(r.skipped ?? {}));
    const skippedCollections = number(r.skippedCollections ?? 0, inv.collections, 'Invalid skipped collection count.');
    const skippedLibraries = Array.isArray(r.excludedLibraries) ? r.excludedLibraries.length : 0;
    const duplicates = r.duplicateResults === undefined ? null : obj(r.duplicateResults);
    const duplicateResults = duplicates
      ? { filled: checked(duplicates.filled), skipped: checked(duplicates.skipped) }
      : undefined;
    if (duplicateResults && duplicateResults.filled + duplicateResults.skipped > inv.references) {
      throw new Error('Invalid duplicate reference counts.');
    }
    if (
      checks.notes + preserved.notes + skipped.notes !== inv.notes ||
      checks.annotations + preserved.annotations + skipped.annotations !== inv.annotations ||
      checks.files + preserved.files + skipped.files + checks.missing !== inv.documents + inv.images
    ) {
      throw new Error('Verification did not account for every source record.');
    }
    transaction(db, () => {
      db.prepare(
        "UPDATE jobs SET phase='done',updated=unixepoch(),inventory=?,missing=?,summary=?,fault=NULL WHERE id=?",
      ).run(
        JSON.stringify(inv),
        JSON.stringify(missing),
        JSON.stringify({ inventory: inv, checks, preserved, missing, partial: missing.length > 0, duplicateResults,
          skipped: r.skipped === undefined ? undefined : skipped, skippedCollections, skippedLibraries }),
        id,
      );
      db.prepare('DELETE FROM files WHERE job=?').run(id);
    });
    try {
      removeStaging(id);
    } catch { /* Retry cleanup at service start. The verified import is complete. */ }
  }
  function removeStaging(id: string) {
    const p = paths(id);
    rmSync(p.source, { recursive: true, force: true });
    if (clearWorkerScratch(id)) rmSync(p.temp, { recursive: true, force: true });
    rmSync(p.manifest, { force: true });
    rmSync(p.report + '.summary.json', { force: true });
  }
  function failWorker(id: string, code: string, message: string) {
    db.prepare(
      "UPDATE jobs SET phase='error',updated=unixepoch(),fault=? WHERE id=?",
    ).run(JSON.stringify({ code, message }), id);
  }
  function start(id: string, action: 'scan' | 'import', requested: StartOptions = {}) {
    const j = job(id), p = paths(id);
    const phase = action === 'scan' ? 'scanning' : 'importing';
    const pinnedPolicy = j.rename_source_files === null ? undefined : !!j.rename_source_files;
    const renameSourceFiles = action === 'import'
      ? pinnedPolicy ?? options.getRenameSourceFiles?.() ?? true
      : undefined;
    // Older clients send the naming choice shown in their review dialog.
    if (requested.renameSourceFiles !== undefined && requested.renameSourceFiles !== renameSourceFiles) {
      conflict('The filename setting differs from the one shown. Reload the Web Library and review the import again.');
    }
    if (action === 'import' && j.duplicate_mode && requested.duplicateMode && j.duplicate_mode !== requested.duplicateMode) {
      conflict('This import already started with a different duplicate policy.');
    }
    if (j.phase === phase || (action === 'import' && j.phase === 'done')) {
      return;
    }
    ensureIdle(id);
    ensureSourcePhase(j);
    if (
      workers.size >= 2 ||
      (action === 'import' &&
        db.prepare("SELECT id FROM jobs WHERE phase='importing'").get())
    ) {
      throw new Problem(
        409,
        'busy',
        'Another import is running. Retry shortly.',
      );
    }
    const sourceSHA256 = db.prepare("SELECT sha FROM files WHERE job=? AND path='zotero.sqlite'").get(id)?.sha;
    if (!sourceSHA256) conflict('Upload zotero.sqlite before scanning.');
    if (
      action === 'scan' && j.phase === 'error' &&
      ['invalid', 'verification', 'unresolved'].includes(j.fault ? JSON.parse(j.fault).code : '')
    ) {
      // Source bytes can be retried; after a validation failure a fresh scan allows choosing
      // replacement linked documents or ZIPs without repeating unrelated uploads.
      for (const row of db.prepare('SELECT path FROM files WHERE job=? AND resolution IS NOT NULL').all(id)) {
        rmSync(join(p.source, String(row.path)), { force: true });
      }
      db.prepare('DELETE FROM files WHERE job=? AND resolution IS NOT NULL').run(id);
    }
    let allowMissing = requested.allowMissing;
    let decision: ReturnType<typeof review> | undefined;
    if (action === 'import') {
      if (!j.inventory) conflict('Scan the source before importing.');
      const missing: Missing[] = JSON.parse(j.missing);
      decision = review(j, missing);
      if (requested.reviewToken !== undefined && (requested.reviewToken !== decision.token || !decision.approved)) {
        conflict('The import review changed. Review the current inventory.');
      }
      const resumable = j.phase === 'review' || (j.fault !== null && JSON.parse(j.fault).code === 'interrupted');
      allowMissing ??= !!resumable && decision.approved && missing.length > 0;
      const omitted = new Set(missing.map(f => f.scopeKey || f.key));
      if (omitted.size) {
        if (!allowMissing) conflict('Resolve missing files or explicitly choose a partial import.');
        const resolutions = db.prepare('SELECT resolution FROM files WHERE job=? AND resolution IS NOT NULL')
          .all(id);
        if (resolutions.some((row) => omitted.has(String(row.resolution)))) {
          conflict('Rescan the located files before importing.');
        }
      }
      if (
        db.prepare(
          'SELECT path FROM files WHERE job=? AND needed=1 AND sha IS NULL LIMIT 1',
        ).get(id)
      ) conflict('Upload the remaining files before importing.');
    }
    const files = db.prepare(
      'SELECT path,size FROM files WHERE job=? AND resolution IS NULL',
    ).all(id);
    const resolved = db.prepare(
      'SELECT resolution,kind,path,size FROM files WHERE job=? AND resolution IS NOT NULL',
    ).all(id);
    const resolutions = Object.fromEntries(
      resolved.map(
        (f) => [String(f.resolution), {
          kind: f.kind,
          path: f.path,
          size: f.size,
        }],
      ),
    );
    // Freeze the setting at scan time, so imports and retries use the policy that produced the review.
    // A job reviewed by an older service retains the original skip-unless-requested behavior.
    const deduplicate = action === 'scan' ? Number(options.getDeduplicateImports?.() ?? true) : j.deduplicate_imports;
    const duplicateMode = action === 'import'
      ? j.duplicate_mode ?? (deduplicate === null ? requested.duplicateMode ?? 'skip' : deduplicate ? 'fill-missing' : 'skip')
      : null;
    if (requested.duplicateMode && duplicateMode !== requested.duplicateMode) {
      conflict('Duplicate handling is set by the library’s Deduplicate Imports preference.');
    }
    const duplicateReview = action === 'import' ? reviewedDuplicates(id) : undefined;
    clearWorkerScratch(id);
    const scratch = join(p.temp, 'worker');
    privateDir(scratch);
    atomicJson(p.manifest, {
      libraryMount: options.libraryMount,
      sourceSHA256,
      files,
      resolutions,
      ...(allowMissing ? { allowMissing: true } : {}),
      renameSourceFiles,
      duplicateMode: duplicateMode ?? undefined,
      deduplicateImports: deduplicate === null ? undefined : !!deduplicate,
      duplicateReview,
      reviewedGroups: j.reviewed_groups ? JSON.parse(j.reviewed_groups) : action === 'import' ? [] : null,
    });
    rmSync(p.report, { force: true });
    rmSync(p.report + '.summary.json', { force: true });
    // A failed or interrupted new scan must not leave an older review valid for starting an import.
    transaction(db, () => {
      // Older Web Libraries send their explicit choice with /start.
      if (decision && !decision.approved) saveApproval(id, decision);
      db.prepare(
        "UPDATE jobs SET phase=?,updated=unixepoch(),fault=NULL,duplicate_mode=?,deduplicate_imports=?,rename_source_files=coalesce(rename_source_files,?),inventory=CASE WHEN ?='scanning' THEN NULL ELSE inventory END WHERE id=?",
      ).run(phase, duplicateMode, deduplicate, renameSourceFiles === undefined ? null : Number(renameSourceFiles), phase, id);
    });
    const child = spawn(python, [
      script,
      action,
      '--source',
      p.source,
      '--data',
      dataDir,
      '--manifest',
      p.manifest,
      '--report',
      p.report,
      ...(options.script && !options.getVerifiedGroups ? [] : ['--group-channel']),
    ], {
      stdio: ['pipe','pipe','ignore'],
      env: {
        PATH: process.env.PATH,
        LANG: 'C.UTF-8',
        PYTHONDONTWRITEBYTECODE: '1',
        ZOTPUB_IMPORT_SCRATCH: scratch,
      },
    });
    workers.set(id, child);
    const channel = createInterface({input:child.stdout});
    child.stdin.on('error', () => {}); // The worker may exit during an access check.
    channel.on('line', async line => {
      if (line !== 'verify-groups' && !line.startsWith('verify-group ')) return;
      const match = /^verify-group ([1-9]\d*) ([1-9]\d*)$/.exec(line);
      const target = match ? {id:Number(match[1]), account:Number(match[2])} : undefined;
      let granted: GroupAccess | undefined;
      const reviewed:ReviewedGroup[] = JSON.parse(j.reviewed_groups || '[]');
      if (line === 'verify-groups' || (action === 'import' && target &&
          Number.isSafeInteger(target.id) && Number.isSafeInteger(target.account) &&
          reviewed.some(g=>g.id===target.id && g.account===target.account))) {
        try {
          granted = await options.getVerifiedGroups?.(target);
          if (target && granted) {
            const groups = granted.groups.filter(g=>g.id===target.id);
            granted = granted.account===target.account && groups.length===1 ? {account:target.account,groups} : undefined;
          }
        } catch { /* Unverified groups are skipped. */ }
      }
      if (!child.stdin.destroyed) child.stdin.write(JSON.stringify(granted ? {account:granted.account,
        groups:granted.groups.map(({id,name,read,write,filesRead,filesWrite,importRestriction}) => ({id,name,read,write,filesRead,filesWrite,importRestriction}))} : {}) + '\n');
    });
    const timer = setTimeout(
      () => child.kill('SIGKILL'),
      (action === 'scan' ? 30 : 1440) * 60_000,
    );
    timer.unref();
    let spawnFailed = false;
    child.once('error', () => {
      spawnFailed = true;
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (workers.get(id) !== child) return;
      workers.delete(id);
      if (closing) {
        maybeClose();
        return;
      }
      try {
        if (action === 'scan' || spawnFailed || code !== 0 || !existsSync(p.report)) clearWorkerScratch(id);
        if (spawnFailed || !existsSync(p.report)) {
          throw new Error('Worker unavailable.');
        }
        const compact = p.report + '.summary.json';
        const useCompact = action === 'import' && code === 0 && existsSync(compact);
        const result = obj(JSON.parse(readFileSync(useCompact ? compact : p.report, 'utf8')));
        if (code !== 0 || result.error) {
          failWorker(
            id,
            text(result.code) || 'import_failed',
            text(result.error) || 'Import failed.',
          );
          return;
        }
        if (action === 'scan') finishScan(id, result);
        else finishImport(id, result);
      } catch {
        failWorker(
          id,
          'import_failed',
          'Unable to complete the import. Check the source and retry.',
        );
      }
    });
  }
  function maybeClose() {
    if (closing && !requests && !workers.size && !closed) {
      closed = true;
      db.close();
    }
  }
  function stop() {
    if (closing) return;
    closing = true;
    for (const [id, process] of workers) {
      failWorker(
        id,
        'interrupted',
        'The service stopped. Retry the operation.',
      );
      process.kill('SIGTERM');
    }
    maybeClose();
  }
  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<boolean> {
    if (path !== BASE && !path.startsWith(BASE + '/')) return false;
    if (closing) {
      reply(res, 503, {
        error: 'Import service is restarting.',
        code: 'unavailable',
      });
      return true;
    }
    requests++;
    try {
      const url = new URL(req.url || path, 'http://localhost'),
        parts = path.slice(BASE.length + 1).split('/'),
        method = req.method || 'GET';
      if (path === BASE) {
        if (method === 'GET') {
          reply(res, 200, {
            jobs: (db.prepare(
              'SELECT * FROM jobs ORDER BY updated DESC,created DESC',
            ).all() as Job[]).map(summary),
          });
        } else if (method === 'POST') {
          const b = await readJsonObject(
            req,
            Math.min(128 * 1024 ** 2, Math.max(32 * 1024 ** 2, maxEntries * 256)),
          );
          reply(res, 201, create(b.folder, b.files));
        } else throw new Problem(405, 'method', 'Unsupported method.');
        return true;
      }
      const [id, op, key] = parts, j = job(id);
      if (cancelling.has(id)) conflict('The job is being discarded.');
      if (parts.length === 1 && method === 'GET') {
        reply(res, 200, state(id, url.searchParams.get('poll') === '1'));
      } else if (parts.length === 1 && method === 'DELETE') {
        await cancel(j);
        reply(res, 204);
      } else if (parts.length === 2 && op === 'approve' && method === 'POST') {
        const requested = await importOptions(req);
        transaction(db, () => approve(id, requested));
        reply(res, 200, state(id));
      } else if (parts.length === 2 && op === 'duplicates' && method === 'GET') {
        if (!j.inventory) conflict('Scan the source before reviewing duplicates.');
        const offset = Number(url.searchParams.get('start') || 0);
        if (!Number.isSafeInteger(offset) || offset < 0) return bad('Invalid duplicate offset.');
        const records = db.prepare('SELECT detail FROM job_duplicates WHERE job=? ORDER BY source LIMIT 20 OFFSET ?')
          .all(id, offset).map(row => JSON.parse(String(row.detail)));
        reply(res, 200, { total: Number(countDuplicates.get(id)!.n), records, start: offset });
      } else if (parts.length === 2 && op === 'report' && method === 'GET') {
        if (j.phase !== 'done') {
          conflict('The report is available after verification.');
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Disposition': 'attachment; filename="zotero-import-report.json"',
          'Cache-Control': 'no-store',
        });
        await pipeline(createReadStream(paths(id).report), res);
      } else if (
        parts.length === 2 && method === 'POST' &&
        (op === 'scan' || op === 'start')
      ) {
        if (op === 'scan') start(id, 'scan');
        else start(id, 'import', await importOptions(req));
        reply(res, 202, state(id));
      } else if (parts.length === 2 && op === 'file' && method === 'PUT') {
        const path = safePath(url.searchParams.get('path'));
        const f = db.prepare(
          'SELECT size,needed,resolution FROM files WHERE job=? AND path=?',
        ).get(id, path);
        if (!f || (path !== 'zotero.sqlite' && (!f.needed || f.resolution))) {
          throw new Problem(
            403,
            'unexpected_file',
            'This file was not requested by the import.',
          );
        }
        await put(req, j, path, Number(f.size));
        reply(res, 204);
      } else if (
        parts.length === 3 && op === 'resolutions' && /^(?:g[1-9]\d{0,15}\.)?[A-Z0-9]{8}$/.test(key) &&
        method === 'PUT'
      ) {
        ensureSourcePhase(j);
        const f = (JSON.parse(j.missing) as Missing[]).find((f) => (f.scopeKey || f.key) === key);
        const name = safePath(url.searchParams.get('name')),
          kind = url.searchParams.get('kind');
        if (!f || kind !== f.kind || name.includes('/')) {
          return bad('Unexpected attachment resolution.');
        }
        if (
          name !==
            (kind === 'webdav' ? f.key + '.zip' : basename(f.name).normalize('NFC'))
        ) {
          return bad(
            'The selected file does not match the expected attachment name.',
          );
        }
        const header = req.headers['content-length'] ??
          url.searchParams.get('size');
        if (header === null || !/^\d+$/.test(header)) {
          throw new Problem(411, 'length', 'Supply the resolution size.');
        }
        const bytes = number(
          Number(header),
          GiB,
          'Resolution exceeds the size limit.',
        );
        const path = 'resolutions/' + key +
          (kind === 'webdav' ? '.zip' : '.file');
        await put(req, j, path, bytes, { key, kind });
        reply(res, 204);
      } else throw new Problem(404, 'not_found', 'Unknown import operation.');
    } catch (e) {
      if (!res.headersSent && !res.destroyed) {
        const known = e instanceof Problem || e instanceof BodyError;
        if (!known) {
          console.error('Directory import request failed:', (e as Error).name);
        }
        reply(res, known ? e.status : 500, {
          error: known ? e.message : 'The import operation failed.',
          code: known ? e.code : 'internal',
        });
      }
    } finally {
      requests--;
      maybeClose();
    }
    return true;
  }
  return { handle, close: stop };
}
