ALTER TABLE messages ADD COLUMN client_id TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX messages_client_id_unique ON messages (client_id);
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN dispatch_attempts INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN last_dispatch_at INTEGER;
