import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PERMANENT_ACTION_STATUSES, SpaceActionError } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { CHAT_DISPLAY, MAX_ATTACHMENT_BYTES, isAllowedAttachmentMime } from "../../server/src/display-config";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

type Message = ApiResponse<typeof api, "listMessages">["messages"][number];
type Names = ApiResponse<typeof api, "listMessages">["names"];

const FALLBACK_NAMES: Names = {
  user: CHAT_DISPLAY.userName,
  assistant: CHAT_DISPLAY.assistantName,
  userAvatar: CHAT_DISPLAY.userAvatarText,
  assistantAvatar: CHAT_DISPLAY.assistantAvatarText,
};

type Attachment = { fileName: string; mimeType: string; dataBase64: string };
type Staged = Attachment & { previewUrl: string | null; size: number };

// Outbox: every outgoing message lands here first and is only removed once
// the server copy shows up in the message list. A dropped connection just
// pauses the sender — it retries with backoff and on every reconnect /
// foreground signal, always with the same clientId, so the server can
// dedupe a send whose response was lost. Unsent items survive a page
// reload via localStorage (large attachments stay memory-only).
type OutboxItem = {
  clientId: string;
  text: string;
  attachment: Attachment | null;
  previewUrl: string | null;
  state: "queued" | "sending" | "acked" | "failed";
  error: string | null;
  createdAt: number;
};

const OUTBOX_KEY = "chat-outbox-v1";
const DRAFT_KEY = "chat-draft-v1";
// localStorage is ~5MB; keep the persisted outbox comfortably under it.
const MAX_PERSISTED_OUTBOX_CHARS = 3_500_000;
const EMOJIS = ["😀", "😂", "😊", "😍", "🤔", "😅", "😴", "🥱", "👍", "👌", "🙏", "💪", "🔥", "❤️", "🎉", "😭", "😡", "🤣", "😎", "🫡", "👀", "💤", "🍚", "☕"];

