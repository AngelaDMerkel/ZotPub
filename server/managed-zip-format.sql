-- Created lazily when recording transfer metadata for a ZIP.
CREATE TABLE IF NOT EXISTS zotero_zip_formats (
  id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE, primaryPath TEXT, contentType TEXT
);
