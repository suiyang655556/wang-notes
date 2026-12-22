// A private one-to-one chat between the owner and their assistant.
//
// Owner sends a message -> stored in `messages` -> ctx.agent.spawnTask
// wakes the assistant (with recent history and attachment info) -> the
// assistant calls receiveReply to write its reply back. Images are looked
// at once via inference at send time and the description travels with the
// task; originals live in blobs and the task carries the disk path so the
// assistant can read the real file when needed. The assistant can also
// proactively post via sendAssistantMessage.
//
// Names, avatar text, speaking style and any personal background come from
// ./config (generic placeholder defaults) — nothing personal is hardcoded
// here.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq } from "drizzle-orm";
import { CHAT_CONFIG, MAX_ATTACHMENT_BYTES, isAllowedAttachmentMime } from "./config";
import * as schema from "./schema";

const MAX_TEXT = 4000;
const MAX_REPLY_TEXT = 8000;
// ~20MB file -> ~27M base64 chars.
const MAX_B64 = 28_000_000;
const HISTORY_FOR_AGENT = 20;
// Auto-recovery for the reply task: if it dies or gets stuck, listMessages
// re-dispatches it on its own up to this many spawns before giving up and
// asking the user to tap retry. Spawns are also spaced out so a flapping task
// can't spin in a tight loop.
const MAX_DISPATCH_ATTEMPTS = 6;
const MIN_REDISPATCH_GAP_MS = 25_000;
const STUCK_AFTER_MS = 6 * 60_000;

const attachmentSchema = z.object({
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(128),
  dataBase64: z.string().min(1).max(MAX_B64),
});

const messageSchema = z.object({
  id: z.number(),
  role: z.enum(["user", "assistant"]),
  kind: z.enum(["text", "image", "file"]),
  text: z.string().nullable(),
  url: z.string().nullable(),
  fileName: z.string().nullable(),
  mimeType: z.string().nullable(),
  fileSize: z.number().nullable(),
  status: z.enum(["sent", "pending", "replied", "failed"]),
  clientId: z.string().nullable(),
  createdAt: z.string(),
});

type MessageRow = typeof schema.messages.$inferSelect;

function isOwnerOrAgent(ctx: Ctx): boolean {
  const v = ctx.viewer;
  return Boolean(v && (v.isOwner || ("delegate" in v && v.delegate === "agent")));
}

function assertOwner(ctx: Ctx) {
  if (!isOwnerOrAgent(ctx)) {
    throw new Error("这个聊天只有主人和助手能用。");
  }
}

function safeFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|]/g, "_").trim();
  return cleaned || "file";
}

async function storeAttachment(
  ctx: Ctx,
  att: z.infer<typeof attachmentSchema>,
): Promise<{ blobKey: string; fileSize: number; bytes: Uint8Array }> {
  if (!isAllowedAttachmentMime(att.mimeType)) {
    throw new Error(
      `不支持的文件类型（${att.mimeType}）。能发图片、PDF、文档、表格、压缩包、音频、视频和文本文件。`,
    );
  }
  const binary = atob(att.dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (bytes.byteLength === 0) throw new Error("文件是空的，没发出去。");
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error("文件超过 20MB，太大了，压缩一下再发。");
  }
  const blobKey = `chat/${crypto.randomUUID()}/${safeFileName(att.fileName)}`;
  await ctx.blobs.put(blobKey, bytes, { contentType: att.mimeType });
  return { blobKey, fileSize: bytes.byteLength, bytes };
}

