import {
  BUBBLE_PAUSE_MS,
  PLAIN_PUSH_CAPABILITIES,
  type ChatCapabilities,
  type EnhancedMessageSink,
} from "../delivery-core.ts";
import type { ChatPlatformAdapter } from "./types.ts";

export const WECHAT_CAPABILITIES: ChatCapabilities = PLAIN_PUSH_CAPABILITIES;

export interface WeChatSinkOptions {
  sendText: (chat: string, text: string) => Promise<void>;
}

export function normalizeWeChatConversationAlias(conversationId: string): string {
  const trimmed = conversationId.trim().toLowerCase();
  const prefixed = /^(?:wechat:)?(?:group|private):(.+)$/i.exec(trimmed);
  if (prefixed) return prefixed[1]!.trim();
  if (trimmed.startsWith("wechat:")) return trimmed.slice("wechat:".length).trim();
  return trimmed;
}

export function createWeChatMessageSink(
  conversationId: string,
  options: WeChatSinkOptions,
): EnhancedMessageSink {
  const alias = normalizeWeChatConversationAlias(conversationId);
  return {
    async sendMessage(text: string) {
      await options.sendText(alias, text);
    },
  };
}

export const weChatPlatform: ChatPlatformAdapter = {
  id: "wechat",
  capabilities: WECHAT_CAPABILITIES,
  createSink(conversationId: string) {
    return createWeChatMessageSink(conversationId, {
      async sendText() {
        throw new Error(
          `weChatPlatform.createSink(${conversationId}) requires createWeChatMessageSink({ sendText }); ` +
            `live bridge delivery uses createWeChatBubbleController() (pause ${BUBBLE_PAUSE_MS}ms).`,
        );
      },
    });
  },
};
