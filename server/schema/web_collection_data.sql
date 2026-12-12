CREATE TABLE IF NOT EXISTS web_collection_data (
  key TEXT PRIMARY KEY REFERENCES collections(id) ON DELETE CASCADE,
  data TEXT NOT NULL CHECK(json_valid(data))
);