function formatSize(n: number | null): string {
  if (n == null) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function formatDivider(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const sameDay = d.toDateString() === now.toDateString();
  const yesterday = new Date(now.getTime() - 86400000).toDateString() === d.toDateString();
  if (sameDay) return hm;
  if (yesterday) return `昨天 ${hm}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

function guessMime(file: File): string {
  if (file.type) return file.type;
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    txt: "text/plain", md: "text/markdown", json: "application/json", csv: "text/csv",
    pdf: "application/pdf", zip: "application/zip", png: "image/png", jpg: "image/jpeg",
    jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", mp4: "video/mp4", mp3: "audio/mpeg",
  };
  return map[ext] ?? "application/octet-stream";
}

function readFile(file: File): Promise<Staged> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const dataBase64 = result.includes(",") ? result.slice(result.indexOf(",") + 1) : result;
      const mimeType = guessMime(file);
      resolve({
        fileName: file.name,
        mimeType,
        dataBase64,
        previewUrl: mimeType.startsWith("image/") ? URL.createObjectURL(file) : null,
        size: file.size,
      });
    };
    reader.onerror = () => reject(new Error("文件读不出来，换一个试试。"));
    reader.readAsDataURL(file);
  });
}

function storageGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string | null) {
  try {
    if (value == null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Storage full/blocked: the in-memory outbox still retries while the
    // page stays open.
  }
}

function loadOutbox(): OutboxItem[] {
  try {
    const raw = storageGet(OUTBOX_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as OutboxItem[];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((i) => i && typeof i.clientId === "string" && (i.text || i.attachment))
      .map((i) => ({ ...i, previewUrl: null, state: "queued" as const, error: null }));
  } catch {
    return [];
  }
}

function persistOutbox(items: OutboxItem[]) {
  const unsent = items.filter((i) => i.state === "queued" || i.state === "sending");
  if (unsent.length === 0) {
    storageSet(OUTBOX_KEY, null);
    return;
  }
  // Persist what fits; an oversized attachment stays in memory only.
  const persisted: OutboxItem[] = [];
  let chars = 0;
  for (const item of unsent) {
    const size = JSON.stringify(item).length;
    if (chars + size > MAX_PERSISTED_OUTBOX_CHARS) continue;
    chars += size;
    persisted.push({ ...item, previewUrl: null });
  }
  storageSet(OUTBOX_KEY, persisted.length ? JSON.stringify(persisted) : null);
}

function isPermanentSendError(error: unknown): boolean {
  if (error instanceof SpaceActionError && PERMANENT_ACTION_STATUSES.has(error.status)) {
    return true;
  }
  const message = error instanceof Error ? error.message : "";
  return /不支持的文件类型|超过 20MB|文件是空的|消息是空的/.test(message);
}

// Force a real download for non-image files (and image saving): fetch the
// bytes and hand them over via an object URL with a download name, so the
// browser saves the file instead of navigating to / rendering it inline.
// (The blob URL itself is already served sandboxed with nosniff; the SDK
// offers no Content-Disposition option, so this is the client equivalent.)
async function downloadAttachment(url: string, fileName: string | null) {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(String(res.status));
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = fileName ?? "文件";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
  } catch {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

function Avatar({ who, text, size = 40 }: { who: "me" | "assistant"; text: string; size?: number }) {
  return (
    <div
      aria-hidden
      className="flex shrink-0 items-center justify-center rounded-[6px] font-medium text-white select-none"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.42,
        background: who === "assistant" ? "linear-gradient(135deg,#07c160,#059e52)" : "linear-gradient(135deg,#4a6fa5,#33507a)",
      }}
    >
      {text}
    </div>
  );
}

function Icon({ d, size = 24 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={d} />
    </svg>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const [text, setText] = useState(() => storageGet(DRAFT_KEY) ?? "");
  const [panel, setPanel] = useState<"plus" | "emoji" | null>(null);
  const [staged, setStaged] = useState<Staged | null>(null);
  const [outbox, setOutbox] = useState<OutboxItem[]>(loadOutbox);
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState<Message | null>(null);
  const [menuMsg, setMenuMsg] = useState<Message | null>(null);
  const [headerMenu, setHeaderMenu] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [online, setOnline] = useState(() => navigator.onLine);
  const [, setTick] = useState(0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const firstLoadRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pressTimerRef = useRef<number | null>(null);
  const longPressedAtRef = useRef(0);
  const outboxRef = useRef(outbox);
  const sendingRef = useRef(false);
  const retryTimerRef = useRef<number | null>(null);
  const sendAttemptsRef = useRef(new Map<string, number>());

  const outboxActive = outbox.some((i) => i.state === "queued" || i.state === "sending");

  const list = useQuery({
    queryKey: ["messages"],
    queryFn: () => api.listMessages({ limit: 120 }),
    // "always": never let the browser's (unreliable in webviews) online
    // flag pause polling — a missed "online" event would otherwise leave
    // the chat silently frozen until reload.
    networkMode: "always",
    refetchInterval: (query) => (query.state.data?.pending || outboxActive ? 2000 : 5000),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: 2,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 8000),
  });
  const messages = list.data?.messages ?? [];
  const pending = list.data?.pending ?? false;
  const names = list.data?.names ?? FALLBACK_NAMES;

  const invalidate = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ["messages"] }),
    [queryClient],
  );

  // Honest connection state: online flag + a recent successful poll.
  const connected =
    online && !list.isError && list.dataUpdatedAt > 0 && Date.now() - list.dataUpdatedAt < 25_000;

  const updateOutbox = useCallback((updater: (items: OutboxItem[]) => OutboxItem[]) => {
    setOutbox((prev) => {
      const next = updater(prev);
      outboxRef.current = next;
      persistOutbox(next);
      return next;
    });
  }, []);

  // Sequential sender: drains the outbox head-first, retries transient
  // failures with backoff, and parks permanent failures on the bubble.
  const flushOutbox = useCallback(async () => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    try {
      for (;;) {
        const item = outboxRef.current.find((i) => i.state === "queued");
        if (!item) break;
        updateOutbox((items) =>
          items.map((i) => (i.clientId === item.clientId ? { ...i, state: "sending" } : i)),
        );
        try {
          await api.sendMessage({
            text: item.text,
            attachment: item.attachment ?? undefined,
            clientId: item.clientId,
          });
          sendAttemptsRef.current.delete(item.clientId);
          updateOutbox((items) =>
            items.map((i) => (i.clientId === item.clientId ? { ...i, state: "acked" } : i)),
          );
          void invalidate();
        } catch (error) {
          if (isPermanentSendError(error)) {
            sendAttemptsRef.current.delete(item.clientId);
            updateOutbox((items) =>
              items.map((i) =>
                i.clientId === item.clientId
                  ? {
                      ...i,
                      state: "failed",
                      error: error instanceof Error ? error.message : "这条发不出去。",
                    }
                  : i,
              ),
            );
            continue;
          }
          // Transient (network drop, server hiccup): back to queued and
          // retry after a backoff; reconnect/foreground wakes us sooner.
          updateOutbox((items) =>
            items.map((i) => (i.clientId === item.clientId ? { ...i, state: "queued" } : i)),
          );
          const attempts = (sendAttemptsRef.current.get(item.clientId) ?? 0) + 1;
          sendAttemptsRef.current.set(item.clientId, attempts);
          const delay = Math.min(2000 * 2 ** (attempts - 1), 30_000) + Math.random() * 1000;
          if (retryTimerRef.current) window.clearTimeout(retryTimerRef.current);
          retryTimerRef.current = window.setTimeout(() => void flushOutbox(), delay);
          break;
        }
      }
    } finally {
      sendingRef.current = false;
    }
  }, [invalidate, updateOutbox]);

  const reconnectNow = useCallback(() => {
    void list.refetch();
    void flushOutbox();
  }, [flushOutbox, list]);

  // Wake the sender + poller on every signal that the connection may be
  // back: network online, tab visible again, window focus, page restore.
  useEffect(() => {
    const onOnline = () => {
      setOnline(true);
      reconnectNow();
    };
    const onOffline = () => setOnline(false);
    const onVisible = () => {
      if (document.visibilityState === "visible") reconnectNow();
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("focus", reconnectNow);
    window.addEventListener("pageshow", reconnectNow);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("focus", reconnectNow);
      window.removeEventListener("pageshow", reconnectNow);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [reconnectNow]);

  // Resume anything left in the outbox from a previous session, and keep a
  // slow heartbeat so a missed wake-up signal never stalls the queue.
  useEffect(() => {
    void flushOutbox();
    const heartbeat = window.setInterval(() => {
      setTick((t) => t + 1);
      void flushOutbox();
    }, 15_000);
    return () => window.clearInterval(heartbeat);
  }, [flushOutbox]);

  // Drop acked outbox items once their server copy is in the list (the
  // bubble swaps seamlessly), or after a minute as a safety net.
  useEffect(() => {
    if (!list.data) return;
    const serverClientIds = new Set(
      list.data.messages.map((m) => m.clientId).filter((id): id is string => Boolean(id)),
    );
    const now = Date.now();
    if (
      outboxRef.current.some(
        (i) => i.state === "acked" && (serverClientIds.has(i.clientId) || now - i.createdAt > 60_000),
      )
    ) {
      updateOutbox((items) =>
        items.filter(
          (i) =>
            !(
              i.state === "acked" &&
              (serverClientIds.has(i.clientId) || now - i.createdAt > 60_000)
            ),
        ),
      );
    }
  }, [list.data, updateOutbox]);

  // Persist the draft so a reload / dropped connection never eats typing.
  useEffect(() => {
    storageSet(DRAFT_KEY, text ? text : null);
  }, [text]);

  const retryMutation = useMutation({
    mutationFn: (id: number) => api.retryMessage({ id }),
    networkMode: "always",
    onSuccess: async (data) => {
      await invalidate();
      if (!data.dispatched) setNotice(`还是没叫醒${names.assistant}，等一会儿会自动再试。`);
    },
    onError: (error) => setNotice(`重发失败：${error instanceof Error ? error.message : "再试一次"}`),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => api.deleteMessage({ id }),
    networkMode: "always",
    onSuccess: async () => {
      setMenuMsg(null);
      await invalidate();
    },
    onError: () => setNotice("没删掉，再试一次。"),
  });

  const clearMutation = useMutation({
    mutationFn: () => api.clearHistory({}),
    networkMode: "always",
    onSuccess: async () => {
      setConfirmClear(false);
      setHeaderMenu(false);
      await invalidate();
    },
    onError: () => setNotice("没清空，再试一次。"),
  });

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(""), 4500);
    return () => window.clearTimeout(t);
  }, [notice]);

  const visibleOutbox = outbox.filter(
    (i) => !messages.some((m) => m.clientId === i.clientId),
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (firstLoadRef.current && messages.length > 0) {
      el.scrollTop = el.scrollHeight;
      firstLoadRef.current = false;
      return;
    }
    if (nearBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [messages.length, visibleOutbox.length, pending]);

  const send = (rawText: string, att: Staged | null) => {
    const trimmed = rawText.trim();
    if (!trimmed && !att) return;
    const item: OutboxItem = {
      clientId: crypto.randomUUID(),
      text: trimmed,
      attachment: att
        ? { fileName: att.fileName, mimeType: att.mimeType, dataBase64: att.dataBase64 }
        : null,
      previewUrl: att?.previewUrl ?? null,
      state: "queued",
      error: null,
      createdAt: Date.now(),
    };
    nearBottomRef.current = true;
    updateOutbox((items) => [...items, item]);
    if (att && att.dataBase64.length > MAX_PERSISTED_OUTBOX_CHARS) {
      setNotice("这个文件比较大：发送时别关页面，断网会自动重发。");
    }
    void flushOutbox();
  };

  const handleSend = () => {
    send(text, staged);
    setText("");
    setStaged(null);
    setPanel(null);
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  };

  const pickFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > MAX_ATTACHMENT_BYTES) {
      setNotice(`这个文件 ${formatSize(file.size)}，超过 20MB 了，压缩一下再发。`);
      return;
    }
    if (!isAllowedAttachmentMime(guessMime(file))) {
      setNotice("这种文件类型不支持。能发图片、PDF、文档、表格、压缩包、音频、视频和文本文件。");
      return;
    }
    try {
      setStaged(await readFile(file));
      setPanel(null);
      textareaRef.current?.focus();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "文件读不出来。");
    }
  };

  const startPress = (m: Message) => {
    pressTimerRef.current = window.setTimeout(() => {
      longPressedAtRef.current = Date.now();
      setMenuMsg(m);
    }, 550);
  };
  const cancelPress = () => {
    if (pressTimerRef.current) window.clearTimeout(pressTimerRef.current);
    pressTimerRef.current = null;
  };

  const copyText = async (t: string) => {
    try {
      await navigator.clipboard.writeText(t);
      setNotice("复制好了。");
    } catch {
      setNotice("复制不了，长按文字自己选。");
    }
    setMenuMsg(null);
  };

  const canSend = Boolean(text.trim() || staged);
  const statusText = pending
    ? `${names.assistant}正在输入…`
    : list.isPending
      ? "正在连接…"
      : connected
        ? "在线"
        : "连接断了，正在重连…";

  if (list.data?.locked) {
    return (
      <div className="flex h-dvh flex-col items-center justify-center bg-[var(--bg)] px-8 text-center text-[var(--text)]">
        <Avatar who="assistant" text={names.assistantAvatar} size={72} />
        <p className="mt-5 text-lg font-medium">这是私人聊天</p>
        <p className="mt-2 text-sm text-[var(--dim)]">只有主人本人打开才能看和发消息。</p>
      </div>
    );
  }

  return (
    <div className="flex h-dvh flex-col bg-[var(--bg)] text-[var(--text)]">
      {/* Header */}
      <header className="pt-safe relative z-20 border-b border-[var(--border)] bg-[var(--header-bg)]">
        <div className="mx-auto flex w-full max-w-3xl items-center gap-3 px-4 py-2.5">
          <Avatar who="assistant" text={names.assistantAvatar} size={38} />
          <div className="min-w-0 flex-1">
            <div className="text-[17px] leading-tight font-medium">{names.assistant}</div>
            <div className={`text-xs ${connected || pending ? "text-[var(--dim)]" : "text-[var(--danger)]"}`}>
              {statusText}
            </div>
          </div>
          <button
            type="button"
            aria-label="更多"
            className="flex h-10 w-10 items-center justify-center rounded-full text-[var(--text)] active:bg-black/5"
            onClick={() => setHeaderMenu((v) => !v)}
          >
            <Icon d="M5 12h.01M12 12h.01M19 12h.01" size={26} />
          </button>
        </div>
        {headerMenu && (
          <div className="absolute top-full right-3 z-30 w-44 overflow-hidden rounded-lg bg-[var(--surface)] shadow-lg ring-1 ring-black/10">
            <button
              type="button"
              className="w-full px-4 py-3 text-left text-[15px] text-[var(--danger)] active:bg-black/5"
              onClick={() => setConfirmClear(true)}
            >
              清空聊天记录
            </button>
          </div>
        )}
      </header>

      {/* Connection banner: only when we actually lost the server. */}
      {!connected && !list.isPending && list.isSuccess && (
        <div className="border-b border-[var(--border)] bg-[#fff3cd] text-[#664d03]">
          <div className="mx-auto flex w-full max-w-3xl items-center gap-3 px-4 py-2">
            <p className="min-w-0 flex-1 text-sm">连接不稳，消息会先存好，恢复后自动发送。</p>
            <button
              type="button"
              className="shrink-0 rounded-md bg-black/10 px-3 py-1.5 text-sm font-medium active:bg-black/20"
              onClick={reconnectNow}
            >
              立即重连
            </button>
          </div>
        </div>
      )}

      {/* Messages */}
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto"
        onScroll={(e) => {
          const el = e.currentTarget;
          nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
          if (headerMenu) setHeaderMenu(false);
        }}
        onClick={() => headerMenu && setHeaderMenu(false)}
      >
        <div className="mx-auto w-full max-w-3xl px-3 py-4 sm:px-4">
          {list.isPending && <p className="py-10 text-center text-sm text-[var(--dim)]">正在打开聊天…</p>}
          {list.isError && messages.length === 0 && (
            <div className="py-10 text-center">
              <p className="text-sm text-[var(--dim)]">聊天记录没打开，连接可能断了。</p>
              <button
                type="button"
                className="mt-3 rounded-md bg-[var(--accent)] px-4 py-2 text-sm text-white"
                onClick={reconnectNow}
              >
                立即重连
              </button>
            </div>
          )}

          {list.isSuccess && messages.length === 0 && visibleOutbox.length === 0 && (
            <div className="flex flex-col items-center pt-16 pb-8">
              <Avatar who="assistant" text={names.assistantAvatar} size={72} />
              <p className="mt-4 text-[17px] font-medium">{names.assistant}</p>
              <p className="mt-1 text-sm text-[var(--dim)]">你们自己的聊天。文字、图片、文件都能发。</p>
              <div className="mt-6 flex flex-wrap justify-center gap-2">
                {["在吗", "今天怎么样", "我发个文件给你看看"].map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    className="rounded-full bg-[var(--surface)] px-4 py-2 text-sm shadow-sm ring-1 ring-black/5 active:bg-black/5"
                    onClick={() => send(chip, null)}
                  >
                    {chip}
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((m, i) => {
            const prev = messages[i - 1];
            const showDivider =
              !prev || new Date(m.createdAt).getTime() - new Date(prev.createdAt).getTime() > 5 * 60 * 1000;
            const mine = m.role === "user";
            const waitedLong = m.status === "pending" && Date.now() - new Date(m.createdAt).getTime() > 180_000;
            return (
              <div key={m.id}>
                {showDivider && (
                  <div className="py-3 text-center">
                    <span className="rounded px-2 py-0.5 text-xs text-[var(--dim)]">{formatDivider(m.createdAt)}</span>
                  </div>
                )}
                <div className={`mb-4 flex items-start gap-2.5 ${mine ? "flex-row-reverse" : ""}`}>
                  <Avatar
                    who={mine ? "me" : "assistant"}
                    text={mine ? names.userAvatar : names.assistantAvatar}
                  />
                  <div className={`flex max-w-[72%] flex-col gap-1.5 sm:max-w-[60%] ${mine ? "items-end" : "items-start"}`}>
                    {m.kind === "image" && m.url && (
                      <button
                        type="button"
                        aria-label={`查看图片 ${m.fileName ?? ""}`}
                        className="overflow-hidden rounded-lg p-0 shadow-sm"
                        onClick={() => {
                          if (Date.now() - longPressedAtRef.current < 400) return;
                          setPreview(m);
                        }}
                        onPointerDown={() => startPress(m)}
                        onPointerUp={cancelPress}
                        onPointerLeave={cancelPress}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setMenuMsg(m);
                        }}
                      >
                        <img src={m.url} alt={m.fileName ?? "图片"} className="max-h-72 w-auto max-w-full object-cover" />
                      </button>
                    )}
                    {m.kind === "file" && (
                      <button
                        type="button"
                        aria-label={`下载文件 ${m.fileName ?? ""}`}
                        className="flex w-64 max-w-full items-center gap-3 rounded-lg bg-[var(--surface)] px-3.5 py-3 text-left shadow-sm ring-1 ring-black/5"
                        onClick={() => {
                          if (Date.now() - longPressedAtRef.current < 400) return;
                          if (m.url) void downloadAttachment(m.url, m.fileName);
                        }}
                        onPointerDown={() => startPress(m)}
                        onPointerUp={cancelPress}
                        onPointerLeave={cancelPress}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setMenuMsg(m);
                        }}
                      >
                        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md bg-[#f2f6fb] text-[#4a6fa5]">
                          <Icon d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6" size={24} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[15px] text-[var(--text)]">{m.fileName ?? "文件"}</span>
                          <span className="block text-xs text-[var(--dim)]">{formatSize(m.fileSize)} · 点开下载</span>
                        </span>
                      </button>
                    )}
                    {m.text && (
                      <div
                        className="rounded-lg px-3.5 py-2.5 text-base break-words whitespace-pre-wrap shadow-sm select-text"
                        style={{
                          background: mine ? "var(--bubble-me)" : "var(--bubble-other)",
                          color: mine ? "var(--bubble-me-text)" : "var(--bubble-other-text)",
                        }}
                        onPointerDown={() => startPress(m)}
                        onPointerUp={cancelPress}
                        onPointerLeave={cancelPress}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setMenuMsg(m);
                        }}
                      >
                        {m.text}
                      </div>
                    )}
                    {mine && m.status === "failed" && (
                      <button
                        type="button"
                        aria-label="重发这条消息"
                        className="flex items-center gap-1.5 text-xs text-[var(--danger)]"
                        onClick={() => retryMutation.mutate(m.id)}
                        disabled={retryMutation.isPending}
                      >
                        <span className="flex h-4.5 w-4.5 items-center justify-center rounded-full bg-[var(--danger)] text-[11px] font-bold text-white">!</span>
                        没等到回复，点这里重发
                      </button>
                    )}
                    {mine && waitedLong && m.status === "pending" && (
                      <span className="text-xs text-[var(--dim)]">
                        等得有点久，已自动重试中
                        <button
                          type="button"
                          aria-label="重新叫助手"
                          className="ml-2 underline"
                          onClick={() => retryMutation.mutate(m.id)}
                          disabled={retryMutation.isPending}
                        >
                          点这里再叫一次
                        </button>
                      </span>
                    )}
                  </div>
                </div>
              </div>
            );
          })}

          {visibleOutbox.map((item) => {
            const kind = item.attachment
              ? item.attachment.mimeType.startsWith("image/")
                ? "image"
                : "file"
              : "text";
            return (
              <div key={item.clientId} className="mb-4 flex flex-row-reverse items-start gap-2.5 opacity-80">
                <Avatar who="me" text={names.userAvatar} />
                <div className="flex max-w-[72%] flex-col items-end gap-1.5 sm:max-w-[60%]">
                  {kind === "image" && item.previewUrl && (
                    <img src={item.previewUrl} alt={item.attachment?.fileName ?? "图片"} className="max-h-72 rounded-lg object-cover shadow-sm" />
                  )}
                  {kind !== "text" && !item.previewUrl && (
                    <div className="rounded-lg bg-[var(--surface)] px-3.5 py-3 text-[15px] shadow-sm">
                      {item.attachment?.fileName}
                    </div>
                  )}
                  {item.text && (
                    <div
                      className="rounded-lg px-3.5 py-2.5 text-base break-words whitespace-pre-wrap shadow-sm"
                      style={{ background: "var(--bubble-me)", color: "var(--bubble-me-text)" }}
                    >
                      {item.text}
                    </div>
                  )}
                  {item.state === "failed" ? (
                    <span className="flex items-center gap-2 text-xs text-[var(--danger)]">
                      {item.error ?? "这条发不出去。"}
                      <button
                        type="button"
                        aria-label="删掉这条没发出去的消息"
                        className="underline"
                        onClick={() =>
                          updateOutbox((items) => items.filter((i) => i.clientId !== item.clientId))
                        }
                      >
                        删除
                      </button>
                    </span>
                  ) : (
                    <span className="text-xs text-[var(--dim)]">
                      {connected ? "发送中…" : "等网络恢复，自动重发"}
                    </span>
                  )}
                </div>
              </div>
            );
          })}

          {pending && visibleOutbox.length === 0 && (
            <div className="mb-4 flex items-start gap-2.5">
              <Avatar who="assistant" text={names.assistantAvatar} />
              <div
                aria-label={`${names.assistant}正在输入`}
                className="flex items-center gap-1.5 rounded-lg px-4 py-3.5 shadow-sm"
                style={{ background: "var(--bubble-other)" }}
              >
                <span className="typing-dot h-2 w-2 rounded-full bg-[var(--dim)]" />
                <span className="typing-dot h-2 w-2 rounded-full bg-[var(--dim)]" />
                <span className="typing-dot h-2 w-2 rounded-full bg-[var(--dim)]" />
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Notice */}
      {notice && (
        <div role="status" className="mx-auto w-full max-w-3xl px-4 pb-2">
          <p className="rounded-lg bg-black/75 px-4 py-2.5 text-center text-sm text-white">{notice}</p>
        </div>
      )}

      {/* Staged attachment */}
      {staged && (
        <div className="border-t border-[var(--border)] bg-[var(--input-bg)]">
          <div className="mx-auto flex w-full max-w-3xl items-center gap-3 px-4 py-2.5">
            {staged.previewUrl ? (
              <img src={staged.previewUrl} alt={staged.fileName} className="h-14 w-14 rounded-md object-cover" />
            ) : (
              <span className="flex h-14 w-14 items-center justify-center rounded-md bg-[var(--surface)] text-[#4a6fa5]">
                <Icon d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6" size={26} />
              </span>
            )}
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm">{staged.fileName}</p>
              <p className="text-xs text-[var(--dim)]">{formatSize(staged.size)} · 可以再打一句话一起发</p>
            </div>
            <button
              type="button"
              aria-label="取消这个附件"
              className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--dim)] active:bg-black/5"
              onClick={() => setStaged(null)}
            >
              <Icon d="M18 6 6 18M6 6l12 12" size={20} />
            </button>
          </div>
        </div>
      )}

      {/* Input bar */}
      <div className="pb-safe border-t border-[var(--border)] bg-[var(--input-bg)]">
        <div className="mx-auto flex w-full max-w-3xl items-end gap-1.5 px-2.5 py-2">
          <button
            type="button"
            aria-label="表情"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[var(--text)] active:bg-black/5"
            onClick={() => setPanel(panel === "emoji" ? null : "emoji")}
          >
            <Icon d="M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M8 14s1.5 2 4 2 4-2 4-2 M9 9h.01M15 9h.01" size={27} />
          </button>
          <textarea
            {...FIELDS.sendMessage.text}
            ref={textareaRef}
            aria-label="输入消息"
            placeholder={`发消息给${names.assistant}…`}
            value={text}
            rows={1}
            className="max-h-30 min-h-10 flex-1 resize-none rounded-md bg-[var(--surface)] px-3 py-2.5 text-base outline-none"
            onChange={(e) => {
              setText(e.target.value);
              e.target.style.height = "auto";
              e.target.style.height = `${Math.min(e.target.scrollHeight, 120)}px`;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && window.matchMedia("(pointer: fine)").matches) {
                e.preventDefault();
                handleSend();
              }
            }}
            onFocus={() => setPanel(null)}
          />
          {canSend ? (
            <button
              type="button"
              aria-label="发送"
              className="h-10 shrink-0 rounded-md bg-[var(--accent)] px-4 text-[15px] font-medium text-white active:opacity-80"
              onClick={handleSend}
            >
              发送
            </button>
          ) : (
            <button
              type="button"
              aria-label="发图片或文件"
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border-[1.8px] border-current text-[var(--text)] active:bg-black/5"
              onClick={() => setPanel(panel === "plus" ? null : "plus")}
            >
              <Icon d="M12 5v14M5 12h14" size={22} />
            </button>
          )}
        </div>

        {panel === "plus" && (
          <div className="mx-auto grid w-full max-w-3xl grid-cols-4 gap-2 px-6 pt-2 pb-5">
            <button
              type="button"
              className="flex flex-col items-center gap-2"
              onClick={() => imageInputRef.current?.click()}
            >
              <span className="flex h-15 w-15 items-center justify-center rounded-2xl bg-[var(--surface)] text-[var(--accent)] shadow-sm">
                <Icon d="M19 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2z M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z M21 15l-5-5L5 21" size={28} />
              </span>
              <span className="text-xs text-[var(--dim)]">相册</span>
            </button>
            <button
              type="button"
              className="flex flex-col items-center gap-2"
              onClick={() => fileInputRef.current?.click()}
            >
              <span className="flex h-15 w-15 items-center justify-center rounded-2xl bg-[var(--surface)] text-[#4a6fa5] shadow-sm">
                <Icon d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" size={28} />
              </span>
              <span className="text-xs text-[var(--dim)]">文件</span>
            </button>
          </div>
        )}

        {panel === "emoji" && (
          <div className="mx-auto grid w-full max-w-3xl grid-cols-8 gap-1 px-4 pt-2 pb-5">
            {EMOJIS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                aria-label={`表情 ${emoji}`}
                className="flex h-11 items-center justify-center rounded-lg text-2xl active:bg-black/5"
                onClick={() => {
                  setText((cur) => cur + emoji);
                  textareaRef.current?.focus();
                }}
              >
                {emoji}
              </button>
            ))}
          </div>
        )}
      </div>

      <input ref={imageInputRef} type="file" accept="image/*" aria-label="选择图片" className="hidden" onChange={pickFile} />
      <input ref={fileInputRef} type="file" aria-label="选择文件" className="hidden" onChange={pickFile} />

      {/* Fullscreen image */}
      {preview?.url && (
        <div className="fixed inset-0 z-50 flex flex-col bg-black" role="dialog" aria-label="图片预览">
          <div className="pt-safe flex items-center justify-between px-4 py-3">
            <button
              type="button"
              aria-label="关闭预览"
              className="flex h-10 w-10 items-center justify-center rounded-full text-white active:bg-white/10"
              onClick={() => setPreview(null)}
            >
              <Icon d="M18 6 6 18M6 6l12 12" size={24} />
            </button>
            <button
              type="button"
              className="rounded-md bg-white/15 px-4 py-2 text-sm text-white"
              onClick={() => preview.url && void downloadAttachment(preview.url, preview.fileName)}
            >
              保存图片
            </button>
          </div>
          <div className="flex min-h-0 flex-1 items-center justify-center pb-safe" onClick={() => setPreview(null)}>
            <img src={preview.url} alt={preview.fileName ?? "图片"} className="max-h-full max-w-full object-contain" />
          </div>
        </div>
      )}

      {/* Long-press menu */}
      {menuMsg && (
        <div className="fixed inset-0 z-50 flex items-end bg-black/40" onClick={() => setMenuMsg(null)}>
          <div className="pb-safe w-full" onClick={(e) => e.stopPropagation()}>
            <div className="mx-3 mb-2 overflow-hidden rounded-xl bg-[var(--surface)]">
              {menuMsg.text && (
                <button
                  type="button"
                  className="w-full border-b border-[var(--border)] px-4 py-3.5 text-center text-base active:bg-black/5"
                  onClick={() => copyText(menuMsg.text ?? "")}
                >
                  复制文字
                </button>
              )}
              <button
                type="button"
                className="w-full px-4 py-3.5 text-center text-base text-[var(--danger)] active:bg-black/5"
                onClick={() => deleteMutation.mutate(menuMsg.id)}
                disabled={deleteMutation.isPending}
              >
                删除这条
              </button>
            </div>
            <button
              type="button"
              className="mx-3 mb-3 w-[calc(100%-1.5rem)] rounded-xl bg-[var(--surface)] px-4 py-3.5 text-center text-base active:bg-black/5"
              onClick={() => setMenuMsg(null)}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* Clear confirm */}
      {confirmClear && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-8">
          <div className="w-full max-w-xs overflow-hidden rounded-xl bg-[var(--surface)]">
            <p className="px-5 pt-5 pb-2 text-center text-base font-medium">清空聊天记录？</p>
            <p className="px-5 pb-5 text-center text-sm text-[var(--dim)]">文字、图片、文件都会删掉，找不回来。</p>
            <div className="flex border-t border-[var(--border)]">
              <button
                type="button"
                className="flex-1 border-r border-[var(--border)] py-3.5 text-base active:bg-black/5"
                onClick={() => setConfirmClear(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="flex-1 py-3.5 text-base font-medium text-[var(--danger)] active:bg-black/5"
                onClick={() => clearMutation.mutate()}
                disabled={clearMutation.isPending}
              >
                清空
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
