/**
 * Optional multi-bubble delivery for stock badlogic/pi-telegram — without forking it.
 *
 * Strategy: wrap globalThis.fetch, observe Bot API calls, and when pi-telegram
 * finalizes an assistant reply we already stashed from message_end, rewrite that
 * one call into toBubbles() sends.
 *
 * Relies on pi-telegram internals (draft finalize = sendMessage; message-mode
 * finalize = editMessageText of the preview; long text = clear + chunked
 * sendMessage). Any error falls back to the original fetch unchanged.
 */

import { toBubbles, typingDelayMs, TELEGRAM_LIMIT } from "./bubbles.ts";

const BOT_API_RE = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/([A-Za-z0-9_]+)$/;

type FetchFn = typeof fetch;

export interface TelegramBubbleController {
  /** Stash the assistant text that pi-telegram is about to deliver. */
  arm(text: string): void;
  /** Drop any armed text (abort / non-telegram / disabled). */
  disarm(): void;
  install(): void;
  uninstall(): void;
  get installed(): boolean;
}

interface ArmedState {
  text: string;
  /** After we take over a multi-send for long replies, swallow residual chunks. */
  swallowChatId?: number;
  swallowNeedle?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function jsonResponse(result: unknown, httpOk = true): Response {
  const body = JSON.stringify({ ok: true, result });
  return new Response(body, {
    status: httpOk ? 200 : 500,
    headers: { "content-type": "application/json" },
  });
}

function parseBody(init?: RequestInit): Record<string, unknown> | null {
  if (!init || init.body == null) return null;
  if (typeof init.body !== "string") return null;
  try {
    return JSON.parse(init.body) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function norm(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

export function createTelegramBubbleFetch(options?: {
  fetchImpl?: FetchFn;
  sleepFn?: (ms: number) => Promise<void>;
  maxBubbles?: number;
}): TelegramBubbleController {
  const baseFetch: FetchFn = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const sleepFn = options?.sleepFn ?? sleep;
  const maxBubbles = options?.maxBubbles ?? 8;

  let installed = false;
  let previous: FetchFn | undefined;
  let armed: ArmedState | undefined;

  const sendBubbles = async (
    token: string,
    chatId: number,
    bubbles: string[],
    via: "sendMessage" | "editMessageText",
    editMessageId?: number,
  ): Promise<Response> => {
    let firstResult: unknown;
    for (let i = 0; i < bubbles.length; i++) {
      const text = bubbles[i]!;
      if (i > 0) {
        await baseFetch(`https://api.telegram.org/bot${token}/sendChatAction`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, action: "typing" }),
        }).catch(() => {});
        await sleepFn(typingDelayMs(text));
      }

      if (i === 0 && via === "editMessageText" && editMessageId !== undefined) {
        const res = await baseFetch(`https://api.telegram.org/bot${token}/editMessageText`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, message_id: editMessageId, text }),
        });
        const data = (await res.json()) as { ok?: boolean; result?: unknown; description?: string };
        if (!data.ok) throw new Error(data.description || "editMessageText failed");
        firstResult = data.result;
      } else {
        const res = await baseFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, text }),
        });
        const data = (await res.json()) as { ok?: boolean; result?: unknown; description?: string };
        if (!data.ok) throw new Error(data.description || "sendMessage failed");
        if (i === 0) firstResult = data.result;
      }
    }
    return jsonResponse(firstResult ?? { message_id: 0 });
  };

  const wrapped: FetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const match = BOT_API_RE.exec(url);
      if (!match || !armed) {
        return baseFetch(input, init);
      }

      const token = match[1]!;
      const method = match[2]!;
      const body = parseBody(init);

      // Swallow residual chunked sendMessage after we already rewrote a long reply.
      if (
        method === "sendMessage" &&
        body &&
        armed.swallowChatId !== undefined &&
        body.chat_id === armed.swallowChatId &&
        typeof body.text === "string" &&
        armed.swallowNeedle &&
        armed.swallowNeedle.includes(norm(body.text))
      ) {
        return jsonResponse({
          message_id: Date.now() % 1_000_000_000,
          chat: { id: body.chat_id, type: "private" },
          date: Math.floor(Date.now() / 1000),
          text: body.text,
        });
      }

      if (!body || typeof body.text !== "string" || typeof body.chat_id !== "number") {
        return baseFetch(input, init);
      }

      const text = norm(body.text);
      const expected = norm(armed.text);
      if (!expected || text !== expected) {
        return baseFetch(input, init);
      }

      const bubbles = toBubbles(expected, {
        maxBubbles,
        limit: TELEGRAM_LIMIT,
        splitSingleNewlines: false,
      });

      // Single bubble: nothing to rewrite.
      if (bubbles.length <= 1) {
        armed = undefined;
        return baseFetch(input, init);
      }

      if (method === "sendMessage") {
        const chatId = body.chat_id as number;
        const response = await sendBubbles(token, chatId, bubbles, "sendMessage");
        // Long upstream path may still emit more chunked sendMessages — swallow them.
        if (expected.length > TELEGRAM_LIMIT) {
          armed = { text: expected, swallowChatId: chatId, swallowNeedle: expected };
        } else {
          armed = undefined;
        }
        return response;
      }

      if (method === "editMessageText" && typeof body.message_id === "number") {
        const chatId = body.chat_id as number;
        const response = await sendBubbles(
          token,
          chatId,
          bubbles,
          "editMessageText",
          body.message_id as number,
        );
        armed = undefined;
        return response;
      }

      return baseFetch(input, init);
    } catch {
      // Never break pi-telegram: fall through to original fetch.
      try {
        return baseFetch(input, init);
      } catch (err) {
        throw err;
      }
    }
  };

  return {
    arm(text: string) {
      const t = norm(text);
      armed = t ? { text: t } : undefined;
    },
    disarm() {
      armed = undefined;
    },
    install() {
      if (installed) return;
      previous = globalThis.fetch;
      globalThis.fetch = wrapped as typeof fetch;
      installed = true;
    },
    uninstall() {
      if (!installed) return;
      if (previous) globalThis.fetch = previous;
      previous = undefined;
      installed = false;
      armed = undefined;
    },
    get installed() {
      return installed;
    },
  };
}
