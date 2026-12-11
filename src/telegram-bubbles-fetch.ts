/**
 * Optional multi-bubble delivery for stock badlogic/pi-telegram — without forking it.
 *
 * Strategy: wrap globalThis.fetch, observe Bot API calls, and when pi-telegram
 * finalizes an assistant reply we already stashed from message_end, rewrite that
 * delivery into toBubbles() sends.
 *
 * Relies on pi-telegram internals:
 *   - draft finalize = sendMessage(full text)
 *   - message-mode finalize = editMessageText of the preview, OR no-op when the
 *     last throttled preview already equals the final text
 *   - long text (>4096) = clearPreview + chunked sendMessage (message-mode
 *     clearPreview does not delete the preview message)
 *
 * We always observe message-mode preview traffic so that arm() can rewrite a
 *   - chunkParagraphs splits on /\n\n+/ and rejoins with "\n\n", so chunks are
 *     not substrings of the final text when it contains 3+ consecutive newlines.
 *     Residual chunks are therefore recognized by replaying chunkParagraphs and
 *     consuming its output in order (see chunkCursor), never by substring checks.
 *
 * We always observe message-mode preview traffic so that arm() can rewrite a
 * preview that already shows the final (or truncated) text, and so in-flight
 * preview requests that complete after arm still get rewritten. Any error that
 * has not yet delivered a bubble falls back to the original fetch; once any
 * bubble is out, we never resend the full text.
 */

import { toBubbles, streamingBubbles, typingDelayMs, TELEGRAM_LIMIT } from "./bubbles.ts";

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

interface PreviewTrack {
  token: string;
  chatId: number;
  messageId: number;
  lastText: string;
}

interface ArmedState {
  text: string;
  /** Bubbles already delivered for this arm (blocks full-text fallback). */
  bubblesSent: number;
  /** Takeover claimed for this chat/message — suppress duplicate rewrites. */
  takeoverChatId?: number;
  takeoverMessageId?: number;
  /** After we take over a long reply, swallow pi-telegram's chunked sendMessages. */
  swallowChatId?: number;
  /** Expected chunkParagraphs() output of the armed text. */
  chunks?: string[];
  /** Index of the next expected chunk; advances only on an in-order match. */
  chunkCursor: number;
  /** In-flight takeover promise (arm-time or post-preview). */
  takeover?: Promise<void>;
}

/**
 * Draft-mode streaming state per chat. Finished paragraphs are sent as real
 * bubbles while the model is still writing, and the draft only shows the
 * paragraph in progress, so the end of the reply never has to replace one
 * combined draft with several bubbles.
 */
