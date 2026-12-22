DROP TABLE IF EXISTS entry_details;
--> statement-breakpoint
DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT,
  blob_key TEXT,
  file_name TEXT,
  mime_type TEXT,
  file_size INTEGER,
  status TEXT NOT NULL DEFAULT 'sent',
  note TEXT,
  reply_to_id INTEGER,
  task_id TEXT,
  created_at INTEGER NOT NULL
);
