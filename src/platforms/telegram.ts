import {
  BUBBLE_PAUSE_MS,
  type ChatCapabilities,
  type EnhancedMessageSink,
} from "../delivery-core.ts";
import type { ChatPlatformAdapter } from "./types.ts";

export const TELEGRAM_CAPABILITIES: ChatCapabilities = {
  drafts: true,
  typingIndicator: true,
};

export interface TelegramSinkOptions {
  call: (method: string, body: Record<string, unknown>) => Promise<void>;
  showDraft?: (text: string) => Promise<boolean>;
  extraFields?: Record<string, unknown>;
}

export function toTelegramChatId(chatId: string | number): number | string {
  if (typeof chatId === "number") return chatId;
  let trimmed = chatId.trim();
  if (/^telegram:/i.test(trimmed)) {
    trimmed = trimmed.slice("telegram:".length).trim();
  }
  if (/^-?\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isSafeInteger(n) && String(n) === trimmed) return n;
  }
  return trimmed;
}

export function createTelegramMessageSink(
  chatId: string | number,
  options: TelegramSinkOptions,
): EnhancedMessageSink {
  const id = toTelegramChatId(chatId);
  const extra = options.extraFields ?? {};
  return {
    async sendMessage(text: string) {
      await options.call("sendMessage", { ...extra, chat_id: id, text });
    },
    async showDraft(text: string) {
      if (!options.showDraft) return false;
      return options.showDraft(text);
    },
    async showTyping() {
      const draftExtra: Record<string, unknown> = {};
      if (extra.message_thread_id !== undefined) {
        draftExtra.message_thread_id = extra.message_thread_id;
      }
      if (extra.business_connection_id !== undefined) {
        draftExtra.business_connection_id = extra.business_connection_id;
      }
      await options.call("sendChatAction", { ...draftExtra, chat_id: id, action: "typing" });
    },
  };
}

export function createDirectTelegramPlatform(
  botToken: string,
  fetchFn: typeof fetch = fetch,
): ChatPlatformAdapter {
  return {
    id: "telegram",
    capabilities: TELEGRAM_CAPABILITIES,
    createSink(conversationId: string) {
      return createTelegramMessageSink(conversationId, {
        async call(method, body) {
          const res = await fetchFn(`https://api.telegram.org/bot${botToken}/${method}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          let data: { ok?: boolean; description?: string } | undefined;
          try {
            data = (await res.json()) as { ok?: boolean; description?: string };
          } catch {
            data = undefined;
          }
          if (!res.ok || !data?.ok) {
            throw new Error(data?.description || `${method} failed (HTTP ${res.status})`);
          }
        },
      });
    },
  };
}

export const telegramPlatform: ChatPlatformAdapter = {
  id: "telegram",
  capabilities: TELEGRAM_CAPABILITIES,
  createSink(conversationId: string) {
    return createTelegramMessageSink(conversationId, {
      async call() {
        throw new Error(
          `telegramPlatform.createSink(${conversationId}) requires createDirectTelegramPlatform(token) or createTelegramMessageSink({ call }); ` +
            `live bridge delivery uses createTelegramBubbleFetch() + deliverBubbles (pause ${BUBBLE_PAUSE_MS}ms).`,
        );
      },
    });
  },
};