interface DraftStream {
  token: string;
  draftId: unknown;
  /** Last non-empty draft text pi-telegram asked to show (normalized). */
  lastDraft: string;
  /** Bubbles already delivered as real messages during this stream. */
  committed: string[];
  /** Set once the final delivery took over; later stream drafts are dropped. */
  closed: boolean;
  /** Serializes draft handling so commits and the final delivery never interleave. */
  chain: Promise<unknown>;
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

/** Normalize for comparison: CRLF → LF, trim ends. */
export function norm(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

/** Accept Telegram chat_id as number or numeric string. */
export function asChatId(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/** True when a preview body is the final text, or the 4096-truncated form pi-telegram uses. */
export function previewMatchesFinal(previewText: string, finalText: string): boolean {
  const p = norm(previewText);
  const f = norm(finalText);
  if (!p || !f) return false;
  if (p === f) return true;
  if (f.length > TELEGRAM_LIMIT && p === f.slice(0, TELEGRAM_LIMIT)) return true;
  return false;
}

/**
 * Replica of badlogic/pi-telegram's chunkParagraphs (MAX_MESSAGE_LENGTH = 4096).
 * Used to predict exactly which sendMessage bodies sendTextReply will emit for a
 * long reply, so they can be matched in order without substring assumptions.
 */
export function telegramChunks(text: string): string[] {
  if (text.length <= TELEGRAM_LIMIT) return [text];

  const normalized = text.replace(/\r\n/g, "\n");
  const paragraphs = normalized.split(/\n\n+/);
  const chunks: string[] = [];
  let current = "";

  const flushCurrent = (): void => {
    if (current.trim().length > 0) chunks.push(current);
    current = "";
  };

  const splitLongBlock = (block: string): string[] => {
    if (block.length <= TELEGRAM_LIMIT) return [block];
    const lines = block.split("\n");
    const lineChunks: string[] = [];
    let lineCurrent = "";
    for (const line of lines) {
      const candidate = lineCurrent.length === 0 ? line : `${lineCurrent}\n${line}`;
      if (candidate.length <= TELEGRAM_LIMIT) {
        lineCurrent = candidate;
        continue;
      }
      if (lineCurrent.length > 0) {
        lineChunks.push(lineCurrent);
        lineCurrent = "";
      }
      if (line.length <= TELEGRAM_LIMIT) {
        lineCurrent = line;
        continue;
      }
      for (let i = 0; i < line.length; i += TELEGRAM_LIMIT) {
        lineChunks.push(line.slice(i, i + TELEGRAM_LIMIT));
      }
    }
    if (lineCurrent.length > 0) lineChunks.push(lineCurrent);
    return lineChunks;
  };

  for (const paragraph of paragraphs) {
    if (paragraph.length === 0) continue;
    for (const part of splitLongBlock(paragraph)) {
      const candidate = current.length === 0 ? part : `${current}\n\n${part}`;
      if (candidate.length <= TELEGRAM_LIMIT) {
        current = candidate;
      } else {
        flushCurrent();
        current = part;
      }
    }
  }
  flushCurrent();
  return chunks;
}

function sameChunk(a: string, b: string): boolean {
  return a.replace(/\r\n/g, "\n") === b.replace(/\r\n/g, "\n");
}

function computeBubbles(text: string, maxBubbles: number): string[] {
  return toBubbles(text, {
    maxBubbles,
    limit: TELEGRAM_LIMIT,
    splitSingleNewlines: false,
  });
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
  /** Latest message-mode preview per chat (draft traffic is ignored). */
  const previews = new Map<number, PreviewTrack>();
  const draftStreams = new Map<number, DraftStream>();
  const draftChains = new Map<number, Promise<void>>();

  /**
   * "Thinking…" placeholder per chat. An empty sendMessageDraft shows Telegram's
   * thinking placeholder, and pi-telegram's empty draft after the final message
   * used to leave that placeholder bubble behind. Instead: show the placeholder
   * when the user's Telegram message arrives and again between bubbles, and
   * drop the empty draft once the reply is fully delivered.
   */
  interface ThinkState {
    token: string;
    draftId: number;
    /** Placeholder currently expected to be visible. */
    showing: boolean;
    /** Reply fully delivered; empty drafts until the next user message are dropped. */
    done: boolean;
  }
  const think = new Map<number, ThinkState>();
  let draftSeq = 0;

  const draftCall = async (token: string, chatId: number, draftId: number, text: string) => {
    await baseFetch(`https://api.telegram.org/bot${token}/sendMessageDraft`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, draft_id: draftId, text }),
    }).catch(() => {});
  };

  const showThinking = async (chatId: number): Promise<void> => {
    const t = think.get(chatId);
    if (!t || t.done || t.showing) return;
    t.showing = true;
    await draftCall(t.token, chatId, t.draftId, "");
  };

  /** Any real bot message removes the draft placeholder on the client. */
  const noteBotMessage = (chatId: number): void => {
    const t = think.get(chatId);
    if (t) t.showing = false;
  };

  const markDone = (chatId: number): void => {
    const t = think.get(chatId);
    if (t) {
      t.done = true;
      t.showing = false;
    }
  };

  const isPrefixOf = (prefix: string[], all: string[]): boolean =>
    prefix.length <= all.length && prefix.every((b, i) => norm(b) === norm(all[i]!));

