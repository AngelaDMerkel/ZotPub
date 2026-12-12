CREATE TABLE IF NOT EXISTS zotero_desktop_keys (
  kind TEXT, source TEXT, desktop TEXT NOT NULL,
  PRIMARY KEY(kind,source), UNIQUE(kind,desktop)
);
