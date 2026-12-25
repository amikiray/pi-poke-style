import { asChatId } from "./telegram/chunks.ts";

export const TELEGRAM_PREFIX = "[telegram]";

export function formatTelegramSteerPrompt(rawText: string): string {
  const text = rawText.trim();
  return `${TELEGRAM_PREFIX} ${text}`;
}

export function fingerprintTelegramPrompt(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

export function steerIdentityKey(opts: {
  chatId?: number;
  messageId?: number;
  updateId?: number;
  text: string;
}): string {
  if (opts.chatId !== undefined && typeof opts.messageId === "number") {
    return `msg:${opts.chatId}:${opts.messageId}`;
  }
  if (typeof opts.updateId === "number") {
    return `upd:${opts.updateId}`;
  }
  const chatPart = opts.chatId !== undefined ? `${opts.chatId}:` : "";
  return `txt:${chatPart}${fingerprintTelegramPrompt(formatTelegramSteerPrompt(opts.text))}`;
}

export function telegramMessageHasMedia(message: Record<string, unknown> | null | undefined): boolean {
  if (!message || typeof message !== "object") return false;
  if (typeof message.media_group_id === "string" && message.media_group_id) return true;
  for (const key of [
    "photo",
    "document",
    "voice",
    "audio",
    "video",
    "video_note",
    "sticker",
    "animation",
    "venue",
    "location",
    "contact",
    "poll",
  ] as const) {
    if (message[key] != null) return true;
  }
  return false;
}

export interface MidTurnSteerCandidate {
  updateIndex: number;
  chatId: number;
  text: string;
  updateId?: number;
  messageId?: number;
}

export function findMidTurnSteerCandidates(
  updates: unknown[],
  activeChatId: number | undefined,
): MidTurnSteerCandidate[] {
  if (activeChatId === undefined || !Array.isArray(updates)) return [];
  const out: MidTurnSteerCandidate[] = [];

  for (let i = 0; i < updates.length; i++) {
    const u = updates[i] as Record<string, any> | null;
    if (!u || typeof u !== "object") continue;
    const m = u.message as Record<string, any> | undefined;
    if (!m || !m.chat || m.chat.type !== "private" || m.from?.is_bot) continue;
    const chatId = asChatId(m.chat.id);
    if (chatId === undefined || chatId !== activeChatId) continue;
    if (telegramMessageHasMedia(m)) continue;
    const text = String(m.text ?? m.caption ?? "").trim();
    if (!text) continue;
    const lower = text.toLowerCase();
    if (lower === "stop" || text.startsWith("/")) continue;
    const updateId = typeof u.update_id === "number" ? u.update_id : undefined;
    const messageId = typeof m.message_id === "number" ? m.message_id : undefined;
    out.push({ updateIndex: i, chatId, text, updateId, messageId });
  }
  return out;
}

export function neuterSteeredUpdates(
  data: { ok?: boolean; result?: unknown },
  indices: number[],
): number {
  if (!data || !Array.isArray(data.result) || indices.length === 0) return 0;
  let n = 0;
  for (const idx of indices) {
    const u = data.result[idx] as Record<string, any> | undefined;
    if (!u) continue;
    for (const key of ["message", "edited_message"] as const) {
      const m = u[key];
      if (!m || typeof m !== "object") continue;
      const from = m.from && typeof m.from === "object" ? { ...m.from } : { id: 0 };
      from.is_bot = true;
      m.from = from;
      n++;
    }
  }
  return n;
}
