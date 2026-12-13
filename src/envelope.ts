import type { ChatPlatformId } from "./platforms/types.ts";

const TELEGRAM_HEADER_RE = /^\[telegram(?:\|[^\]]*)?\]/i;
const ONEBOT_HEADER_RE = /^\[(onebot(?:11|-v11)?|qq|napcat)(?:[:|][^\]]*)?\]/i;

const FOLDED_CURRENT_RE =
  /\n\nCurrent (?:Telegram |OneBot |QQ |NapCat )?message:[ \t]*\n?/gi;

const TRAILER_BLOCK_RE =
  /(?:^|\n\n)\[(?:attachments|outputs|reply|forward|voice|image|record|video|file|time|guest|sender|group)(?:[:|][^\]]*)?\](?=[\s\n]|$)/i;
const REPLY_TRAILER_RE = /^(?:\n\n)?\[reply(?:\]|[:|])/i;
const TIME_BLOCK_RE =
  /(?:^|\n\n)\[time\]\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d{2})(?::\d{2})?\s+([A-Za-z0-9_./+-]+)[ \t]*(?=\n\n|$)/i;

const CQ_NON_TEXT_RE = /\[CQ:(?:at|reply|face|image|record|video|file|poke|forward|json|xml)(?:,[^\]]*)?\]/gi;

export interface ParsedPromptTime {
  date: string;
  hour: number;
  minute: number;
  timeZone: string;
}

export interface OneBotEnvelopeRouteHint {
  tag: string;
  chatType?: "private" | "group";
  userId?: string;
  groupId?: string;
}

export function detectChatPlatform(prompt: string | undefined): ChatPlatformId | undefined {
  if (!prompt) return undefined;
  const trimmed = prompt.trimStart();
  if (TELEGRAM_HEADER_RE.test(trimmed)) return "telegram";
  if (ONEBOT_HEADER_RE.test(trimmed)) return "onebot";
  return undefined;
}

export function isTelegramPrompt(prompt: string | undefined): boolean {
  return detectChatPlatform(prompt) === "telegram";
}

export function isOneBotPrompt(prompt: string | undefined): boolean {
  return detectChatPlatform(prompt) === "onebot";
}

export function parseOneBotEnvelopeRoute(
  prompt: string | undefined,
): OneBotEnvelopeRouteHint | undefined {
  if (!prompt) return undefined;
  const trimmed = prompt.trimStart();
  const headerMatch = /^\[((?:onebot(?:11|-v11)?|qq|napcat))([:|][^\]]*)?\]/i.exec(trimmed);
  if (!headerMatch) return undefined;

  const tag = headerMatch[1]!.toLowerCase();
  const rawAttr = (headerMatch[2] ?? "").slice(1);
  const hint: OneBotEnvelopeRouteHint = { tag };
  if (!rawAttr) return hint;

  for (const part of rawAttr.split(/[|:;,]/)) {
    const token = part.trim();
    if (!token) continue;
    const kv = /^([a-zA-Z_]+)=(.+)$/.exec(token);
    if (kv) {
      const k = kv[1]!.toLowerCase();
      const v = kv[2]!.trim();
      if ((k === "type" || k === "chat" || k === "scene") && (v === "private" || v === "group")) {
        hint.chatType = v;
      } else if (k === "group" || k === "group_id" || k === "gid") {
        hint.groupId = v;
        hint.chatType ??= "group";
      } else if (k === "user" || k === "user_id" || k === "uid" || k === "qq" || k === "sender") {
        hint.userId = v;
      }
      continue;
    }
    if (token === "private" || token === "group") {
      hint.chatType = token;
    } else if (/^\d{4,}$/.test(token)) {
      if (hint.chatType === "group" && !hint.groupId) hint.groupId = token;
      else if (!hint.userId) hint.userId = token;
    }
  }

  if (hint.userId && !hint.groupId && !hint.chatType) {
    hint.chatType = "private";
  }
  return hint;
}

export function extractConversationScopeKey(prompt: string | undefined): string {
  if (!prompt) return "local:default";
  const trimmed = prompt.trimStart();
  const platform = detectChatPlatform(trimmed);
  if (platform === "onebot") {
    const route = parseOneBotEnvelopeRoute(trimmed);
    if (route?.groupId) return `onebot:group:${route.groupId}`;
    if (route?.userId) return `onebot:private:${route.userId}`;
    return "onebot:default";
  }
  if (platform === "telegram") {
    const tgMatch = /^\[telegram\|([^\]]+)\]/i.exec(trimmed);
    if (tgMatch) {
      const parts = tgMatch[1]!
        .split("|")
        .map((p) => p.trim())
        .filter((p) => p && !/^from-thread:/i.test(p));
      if (parts.length > 0) return `telegram:${parts.join("|").toLowerCase()}`;
    }
    return "telegram:default";
  }
  return "local:default";
}

function unescapeCqEntities(text: string): string {
  return text
    .replace(/&#91;/g, "[")
    .replace(/&#93;/g, "]")
    .replace(/&#44;/g, ",")
    .replace(/&amp;/g, "&");
}

export function stripChatEnvelope(prompt: string | undefined): string {
  if (!prompt) return "";
  const normalized = prompt.replace(/\r\n/g, "\n");
  const trimmedStart = normalized.trimStart();
  const platform = detectChatPlatform(trimmedStart);
  if (!platform) {
    return normalized.trim();
  }

  let body =
    platform === "telegram"
      ? trimmedStart.replace(/^\[telegram(?:\|[^\]]*)?\][ \t]*/i, "")
      : trimmedStart.replace(/^\[(?:onebot(?:11|-v11)?|qq|napcat)(?:[:|][^\]]*)?\][ \t]*/i, "");

  let lastFoldedEnd = -1;
  FOLDED_CURRENT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FOLDED_CURRENT_RE.exec(body)) !== null) {
    lastFoldedEnd = m.index + m[0].length;
  }
  if (lastFoldedEnd !== -1) {
    body = body.slice(lastFoldedEnd);
  }

  const trailerMatch = TRAILER_BLOCK_RE.exec(body);
  if (trailerMatch) {
    const head = body.slice(0, trailerMatch.index).trim();
    const tail = body.slice(trailerMatch.index);
    if (head === "_" && REPLY_TRAILER_RE.test(tail)) {
      return "";
    }
    body = head;
  }

  if (platform === "onebot") {
    body = unescapeCqEntities(body.replace(CQ_NON_TEXT_RE, " ")).trim();
  } else {
    body = body.trim();
  }

  return body;
}

export function stripTelegramEnvelope(prompt: string | undefined): string {
  if (!prompt) return "";
  if (!isTelegramPrompt(prompt)) return prompt.replace(/\r\n/g, "\n").trim();
  return stripChatEnvelope(prompt);
}

export function stripOneBotEnvelope(prompt: string | undefined): string {
  if (!prompt) return "";
  if (!isOneBotPrompt(prompt)) return prompt.replace(/\r\n/g, "\n").trim();
  return stripChatEnvelope(prompt);
}

export function extractPromptTime(prompt: string | undefined): ParsedPromptTime | undefined {
  if (!prompt || !detectChatPlatform(prompt)) return undefined;
  const normalized = prompt.replace(/\r\n/g, "\n");
  const m = TIME_BLOCK_RE.exec(normalized);
  if (!m) return undefined;
  const hour = Number(m[2]);
  const minute = Number(m[3]);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return undefined;
  return {
    date: m[1]!,
    hour,
    minute,
    timeZone: m[4]!,
  };
}
