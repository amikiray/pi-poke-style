import type { ChatPlatformId } from "./platforms/types.ts";

export type EnvelopePlatformId = ChatPlatformId | "web";

const TELEGRAM_HEADER_RE = /^\[telegram(?:\|[^\]]*)?\]/i;
const ONEBOT_HEADER_RE = /^\[(onebot(?:11|-v11)?|qq|napcat)(?:[:|][^\]]*)?\]/i;
const WECHAT_HEADER_RE = /^\[(?:wechat|wx)(?:[:|][^\]]*)?\]/i;
const WEB_HEADER_RE = /^\[web(?:[:|][^\]]*)?\]/i;

const FOLDED_CURRENT_RE =
  /\n\nCurrent (?:Telegram |OneBot |QQ |NapCat |WeChat |Web )?message:[ \t]*\n?/gi;

const TRAILER_BLOCK_RE =
  /(?:^|\n\n)\[(?:attachments|outputs|reply|forward|voice|image|record|video|file|time|guest|sender|group)(?:[:|][^\]]*)?\](?=[\s\n]|$)/i;
const GROUP_OR_GUEST_TRAILER_RE = /\n\n\[(?:group|guest)(?:[:|][^\]]*)?\](?=[\s\n]|$)/i;
const REPLY_TRAILER_RE = /^(?:\n\n)?\[reply(?:\]|[:|])/i;
const TIME_BLOCK_RE =
  /(?:^|\n\n)\[time\]\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s+([A-Za-z0-9_./+:-]+)[ \t]*(?=\n\n|\n?$)/gi;

function splitEnvelopeAttrs(rawAttr: string): string[] {
  const out: string[] = [];
  for (const raw of rawAttr.split(/[|;,]/)) {
    const seg = raw.trim();
    if (!seg) continue;
    // Keep from-thread:... and key=value tokens intact so embedded colons never leak bare tokens.
    if (/^from-thread:/i.test(seg) || /^[a-zA-Z_]+=.+$/.test(seg)) {
      out.push(seg);
      continue;
    }
    for (const sub of seg.split(":")) {
      const t = sub.trim();
      if (t) out.push(t);
    }
  }
  return out;
}

function isValidIsoCalendarDate(dateStr: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const utc = new Date(Date.UTC(y, mo - 1, d));
  return (
    utc.getUTCFullYear() === y &&
    utc.getUTCMonth() === mo - 1 &&
    utc.getUTCDate() === d
  );
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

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

export interface WeChatEnvelopeRouteHint {
  chatType: "private" | "group";
  alias?: string;
  sender?: string;
  isOwner: boolean;
}

export interface WebEnvelopeRouteHint {
  threadId?: string;
  groupId?: string;
  guestId?: string;
  isGroup: boolean;
}

function sanitizeScopeToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s:|;,]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function detectChatPlatform(prompt: string | undefined): ChatPlatformId | undefined {
  const env = detectEnvelopePlatform(prompt);
  return env && env !== "web" ? env : undefined;
}

export function detectEnvelopePlatform(prompt: string | undefined): EnvelopePlatformId | undefined {
  if (!prompt) return undefined;
  const trimmed = prompt.trimStart();
  if (TELEGRAM_HEADER_RE.test(trimmed)) return "telegram";
  if (ONEBOT_HEADER_RE.test(trimmed)) return "onebot";
  if (WECHAT_HEADER_RE.test(trimmed)) return "wechat";
  if (WEB_HEADER_RE.test(trimmed)) return "web";
  return undefined;
}

export function isTelegramPrompt(prompt: string | undefined): boolean {
  return detectChatPlatform(prompt) === "telegram";
}

export function isOneBotPrompt(prompt: string | undefined): boolean {
  return detectChatPlatform(prompt) === "onebot";
}

export function isWeChatPrompt(prompt: string | undefined): boolean {
  return detectChatPlatform(prompt) === "wechat";
}

