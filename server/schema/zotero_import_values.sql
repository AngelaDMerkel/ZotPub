CREATE TABLE IF NOT EXISTS zotero_import_values (
  source TEXT, field TEXT, value TEXT,
  PRIMARY KEY(source,field,value)
);
