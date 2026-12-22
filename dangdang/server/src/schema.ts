import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const messages = sqliteTable("messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  role: text("role", { enum: ["user", "assistant"] }).notNull(),
  kind: text("kind", { enum: ["text", "image", "file"] }).notNull(),
  text: text("text"),
  blobKey: text("blob_key"),
  fileName: text("file_name"),
  mimeType: text("mime_type"),
  fileSize: integer("file_size"),
  // user messages: pending (waiting for the assistant) -> replied | failed; assistant: sent
  status: text("status", { enum: ["sent", "pending", "replied", "failed"] })
    .notNull()
    .default("sent"),
  // Internal: image description / text-file excerpt captured at send time,
  // so a retry can rebuild the agent prompt without re-reading the blob.
  note: text("note"),
  // Secret handed only to the spawned agent task; receiveReply must present
  // it, so a caller without a viewer (task callback) is still validated.
  replyToken: text("reply_token"),
  replyToId: integer("reply_to_id"),
  taskId: text("task_id"),
  // Client-generated id for user messages: a resend after a dropped
  // connection carries the same clientId, so the server returns the
  // already-stored message instead of inserting a duplicate.
  clientId: text("client_id").unique(),
  // How many times we have spawned an agent task for this message, and
  // when the last spawn happened. The watchdog in listMessages uses these
  // to re-dispatch dead/stuck reply tasks automatically (with a cap).
  dispatchAttempts: integer("dispatch_attempts").notNull().default(0),
  lastDispatchAt: integer("last_dispatch_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
