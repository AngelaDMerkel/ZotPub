CREATE TABLE IF NOT EXISTS web_file_data (
  key TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
  data TEXT NOT NULL CHECK(json_valid(data))
);
