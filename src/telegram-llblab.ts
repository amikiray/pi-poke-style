import { asChatId } from "./telegram/chunks.ts";

export type TelegramUpdateVerdict = "consume" | "pass";

export type TelegramUpdateHandler = (
  update: unknown,
  execution?: { assertCurrent?: () => void; signal?: AbortSignal },
) => TelegramUpdateVerdict | void | Promise<TelegramUpdateVerdict | void>;

interface Registry {
  readonly version: 1;
  add: (handler: TelegramUpdateHandler) => () => void;
  dispatch: (
    update: unknown,
    execution?: unknown,
  ) => Promise<TelegramUpdateVerdict>;
}

const REGISTRY_KEY = "__piTelegramUpdateHandlerRegistry__";

function isRegistry(value: unknown): value is Registry {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    r.version === 1 &&
    typeof r.add === "function" &&
    typeof r.dispatch === "function"
  );
}

export function ensureTelegramUpdateHandlerRegistry(): Registry {
  const g = globalThis as Record<string, unknown>;
  const existing = g[REGISTRY_KEY];
  if (isRegistry(existing)) return existing;
  const handlers = new Set<TelegramUpdateHandler>();
  const registry: Registry = {
    version: 1,
    add(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    async dispatch(update, execution) {
      for (const handler of handlers) {
        (execution as { assertCurrent?: () => void } | undefined)?.assertCurrent?.();
        const verdict = await handler(update, execution as never);
        if (verdict === "consume") return "consume";
      }
      return "pass";
    },
  };
  g[REGISTRY_KEY] = registry;
  return registry;
}

export function registerLlblabUpdateHandler(handler: TelegramUpdateHandler): () => void {
  return ensureTelegramUpdateHandlerRegistry().add(handler);
}

export function extractPrivateUserText(
  update: unknown,
): {
  chatId: number;
  text: string;
  updateId?: number;
  messageId?: number;
  message: Record<string, unknown>;
} | undefined {
  if (!update || typeof update !== "object") return undefined;
  const u = update as Record<string, any>;
  const m = u.message as Record<string, any> | undefined;
  if (!m || !m.chat || m.chat.type !== "private" || m.from?.is_bot) return undefined;
  const chatId = asChatId(m.chat.id);
  if (chatId === undefined) return undefined;
  const text = String(m.text ?? m.caption ?? "").trim();
  if (!text) return undefined;
  const updateId = typeof u.update_id === "number" ? u.update_id : undefined;
  const messageId = typeof m.message_id === "number" ? m.message_id : undefined;
  return { chatId, text, updateId, messageId, message: m };
}
