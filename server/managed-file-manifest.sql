-- Managed file schema v1, shared by the service and Desktop workers. Each
-- catalog has its own version. Existing v0 tables and paths remain in place.
CREATE TABLE IF NOT EXISTS zotpub_file_manifest_schema (
  id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL
);
INSERT OR IGNORE INTO zotpub_file_manifest_schema VALUES(1,1);

CREATE TABLE IF NOT EXISTS zotero_pdf_bundles (
  id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
  primary_path TEXT NOT NULL, path TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, primary_md5 TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS zotero_pdf_working (
  id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE, primary_path TEXT NOT NULL,
  source_sha256 TEXT NOT NULL, source_md5 TEXT NOT NULL, source_tree TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS zotero_pdf_members (
  id TEXT NOT NULL REFERENCES zotero_pdf_working(id) ON DELETE CASCADE, member TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, PRIMARY KEY(id,member)
);
CREATE TABLE IF NOT EXISTS zotero_pdf_directories (
  id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE, path TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS web_pending_unlinks(path TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS web_unlink_identities (
  path TEXT PRIMARY KEY REFERENCES web_pending_unlinks(path) ON DELETE CASCADE, identity TEXT NOT NULL
);

-- Expose every claim, even when an earlier catalog assigned a path twice.
-- Consumers check physical existence separately. A missing file still has an owner.
CREATE VIEW IF NOT EXISTS managed_file_paths(id,role,path,member) AS
  SELECT id,'primary',path,NULL FROM attachments
  UNION ALL SELECT id,'companion',path,member FROM zotero_pdf_members
  UNION ALL SELECT id,'archive',path,NULL FROM zotero_pdf_bundles;

-- Publish an already verified working copy as a single statement inside the
-- caller's transaction. Protocol-specific preconditions and receipts stay there.
CREATE TEMP VIEW IF NOT EXISTS library_bundle_write(
  id,primary_path,source_sha256,source_md5,source_tree,directory,members
) AS SELECT NULL,NULL,NULL,NULL,NULL,NULL,NULL WHERE 0;
CREATE TEMP TRIGGER IF NOT EXISTS library_publish_bundle INSTEAD OF INSERT ON library_bundle_write BEGIN
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM attachments WHERE id=NEW.id)
      THEN RAISE(ABORT,'Attachment no longer exists')
    WHEN json_type(NEW.members) IS NOT 'array'
      THEN RAISE(ABORT,'Invalid attachment members')
    WHEN EXISTS (SELECT 1 FROM zotero_pdf_directories WHERE id=NEW.id AND path<>NEW.directory)
      THEN RAISE(ABORT,'Attachment directory changed')
    WHEN EXISTS (SELECT 1 FROM json_each(NEW.members) m
      WHERE m.value->>'$.member'=NEW.primary_path
        OR EXISTS (SELECT 1 FROM managed_file_paths p WHERE p.path=m.value->>'$.path'))
      THEN RAISE(ABORT,'Attachment member conflicts with a registered file')
  END;
  INSERT INTO zotero_pdf_directories(id,path) VALUES(NEW.id,NEW.directory) ON CONFLICT(id) DO NOTHING;
  INSERT INTO zotero_pdf_working(id,primary_path,source_sha256,source_md5,source_tree)
    VALUES(NEW.id,NEW.primary_path,NEW.source_sha256,NEW.source_md5,NEW.source_tree);
  INSERT INTO zotero_pdf_members(id,member,path,sha256)
    SELECT NEW.id,value->>'$.member',value->>'$.path',value->>'$.sha256' FROM json_each(NEW.members);
END;