// Blob bytes live at <spaceDir>/blobs/objects/<sha256(key)[:2]>/<sha256(key)>.
// Giving the assistant that path lets it read the original file (PDF, doc, zip, ...).
async function blobDiskPath(ctx: Ctx, blobKey: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(blobKey));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${ctx.spaceDir}/blobs/objects/${hex.slice(0, 2)}/${hex}`;
}

function isTextLike(mimeType: string, fileName: string): boolean {
  if (mimeType.startsWith("text/")) return true;
  if (["application/json", "application/xml", "application/javascript"].includes(mimeType)) return true;
  return /\.(txt|md|json|csv|log|xml|ya?ml|toml|ini|bat|sh|py|js|ts|html|css)$/i.test(fileName);
}

// Capture what the assistant needs to understand the attachment up front:
// a vision description for jpeg/png, a text excerpt for text files.
async function attachmentNote(
  ctx: Ctx,
  att: z.infer<typeof attachmentSchema>,
  bytes: Uint8Array,
): Promise<string | null> {
  if (att.mimeType === "image/jpeg" || att.mimeType === "image/png") {
    if (bytes.byteLength > 10 * 1024 * 1024) return null;
    try {
      const out = await ctx.inference.complete(
        "仔细看这张图片，用中文描述：画面里有什么、所有文字逐字抄下来、关键数字和细节不要漏。只描述看到的，不要猜测图片之外的事。",
        {
          schema: z.object({ text: z.string() }),
          images: [{ dataBase64: att.dataBase64, mimeType: att.mimeType, filename: att.fileName }],
          timeout_secs: 30,
        },
      );
      return `图片内容：${out.text}`;
    } catch {
      return null;
    }
  }
  if (isTextLike(att.mimeType, att.fileName)) {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes.slice(0, 64 * 1024));
    const excerpt = text.slice(0, 6000);
    return `文件内容${text.length > excerpt.length ? "（节选）" : ""}：\n${excerpt}`;
  }
  return null;
}

function formatSize(n: number | null): string {
  if (n == null) return "未知大小";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function historyLine(m: MessageRow): string {
  const who = m.role === "user" ? CHAT_CONFIG.userName : CHAT_CONFIG.assistantName;
  const parts: string[] = [];
  if (m.kind === "image") parts.push(`[图片 ${m.fileName ?? ""}]`);
  if (m.kind === "file") parts.push(`[文件 ${m.fileName ?? ""} ${formatSize(m.fileSize)}]`);
  if (m.text) parts.push(m.text.slice(0, 500));
  return `${who}：${parts.join(" ")}`;
}

async function buildAgentPrompt(ctx: Ctx, current: MessageRow, replyToken: string): Promise<string> {
  const db = ctx.db<typeof schema>();
  const recent = await db
    .select()
    .from(schema.messages)
    .orderBy(desc(schema.messages.id))
    .limit(HISTORY_FOR_AGENT + 1);
  const history = recent
    .filter((m) => m.id !== current.id)
    .slice(0, HISTORY_FOR_AGENT)
    .reverse()
    .map(historyLine)
    .join("\n");

  const attachmentLines: string[] = [];
  if (current.blobKey) {
    const path = await blobDiskPath(ctx, current.blobKey);
    attachmentLines.push(
      `附件：${current.fileName ?? "文件"}（${current.mimeType ?? "未知类型"}，${formatSize(current.fileSize)}）`,
      `原文件在磁盘上：${path}（没有扩展名，需要读原文件时先 cp 到 /tmp 并加上正确扩展名再读）`,
    );
    if (current.note) attachmentLines.push(current.note);
  }

  const { userName, assistantName, userBackground, assistantStyle } = CHAT_CONFIG;
  return [
    `你是${assistantName}，${userName}的搭档。${userName}刚在你们自己的聊天软件里给你发了消息。你要在这里回复，不要在主聊天里回。`,
    "",
    `回复方式：调用 artifact.invoke_action，slug="${ctx.slug}"，action_name="receiveReply"，args={"replyToId": ${current.id}, "token": "${replyToken}", "text": "你的回复"}。token 必须原样带上。只调用一次。`,
    `如果要发文件或图片给${userName}，在 args 里加 "attachment": {"fileName": "文件名", "mimeType": "类型", "dataBase64": {"$file": "文件绝对路径"}}，text 里写一句说明。`,
    "",
    `说话方式：${assistantStyle}`,
    // Personal background is opt-in via config.userBackground;
    // with the generic default this line is omitted entirely.
    ...(userBackground
      ? [`关于${userName}（需要时用，不要每条都提）：${userBackground}`]
      : []),
    "",
    history ? `最近对话：\n${history}` : "这是这个聊天里的第一条消息。",
    "",
    `${userName}刚发的：${current.text ? current.text : current.kind === "image" ? "[图片]" : "[文件]"}`,
    ...attachmentLines,
  ].join("\n");
}

async function dispatchToAgent(ctx: Ctx, message: MessageRow): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  // Single-use reply token, minted fresh per dispatch: only the task this
  // spawn creates can reply, and receiveReply clears it on success. If the
  // spawn fails, the token is cleared below so no live credential is left
  // sitting on a message with no task behind it.
  const replyToken = crypto.randomUUID();
  const attempts = message.dispatchAttempts + 1;
  try {
    // Claim the attempt before spawning: a concurrent listMessages watchdog
    // sees the fresh lastDispatchAt and won't spawn a second task.
    await db
      .update(schema.messages)
      .set({
        replyToken,
        status: "pending",
        dispatchAttempts: attempts,
        lastDispatchAt: new Date(),
      })
      .where(eq(schema.messages.id, message.id));
    const prompt = await buildAgentPrompt(ctx, message, replyToken);
    const result = await ctx.agent.spawnTask(prompt, {
      expectsAction: "receiveReply",
      dedupeKey: `liao-tian-msg-${message.id}-try-${attempts}`,
      allowParallel: false,
    });
    if (result.ok) {
      await db
        .update(schema.messages)
        .set({ taskId: result.taskId, status: "pending" })
        .where(eq(schema.messages.id, message.id));
      return true;
    }
    // Spawn refused: leave it pending with no live task — the watchdog in
    // listMessages re-dispatches automatically until the attempt cap.
    await db
      .update(schema.messages)
      .set({
        taskId: null,
        replyToken: null,
        status: attempts >= MAX_DISPATCH_ATTEMPTS ? "failed" : "pending",
      })
      .where(eq(schema.messages.id, message.id));
    return false;
  } catch {
    await db
      .update(schema.messages)
      .set({
        taskId: null,
        replyToken: null,
        status: attempts >= MAX_DISPATCH_ATTEMPTS ? "failed" : "pending",
      })
      .where(eq(schema.messages.id, message.id))
      .catch(() => undefined);
    return false;
  }
}

async function toClientMessage(ctx: Ctx, m: MessageRow): Promise<z.infer<typeof messageSchema>> {
  let url: string | null = null;
  if (m.blobKey) {
    url = await ctx.blobs.getUrl(m.blobKey).catch(() => null);
  }
  return {
    id: m.id,
    role: m.role,
    kind: m.kind,
    text: m.text,
    url,
    fileName: m.fileName,
    mimeType: m.mimeType,
    fileSize: m.fileSize,
    status: m.status,
    clientId: m.clientId,
    createdAt: m.createdAt.toISOString(),
  };
}

export const Actions = {
  listMessages: defineAction({
    description: "列出聊天记录（最近的在最后），并检查等回复的消息任务是否已失败。",
    request: z.object({
      limit: z.number().int().positive().max(300).default(120),
    }),
    response: z.object({
      messages: z.array(messageSchema),
      pending: z.boolean(),
      locked: z.boolean(),
      // Display names/avatar text from config, so the client renders the
      // same personalization the prompt uses.
      names: z.object({
        user: z.string(),
        assistant: z.string(),
        userAvatar: z.string(),
        assistantAvatar: z.string(),
      }),
    }),
    async handler(ctx, args) {
      const names = {
        user: CHAT_CONFIG.userName,
        assistant: CHAT_CONFIG.assistantName,
        userAvatar: CHAT_CONFIG.userAvatarText,
        assistantAvatar: CHAT_CONFIG.assistantAvatarText,
      };
      // Guests get a locked shell, never the history.
      if (!isOwnerOrAgent(ctx)) {
        return { messages: [], pending: false, locked: true, names };
      }
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.messages)
        .orderBy(desc(schema.messages.id))
        .limit(args.limit);
      const ordered = rows.reverse();

      // Watchdog: a pending message whose reply task died, never spawned,
      // or has been stuck too long gets re-dispatched automatically — the user
      // should never have to tap retry just because a connection dropped.
      // Only the oldest pending message is eligible (tasks run serially, so
      // newer ones may legitimately be queued behind it), spawns are spaced
      // out, and after MAX_DISPATCH_ATTEMPTS it honestly becomes "failed".
      const oldestPending = ordered.find((m) => m.status === "pending");
      if (oldestPending) {
        const m = oldestPending;
        const now = Date.now();
        const lastDispatch = m.lastDispatchAt?.getTime() ?? m.createdAt.getTime();
        const sinceDispatch = now - lastDispatch;
        let needsRedispatch = false;
        if (!m.taskId) {
          // Stored but no live task (spawn refused, or the send request was
          // cut off mid-flight after the row landed).
          needsRedispatch = sinceDispatch > MIN_REDISPATCH_GAP_MS;
        } else if (sinceDispatch > 40_000) {
          const st = await ctx.agent.status(m.taskId).catch(() => null);
          if (!st) {
            needsRedispatch = sinceDispatch > STUCK_AFTER_MS;
          } else {
            const dead =
              st.status === "failed" ||
              st.status === "not_found" ||
              (st.status === "completed" && st.returnContractStatus === "unsatisfied");
            needsRedispatch = dead || sinceDispatch > STUCK_AFTER_MS;
          }
        }
        if (needsRedispatch && sinceDispatch > MIN_REDISPATCH_GAP_MS) {
          if (m.dispatchAttempts >= MAX_DISPATCH_ATTEMPTS) {
            await db
              .update(schema.messages)
              .set({ status: "failed", replyToken: null })
              .where(eq(schema.messages.id, m.id));
            m.status = "failed";
            ctx.invalidateQueries();
          } else {
            await dispatchToAgent(ctx, m);
            ctx.invalidateQueries();
          }
        }
      }

      return {
        messages: await Promise.all(ordered.map((m) => toClientMessage(ctx, m))),
        pending: ordered.some((m) => m.status === "pending"),
        locked: false,
        names,
      };
    },
  }),

  sendMessage: defineAction({
    description: "用户发一条消息（文字和/或图片/文件），存下来并叫醒助手回复。",
    request: z.object({
      text: z.string().max(MAX_TEXT).default(""),
      attachment: attachmentSchema.optional(),
      // Idempotency key from the client's outbox: retrying a send whose
      // response was lost returns the stored message, never a duplicate.
      clientId: z.string().min(1).max(64).optional(),
    }),
    response: z.object({
      id: z.number(),
      dispatched: z.boolean(),
    }),
    async handler(ctx, args) {
      assertOwner(ctx);
      const text = args.text.trim();
      if (!text && !args.attachment) throw new Error("消息是空的。");
      const db = ctx.db<typeof schema>();

      if (args.clientId) {
        const [existing] = await db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.clientId, args.clientId))
          .limit(1);
        if (existing) {
          return { id: existing.id, dispatched: existing.status !== "failed" };
        }
      }

      let blobKey: string | null = null;
      let fileSize: number | null = null;
      let storedBytes: Uint8Array | null = null;
      if (args.attachment) {
        const stored = await storeAttachment(ctx, args.attachment);
        blobKey = stored.blobKey;
        fileSize = stored.fileSize;
        storedBytes = stored.bytes;
      }

      const kind = args.attachment
        ? args.attachment.mimeType.startsWith("image/")
          ? "image"
          : "file"
        : "text";
      // Insert FIRST, before the (slow) image-description inference: once
      // the row lands, the message survives any dropped connection and the
      // watchdog guarantees the assistant eventually gets called for it.
      const [inserted] = await db
        .insert(schema.messages)
        .values({
          role: "user",
          kind,
          text: text || null,
          blobKey,
          fileName: args.attachment ? safeFileName(args.attachment.fileName) : null,
          mimeType: args.attachment?.mimeType ?? null,
          fileSize,
          status: "pending",
          clientId: args.clientId ?? null,
        })
        .returning();
      if (!inserted) throw new Error("消息没存上，再发一次。");
      ctx.invalidateQueries();

      if (args.attachment && storedBytes) {
        const note = await attachmentNote(ctx, args.attachment, storedBytes);
        if (note) {
          await db
            .update(schema.messages)
            .set({ note })
            .where(eq(schema.messages.id, inserted.id));
          inserted.note = note;
        }
      }

      const dispatched = await dispatchToAgent(ctx, inserted);
      ctx.invalidateQueries();
      return { id: inserted.id, dispatched };
    },
  }),

  retryMessage: defineAction({
    description: "把一条没等到回复的消息重新发给助手。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ dispatched: z.boolean() }),
    async handler(ctx, args) {
      assertOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, args.id))
        .limit(1);
      if (!row || row.role !== "user") throw new Error("这条消息找不到了。");
      if (row.status === "replied") return { dispatched: true };
      // Manual retry resets the auto-recovery budget.
      await db
        .update(schema.messages)
        .set({ status: "pending", taskId: null, dispatchAttempts: 0, lastDispatchAt: null })
        .where(eq(schema.messages.id, row.id));
      const dispatched = await dispatchToAgent(ctx, {
        ...row,
        status: "pending",
        taskId: null,
        dispatchAttempts: 0,
        lastDispatchAt: null,
      });
      ctx.invalidateQueries();
      return { dispatched };
    },
  }),

  receiveReply: defineAction({
    description:
      "助手回复用户的消息时调用：把回复（文字和/或图片/文件）写进聊天记录。replyToId 是用户那条消息的 id，token 是任务里给的暗号，必须原样带上。",
    request: z.object({
      replyToId: z.number().int().positive(),
      token: z.string().max(128).optional(),
      text: z.string().max(MAX_REPLY_TEXT).default(""),
      attachment: attachmentSchema.optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      id: z.number().nullable(),
      duplicate: z.boolean(),
    }),
    async handler(ctx, args) {
      // A task callback may arrive without a viewer; the per-message token
      // (only ever handed to the spawned agent task) validates it. A present
      // non-owner viewer is rejected outright.
      if (ctx.viewer && !isOwnerOrAgent(ctx)) {
        throw new Error("这个聊天只有主人和助手能用。");
      }
      const text = args.text.trim();
      if (!text && !args.attachment) throw new Error("回复是空的。");
      const db = ctx.db<typeof schema>();
      const [target] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, args.replyToId))
        .limit(1);
      if (!target || target.role !== "user") {
        throw new Error("replyToId 对应的消息不存在。");
      }
      // Already replied: a duplicate/late call is a no-op. Checked before
      // the token because a successful reply clears the (single-use) token,
      // so the duplicate call can no longer present a valid one. This
      // branch writes nothing and returns no data.
      if (target.status === "replied") {
        return { ok: true, id: null, duplicate: true };
      }
      if (!target.replyToken || args.token !== target.replyToken) {
        throw new Error("回复暗号不对，这条回复不收。");
      }

      let blobKey: string | null = null;
      let fileSize: number | null = null;
      if (args.attachment) {
        const stored = await storeAttachment(ctx, args.attachment);
        blobKey = stored.blobKey;
        fileSize = stored.fileSize;
      }
      const kind = args.attachment
        ? args.attachment.mimeType.startsWith("image/")
          ? "image"
          : "file"
        : "text";
      const [inserted] = await db
        .insert(schema.messages)
        .values({
          role: "assistant",
          kind,
          text: text || null,
          blobKey,
          fileName: args.attachment ? safeFileName(args.attachment.fileName) : null,
          mimeType: args.attachment?.mimeType ?? null,
          fileSize,
          status: "sent",
          replyToId: target.id,
        })
        .returning();
      // Single-use token: cleared as soon as the reply lands.
      await db
        .update(schema.messages)
        .set({ status: "replied", replyToken: null })
        .where(eq(schema.messages.id, target.id));
      ctx.invalidateQueries();
      return { ok: true, id: inserted?.id ?? null, duplicate: false };
    },
  }),

  sendAssistantMessage: defineAction({
    description:
      "助手主动往聊天里发一条消息（文字和/或图片/文件），不对应用户的某条消息时用这个。",
    request: z.object({
      text: z.string().max(MAX_REPLY_TEXT).default(""),
      attachment: attachmentSchema.optional(),
    }),
    response: z.object({ ok: z.boolean(), id: z.number().nullable() }),
    async handler(ctx, args) {
      assertOwner(ctx);
      const text = args.text.trim();
      if (!text && !args.attachment) throw new Error("消息是空的。");
      const db = ctx.db<typeof schema>();
      let blobKey: string | null = null;
      let fileSize: number | null = null;
      if (args.attachment) {
        const stored = await storeAttachment(ctx, args.attachment);
        blobKey = stored.blobKey;
        fileSize = stored.fileSize;
      }
      const kind = args.attachment
        ? args.attachment.mimeType.startsWith("image/")
          ? "image"
          : "file"
        : "text";
      const [inserted] = await db
        .insert(schema.messages)
        .values({
          role: "assistant",
          kind,
          text: text || null,
          blobKey,
          fileName: args.attachment ? safeFileName(args.attachment.fileName) : null,
          mimeType: args.attachment?.mimeType ?? null,
          fileSize,
          status: "sent",
        })
        .returning();
      ctx.invalidateQueries();
      return { ok: true, id: inserted?.id ?? null };
    },
  }),

  deleteMessage: defineAction({
    description: "删掉一条聊天记录（连同它的图片/文件）。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      assertOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, args.id))
        .limit(1);
      if (row?.blobKey) await ctx.blobs.delete(row.blobKey).catch(() => undefined);
      await db.delete(schema.messages).where(eq(schema.messages.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  clearHistory: defineAction({
    description: "清空全部聊天记录和里面的图片/文件。",
    request: z.object({}),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx) {
      assertOwner(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.messages)
        .orderBy(asc(schema.messages.id));
      for (const row of rows) {
        if (row.blobKey) await ctx.blobs.delete(row.blobKey).catch(() => undefined);
      }
      await db.delete(schema.messages);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
} satisfies ActionsModule;
