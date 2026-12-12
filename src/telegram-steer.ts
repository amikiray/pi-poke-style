/**
 * Mid-turn Telegram steering helpers for stock badlogic/pi-telegram.
 *
 * badlogic/pi-telegram 0.1.0 has no public steer/queue API (unlike @llblab/pi-telegram's
 * 🔥 lane). We reproduce the effect: when a text-only message arrives in the same
 * private chat as an active Telegram turn, the fetch wrap steers it into the current
 * Pi run and rewrites the getUpdates payload so pi-telegram never queues a second copy.
 * Never uses setMessageReaction or any emoji.
 */

export const TELEGRAM_PREFIX = "[telegram]";

/** Format a user text the same way badlogic/pi-telegram does for text-only turns. */
export function formatTelegramSteerPrompt(rawText: string): string {
  const text = rawText.trim();
  return `${TELEGRAM_PREFIX} ${text}`;
}

export function fingerprintTelegramPrompt(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

/** True when the Telegram message carries media pi-telegram would download/attach. */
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
  updateId: number;
}

/**
 * Pick text-only private messages in `activeChatId` that should be steered into the
 * current run instead of being left for pi-telegram's post-turn queue.
 */
export function findMidTurnSteerCandidates(
  updates: unknown[],
  activeChatId: number | undefined,
): MidTurnSteerCandidate[] {
  if (activeChatId === undefined || !Array.isArray(updates)) return [];
  const out: MidTurnSteerCandidate[] = [];
  const bridge = new Set(["stop", "/stop", "/status", "/compact", "/help", "/start"]);

  for (let i = 0; i < updates.length; i++) {
    const u = updates[i] as Record<string, any> | null;
    if (!u || typeof u !== "object") continue;
    // Fresh messages only — edits are left to the bridge (no mid-turn steer).
    const m = u.message as Record<string, any> | undefined;
    if (!m || !m.chat || m.chat.type !== "private" || m.from?.is_bot) continue;
    const chatId = typeof m.chat.id === "number" ? m.chat.id : Number(m.chat.id);
    if (!Number.isFinite(chatId) || chatId !== activeChatId) continue;
    if (telegramMessageHasMedia(m)) continue;
    const text = String(m.text ?? m.caption ?? "").trim();
    if (!text) continue;
    if (bridge.has(text.toLowerCase()) || text.startsWith("/")) continue;
    const updateId = typeof u.update_id === "number" ? u.update_id : i;
    out.push({ updateIndex: i, chatId, text, updateId });
  }
  return out;
}

/**
 * Mark steered messages as bot-authored so badlogic/pi-telegram's handleUpdate
 * returns early, while leaving update_id in place so polling offsets still advance.
 * Mutates `data.result` in place; returns how many messages were neutered.
 */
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