export function isWebPrompt(prompt: string | undefined): boolean {
  return detectEnvelopePlatform(prompt) === "web";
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

  for (const token of splitEnvelopeAttrs(rawAttr)) {
    if (!token || /^from-thread:/i.test(token)) continue;
    const kv = /^([a-zA-Z_]+)=(.+)$/.exec(token);
    if (kv) {
      const k = kv[1]!.toLowerCase();
      const v = kv[2]!.trim();
      const vLower = v.toLowerCase();
      if (
        (k === "type" || k === "chat" || k === "scene") &&
        (vLower === "private" || vLower === "group")
      ) {
        if (vLower === "group" || (!hint.groupId && hint.chatType !== "group")) {
          hint.chatType = vLower;
        }
      } else if (k === "group" || k === "group_id" || k === "gid") {
        hint.groupId = v;
        hint.chatType = "group";
      } else if (k === "user" || k === "user_id" || k === "uid" || k === "qq" || k === "sender") {
        hint.userId = v;
      }
      continue;
    }
    const tokenLower = token.toLowerCase();
    if (tokenLower === "group") {
      hint.chatType = "group";
    } else if (tokenLower === "private") {
      if (!hint.groupId && hint.chatType !== "group") {
        hint.chatType = "private";
      }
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

export function parseWeChatEnvelopeRoute(
  prompt: string | undefined,
): WeChatEnvelopeRouteHint | undefined {
  if (!prompt) return undefined;
  const normalized = prompt.replace(/\r\n/g, "\n");
  const trimmed = normalized.trimStart();
  const headerMatch = /^\[(?:wechat|wx)(?:[:|]([^\]]*))?\]/i.exec(trimmed);
  if (!headerMatch) return undefined;

  const rawAttr = headerMatch[1] ?? "";
  let explicitChatType: "private" | "group" | undefined;
  let sawGroup = false;
  let alias: string | undefined;
  let sender: string | undefined;
  let explicitOwner: boolean | undefined;

  for (const token of splitEnvelopeAttrs(rawAttr)) {
    if (!token || /^from-thread:/i.test(token)) continue;
    const kv = /^([a-zA-Z_]+)=(.+)$/.exec(token);
    if (kv) {
      const k = kv[1]!.toLowerCase();
      const v = sanitizeScopeToken(kv[2]!);
      if (!v) continue;
      if (k === "group" || k === "room" || k === "gid") {
        explicitChatType = "group";
        sawGroup = true;
        if (v !== "true" && v !== "1") alias = v;
      } else if (k === "chat" || k === "target" || k === "alias" || k === "user" || k === "id") {
        if (v === "group") {
          explicitChatType = "group";
          sawGroup = true;
        } else {
          alias = v;
        }
      } else if (k === "type" || k === "kind" || k === "scene" || k === "mode") {
        if (v === "group" || v === "public") {
          explicitChatType = "group";
          sawGroup = true;
        } else if (v === "private" && !sawGroup) {
          explicitChatType = "private";
        }
      } else if (k === "sender" || k === "from") {
        sender = v;
      } else if (k === "owner") {
        explicitOwner = v === "1" || v === "true" || v === "yes";
      }
      continue;
    }

    const low = sanitizeScopeToken(token);
    if (!low) continue;
    if (low === "group" || low === "public") {
      explicitChatType = "group";
      sawGroup = true;
    } else if (low === "private") {
      if (!sawGroup) explicitChatType = "private";
    } else if (low === "owner") {
      explicitOwner = true;
    } else if (low === "guest") {
      explicitOwner = false;
    } else if (!alias) {
      alias = low;
    }
  }

  const chatType: "private" | "group" =
    explicitChatType ??
    (explicitOwner === true
      ? "private"
      : GROUP_OR_GUEST_TRAILER_RE.test(trimmed)
        ? "group"
        : "private");
  const isOwner = chatType === "private" && explicitOwner === true;
  return {
    chatType,
    ...(alias ? { alias } : {}),
    ...(sender ? { sender } : {}),
    isOwner,
  };
}

export function formatWeChatScopeKey(route: WeChatEnvelopeRouteHint | undefined): string {
  if (!route) return "wechat:default";
  if (route.chatType === "group") {
    return `wechat:group:${route.alias || "public"}`;
  }
  if (route.alias) {
    return `wechat:private:${route.alias}`;
  }
  return "wechat:default";
}

export function parseWebEnvelopeRoute(
  prompt: string | undefined,
): WebEnvelopeRouteHint | undefined {
  if (!prompt) return undefined;
  const normalized = prompt.replace(/\r\n/g, "\n");
  const trimmed = normalized.trimStart();
  const headerMatch = /^\[web(?:[:|]([^\]]*))?\]/i.exec(trimmed);
  if (!headerMatch) return undefined;

  const rawAttr = headerMatch[1] ?? "";
  let threadId: string | undefined;
  let groupId: string | undefined;
  let guestId: string | undefined;
  let isGroupFromHeader = false;
  let explicitPrivate = false;

  for (const token of splitEnvelopeAttrs(rawAttr)) {
    if (!token || /^from-thread:/i.test(token)) continue;
    const kv = /^([a-zA-Z_]+)=(.+)$/.exec(token);
    if (kv) {
      const k = kv[1]!.toLowerCase();
      const v = sanitizeScopeToken(kv[2]!);
      if (!v) continue;
      if (k === "thread" || k === "id" || k === "session" || k === "chat") {
        if (v === "group" || v === "public") isGroupFromHeader = true;
        else threadId = v;
      } else if (k === "group" || k === "room" || k === "channel") {
        isGroupFromHeader = true;
        if (v !== "true" && v !== "1") groupId = v;
      } else if (k === "guest" || k === "visitor") {
        isGroupFromHeader = true;
        if (v !== "true" && v !== "1") guestId = v;
        else guestId ??= "anonymous";
      } else if (k === "type" || k === "mode" || k === "scene") {
        if (v === "group" || v === "public") isGroupFromHeader = true;
        else if (v === "guest") {
          isGroupFromHeader = true;
          guestId ??= "anonymous";
        } else if (v === "private" || v === "owner") {
          explicitPrivate = true;
        }
      }
      continue;
    }

    const low = sanitizeScopeToken(token);
    if (!low) continue;
    if (low === "group" || low === "public") {
      isGroupFromHeader = true;
    } else if (low === "guest") {
      isGroupFromHeader = true;
      guestId ??= "anonymous";
    } else if (low === "private" || low === "owner") {
      explicitPrivate = true;
    } else if (!threadId) {
      threadId = low;
    }
  }

  const isGroup =
    isGroupFromHeader || (!explicitPrivate && GROUP_OR_GUEST_TRAILER_RE.test(trimmed));

  return {
    ...(threadId ? { threadId } : {}),
    ...(groupId ? { groupId } : {}),
    ...(guestId ? { guestId } : {}),
    isGroup,
  };
}

export function formatWebScopeKey(route: WebEnvelopeRouteHint | undefined): string {
  if (!route) return "web:default";
  if (route.guestId) {
    return route.threadId && route.threadId !== route.guestId
      ? `web:guest:${route.guestId}:${route.threadId}`
      : `web:guest:${route.guestId}`;
  }
  if (route.isGroup || route.groupId) {
    return `web:group:${route.groupId || route.threadId || "public"}`;
  }
  if (route.threadId) {
    return `web:${route.threadId}`;
  }
  return "web:default";
}

export function extractConversationScopeKey(prompt: string | undefined): string {
  if (!prompt) return "local:default";
  const trimmed = prompt.trimStart();
  const platform = detectEnvelopePlatform(trimmed);
  if (platform === "onebot") {
    const route = parseOneBotEnvelopeRoute(trimmed);
    if (route?.groupId) return `onebot:group:${route.groupId}`;
    if (route?.userId) return `onebot:private:${route.userId}`;
    return "onebot:default";
  }
  if (platform === "wechat") {
    return formatWeChatScopeKey(parseWeChatEnvelopeRoute(trimmed));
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
  if (platform === "web") {
    return formatWebScopeKey(parseWebEnvelopeRoute(trimmed));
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
  const platform = detectEnvelopePlatform(trimmedStart);
  if (!platform) {
    return normalized.trim();
  }

  let body =
    platform === "telegram"
      ? trimmedStart.replace(/^\[telegram(?:\|[^\]]*)?\][ \t]*/i, "")
      : platform === "web"
        ? trimmedStart.replace(/^\[web(?:[:|][^\]]*)?\][ \t]*/i, "")
        : platform === "wechat"
          ? trimmedStart.replace(/^\[(?:wechat|wx)(?:[:|][^\]]*)?\][ \t]*/i, "")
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

export function stripWeChatEnvelope(prompt: string | undefined): string {
  if (!prompt) return "";
  if (!isWeChatPrompt(prompt)) return prompt.replace(/\r\n/g, "\n").trim();
  return stripChatEnvelope(prompt);
}

export function stripWebEnvelope(prompt: string | undefined): string {
  if (!prompt) return "";
  if (!isWebPrompt(prompt)) return prompt.replace(/\r\n/g, "\n").trim();
  return stripChatEnvelope(prompt);
}

export function extractPromptTime(prompt: string | undefined): ParsedPromptTime | undefined {
  if (!prompt || !detectEnvelopePlatform(prompt)) return undefined;
  let normalized = prompt.replace(/\r\n/g, "\n");
  FOLDED_CURRENT_RE.lastIndex = 0;
  let lastFoldedEnd = -1;
  let fm: RegExpExecArray | null;
  while ((fm = FOLDED_CURRENT_RE.exec(normalized)) !== null) {
    lastFoldedEnd = fm.index + fm[0].length;
  }
  if (lastFoldedEnd >= 0) {
    normalized = normalized.slice(lastFoldedEnd);
  }
  TIME_BLOCK_RE.lastIndex = 0;
  let lastValid: ParsedPromptTime | undefined;
  let m: RegExpExecArray | null;
  while ((m = TIME_BLOCK_RE.exec(normalized)) !== null) {
    const date = m[1]!;
    const hour = Number(m[2]);
    const minute = Number(m[3]);
    const second = m[4] !== undefined ? Number(m[4]) : 0;
    const timeZone = m[5]!;
    if (
      !Number.isInteger(hour) ||
      !Number.isInteger(minute) ||
      !Number.isInteger(second) ||
      hour < 0 ||
      hour > 23 ||
      minute < 0 ||
      minute > 59 ||
      second < 0 ||
      second > 59 ||
      !isValidIsoCalendarDate(date) ||
      !isValidTimeZone(timeZone)
    ) {
      continue;
    }
    lastValid = { date, hour, minute, timeZone };
  }
  return lastValid;
}
