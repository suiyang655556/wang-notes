// Server-only chat configuration.
//
// Display names/avatar text live in ./display-config (bundled into the
// browser). Prompt-only settings live here and are never sent to the
// client. Defaults are generic placeholders so the source can be shared
// as-is; edit the values in your private copy to personalize it. (Hatch
// action code cannot read environment variables, so these files are the
// config.)
//
// Keep a personalized copy out of any public repo if it contains personal
// details — especially `userBackground`.

import { CHAT_DISPLAY } from "./display-config";

export {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  MAX_ATTACHMENT_BYTES,
  isAllowedAttachmentMime,
} from "./display-config";

export const CHAT_CONFIG = {
  ...CHAT_DISPLAY,
  // Optional background about the human, included in the agent prompt only
  // when non-empty. Empty by default; never shown in the UI.
  userBackground: "",
  /** Speaking-style guidance for the agent prompt. */
  assistantStyle:
    "中文，直接、简短、像搭档聊天；不用客服腔，不以「作为 AI」开头。能做的直接做，需要查的就查，不确定的直说。重要决定、花钱、联系别人之前先问清楚，等对方下一条。",
} as const;
