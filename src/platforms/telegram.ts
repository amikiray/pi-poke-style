/**
 * Telegram platform adapter (badlogic/pi-telegram and @llblab/pi-telegram).
 *
 * Delivery itself is implemented by wrapping Bot API traffic in
 * telegram-bubbles-fetch.ts so we do not fork either bridge. This module
 * documents the adapter contract and exposes Telegram capabilities:
 * - drafts: optional enhancement (sendMessageDraft) when the client supports it
 * - typingIndicator: sendChatAction("typing") when useful
 * - baseline: still plain sendMessage, one bubble per HTTP call, with BUBBLE_PAUSE_MS
 *
 * Mid-turn steering (no reaction/emoji) lives in telegram-steer.ts / telegram-llblab.ts.
 */

import { type ChatCapabilities } from "../delivery-core.ts";
import type { ChatPlatformAdapter } from "./types.ts";

export const TELEGRAM_CAPABILITIES: ChatCapabilities = {
  drafts: true,
  typingIndicator: true,
};

/**
 * Logical adapter id. The live transport is the fetch wrap installed by
 * createTelegramBubbleFetch(); createSink is not used for Bot API interception
 * but marks the boundary for a future direct-HTTP Telegram client.
 */
export const telegramPlatform: ChatPlatformAdapter = {
  id: "telegram",
  capabilities: TELEGRAM_CAPABILITIES,
  createSink(conversationId: string) {
    return {
      async sendMessage() {
        throw new Error(
          `telegramPlatform.createSink(${conversationId}) is a boundary stub; ` +
            `live Telegram delivery uses createTelegramBubbleFetch() around the bridge.`,
        );
      },
    };
  },
};
