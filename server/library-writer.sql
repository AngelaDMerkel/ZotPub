-- Shared catalog definitions and connection-local writes for the server and Desktop worker.
-- Callers hold the write transaction across their records, files and retry receipts.
CREATE TABLE IF NOT EXISTS zotero_sync_preserved_items(key TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS web_file_data(key TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,data TEXT NOT NULL CHECK(json_valid(data)));
CREATE VIEW IF NOT EXISTS web_attachment_owners AS
  SELECT a.id, a.item_id AS stored_owner, a.path,
    CASE WHEN json_type(f.data,'$.parentItem') IS NOT NULL
           THEN coalesce(nullif(nullif(json_extract(f.data,'$.parentItem'),0),''),a.id)
         WHEN json_type(i.data,'$.parentItem') IS NOT NULL
           THEN coalesce(nullif(nullif(json_extract(i.data,'$.parentItem'),0),''),a.id)
         ELSE a.item_id END AS owner,
    coalesce(json_extract(f.data,'$.deleted'),json_extract(i.data,'$.deleted'),0) AS deleted
  FROM attachments a LEFT JOIN items i ON i.id=a.id LEFT JOIN web_file_data f ON f.key=a.id;

CREATE TEMP VIEW library_item_write(id, data, updated, creating, collections) AS
  SELECT NULL, NULL, NULL, NULL, NULL WHERE 0;
CREATE TEMP TRIGGER library_write_item INSTEAD OF INSERT ON library_item_write BEGIN
  SELECT CASE
    WHEN NEW.creating IS NULL OR NEW.creating NOT IN (0, 1) THEN RAISE(ABORT, 'Invalid item write')
    WHEN NEW.id IS NULL OR NEW.id = '' THEN RAISE(ABORT, 'An item key is required')
    WHEN json_type(NEW.data, '$.itemType') IS NOT 'text' OR trim(NEW.data->>'$.itemType') = ''
      THEN RAISE(ABORT, 'An itemType is required')
    WHEN NEW.creating = 0 AND NOT EXISTS (SELECT 1 FROM items WHERE id=NEW.id)
      THEN RAISE(ABORT, 'Item no longer exists')
    WHEN NEW.data->>'$.parentItem' = NEW.id THEN RAISE(ABORT, 'Invalid parent item')
    WHEN NEW.data->>'$.itemType' = 'annotation' AND coalesce(NEW.data->>'$.parentItem','') IN ('',0)
      THEN RAISE(ABORT, 'An annotation requires a parent attachment')
    WHEN coalesce(NEW.data->>'$.parentItem','') NOT IN ('',0)
      AND NOT EXISTS (SELECT 1 FROM items WHERE id=NEW.id AND data->>'$.parentItem'=NEW.data->>'$.parentItem'
                          AND data->>'$.itemType'=NEW.data->>'$.itemType')
      AND NOT EXISTS (
        SELECT 1 FROM (
          SELECT coalesce(
            (SELECT data->>'$.itemType' FROM items WHERE id=NEW.data->>'$.parentItem'),
            (SELECT 'attachment' FROM attachments WHERE id=NEW.data->>'$.parentItem'),
            (SELECT 'note' FROM items i,json_each(i.data,'$.notes') n
               WHERE n.type='object' AND n.value->>'$.key'=NEW.data->>'$.parentItem' LIMIT 1)
          ) AS parent_type
        ) WHERE parent_type IS NOT NULL AND CASE NEW.data->>'$.itemType'
          WHEN 'annotation' THEN parent_type='attachment'
          WHEN 'note' THEN parent_type NOT IN ('note','annotation')
          WHEN 'attachment' THEN CASE WHEN NEW.data->>'$.linkMode'='embedded_image' THEN parent_type='note'
                                      ELSE parent_type NOT IN ('attachment','note','annotation') END
          ELSE 0 END
      ) THEN RAISE(ABORT, 'Invalid parent item')
    WHEN coalesce(NEW.data->>'$.parentItem','') NOT IN ('',0) AND json_array_length(NEW.collections) > 0
      THEN RAISE(ABORT, 'Child items cannot be added to collections')
    END;
  INSERT INTO items(id,data,updated) SELECT NEW.id,NEW.data,NEW.updated WHERE NEW.creating;
  UPDATE items SET data=NEW.data, updated=coalesce(NEW.updated,updated), version=version+1
    WHERE NOT NEW.creating AND id=NEW.id;
  DELETE FROM memberships WHERE item_id=NEW.id AND NEW.collections IS NOT NULL
    AND collection_id NOT IN (SELECT value FROM json_each(NEW.collections));
  INSERT OR IGNORE INTO library_membership_write(item_id,collection_id)
    SELECT NEW.id,value FROM json_each(NEW.collections);
END;

-- The import worker records filing that could not yet be applied. The live
-- item FK retires it on explicit deletion. Confirmed merges move it first.
CREATE TABLE IF NOT EXISTS zotero_directory_pending_memberships(
  scope TEXT NOT NULL, item TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, collection TEXT NOT NULL,
  PRIMARY KEY(scope,item,collection)
);
CREATE INDEX IF NOT EXISTS directory_pending_membership_item ON zotero_directory_pending_memberships(item);

CREATE TEMP VIEW library_membership_write(item_id,collection_id) AS SELECT NULL,NULL WHERE 0;
CREATE TEMP TRIGGER library_add_membership INSTEAD OF INSERT ON library_membership_write BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM items WHERE id=NEW.item_id AND
      coalesce(data->>'$.parentItem','') NOT IN ('',0))
    THEN RAISE(ABORT, 'Child items cannot be added to collections') END;
  INSERT OR IGNORE INTO memberships(item_id,collection_id) VALUES(NEW.item_id,NEW.collection_id);
END;

CREATE TEMP VIEW library_collection_write(id,name,parent_id,creating) AS SELECT NULL,NULL,NULL,NULL WHERE 0;
CREATE TEMP TRIGGER library_write_collection INSTEAD OF INSERT ON library_collection_write BEGIN
  INSERT INTO collections(id,name,parent_id) SELECT NEW.id,NEW.name,NEW.parent_id WHERE NEW.creating;
  UPDATE collections SET name=NEW.name,parent_id=NEW.parent_id WHERE id=NEW.id AND NOT NEW.creating;
END;

CREATE TEMP VIEW library_file_write(id,item_id,name,mime,path,creating) AS SELECT NULL,NULL,NULL,NULL,NULL,NULL WHERE 0;
CREATE TEMP TRIGGER library_write_file INSTEAD OF INSERT ON library_file_write BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM managed_file_paths WHERE path=NEW.path
      AND (role!='primary' OR id!=NEW.id))
    THEN RAISE(ABORT, 'Attachment path already registered') END;
  INSERT INTO attachments(id,item_id,name,mime,path)
    SELECT NEW.id,NEW.item_id,NEW.name,NEW.mime,NEW.path WHERE NEW.creating;
  UPDATE attachments SET item_id=NEW.item_id,name=NEW.name,mime=NEW.mime,path=NEW.path
    WHERE id=NEW.id AND NOT NEW.creating;
END;

-- A legacy file can have attachment bytes and metadata without its own item row.
CREATE TEMP VIEW library_file_metadata_write(id,data) AS SELECT NULL,NULL WHERE 0;
CREATE TEMP TRIGGER library_write_file_metadata INSTEAD OF INSERT ON library_file_metadata_write BEGIN
  INSERT INTO web_file_data(key,data) VALUES(NEW.id,NEW.data) ON CONFLICT(key) DO UPDATE SET data=excluded.data;
END;
