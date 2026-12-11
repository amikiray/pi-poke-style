/**
 * Telegram platform adapter (badlogic/pi-telegram and @llblab/pi-telegram).
 *
 * Live delivery still observes Bot API traffic in telegram-bubbles-fetch.ts so we
 * do not fork either bridge. That wrap now drives bubble sends through
 * delivery-core.deliverBubbles() — plain HTTP sendMessage with BUBBLE_PAUSE_MS,
 * plus optional draft reveal / typing when the client supports them.
 *
 * createSink() is for a future direct-HTTP Telegram client (or tests) that does
 * not sit behind a bridge fetch wrap.
 *
 * Mid-turn steering (no reaction/emoji) lives in telegram-steer.ts / telegram-llblab.ts.
 */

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
  /** POST one Bot API method. */
  call: (method: string, body: Record<string, unknown>) => Promise<void>;
  /** Optional draft reveal; return false to stop animating. */
  showDraft?: (text: string) => Promise<boolean>;
}

/** Build a sink that pushes one Telegram message per sendMessage call. */
export function createTelegramMessageSink(
  chatId: string | number,
  options: TelegramSinkOptions,
): EnhancedMessageSink {
  const id = typeof chatId === "number" ? chatId : Number(chatId);
  return {
    async sendMessage(text: string) {
      await options.call("sendMessage", { chat_id: id, text });
    },
    async showDraft(text: string) {
      if (!options.showDraft) return false;
      return options.showDraft(text);
    },
    async showTyping() {
      await options.call("sendChatAction", { chat_id: id, action: "typing" });
    },
  };
}

/**
 * Logical adapter. Live Bot API interception uses createTelegramBubbleFetch();
 * createSink builds a real EnhancedMessageSink for direct HTTP / tests.
 */
export const telegramPlatform: ChatPlatformAdapter = {
  id: "telegram",
  capabilities: TELEGRAM_CAPABILITIES,
  createSink(conversationId: string) {
    // Placeholder transport: callers that need a live sink should use
    // createTelegramMessageSink with their own call(). This keeps the adapter
    // boundary real without inventing a second Bot API client beside the wrap.
    return createTelegramMessageSink(conversationId, {
      async call() {
        throw new Error(
          `telegramPlatform.createSink(${conversationId}) needs createTelegramMessageSink({ call }); ` +
            `live bridge delivery uses createTelegramBubbleFetch() + deliverBubbles (pause ${BUBBLE_PAUSE_MS}ms).`,
        );
      },
    });
  },
};
