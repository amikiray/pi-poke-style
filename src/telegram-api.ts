/**
 * Minimal Telegram Bot API helpers for the poke delivery companion.
 * Used by integrations/pi-telegram-poke — not by the core style extension.
 */

export interface TelegramApiResult<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

export async function callTelegram<T>(
  botToken: string,
  method: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as TelegramApiResult<T>;
  if (!data.ok) {
    throw new Error(data.description || `Telegram ${method} failed`);
  }
  return data.result as T;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sendBubblesToTelegram(opts: {
  botToken: string;
  chatId: number;
  bubbles: string[];
  replyToMessageId?: number;
  fetchImpl?: typeof fetch;
  sendTyping?: boolean;
}): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const { typingDelayMs } = await import("./bubbles.ts");

  for (let i = 0; i < opts.bubbles.length; i++) {
    const body = opts.bubbles[i]!;
    if (i > 0) {
      if (opts.sendTyping !== false) {
        await callTelegram(opts.botToken, "sendChatAction", {
          chat_id: opts.chatId,
          action: "typing",
        }, fetchImpl).catch(() => {});
      }
      await sleep(typingDelayMs(body));
    }
    await callTelegram(
      opts.botToken,
      "sendMessage",
      {
        chat_id: opts.chatId,
        text: body,
        ...(i === 0 && opts.replyToMessageId
          ? { reply_to_message_id: opts.replyToMessageId }
          : {}),
      },
      fetchImpl,
    );
  }
}
