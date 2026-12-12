export type OneBotEventVerdict = "consume" | "pass";

export type OneBotEventHandler = (
  event: unknown,
  execution?: { assertCurrent?: () => void; signal?: AbortSignal },
) => OneBotEventVerdict | void | Promise<OneBotEventVerdict | void>;

export interface OneBotEventRegistry {
  readonly version: 1;
  add: (handler: OneBotEventHandler) => () => void;
  dispatch: (event: unknown, execution?: unknown) => Promise<OneBotEventVerdict>;
}

const REGISTRY_KEY = "__piOneBotEventHandlerRegistry__";

function isRegistry(value: unknown): value is OneBotEventRegistry {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return r.version === 1 && typeof r.add === "function" && typeof r.dispatch === "function";
}

export function ensureOneBotEventHandlerRegistry(): OneBotEventRegistry {
  const g = globalThis as Record<string, unknown>;
  const existing = g[REGISTRY_KEY];
  if (isRegistry(existing)) return existing;

  const handlers = new Set<OneBotEventHandler>();
  const registry: OneBotEventRegistry = {
    version: 1,
    add(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    async dispatch(event, execution) {
      for (const handler of handlers) {
        (execution as { assertCurrent?: () => void } | undefined)?.assertCurrent?.();
        const verdict = await handler(event, execution as never);
        if (verdict === "consume") return "consume";
      }
      return "pass";
    },
  };
  g[REGISTRY_KEY] = registry;
  return registry;
}

export function registerOneBotEventHandler(handler: OneBotEventHandler): () => void {
  return ensureOneBotEventHandlerRegistry().add(handler);
}
