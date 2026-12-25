import {
  BUBBLE_PAUSE_MS,
  PLAIN_PUSH_CAPABILITIES,
  type ChatCapabilities,
  type EnhancedMessageSink,
} from "../delivery-core.ts";
import type { OneBotConversationRoute } from "../onebot/segments.ts";
import type { ChatPlatformAdapter } from "./types.ts";

export const ONEBOT_CAPABILITIES: ChatCapabilities = PLAIN_PUSH_CAPABILITIES;

export interface OneBotSinkOptions {
  call: (action: string, params: Record<string, unknown>) => Promise<void>;
  extraParams?: Record<string, unknown>;
}

export function parseOneBotConversationId(conversationId: string): OneBotConversationRoute {
  let trimmed = conversationId.trim();
  if (/^onebot:/i.test(trimmed)) {
    trimmed = trimmed.slice("onebot:".length).trim();
  }
  const groupMatch = /^group:(.+)$/i.exec(trimmed);
  if (groupMatch) {
    return { chatType: "group", groupId: groupMatch[1]!.trim() };
  }
  const privMatch = /^private:(.+)$/i.exec(trimmed);
  if (privMatch) {
    return { chatType: "private", userId: privMatch[1]!.trim() };
  }
  return { chatType: "private", userId: trimmed };
}

export function toOneBotNumericOrStringId(id: string | undefined): number | string {
  if (!id) return "";
  const trimmed = id.trim();
  if (!trimmed) return "";
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && String(n) === trimmed ? n : trimmed;
}

export function createOneBotMessageSink(
  target: string | OneBotConversationRoute,
  options: OneBotSinkOptions,
): EnhancedMessageSink {
  const route = typeof target === "string" ? parseOneBotConversationId(target) : target;
  const extra = options.extraParams ?? {};
  return {
    async sendMessage(text: string) {
      if (route.chatType === "group") {
        await options.call("send_group_msg", {
          ...extra,
          group_id: toOneBotNumericOrStringId(route.groupId),
          message: text,
        });
      } else {
        await options.call("send_private_msg", {
          ...extra,
          user_id: toOneBotNumericOrStringId(route.userId),
          message: text,
        });
      }
    },
  };
}

export function createDirectOneBotPlatform(
  endpoint: string,
  options?: { accessToken?: string; fetchFn?: typeof fetch },
): ChatPlatformAdapter {
  const baseUrl = endpoint.replace(/\/+$/, "");
  const fetchFn = options?.fetchFn ?? fetch;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options?.accessToken) {
    headers.authorization = `Bearer ${options.accessToken}`;
  }

  return {
    id: "onebot",
    capabilities: ONEBOT_CAPABILITIES,
    createSink(conversationId: string) {
      return createOneBotMessageSink(conversationId, {
        async call(action, params) {
          const res = await fetchFn(`${baseUrl}/${action}`, {
            method: "POST",
            headers,
            body: JSON.stringify(params),
          });
          let data:
            | {
                status?: string;
                retcode?: number;
                msg?: string;
                wording?: string;
              }
            | undefined;
          try {
            data = (await res.json()) as {
              status?: string;
              retcode?: number;
              msg?: string;
              wording?: string;
            };
          } catch {
            data = undefined;
          }
          if (
            !res.ok ||
            !data ||
            data.status === "failed" ||
            (typeof data.retcode === "number" && data.retcode !== 0 && data.retcode !== 1)
          ) {
            throw new Error(
              data?.wording || data?.msg || `${action} failed (HTTP ${res.status})`,
            );
          }
        },
      });
    },
  };
}

export const oneBotPlatform: ChatPlatformAdapter = {
  id: "onebot",
  capabilities: ONEBOT_CAPABILITIES,
  createSink(conversationId: string) {
    return createOneBotMessageSink(conversationId, {
      async call() {
        throw new Error(
          `oneBotPlatform.createSink(${conversationId}) requires createDirectOneBotPlatform(url) or createOneBotMessageSink({ call }); ` +
            `live bridge delivery uses createOneBotBubbleController() + deliverBubbles (pause ${BUBBLE_PAUSE_MS}ms).`,
        );
      },
    });
  },
};
