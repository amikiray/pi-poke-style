import type { OneBotFeatureConfig } from "../platforms/types.ts";
import {
  asEntityId,
  conversationKey,
  extractPlainTextFromSegments,
  oneBotEventMentionsSelf,
  oneBotSegmentsHaveMedia,
  parseOneBotSegments,
  type OneBotConversationRoute,
} from "./segments.ts";

export const ONEBOT_PREFIX = "[onebot]";

export interface ExtractedOneBotInbound {
  route: OneBotConversationRoute;
  conversationKey: string;
  senderId: string;
  selfId?: string;
  messageId?: string;
  text: string;
  hasMedia: boolean;
  mentionsSelf: boolean;
  rawEvent: Record<string, unknown>;
}

export function formatOneBotSteerPrompt(
  rawText: string,
  opts?: { tag?: string; route?: OneBotConversationRoute; senderId?: string },
): string {
  const text = rawText.trim();
  const tag = opts?.tag || "onebot";
  if (opts?.route?.chatType === "group" && opts.route.groupId) {
    const userAttr = opts.senderId ? `|user=${opts.senderId}` : "";
    return `[${tag}|group=${opts.route.groupId}${userAttr}] ${text}`;
  }
  return `[${tag}] ${text}`;
}

export function oneBotSteerIdentityKey(opts: {
  conversationKey?: string;
  messageId?: string | number;
  text: string;
}): string {
  if (opts.conversationKey && opts.messageId !== undefined && String(opts.messageId) !== "") {
    return `ob:msg:${opts.conversationKey}:${opts.messageId}`;
  }
  const conv = opts.conversationKey ? `${opts.conversationKey}:` : "";
  return `ob:txt:${conv}${opts.text.replace(/\r\n/g, "\n").trim()}`;
}

export function extractOneBotInboundMessage(
  event: unknown,
  knownSelfId?: string,
): ExtractedOneBotInbound | undefined {
  if (!event || typeof event !== "object") return undefined;
  const e = event as Record<string, unknown>;
  if (e.post_type !== "message") return undefined;

  const messageType = e.message_type;
  if (messageType !== "private" && messageType !== "group") return undefined;

  const selfId = asEntityId(e.self_id) ?? knownSelfId;
  const senderObj =
    e.sender && typeof e.sender === "object" ? (e.sender as Record<string, unknown>) : undefined;
  const senderId = asEntityId(e.user_id) ?? asEntityId(senderObj?.user_id);
  if (!senderId) return undefined;
  if (selfId && senderId === selfId) return undefined;

  let route: OneBotConversationRoute;
  if (messageType === "group") {
    const groupId = asEntityId(e.group_id);
    if (!groupId) return undefined;
    route = { chatType: "group", groupId, userId: senderId };
  } else {
    route = { chatType: "private", userId: senderId };
  }

  const rawPayload = e.message !== undefined ? e.message : e.raw_message;
  const segments = parseOneBotSegments(rawPayload, false);
  const text = extractPlainTextFromSegments(segments);
  const hasMedia = oneBotSegmentsHaveMedia(segments);
  const mentionsSelf =
    messageType === "private" ? true : oneBotEventMentionsSelf(segments, selfId, e);
  const messageId = asEntityId(e.message_id);

  return {
    route,
    conversationKey: conversationKey(route),
    senderId,
    selfId,
    messageId,
    text,
    hasMedia,
    mentionsSelf,
    rawEvent: e,
  };
}

export function isOneBotInboundAllowed(
  msg: ExtractedOneBotInbound,
  features: Pick<OneBotFeatureConfig, "groupRequireAt" | "allowedUsers" | "allowedGroups">,
): boolean {
  if (features.allowedUsers.length > 0 && !features.allowedUsers.includes(msg.senderId)) {
    return false;
  }
  if (msg.route.chatType === "group") {
    const gid = msg.route.groupId ?? "";
    if (features.allowedGroups.length > 0 && !features.allowedGroups.includes(gid)) {
      return false;
    }
    if (features.groupRequireAt && !msg.mentionsSelf) {
      return false;
    }
  }
  return true;
}

export function canSteerOneBotMidTurn(
  msg: ExtractedOneBotInbound,
  active: { conversationKey: string; senderId?: string } | undefined,
  features: Pick<OneBotFeatureConfig, "groupRequireAt" | "allowedUsers" | "allowedGroups">,
): boolean {
  if (!active || msg.conversationKey !== active.conversationKey) return false;
  if (!isOneBotInboundAllowed(msg, features)) return false;
  if (msg.route.chatType === "group" && active.senderId && msg.senderId !== active.senderId) {
    return false;
  }
  if (msg.hasMedia) return false;
  if (!msg.text) return false;
  if (msg.text.toLowerCase() === "stop" || msg.text.startsWith("/")) return false;
  return true;
}