  const sendOne = async (token: string, chatId: number, text: string): Promise<void> => {
    noteBotMessage(chatId);
    const res = await baseFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    const data = (await res.json()) as { ok?: boolean; description?: string };
    if (!data.ok) throw new Error(data.description || "sendMessage failed");
  };

  /** Handle one streaming draft update: commit finished bubbles, show only the tail. */
  const handleDraft = async (
    token: string,
    chatId: number,
    body: Record<string, unknown>,
    init: RequestInit | undefined,
    input: RequestInfo | URL,
  ): Promise<Response> => {
    const raw = typeof body.text === "string" ? body.text : "";
    const text = norm(raw);
    let st = draftStreams.get(chatId);

    if (!text) {
      // Draft cleared. After a short reply this follows the final delivery, and
      // the committed bubbles are already consumed. For a long reply (>4096)
      // pi-telegram clears the draft BEFORE sending its chunks, and on abort it
      // clears the draft too, so keep committed bubbles until the final
      // delivery consumes them or a new assistant message starts.
      if (st && !st.closed && st.committed.length === 0) draftStreams.delete(chatId);
      const t = think.get(chatId);
      if (t?.done) {
        // Reply already delivered: an empty draft here would show a stray
        // "Thinking…" bubble under the last message. Drop it.
        return jsonResponse(true);
      }
      return baseFetch(input, init);
    }

    if (st?.closed) {
      if (text === st.lastDraft || st.lastDraft.startsWith(text)) {
        // pi-telegram's last streaming flush landed after the final delivery began.
        return jsonResponse(true);
      }
      // A new assistant message started.
      draftStreams.delete(chatId);
      st = undefined;
    }

    if (!st) {
      st = { token, draftId: body.draft_id, lastDraft: "", committed: [], closed: false, chain: Promise.resolve() };
      draftStreams.set(chatId, st);
    } else if (st.lastDraft && !text.startsWith(st.lastDraft) && !st.lastDraft.startsWith(text)) {
      // Text no longer continues the previous draft: a new assistant message started.
      st.committed = [];
    }
    st.token = token;
    st.draftId = body.draft_id;
    st.lastDraft = text;
    {
      const t = think.get(chatId);
      if (t && typeof body.draft_id === "number") t.draftId = body.draft_id;
    }

    const { complete, tail } = streamingBubbles(raw);
    if (st.committed.length > 0 && !isPrefixOf(st.committed, complete)) {
      // Already-sent bubbles no longer match; stop committing and show the draft as-is.
      return baseFetch(input, init);
    }
    if (!think.has(chatId)) {
      think.set(chatId, { token, draftId: typeof body.draft_id === "number" ? body.draft_id : 1, showing: false, done: false });
    }
    think.get(chatId)!.done = false;
    for (let i = st.committed.length; i < complete.length; i++) {
      const bubble = complete[i]!;
      if (st.committed.length > 0) {
        await showThinking(chatId);
        await sleepFn(Math.min(typingDelayMs(bubble), 600));
      }
      try {
        await sendOne(token, chatId, bubble);
        st.committed.push(bubble);
      } catch {
        break; // retry on the next draft update or at final delivery
      }
    }

    // Keep the thinking placeholder in the draft instead of streaming partial text;
    // each finished bubble then appears after its own "thinking" pause.
    await showThinking(chatId);
    return jsonResponse(true);
  };

