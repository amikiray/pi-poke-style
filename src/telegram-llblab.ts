/**
 * Optional hooks into @llblab/pi-telegram without making it a hard dependency.
 *
 * Mid-turn Steer: llblab only puts a waiting prompt on the Steer lane via a 🔥
 * reaction or the queue menu. There is no public API for an extension to admit a
 * brand-new message as Steer or to call applyReactionByMessageId. The supported
 * escape hatch is registerTelegramUpdateHandler returning "consume", then
 * delivering via pi.sendUserMessage(..., { deliverAs: "steer" }) so the message
 * never enters llblab's default queue (and is not answered twice).
 */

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

/** Prefer llblab's registry; otherwise install the documented v1 contract. */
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

/** True when this update is a private user text message we might steer. */
export function extractPrivateUserText(
  update: unknown,
): { chatId: number; text: string; message: Record<string, unknown> } | undefined {
  if (!update || typeof update !== "object") return undefined;
  const u = update as Record<string, any>;
  // Mid-turn steer only for new messages; edits pass through to the bridge.
  const m = u.message as Record<string, any> | undefined;
  if (!m || !m.chat || m.chat.type !== "private" || m.from?.is_bot) return undefined;
  const chatId = typeof m.chat.id === "number" ? m.chat.id : Number(m.chat.id);
  if (!Number.isFinite(chatId)) return undefined;
  const text = String(m.text ?? m.caption ?? "").trim();
  if (!text) return undefined;
  return { chatId, text, message: m };
}
