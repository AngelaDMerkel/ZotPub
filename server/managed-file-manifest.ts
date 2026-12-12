import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

const schema = readFileSync(new URL('./managed-file-manifest.sql', import.meta.url), 'utf8');
export const zipFormatSchema = readFileSync(new URL('./managed-zip-format.sql', import.meta.url), 'utf8');

export type ManagedMember = { member:string; path:string; sha256:string };
export type WorkingManifest = {
  primary_path:string; source_sha256:string; source_md5:string; source_tree:string;
  directory?:string; members:ManagedMember[];
};

export function initializeFileManifest(db: DatabaseSync) {
  db.exec('SAVEPOINT initialize_file_manifest');
  try {
    db.exec(schema);
    if (db.prepare('SELECT version FROM zotpub_file_manifest_schema WHERE id=1').get()?.version !== 1) {
      throw new Error('Unsupported managed file manifest version.');
    }
    db.exec('RELEASE initialize_file_manifest');
  } catch (error) {
    db.exec('ROLLBACK TO initialize_file_manifest; RELEASE initialize_file_manifest');
    throw error;
  }
}

export function publishWorkingManifest(db: DatabaseSync, key: string, data: WorkingManifest) {
  if (!db.isTransaction || !data.directory) throw new Error('Expected a working directory and an active file transaction.');
  db.prepare('INSERT INTO library_bundle_write VALUES(?,?,?,?,?,?,?)').run(
    key, data.primary_path, data.source_sha256, data.source_md5, data.source_tree,
    data.directory, JSON.stringify(data.members),
  );
}
