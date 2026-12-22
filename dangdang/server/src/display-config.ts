// Client-safe display configuration: names, avatar text and attachment
// limits. This file is bundled into the browser, so NEVER put anything
// private here — prompt-only settings (personal background, speaking
// style) live in ./config, which only the server imports.
//
// Defaults are generic placeholders; edit them in your private copy.

export const CHAT_DISPLAY = {
  /** Display name of the human. */
  userName: "我",
  /** Display name of the assistant. */
  assistantName: "助手",
  /** Short text shown in the human's avatar tile. */
  userAvatarText: "我",
  /** Short text shown in the assistant's avatar tile. */
  assistantAvatarText: "助",
} as const;

// Attachment MIME whitelist, shared by client (early feedback) and server
// (enforcement). Anything not listed — HTML, SVG, executables, scripts —
// is rejected, so an attachment can never become active content.
export const ALLOWED_ATTACHMENT_MIME_TYPES: ReadonlySet<string> = new Set([
  // Images (SVG deliberately excluded: it can carry scripts)
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/heic",
  "image/heif",
  // Documents
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  // Text / data
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  // Archives
  "application/zip",
  "application/x-zip-compressed",
  // Audio / video
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
  "audio/mp4",
  "audio/ogg",
  "video/mp4",
  "video/quicktime",
  "video/webm",
]);

export function isAllowedAttachmentMime(mimeType: string): boolean {
  return ALLOWED_ATTACHMENT_MIME_TYPES.has(mimeType.toLowerCase());
}

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