  /**
   * Final delivery while bubbles were already committed during streaming:
   * send only what is left, and report success for pi-telegram's own send.
   */
  const finishStreamed = async (
    token: string,
    chatId: number,
    st: DraftStream,
    expected: string,
  ): Promise<Response> => {
    st.closed = true;
    const bubbles = computeBubbles(expected, maxBubbles);
    let firstResult: unknown = { message_id: 0 };
    if (!isPrefixOf(st.committed, bubbles)) {
      // Should not happen: fall back to sending the whole reply as bubbles.
      st.committed = [];
    }
    const rest = bubbles.slice(st.committed.length);
    let sentAny = st.committed.length > 0;
    for (let i = 0; i < rest.length; i++) {
      const bubble = rest[i]!;
      if (sentAny) {
        await showThinking(chatId);
        await sleepFn(typingDelayMs(bubble));
      }
      try {
        const res = await baseFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, text: bubble }),
        });
        const data = (await res.json()) as { ok?: boolean; result?: unknown; description?: string };
        if (!data.ok) throw new Error(data.description || "sendMessage failed");
        if (!sentAny) firstResult = data.result;
        sentAny = true;
        if (armed) armed.bubblesSent++;
      } catch {
        // Partial failure: never resend the full text.
        break;
      }
    }
    st.committed = [];
    markDone(chatId);
    return jsonResponse(firstResult);
  };

  const rememberPreview = (token: string, chatId: number, messageId: number, text: string) => {
    previews.set(chatId, { token, chatId, messageId, lastText: norm(text) });
  };

  const clearPreview = (chatId: number, messageId?: number) => {
    const cur = previews.get(chatId);
    if (!cur) return;
    if (messageId === undefined || cur.messageId === messageId) previews.delete(chatId);
  };

  const sendBubbles = async (
    token: string,
    chatId: number,
    bubbles: string[],
    via: "sendMessage" | "editMessageText",
    editMessageId?: number,
  ): Promise<{ firstResult: unknown; sent: number }> => {
    let firstResult: unknown;
    let sent = 0;
    for (let i = 0; i < bubbles.length; i++) {
      const text = bubbles[i]!;
      if (i > 0) {
        if (think.has(chatId)) {
          await showThinking(chatId);
        } else {
          await baseFetch(`https://api.telegram.org/bot${token}/sendChatAction`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: chatId, action: "typing" }),
          }).catch(() => {});
        }
        await sleepFn(typingDelayMs(text));
      }

      noteBotMessage(chatId);
      if (i === 0 && via === "editMessageText" && editMessageId !== undefined) {
        const res = await baseFetch(`https://api.telegram.org/bot${token}/editMessageText`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, message_id: editMessageId, text }),
        });
        const data = (await res.json()) as { ok?: boolean; result?: unknown; description?: string };
        if (!data.ok) throw new Error(data.description || "editMessageText failed");
        firstResult = data.result;
        sent++;
        if (armed) armed.bubblesSent = sent;
        rememberPreview(token, chatId, editMessageId, text);
      } else {
        const res = await baseFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, text }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          result?: { message_id?: number };
          description?: string;
        };
        if (!data.ok) throw new Error(data.description || "sendMessage failed");
        if (i === 0) firstResult = data.result;
        sent++;
        if (armed) armed.bubblesSent = sent;
        if (i === 0 && data.result?.message_id !== undefined) {
          rememberPreview(token, chatId, data.result.message_id, text);
        }
      }
    }
    return { firstResult: firstResult ?? { message_id: 0 }, sent };
  };

  const claimTakeover = (
    chatId: number,
    messageId?: number,
    opts?: { long?: boolean; consumesFirstChunk?: boolean },
  ): boolean => {
    if (!armed || armed.takeoverChatId !== undefined) return false;
    armed.takeoverChatId = chatId;
    if (messageId !== undefined) armed.takeoverMessageId = messageId;
    // For long replies, enable swallowing immediately so agent_end chunks cannot
    // race out while the async bubble rewrite is still running.
    if (opts?.long) {
      armed.swallowChatId = chatId;
      armed.chunks = telegramChunks(armed.text);
      armed.chunkCursor = opts.consumesFirstChunk ? 1 : 0;
    }
    return true;
  };

  const finishTakeover = (expected: string, chatId: number, long: boolean) => {
    if (!armed || armed.text !== expected) return;
    if (long) {
      armed.swallowChatId = chatId;
      // Keep armed only to swallow residual chunks; cleared by the next arm/disarm.
    } else {
      armed = undefined;
    }
    clearPreview(chatId);
  };

  const runTakeover = async (
    token: string,
    chatId: number,
    expected: string,
    bubbles: string[],
    via: "sendMessage" | "editMessageText",
    editMessageId?: number,
  ): Promise<Response> => {
    const long = expected.length > TELEGRAM_LIMIT;
    try {
      const { firstResult, sent } = await sendBubbles(token, chatId, bubbles, via, editMessageId);
      if (sent > 0) finishTakeover(expected, chatId, long);
      markDone(chatId);
      return jsonResponse(firstResult);
    } catch (err) {
      if (armed && armed.bubblesSent > 0) {
        // Partial delivery: keep swallowing so upstream chunks are not duplicated; never resend full text.
        if (long) armed.swallowChatId = chatId;
        return jsonResponse({ message_id: 0, partial: true });
      }
      // Nothing sent — release claim and swallowing so pi-telegram's own delivery
      // (including later chunks) passes through unchanged.
      if (armed && armed.takeoverChatId === chatId) {
        armed.takeoverChatId = undefined;
        armed.takeoverMessageId = undefined;
        armed.swallowChatId = undefined;
        armed.chunks = undefined;
      }
      throw err;
    }
  };

  /**
   * A long reply (>4096) is delivered by sendTextReply as chunkParagraphs() output.
   * The first such sendMessage equals chunks[0] — which is not necessarily a
   * prefix of the final text, because runs of 3+ newlines collapse to "\n\n".
   */
  const isFirstLongChunk = (text: string, expected: string): boolean => {
    if (expected.length <= TELEGRAM_LIMIT) return false;
    const chunks = telegramChunks(expected);
    if (chunks.length < 2) return false;
    return sameChunk(text, chunks[0]!);
  };

  /** Arm-time or post-preview rewrite when the preview already shows the final text. */
  const rewritePreviewIfReady = (expected: string): void => {
    if (!armed || armed.text !== expected) return;
    if (armed.takeoverChatId !== undefined) return;

    const bubbles = computeBubbles(expected, maxBubbles);
    if (bubbles.length <= 1) return;

    for (const prev of previews.values()) {
      if (!previewMatchesFinal(prev.lastText, expected)) continue;
      const long = expected.length > TELEGRAM_LIMIT;
      if (!claimTakeover(prev.chatId, prev.messageId, { long })) return;
      const token = prev.token;
      const chatId = prev.chatId;
      const messageId = prev.messageId;
      const job = runTakeover(token, chatId, expected, bubbles, "editMessageText", messageId).then(
        () => undefined,
        () => undefined,
      );
      armed.takeover = job;
      return;
    }
  };

  /**
   * After a passthrough preview request succeeds with final (or truncated) text
   * while we are armed, rewrite that message into bubbles.
   */
  const maybeRewriteAfterPreview = async (
    token: string,
    chatId: number,
    messageId: number,
    text: string,
  ): Promise<void> => {
    if (!armed) return;
    const expected = armed.text;
    if (!previewMatchesFinal(text, expected)) return;
    if (armed.takeoverChatId !== undefined) return;

    const bubbles = computeBubbles(expected, maxBubbles);
    if (bubbles.length <= 1) {
      armed = undefined;
      return;
    }
    const long = expected.length > TELEGRAM_LIMIT;
    if (!claimTakeover(chatId, messageId, { long })) return;
    await runTakeover(token, chatId, expected, bubbles, "editMessageText", messageId);
  };

  const wrapped: FetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const match = BOT_API_RE.exec(url);
      if (!match) {
        return baseFetch(input, init);
      }

      const token = match[1]!;
      const method = match[2]!;
      const body = parseBody(init);
      const chatId = body ? asChatId(body.chat_id) : undefined;

      // Incoming user messages: start the reply with a "Thinking…" placeholder bubble.
      if (method === "getUpdates") {
        const res = await baseFetch(input, init);
        try {
          const data = (await res.clone().json()) as {
            ok?: boolean;
            result?: Array<{ message?: { chat?: { id?: number; type?: string }; text?: string; caption?: string; photo?: unknown; document?: unknown } }>;
          };
          if (data.ok && Array.isArray(data.result)) {
            for (const u of data.result) {
              const m = u?.message;
              const id = m?.chat?.id;
              if (!m || typeof id !== "number" || m.chat?.type !== "private") continue;
              if (!(m.text || m.caption || m.photo || m.document)) continue;
              const prev = think.get(id);
              const t: ThinkState = { token, draftId: prev?.draftId ?? 1, showing: false, done: false };
              think.set(id, t);
              await showThinking(id);
            }
          }
        } catch {
          // ignore
        }
        return res;
      }

      // Draft streaming: commit finished paragraphs early and preview only the tail.
      if (method === "sendMessageDraft" && body && chatId !== undefined && typeof body.text === "string") {
        const prevChain = draftChains.get(chatId) ?? Promise.resolve();
        const run = prevChain.catch(() => {}).then(() => handleDraft(token, chatId, body, init, input));
        draftChains.set(chatId, run.then(() => undefined, () => undefined));
        return await run;
      }

      // Final draft-mode delivery (sendMessage of the full text) or the first
      // chunk of a long reply, when bubbles were already committed while streaming.
      if (method === "sendMessage" && body && chatId !== undefined && typeof body.text === "string") {
        const st = draftStreams.get(chatId);
        if (st && st.committed.length > 0 && armed) {
          await (draftChains.get(chatId) ?? Promise.resolve()).catch(() => {});
          const text = norm(body.text);
          const expected = norm(armed.text);
          const isFinal = text === expected;
          const isLongFirst = !isFinal && isFirstLongChunk(text, expected);
          if ((isFinal || isLongFirst) && armed.takeoverChatId === undefined) {
            const long = expected.length > TELEGRAM_LIMIT;
            if (claimTakeover(chatId, undefined, { long, consumesFirstChunk: isLongFirst })) {
              const res = await finishStreamed(token, chatId, st, expected);
              if (armed) {
                if (long) finishTakeover(expected, chatId, true);
                else armed = undefined;
              }
              return res;
            }
          }
        }
      }

      // Swallow pi-telegram's chunked sendMessage for a long reply we took over.
      // Only the next expected chunk, in order, is swallowed; anything else
      // (command replies, error notices, other chats) passes through untouched.
      if (
        method === "sendMessage" &&
        body &&
        armed &&
        armed.swallowChatId !== undefined &&
        chatId === armed.swallowChatId &&
        typeof body.text === "string" &&
        armed.chunks &&
        armed.chunkCursor < armed.chunks.length &&
        sameChunk(body.text, armed.chunks[armed.chunkCursor]!)
      ) {
        armed.chunkCursor++;
        if (armed.chunkCursor >= armed.chunks.length) {
          armed = undefined;
        }
        return jsonResponse({
          message_id: Date.now() % 1_000_000_000,
          chat: { id: chatId, type: "private" },
          date: Math.floor(Date.now() / 1000),
          text: body.text,
        });
      }

      // Track / handle message-mode preview and finalization traffic.
      if (
        body &&
        chatId !== undefined &&
        typeof body.text === "string" &&
        (method === "sendMessage" || method === "editMessageText")
      ) {
        const text = norm(body.text);
        const expected = armed ? norm(armed.text) : "";

        // Exact final-text match: intercept before the full message goes out.
        if (armed && expected && text === expected && armed.takeoverChatId === undefined) {
          const bubbles = computeBubbles(expected, maxBubbles);
          if (bubbles.length <= 1) {
            armed = undefined;
            const res = await baseFetch(input, init);
            noteBotMessage(chatId);
            markDone(chatId);
            return res;
          }

          if (method === "sendMessage") {
            const long = expected.length > TELEGRAM_LIMIT;
            if (!claimTakeover(chatId, undefined, { long })) return baseFetch(input, init);
            return await runTakeover(token, chatId, expected, bubbles, "sendMessage");
          }

          if (method === "editMessageText" && typeof body.message_id === "number") {
            const long = expected.length > TELEGRAM_LIMIT;
            if (!claimTakeover(chatId, body.message_id, { long })) {
              return baseFetch(input, init);
            }
            return await runTakeover(
              token,
              chatId,
              expected,
              bubbles,
              "editMessageText",
              body.message_id,
            );
          }
        }

        // Long reply: first chunked sendMessage is a leading prefix, never the full text.
        if (
          armed &&
          expected &&
          method === "sendMessage" &&
          isFirstLongChunk(text, expected) &&
          armed.takeoverChatId === undefined
        ) {
          const bubbles = computeBubbles(expected, maxBubbles);
          if (bubbles.length <= 1) {
            armed = undefined;
            return baseFetch(input, init);
          }
          // Prefer rewriting an existing message-mode preview (avoids duplicate leftover).
          const prev = previews.get(chatId);
          if (prev && previewMatchesFinal(prev.lastText, expected)) {
            if (!claimTakeover(chatId, prev.messageId, { long: true, consumesFirstChunk: true })) {
              return baseFetch(input, init);
            }
            // Swallow this chunk; rewrite preview instead.
            const job = runTakeover(
              token,
              chatId,
              expected,
              bubbles,
              "editMessageText",
              prev.messageId,
            );
            armed.takeover = job.then(
              () => undefined,
              () => undefined,
            );
            await job;
            return jsonResponse({
              message_id: Date.now() % 1_000_000_000,
              chat: { id: chatId, type: "private" },
              date: Math.floor(Date.now() / 1000),
              text,
            });
          }
          if (!claimTakeover(chatId, undefined, { long: true, consumesFirstChunk: true })) {
            return baseFetch(input, init);
          }
          return await runTakeover(token, chatId, expected, bubbles, "sendMessage");
        }

        // Passthrough preview (or unrelated) call — then maybe rewrite if it landed the final text.
        const res = await baseFetch(input, init);
        try {
          const data = (await res.clone().json()) as {
            ok?: boolean;
            result?: { message_id?: number };
          };
          if (data.ok && data.result) {
            if (method === "sendMessage" && typeof data.result.message_id === "number") {
              rememberPreview(token, chatId, data.result.message_id, text);
              if (armed) {
                await maybeRewriteAfterPreview(token, chatId, data.result.message_id, text);
              }
            } else if (method === "editMessageText" && typeof body.message_id === "number") {
              rememberPreview(token, chatId, body.message_id, text);
              if (armed) {
                await maybeRewriteAfterPreview(token, chatId, body.message_id, text);
              }
            }
          }
        } catch {
          // ignore parse errors on passthrough
        }
        return res;
      }

      // deleteMessage / sendMessageDraft / etc. — keep preview map honest for deletes.
      if (method === "deleteMessage" && body && chatId !== undefined && typeof body.message_id === "number") {
        const res = await baseFetch(input, init);
        clearPreview(chatId, body.message_id);
        return res;
      }

      return baseFetch(input, init);
    } catch {
      // Never break pi-telegram with a full-text resend after partial bubble delivery.
      if (armed && armed.bubblesSent > 0) {
        return jsonResponse({ message_id: 0, partial: true });
      }
      try {
        return await baseFetch(input, init);
      } catch (err) {
        throw err;
      }
    }
  };

  return {
    arm(text: string) {
      const t = norm(text);
      armed = t ? { text: t, bubblesSent: 0, chunkCursor: 0 } : undefined;
      if (!armed) return;
      // If message-mode preview already shows the final (or truncated) text, rewrite now.
      rewritePreviewIfReady(t);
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
      previews.clear();
      draftStreams.clear();
    },
    get installed() {
      return installed;
    },
  };
}
