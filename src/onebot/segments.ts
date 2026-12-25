import { cleanSanitizedOutboundText } from "../bubbles.ts";
import { normalizeChinesePunctuation, stripTrailingChatPeriod } from "../punctuation.ts";

export const ONEBOT_LIMIT = 4096;

export interface OneBotSegment {
  type: string;
  data: Record<string, unknown>;
}

export type OneBotMessagePayload = string | OneBotSegment[];

export interface OneBotConversationRoute {
  chatType: "private" | "group";
  userId?: string;
  groupId?: string;
}

const CQ_TAG_RE = /\[CQ:([a-zA-Z0-9_.-]+)((?:,[^,\]]+=[^\]]*)?)\]/g;
const LEADING_PREFIX_CQ_RE = /^(?:\s*\[CQ:(?:reply|at),[^\]]*\])+/i;

export function conversationKey(route: OneBotConversationRoute): string {
  return route.chatType === "group"
    ? `group:${route.groupId ?? ""}`
    : `private:${route.userId ?? ""}`;
}

export function asEntityId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

export function escapeCqText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/\[/g, "&#91;")
    .replace(/\]/g, "&#93;");
}

export function unescapeCqText(text: string): string {
  return text
    .replace(/&#91;/g, "[")
    .replace(/&#93;/g, "]")
    .replace(/&amp;/g, "&");
}

export function escapeCqParam(text: string): string {
  return escapeCqText(text).replace(/,/g, "&#44;");
}

export function unescapeCqParam(text: string): string {
  return text
    .replace(/&#91;/g, "[")
    .replace(/&#93;/g, "]")
    .replace(/&#44;/g, ",")
    .replace(/&amp;/g, "&");
}

export function serializeCqSegment(segment: OneBotSegment): string {
  if (segment.type === "text") {
    return escapeCqText(String(segment.data.text ?? ""));
  }
  const params: string[] = [];
  for (const [k, v] of Object.entries(segment.data ?? {})) {
    if (v === undefined || v === null) continue;
    params.push(`${k}=${escapeCqParam(String(v))}`);
  }
  return params.length > 0 ? `[CQ:${segment.type},${params.join(",")}]` : `[CQ:${segment.type}]`;
}

export function parseOneBotSegments(message: unknown, autoEscape = false): OneBotSegment[] {
  if (Array.isArray(message)) {
    const out: OneBotSegment[] = [];
    for (const raw of message) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as { type?: unknown; data?: unknown };
      if (typeof item.type !== "string" || !item.type) continue;
      const data =
        item.data && typeof item.data === "object" && !Array.isArray(item.data)
          ? { ...(item.data as Record<string, unknown>) }
          : {};
      out.push({ type: item.type, data });
    }
    return out;
  }

  if (typeof message !== "string" || message.length === 0) return [];
  if (autoEscape) {
    return [{ type: "text", data: { text: message } }];
  }

  const out: OneBotSegment[] = [];
  let cursor = 0;
  CQ_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CQ_TAG_RE.exec(message)) !== null) {
    if (m.index > cursor) {
      out.push({
        type: "text",
        data: { text: unescapeCqText(message.slice(cursor, m.index)) },
      });
    }
    const type = m[1]!;
    const rawParams = m[2] ?? "";
    const data: Record<string, unknown> = {};
    if (rawParams.startsWith(",")) {
      for (const pair of rawParams.slice(1).split(",")) {
        const eq = pair.indexOf("=");
        if (eq <= 0) continue;
        const key = pair.slice(0, eq).trim();
        const val = unescapeCqParam(pair.slice(eq + 1));
        if (key) data[key] = val;
      }
    }
    out.push({ type, data });
    cursor = m.index + m[0].length;
  }
  if (cursor < message.length) {
    out.push({
      type: "text",
      data: { text: unescapeCqText(message.slice(cursor)) },
    });
  }
  return out;
}

export function extractPlainTextFromSegments(segments: OneBotSegment[]): string {
  return segments
    .filter((s) => s.type === "text")
    .map((s) => String(s.data.text ?? ""))
    .join("")
    .trim();
}

export function oneBotSegmentsHaveMedia(segments: OneBotSegment[]): boolean {
  return segments.some((s) => s.type !== "text" && s.type !== "at" && s.type !== "reply");
}

export function oneBotEventMentionsSelf(
  segments: OneBotSegment[],
  selfId: string | undefined,
  rawEvent?: Record<string, unknown>,
): boolean {
  if (rawEvent?.to_me === true) return true;
  if (!selfId) return false;
  return segments.some((s) => {
    if (s.type !== "at") return false;
    const qq = asEntityId(s.data.qq);
    return qq !== undefined && qq !== "all" && qq === selfId;
  });
}

export interface ParsedOutboundOneBotMessage {
  format: "array" | "string";
  autoEscape: boolean;
  splittable: boolean;
  bodyText: string;
  bridgeEscapedCq: boolean;
  firstBubblePrefixSegments: OneBotSegment[];
  firstBubblePrefixCq: string;
  firstBubbleJoinSpace: string;
}

export function parseOutboundOneBotMessage(
  message: unknown,
  autoEscape = false,
): ParsedOutboundOneBotMessage | undefined {
  if (Array.isArray(message)) {
    const segments = parseOneBotSegments(message, false);
    const prefix: OneBotSegment[] = [];
    let idx = 0;

    while (idx < segments.length) {
      const seg = segments[idx]!;
      if (seg.type === "reply" || seg.type === "at") {
        prefix.push(seg);
        idx++;
        continue;
      }
      if (
        seg.type === "text" &&
        String(seg.data.text ?? "").trim() === "" &&
        idx + 1 < segments.length &&
        (segments[idx + 1]!.type === "reply" || segments[idx + 1]!.type === "at")
      ) {
        prefix.push(seg);
        idx++;
        continue;
      }
      break;
    }

    const rest = segments.slice(idx);
    const splittable = rest.every((s) => s.type === "text");
    let rawBody = rest
      .filter((s) => s.type === "text")
      .map((s) => String(s.data.text ?? ""))
      .join("");
    let joinSpace = "";
    if (prefix.some((s) => s.type === "at") && /^ +/.test(rawBody)) {
      joinSpace = " ";
      rawBody = rawBody.replace(/^ +/, "");
    }

    return {
      format: "array",
      autoEscape: false,
      splittable,
      bodyText: rawBody,
      bridgeEscapedCq: false,
      firstBubblePrefixSegments: prefix,
      firstBubblePrefixCq: "",
      firstBubbleJoinSpace: joinSpace,
    };
  }

  if (typeof message !== "string") return undefined;

  if (autoEscape) {
    return {
      format: "string",
      autoEscape: true,
      splittable: true,
      bodyText: message,
      bridgeEscapedCq: false,
      firstBubblePrefixSegments: [],
      firstBubblePrefixCq: "",
      firstBubbleJoinSpace: "",
    };
  }

  let prefixCq = "";
  let rest = message;
  const prefixMatch = LEADING_PREFIX_CQ_RE.exec(message);
  if (prefixMatch) {
    prefixCq = prefixMatch[0];
    rest = message.slice(prefixCq.length);
  }

  let joinSpace = "";
  if (/\[CQ:at,/i.test(prefixCq) && /^ +/.test(rest)) {
    joinSpace = " ";
    rest = rest.replace(/^ +/, "");
  }

  CQ_TAG_RE.lastIndex = 0;
  const hasInlineCq = CQ_TAG_RE.test(rest);
  const unescaped = unescapeCqText(rest);
  const bridgeEscapedCq = !hasInlineCq && unescaped !== rest;

  return {
    format: "string",
    autoEscape: false,
    splittable: !hasInlineCq,
    bodyText: hasInlineCq ? rest : unescaped,
    bridgeEscapedCq,
    firstBubblePrefixSegments: [],
    firstBubblePrefixCq: prefixCq,
    firstBubbleJoinSpace: joinSpace,
  };
}

export function buildOutboundBubblePayload(
  parsed: ParsedOutboundOneBotMessage,
  bubbleText: string,
  index: number,
): OneBotMessagePayload {
  if (parsed.format === "array") {
    if (index === 0 && parsed.firstBubblePrefixSegments.length > 0) {
      return [
        ...parsed.firstBubblePrefixSegments,
        { type: "text", data: { text: `${parsed.firstBubbleJoinSpace}${bubbleText}` } },
      ];
    }
    return [{ type: "text", data: { text: bubbleText } }];
  }

  const encoded =
    !parsed.autoEscape && (parsed.bridgeEscapedCq || parsed.splittable)
      ? escapeCqText(bubbleText)
      : bubbleText;
  if (index === 0 && parsed.firstBubblePrefixCq) {
    return `${parsed.firstBubblePrefixCq}${parsed.firstBubbleJoinSpace}${encoded}`;
  }
  return encoded;
}

function normalizeCqStringText(
  input: string,
  opts: {
    normalizePunct: boolean;
    stripPeriod: boolean;
    autoEscape: boolean;
    sanitizeLeaks: boolean;
  },
): string {
  if (!input) return input;
  if (opts.autoEscape) {
    let out = opts.sanitizeLeaks ? cleanSanitizedOutboundText(input) : input;
    if (opts.normalizePunct) out = normalizeChinesePunctuation(out);
    if (opts.stripPeriod) out = stripTrailingChatPeriod(out);
    return out;
  }

  const cqTokens: string[] = [];
  let n = 0;
  while (input.includes(`\uE100${n}_`) || input.includes(`_${n}\uE101`)) n++;
  const pre = `\uE100${n}_`;
  const suf = `_${n}\uE101`;

  CQ_TAG_RE.lastIndex = 0;
  const masked = input.replace(CQ_TAG_RE, (m) => {
    cqTokens.push(m);
    return `${pre}${cqTokens.length - 1}${suf}`;
  });

  let next = opts.sanitizeLeaks ? cleanSanitizedOutboundText(masked) : masked;
  if (opts.normalizePunct) next = normalizeChinesePunctuation(next);
  if (opts.stripPeriod && !next.trimEnd().endsWith(suf)) {
    next = stripTrailingChatPeriod(next);
  }

  if (cqTokens.length === 0) return next;
  const tokenRe = new RegExp(
    `${pre.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\d+)${suf.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
    "g",
  );
  return next.replace(tokenRe, (_m, i: string) => cqTokens[Number(i)] ?? "");
}

export function normalizeOneBotPayloadText(
  message: unknown,
  opts: {
    normalizePunct: boolean;
    stripPeriod: boolean;
    autoEscape?: boolean;
    sanitizeLeaks?: boolean;
  },
): unknown {
  const sanitizeLeaks = opts.sanitizeLeaks !== false;
  if (!opts.normalizePunct && !opts.stripPeriod && !sanitizeLeaks) return message;
  const autoEscape = opts.autoEscape === true;

  if (typeof message === "string") {
    if (!opts.normalizePunct && !opts.stripPeriod && !message.includes("<")) {
      return message;
    }
    return normalizeCqStringText(message, {
      normalizePunct: opts.normalizePunct,
      stripPeriod: opts.stripPeriod,
      autoEscape,
      sanitizeLeaks,
    });
  }

  if (!Array.isArray(message)) return message;

  let lastTextIndex = -1;
  for (let i = message.length - 1; i >= 0; i--) {
    const seg = message[i] as { type?: unknown } | null;
    if (seg && typeof seg === "object" && seg.type === "text") {
      lastTextIndex = i;
      break;
    }
    if (seg && typeof seg === "object" && seg.type !== "text") {
      break;
    }
  }

  let changed = false;
  const out = message.map((item, idx) => {
    if (!item || typeof item !== "object") return item;
    const seg = item as { type?: unknown; data?: Record<string, unknown> };
    if (seg.type !== "text" || typeof seg.data?.text !== "string") return item;
    let t = seg.data.text;
    if (sanitizeLeaks && t.includes("<")) t = cleanSanitizedOutboundText(t);
    if (opts.normalizePunct) t = normalizeChinesePunctuation(t);
    if (opts.stripPeriod && idx === lastTextIndex) t = stripTrailingChatPeriod(t);
    if (t === seg.data.text) return item;
    changed = true;
    return { ...seg, data: { ...seg.data, text: t } };
  });

  return changed ? out : message;
}

function asPositiveEntityId(value: unknown): string | undefined {
  const id = asEntityId(value);
  return id && id !== "0" ? id : undefined;
}

export function extractActionRoute(
  action: string,
  params: Record<string, unknown> | null | undefined,
): OneBotConversationRoute | undefined {
  if (!params) return undefined;
  if (action === "send_private_msg") {
    const userId = asPositiveEntityId(params.user_id);
    return userId ? { chatType: "private", userId } : undefined;
  }
  if (action === "send_group_msg") {
    const groupId = asPositiveEntityId(params.group_id);
    return groupId ? { chatType: "group", groupId } : undefined;
  }
  if (action === "send_msg") {
    const explicitType = params.message_type;
    const groupId = asPositiveEntityId(params.group_id);
    const userId = asPositiveEntityId(params.user_id);
    if (explicitType === "group" || (explicitType !== "private" && groupId)) {
      return groupId ? { chatType: "group", groupId } : undefined;
    }
    if (explicitType === "private" || userId) {
      return userId ? { chatType: "private", userId } : undefined;
    }
  }
  return undefined;
}
