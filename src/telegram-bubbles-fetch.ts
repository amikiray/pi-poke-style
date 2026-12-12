/**
 * Telegram adapter transport: multi-bubble delivery for stock badlogic/pi-telegram
 * and @llblab/pi-telegram — without forking either. Bubble sends go through
 * delivery-core.deliverBubbles(); draft reveal here is an optional Telegram enhancement.
 *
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

import { toBubbles, streamingBubbles, TELEGRAM_LIMIT } from "./bubbles.ts";
import { normalizeTelegramBody, stripTrailingChatPeriod, stripTrailingPeriodFromBody, telegramMethodFromUrl } from "./punctuation.ts";
import {
  ACK_PHRASES_EN,
  ACK_PHRASES_ZH,
  BUBBLE_PAUSE_MS,
  PLAIN_PUSH_CAPABILITIES,
  deliverBubbles,
  pickAckPhrase as pickAckPhraseCore,
  type EnhancedMessageSink,
} from "./delivery-core.ts";
import {
  findMidTurnSteerCandidates,
  fingerprintTelegramPrompt,
  formatTelegramSteerPrompt,
  neuterSteeredUpdates,
  telegramMessageHasMedia,
} from "./telegram-steer.ts";

const BOT_API_RE = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/([A-Za-z0-9_]+)$/;

/** Telegram Bot API native rich-message character limit (llblab uses this). */
export const TELEGRAM_RICH_LIMIT = 32768;

/**
 * Plain text carried by a sendRichMessage / sendRichMessageDraft body.
 * Prefers markdown (llblab's default assistant.rendering="rich" path), then html,
 * then a shallow walk of rich blocks. Returns undefined when nothing extractable.
 */
export function extractRichMessageText(rich: unknown): string | undefined {
  if (!rich || typeof rich !== "object") return undefined;
  const r = rich as Record<string, unknown>;
  if (typeof r.markdown === "string") return r.markdown;
  if (typeof r.html === "string") return r.html;
  if (Array.isArray(r.blocks)) {
    const parts: string[] = [];
    const walk = (node: unknown): void => {
      if (node == null) return;
      if (typeof node === "string") {
        parts.push(node);
        return;
      }
      if (Array.isArray(node)) {
        for (const x of node) walk(x);
        return;
      }
      if (typeof node !== "object") return;
      const o = node as Record<string, unknown>;
      if ("text" in o) walk(o.text);
      if ("summary" in o) walk(o.summary);
      if (Array.isArray(o.blocks)) walk(o.blocks);
    };
    walk(r.blocks);
    const joined = parts.join("").trim();
    return joined || undefined;
  }
  return undefined;
}

/**
 * Rich (markdown) content -> the ordinary text the plain sendMessage path delivers.
 *
 * Before llblab, badlogic/pi-telegram sent the assistant text with sendMessage /
 * sendMessageDraft and no parse_mode, so whatever the model wrote was shown as-is.
 * The style asks for plain text in chat, so normally nothing changes here. When the
 * model did write markdown, rich rendering would have hidden the markers; sending
 * them through plain sendMessage would show them raw. So formatting markers that
 * rich rendering consumes are removed and their text kept: headings, bold, italic,
 * strikethrough, inline code, links ("label (url)"), blockquote markers, and the
 * fence lines around code blocks (code itself stays exact). List markers stay, as
 * plain text lists always showed them. Fenced and inline code are never rewritten.
 */
export function richMarkdownToPlainText(markdown: string): string {
  const lines = (markdown ?? "").replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let fence: { marker: string; length: number } | undefined;
  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (
        fenceMatch &&
        fenceMatch[1]![0] === fence.marker &&
        fenceMatch[1]!.length >= fence.length &&
        fenceMatch[2]!.trim() === ""
      ) {
        fence = undefined;
        continue; // drop closing fence line
      }
      out.push(line); // code stays exact
      continue;
    }
    if (fenceMatch) {
      fence = { marker: fenceMatch[1]![0]!, length: fenceMatch[1]!.length };
      continue; // drop opening fence line (and language tag)
    }
    out.push(plainMarkdownLine(line));
  }
  return out.join("\n");
}

function plainInline(text: string): string {
  // Protect inline code spans first; their content is kept verbatim.
  const spans: string[] = [];
  let t = text.replace(/(`+)([^`]*?)\1/g, (_m, _ticks, code: string) => {
    spans.push(code);
    return `\u0000${spans.length - 1}\u0000`;
  });
  // Images and links.
  t = t.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, alt: string) => alt);
  t = t.replace(
    /\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
    (_m, label: string, url: string) => {
      const clean = url.replace(/^<|>$/g, "");
      return label.trim() === clean ? label : `${label} (${clean})`;
    },
  );
  // Bold / italic / strikethrough. Delimiters must hug non-space content.
  t = t.replace(/\*\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*\*/g, "$1");
  t = t.replace(/\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*/g, "$1");
  t = t.replace(/__(?=\S)([\s\S]+?)(?<=\S)__/g, "$1");
  t = t.replace(/~~(?=\S)([\s\S]+?)(?<=\S)~~/g, "$1");
  t = t.replace(/(^|[^\p{L}\p{N}*\\])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\p{L}\p{N}*])/gu, "$1$2");
  t = t.replace(/(^|[^\p{L}\p{N}_\\])_(?=\S)([^_\n]+?)(?<=\S)_(?![\p{L}\p{N}_])/gu, "$1$2");
  // Markdown escapes of punctuation.
  t = t.replace(/\\([\\`*_{}\[\]()#+\-.!>~|])/g, "$1");
  return t.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => spans[Number(i)] ?? "");
}

function plainMarkdownLine(line: string): string {
  let l = line;
  // Blockquote markers (possibly nested).
  l = l.replace(/^(\s{0,3})(?:> ?)+/, "$1");
  // Headings: "## Title" -> "Title"; closing hashes dropped too.
  const h = /^(\s{0,3})#{1,6}\s+(.*?)\s*#*\s*$/.exec(l);
  if (h) l = h[1]! + h[2]!;
  return plainInline(l);
}

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  apos: "'",
  nbsp: " ",
};

/** Rich HTML content -> ordinary text: tags removed, entities decoded. */
export function richHtmlToPlainText(html: string): string {
  return (html ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/&(#39|amp|lt|gt|quot|apos|nbsp);/g, (_m, e: string) => HTML_ENTITIES[e] ?? _m);
}

interface RichPlain {
  text: string;
  /** parse_mode for the plain send, when the conversion produced Telegram HTML. */
  parseMode?: "HTML";
}

/**
 * Convert a rich_message payload to ordinary text delivery. Markdown and HTML
 * become plain text (no parse_mode), the same as the plain sendMessage path.
 */
export function richMessageToPlain(rich: unknown): RichPlain | undefined {
  if (!rich || typeof rich !== "object") return undefined;
  const r = rich as Record<string, unknown>;
  if (typeof r.markdown === "string") return { text: richMarkdownToPlainText(r.markdown) };
  if (typeof r.html === "string") return { text: richHtmlToPlainText(r.html) };
  // Block-built rich messages (tool activity, media) are not assistant text: leave them.
  return undefined;
}

/** Body text for either plain sendMessage or rich sendRichMessage* calls. */
export function telegramOutboundText(
  method: string,
  body: Record<string, unknown> | null,
): string | undefined {
  if (!body) return undefined;
  if (
    method === "sendMessage" ||
    method === "sendMessageDraft" ||
    method === "editMessageText"
  ) {
    if (typeof body.text === "string") return body.text;
    if (method === "editMessageText" && body.rich_message) {
      return extractRichMessageText(body.rich_message);
    }
    return undefined;
  }
  if (method === "sendRichMessage" || method === "sendRichMessageDraft") {
    return extractRichMessageText(body.rich_message);
  }
  return undefined;
}


type FetchFn = typeof fetch;

export interface MidTurnTelegramMessage {
  chatId: number;
  text: string;
  updateId?: number;
}

export type MidTurnTelegramHandler = (msg: MidTurnTelegramMessage) => boolean | void;

export interface TelegramBubbleController {
  /** Stash the assistant text that pi-telegram is about to deliver. */
  arm(text: string): void;
  /** Drop any armed text (abort / non-telegram / disabled). */
  disarm(): void;
  install(): void;
  uninstall(): void;
  get installed(): boolean;
  /**
   * A Telegram-originated agent run started (before_agent_start with a
   * "[telegram]" prompt). Enables the slow-turn acknowledgement for this run.
   */
  beginTelegramTurn(): void;
  /** A non-Telegram agent run started: never acknowledge it. */
  beginOtherTurn(): void;
  /** The model started executing a tool in the current run. */
  noteToolStart(): void;
  /** The current run ended, was aborted, or failed: cancel any pending acknowledgement. */
  endTurn(): void;
  /** Chat id of the active Telegram acknowledgement turn, if any. */
  getActiveChatId(): number | undefined;
  /** Register a handler for mid-turn text messages observed in getUpdates. */
  setMidTurnHandler(handler: MidTurnTelegramHandler | undefined): void;
  /** Mark a fingerprint as already steered (dedupe with llblab update handlers). */
  noteSteered(fingerprint: string): void;
  /** True when this fingerprint was steered recently. */
  wasSteered(fingerprint: string): boolean;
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
  /** Delay after the user's Telegram message before a slow-turn acknowledgement may be sent. */
  ackDelayMs?: number;
  /** Timeout for the acknowledgement sendMessage itself (hung network must not block forever). */
  ackFetchTimeoutMs?: number;
  /** Max time delivery waits for an in-flight acknowledgement before continuing. */
  ackWaitCapMs?: number;
  nowFn?: () => number;
  randomFn?: () => number;
  onMidTurnMessage?: MidTurnTelegramHandler;
}): TelegramBubbleController {
  const baseFetchRaw: FetchFn = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const baseFetch: FetchFn = async (input, init) => {
    if (init && typeof init.body === "string") {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = telegramMethodFromUrl(url);
      let body = normalizeTelegramBody(method, init.body);
      // Completed messages drop a final chat period. Drafts are prefixes, so a
      // period at the end of a draft may still be in the middle of the bubble.
      body = stripTrailingPeriodFromBody(method, body);
      if (body !== init.body) init = { ...init, body };
    }
    return baseFetchRaw(input, init);
  };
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
   * Draft-mode bookkeeping per chat.
   *
   * Before each outgoing bubble we wait briefly (the bot's typing indicator
   * already shows Telegram's own three animated dots during that pause), then
   * reveal the bubble text in a draft in a few growing prefixes, then persist
   * it with sendMessage, which makes the client replace the draft with the real
   * message. No literal "..." draft is sent: in 0.1.10 it showed up next to the
   * default animated dots, so the user saw six dots. Empty drafts are never
   * sent or forwarded:
   * Telegram renders an empty sendMessageDraft as a "Thinking…" placeholder, and
   * in 0.1.9 that placeholder stayed visible (first at the end, then at the
   * front) instead of being replaced like a text draft.
   */
  interface DraftChat {
    token: string;
    /** Non-zero draft id, the one pi-telegram uses for this chat when known. */
    draftId: number;
    /** Set when one of our animation drafts failed: stop animating this chat. */
    animOff: boolean;
    /**
     * True once this chat has used sendRichMessage / sendRichMessageDraft
     * (llblab assistant.rendering="rich"). Bubble sends and typing reveals then
     * stay on the rich Bot API so formatting is preserved.
     */
    rich: boolean;
  }
  const draftChats = new Map<number, DraftChat>();

  const DOTS_MS = BUBBLE_PAUSE_MS;
  const REVEAL_STEPS = 3;
  const REVEAL_STEP_MS = 110;

  const draftChat = (token: string, chatId: number, draftId?: unknown, rich?: boolean): DraftChat => {
    let d = draftChats.get(chatId);
    if (!d) {
      d = { token, draftId: 1, animOff: false, rich: false };
      draftChats.set(chatId, d);
    }
    d.token = token;
    if (typeof draftId === "number" && Number.isInteger(draftId) && draftId !== 0) d.draftId = draftId;
    if (rich) d.rich = true;
    return d;
  };

  const markRichChat = (token: string, chatId: number, draftId?: unknown): void => {
    draftChat(token, chatId, draftId, true);
  };

  /**
   * Text to deliver for a bubble. Chats fed by llblab rich calls get the rich
   * markdown converted to ordinary text; plain chats are unchanged.
   */
  const plainForChat = (chatId: number, text: string): string =>
    draftChats.get(chatId)?.rich === true ? richMarkdownToPlainText(text) : text;

  /** Send a non-empty draft for the animation. Returns false if it failed. */
  const animDraft = async (token: string, chatId: number, text: string): Promise<boolean> => {
    // Never send an empty draft ("Thinking…" placeholder) or a dots-only draft (six dots).
    if (!text.trim() || /^(\.\.\.|…)$/.test(text.trim())) return true;
    const d = draftChat(token, chatId);
    try {
      // Always the plain draft path, even when llblab delivered rich drafts.
      const url = `https://api.telegram.org/bot${token}/sendMessageDraft`;
      const body = { chat_id: chatId, draft_id: d.draftId || 1, text };
      const res = await baseFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as { ok?: boolean };
      return data.ok === true;
    } catch {
      return false;
    }
  };

  const revealPrefixes = (text: string): string[] => {
    const chars = Array.from(text);
    if (chars.length <= 1) return [text];
    const steps = Math.min(REVEAL_STEPS, chars.length);
    const out: string[] = [];
    for (let k = 1; k <= steps; k++) {
      const p = chars.slice(0, Math.max(1, Math.round((chars.length * k) / steps))).join("");
      if (out[out.length - 1] !== p) out.push(p);
    }
    return out;
  };

  /**
   * Draft chats only: short pause (no draft is sent, so only Telegram's default
   * animated typing dots are visible), then a few growing prefixes of the
   * bubble. The caller then sends the bubble, which clears the draft.
   * Message-mode chats (drafts never seen) are left untouched.
   */
  const animateBeforeBubble = async (token: string, chatId: number, bubble: string): Promise<boolean> => {
    const d = draftChats.get(chatId);
    if (!d || d.animOff) return false;
    noteVisible(chatId);
    await sleepFn(DOTS_MS);
    // Reveal the text the user will actually receive (plain for rich chats).
    for (const p of revealPrefixes(stripTrailingChatPeriod(plainForChat(chatId, bubble)))) {
      if (!(await animDraft(token, chatId, p))) {
        d.animOff = true;
        break;
      }
      await sleepFn(REVEAL_STEP_MS);
    }
    return true;
  };

  const isPrefixOf = (prefix: string[], all: string[]): boolean =>
    prefix.length <= all.length && prefix.every((b, i) => norm(b) === norm(all[i]!));

  const sendOne = async (token: string, chatId: number, text: string): Promise<void> => {
    // Always ordinary sendMessage (rich content is converted to plain text).
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    const body: Record<string, unknown> = { chat_id: chatId, text: plainForChat(chatId, text) };
    const res = await baseFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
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
      // Never forward an empty draft: Telegram shows it as a "Thinking…"
      // placeholder bubble that can stay in the chat. Text drafts are replaced
      // by the real sendMessage, so nothing needs clearing here.
      return jsonResponse(true);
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
    draftChat(token, chatId, body.draft_id).animOff = false;

    const { complete, tail } = streamingBubbles(raw);
    if (st.committed.length > 0 && !isPrefixOf(st.committed, complete)) {
      // Already-sent bubbles no longer match; stop committing and show the draft as-is.
      noteVisible(chatId);
      if (body.__richDraft === true) {
        return forwardRichAsPlain(token, "sendRichMessageDraft", body, init, input);
      }
      return baseFetch(input, init);
    }
    for (let i = st.committed.length; i < complete.length; i++) {
      const bubble = complete[i]!;
      // Short pause, then the bubble typed out in the draft, then the real bubble.
      if (ackSending) await awaitAckSettled();
      noteVisible(chatId);
      await animateBeforeBubble(token, chatId, bubble);
      try {
        await sendOne(token, chatId, bubble);
        st.committed.push(bubble);
      } catch {
        break; // retry on the next draft update or at final delivery
      }
    }

    // Do not stream the partial paragraph: the next bubble starts with its own
    // pause and typing reveal once it is ready.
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
      if (ackSending) await awaitAckSettled();
      noteVisible(chatId);
      await animateBeforeBubble(token, chatId, bubble);
      try {
        await sendOne(token, chatId, bubble);
        if (!sentAny) firstResult = { message_id: 0 };
        sentAny = true;
        if (armed) armed.bubblesSent++;
      } catch {
        // Partial failure: never resend the full text.
        break;
      }
    }
    st.committed = [];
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

  /**
   * Shared-core delivery for one chat: pause → optional draft reveal → sendMessage.
   * Message-mode (no drafts) uses typing indicators instead of draft reveal.
   */
  const deliverSendMessageBubbles = async (
    token: string,
    chatId: number,
    bubbles: string[],
  ): Promise<{ firstResult: unknown; sent: number }> => {
    let firstResult: unknown;
    let sent = 0;
    const draft = draftChats.get(chatId);
    const useDrafts = !!(draft && !draft.animOff);
    // Convert rich markdown once, before the reveal prefixes are cut, so drafts
    // never show half-open markers; the sink then sends the plain text as-is.
    bubbles = bubbles.map((b) => stripTrailingChatPeriod(plainForChat(chatId, b)));
    const sink: EnhancedMessageSink = {
      async sendMessage(text: string) {
        if (ackSending) await awaitAckSettled();
        noteVisible(chatId);
        const url = `https://api.telegram.org/bot${token}/sendMessage`;
        const body: Record<string, unknown> = { chat_id: chatId, text };
        const res = await baseFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          result?: { message_id?: number };
          description?: string;
        };
        if (!data.ok) throw new Error(data.description || "sendMessage failed");
        if (sent === 0) {
          firstResult = data.result;
          if (data.result?.message_id !== undefined) {
            rememberPreview(token, chatId, data.result.message_id, text);
          }
        }
        sent++;
        if (armed) armed.bubblesSent = sent;
      },
      async showDraft(text: string) {
        noteVisible(chatId);
        return animDraft(token, chatId, text);
      },
      async showTyping() {
        await baseFetch(`https://api.telegram.org/bot${token}/sendChatAction`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, action: "typing" }),
        }).catch(() => {});
      },
    };
    await deliverBubbles(sink, bubbles, {
      // Draft clients: pause + reveal only (Telegram already shows typing dots).
      // Plain message-mode: pause + typing action, no draft.
      capabilities: useDrafts
        ? { drafts: true, typingIndicator: false }
        : { ...PLAIN_PUSH_CAPABILITIES, typingIndicator: true },
      pauseMs: BUBBLE_PAUSE_MS,
      sleepFn,
      revealPrefixes: useDrafts ? revealPrefixes : undefined,
      revealStepMs: REVEAL_STEP_MS,
    });
    return { firstResult: firstResult ?? { message_id: 0 }, sent };
  };

  const sendBubbles = async (
    token: string,
    chatId: number,
    bubbles: string[],
    via: "sendMessage" | "editMessageText",
    editMessageId?: number,
  ): Promise<{ firstResult: unknown; sent: number }> => {
    // Preview rewrite: first bubble edits the existing message, then shared core
    // pushes the rest as ordinary sendMessage bubbles.
    if (via === "editMessageText" && editMessageId !== undefined && bubbles.length > 0) {
      if (ackSending) await awaitAckSettled();
      noteVisible(chatId);
      const text = bubbles[0]!;
      const res = await baseFetch(`https://api.telegram.org/bot${token}/editMessageText`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, message_id: editMessageId, text }),
      });
      const data = (await res.json()) as { ok?: boolean; result?: unknown; description?: string };
      if (!data.ok) throw new Error(data.description || "editMessageText failed");
      let sent = 1;
      if (armed) armed.bubblesSent = sent;
      rememberPreview(token, chatId, editMessageId, text);
      if (bubbles.length === 1) return { firstResult: data.result, sent };
      const rest = await deliverSendMessageBubbles(token, chatId, bubbles.slice(1));
      return { firstResult: data.result, sent: sent + rest.sent };
    }
    return deliverSendMessageBubbles(token, chatId, bubbles);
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


  // ---------------------------------------------------------------------------
  // Slow-turn acknowledgement ("等我一下").
  //
  // When a Telegram turn starts calling tools and about 10 s have passed since
  // the user's message arrived, and nothing of the reply is visible yet, send
  // one short real bubble so the user knows the message was picked up.
  // The wait is long enough that a brief tool detour before a casual reply
  // finishes first, and the phrase is a pause rather than "I'm checking". At most
  // one per turn. Never a draft, so the empty-draft and dots-draft guards are
  // untouched. The acknowledgement goes through baseFetch directly, so it is
  // never mistaken for pi-telegram's delivery.
  // ---------------------------------------------------------------------------
  const ackDelayMs = options?.ackDelayMs ?? 10000;
  const ackFetchTimeoutMs = options?.ackFetchTimeoutMs ?? 8000;
  const ackWaitCapMs = options?.ackWaitCapMs ?? 8000;
  const nowFn = options?.nowFn ?? Date.now;
  const randomFn = options?.randomFn ?? Math.random;
  let onMidTurnMessage: MidTurnTelegramHandler | undefined = options?.onMidTurnMessage;

  const ACK_ZH = ACK_PHRASES_ZH;
  const ACK_EN = ACK_PHRASES_EN;
  let lastAckPhrase = "";
  /** Set by "stop": pi-telegram then replays queued messages as history in the next turn. */
  let historyMerged = false;
  /** Fingerprint -> steered-at ms; used to avoid double-steering with llblab handlers. */
  const steeredAt = new Map<string, number>();
  const STEER_TTL_MS = 120_000;

  interface IncomingMsg {
    chatId: number;
    token: string;
    at: number;
    text: string;
    mediaGroupId?: string;
  }
  /** User messages seen in getUpdates responses, oldest first, not yet matched to a run. */
  const incoming: IncomingMsg[] = [];

  interface AckTurn {
    token: string;
    chatId: number;
    arrivedAt: number;
    userText: string;
    toolStarted: boolean;
    /** Something of the reply (bubble, preview, draft text) became visible. */
    visible: boolean;
    ackSent: boolean;
    ended: boolean;
    /**
     * Turn began before we observed the inbound getUpdates row (e.g. llblab
     * used a transport that bypassed fetch). Chat/token are latched from the
     * first outbound Bot API call for this turn.
     */
    awaitingChat?: boolean;
    timer?: ReturnType<typeof setTimeout>;
  }
  let ackTurn: AckTurn | undefined;
  let ackSending: Promise<void> | undefined;

  const BRIDGE_COMMANDS = new Set(["stop", "/stop", "/status", "/compact", "/help", "/start"]);

  const clearAckTimer = (t: AckTurn | undefined): void => {
    if (t?.timer) {
      clearTimeout(t.timer);
      t.timer = undefined;
    }
  };

  const endAckTurn = (): void => {
    if (ackTurn) {
      ackTurn.ended = true;
      clearAckTimer(ackTurn);
    }
    ackTurn = undefined;
  };

  const pickAckPhrase = (userText: string): string => {
    const phrase = pickAckPhraseCore(userText, { lastPhrase: lastAckPhrase, randomFn });
    lastAckPhrase = phrase;
    return phrase;
  };

  const ackStillWanted = (t: AckTurn): boolean =>
    installed &&
    ackTurn === t &&
    !t.ended &&
    !t.ackSent &&
    !t.visible &&
    t.toolStarted &&
    !t.awaitingChat &&
    !!t.token;

  const sendAck = async (t: AckTurn): Promise<void> => {
    t.timer = undefined;
    if (!ackStillWanted(t)) return;
    if (nowFn() - t.arrivedAt < ackDelayMs) {
      scheduleAck(t);
      return;
    }
    t.ackSent = true; // at most one attempt per turn
    const text = pickAckPhrase(t.userText);
    try {
      await baseFetch(`https://api.telegram.org/bot${t.token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: t.chatId, text }),
        signal: AbortSignal.timeout(ackFetchTimeoutMs),
      });
    } catch {
      // Best effort only; the normal reply still follows.
    }
  };

  const awaitAckSettled = async (): Promise<void> => {
    if (!ackSending) return;
    await Promise.race([ackSending.catch(() => {}), sleepFn(ackWaitCapMs)]);
  };

  const scheduleAck = (t: AckTurn): void => {
    if (t.timer || !ackStillWanted(t)) return;
    const wait = Math.max(0, t.arrivedAt + ackDelayMs - nowFn());
    t.timer = setTimeout(() => {
      const p = sendAck(t);
      ackSending = p;
      void p.finally(() => {
        if (ackSending === p) ackSending = undefined;
      });
    }, wait);
    t.timer.unref?.();
  };

  /** Mark reply text as visible for this chat and cancel a pending acknowledgement. */
  const noteVisible = (chatId: number): void => {
    if (ackTurn && !ackTurn.awaitingChat && ackTurn.chatId === chatId && !ackTurn.visible) {
      ackTurn.visible = true;
      clearAckTimer(ackTurn);
    }
  };

  /** Bind chat/token when the turn started without an observed inbound update. */
  const latchActiveChat = (token: string, chatId: number): void => {
    if (!ackTurn || ackTurn.ended || !ackTurn.awaitingChat) return;
    ackTurn.token = token;
    ackTurn.chatId = chatId;
    ackTurn.awaitingChat = false;
  };

  const pruneSteered = (): void => {
    const cutoff = nowFn() - STEER_TTL_MS;
    for (const [fp, at] of steeredAt) {
      if (at < cutoff) steeredAt.delete(fp);
    }
  };

  const noteSteeredFp = (fp: string): void => {
    pruneSteered();
    steeredAt.set(fp, nowFn());
  };

  const wasSteeredFp = (fp: string): boolean => {
    pruneSteered();
    const at = steeredAt.get(fp);
    return at !== undefined;
  };

  /**
   * Record user messages from a getUpdates response (startup drain with offset -1 excluded).
   * When a Telegram turn is already active, text-only same-chat messages are steered into the
   * current Pi run and rewritten so stock bridges do not queue a second copy. Never adds reactions.
   * Returns a possibly rewritten Response (same update_ids, bot-flagged steered messages).
   */
  const observeUpdates = async (
    token: string,
    reqBody: Record<string, unknown> | null,
    res: Response,
  ): Promise<Response> => {
    if (reqBody && reqBody.offset === -1) return res;
    try {
      const data = (await res.clone().json()) as { ok?: boolean; result?: unknown };
      if (!data.ok || !Array.isArray(data.result)) return res;
      const at = nowFn();
      const activeChatId = ackTurn && !ackTurn.ended ? ackTurn.chatId : undefined;
      const steerCandidates =
        installed && activeChatId !== undefined
          ? findMidTurnSteerCandidates(data.result as unknown[], activeChatId)
          : [];
      const steeredIndices: number[] = [];

      for (const c of steerCandidates) {
        const fp = fingerprintTelegramPrompt(formatTelegramSteerPrompt(c.text));
        // Neuter only after a successful steer (or a recent one). Neuter-without-
        // steer used to drop messages forever once llblab also saw is_bot=true.
        if (wasSteeredFp(fp)) {
          steeredIndices.push(c.updateIndex);
          continue;
        }
        let ok = false;
        try {
          if (!onMidTurnMessage) {
            ok = false;
          } else {
            const result = onMidTurnMessage({
              chatId: c.chatId,
              text: c.text,
              updateId: c.updateId,
            });
            // false = refused (do not neuter). true / void / legacy truthy = accepted.
            ok = result !== false;
          }
        } catch {
          ok = false;
        }
        if (ok || wasSteeredFp(fp)) steeredIndices.push(c.updateIndex);
      }
      const steeredIndexSet = new Set(steeredIndices);
      if (steeredIndices.length > 0) {
        neuterSteeredUpdates(data, steeredIndices);
      }

      for (let i = 0; i < (data.result as unknown[]).length; i++) {
        if (steeredIndexSet.has(i)) continue; // already handled via steer; do not ack-track
        const u = (data.result as Array<Record<string, any>>)[i];
        const m = u?.message ?? u?.edited_message;
        if (!m || !m.chat || m.chat.type !== "private" || m.from?.is_bot) continue;
        const chatId = asChatId(m.chat.id);
        if (chatId === undefined) continue;
        const text = String(m.text ?? m.caption ?? "").trim();
        const lower = text.toLowerCase();
        if (BRIDGE_COMMANDS.has(lower)) {
          if (lower === "stop" || lower === "/stop") {
            historyMerged = true;
            if (ackTurn && ackTurn.chatId === chatId) endAckTurn();
          }
          continue;
        }
        if (telegramMessageHasMedia(m)) {
          const mediaGroupId = typeof m.media_group_id === "string" ? m.media_group_id : undefined;
          if (mediaGroupId && incoming.some((x) => x.mediaGroupId === mediaGroupId && x.chatId === chatId)) continue;
          incoming.push({ chatId, token, at, text, mediaGroupId });
          continue;
        }
        const mediaGroupId = typeof m.media_group_id === "string" ? m.media_group_id : undefined;
        if (mediaGroupId && incoming.some((x) => x.mediaGroupId === mediaGroupId && x.chatId === chatId)) continue;
        incoming.push({ chatId, token, at, text, mediaGroupId });
      }
      while (incoming.length > 20) incoming.shift();

      if (steeredIndices.length === 0) return res;
      return new Response(JSON.stringify(data), {
        status: res.status,
        statusText: res.statusText,
        headers: { "content-type": "application/json" },
      });
    } catch {
      return res;
    }
  };

  /**
   * Deliver an intercepted llblab rich call as ordinary text: sendRichMessage ->
   * sendMessage, sendRichMessageDraft -> sendMessageDraft. Markdown/HTML markers
   * are converted to the plain text the plain path would show. Other fields
   * (thread, reply parameters, keyboard, link preview) are kept. Rich payloads
   * without markdown/html text (e.g. block-built activity or media) pass through.
   */
  const forwardRichAsPlain = async (
    token: string,
    method: string,
    body: Record<string, unknown>,
    init: RequestInit | undefined,
    input: RequestInfo | URL,
  ): Promise<Response> => {
    const rich = body.rich_message;
    const plain =
      rich && typeof rich === "object" && !Array.isArray(rich)
        ? richMessageToPlain(rich)
        : undefined;
    if (!plain) return baseFetch(input, init);
    const draft = method === "sendRichMessageDraft";
    if (draft && (!plain.text.trim() || /^(\.\.\.|…)$/.test(plain.text.trim()))) {
      // Never forward an empty or dots-only draft.
      return jsonResponse(true);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body)) {
      if (k !== "rich_message" && k !== "__richDraft") out[k] = v;
    }
    out.text = plain.text;
    if (plain.parseMode) out.parse_mode = plain.parseMode;
    return baseFetch(
      `https://api.telegram.org/bot${token}/${draft ? "sendMessageDraft" : "sendMessage"}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(out),
        ...(init?.signal ? { signal: init.signal } : {}),
      },
    );
  };

  const wrapped: FetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
    let token = "";
    let method = "";
    let body: Record<string, unknown> | null = null;
    let chatId: number | undefined;
    try {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const match = BOT_API_RE.exec(url);
      if (!match) {
        return baseFetch(input, init);
      }

      token = match[1]!;
      method = match[2]!;
      body = parseBody(init);
      chatId = body ? asChatId(body.chat_id) : undefined;

      if (
        chatId !== undefined &&
        (method === "sendChatAction" ||
          method === "sendMessage" ||
          method === "sendMessageDraft" ||
          method === "sendRichMessage" ||
          method === "sendRichMessageDraft" ||
          method === "editMessageText")
      ) {
        latchActiveChat(token, chatId);
      }

      // llblab rich path: remember so bubble delivery preserves markdown formatting.
      if (
        chatId !== undefined &&
        (method === "sendRichMessage" || method === "sendRichMessageDraft")
      ) {
        markRichChat(token, chatId, body?.draft_id);
      }

      if (method === "getUpdates") {
        const res = await baseFetch(input, init);
        return await observeUpdates(token, body, res);
      }

      // Visible reply text from pi-telegram (previews, bubbles, rich finals, drafts)
      // cancels a pending acknowledgement for that chat.
      {
        const visibleText = telegramOutboundText(method, body);
        if (
          chatId !== undefined &&
          (method === "sendMessage" ||
            method === "editMessageText" ||
            method === "sendRichMessage") &&
          typeof visibleText === "string" &&
          visibleText.trim()
        ) {
          noteVisible(chatId);
          // Keep ordering: an acknowledgement already being sent lands before the reply.
          if (ackSending) await awaitAckSettled();
        }
      }

      // Draft streaming: commit finished paragraphs early and preview only the tail.
      // llblab rich mode uses sendRichMessageDraft with rich_message.markdown.
      if (
        (method === "sendMessageDraft" || method === "sendRichMessageDraft") &&
        body &&
        chatId !== undefined
      ) {
        const draftText =
          method === "sendRichMessageDraft"
            ? extractRichMessageText(body.rich_message)
            : typeof body.text === "string"
              ? body.text
              : undefined;
        if (typeof draftText === "string") {
          if (method === "sendRichMessageDraft") markRichChat(token, chatId, body.draft_id);
          const draftBody: Record<string, unknown> = { ...body, text: draftText };
          if (method === "sendRichMessageDraft") draftBody.__richDraft = true;
          const prevChain = draftChains.get(chatId) ?? Promise.resolve();
          const run = prevChain.catch(() => {}).then(() => handleDraft(token, chatId, draftBody, init, input));
          draftChains.set(chatId, run.then(() => undefined, () => undefined));
          return await run;
        }
      }

      // Rich final delivery (llblab assistant.rendering="rich"): same bubble
      // rewrite as sendMessage, but keep sendRichMessage so markdown formatting stays.
      if (method === "sendRichMessage" && body && chatId !== undefined) {
        markRichChat(token, chatId);
        const richRaw = extractRichMessageText(body.rich_message);
        if (typeof richRaw === "string") {
          // Streamed commits already out: finish remaining bubbles.
          const st = draftStreams.get(chatId);
          if (st && st.committed.length > 0 && armed) {
            await (draftChains.get(chatId) ?? Promise.resolve()).catch(() => {});
            const text = norm(richRaw);
            const expected = norm(armed.text);
            const isFinal = text === expected;
            const isLongFirst =
              !isFinal &&
              expected.length > TELEGRAM_RICH_LIMIT &&
              expected.startsWith(text) &&
              text.length > 0;
            if ((isFinal || isLongFirst) && armed.takeoverChatId === undefined) {
              const long = expected.length > TELEGRAM_RICH_LIMIT;
              if (claimTakeover(chatId, undefined, { long, consumesFirstChunk: isLongFirst })) {
                if (long) {
                  // Swallow further rich chunks of this reply (substring match).
                  armed.swallowChatId = chatId;
                  armed.chunks = undefined;
                }
                const res = await finishStreamed(token, chatId, st, expected);
                if (armed) {
                  if (long) finishTakeover(expected, chatId, true);
                  else armed = undefined;
                }
                return res;
              }
            }
          }

          // Swallow residual rich chunks after a long takeover.
          if (
            armed &&
            armed.swallowChatId !== undefined &&
            chatId === armed.swallowChatId &&
            armed.takeoverChatId !== undefined
          ) {
            const chunk = norm(richRaw);
            const expected = norm(armed.text);
            if (chunk && expected.includes(chunk)) {
              return jsonResponse({
                message_id: Date.now() % 1_000_000_000,
                chat: { id: chatId, type: "private" },
                date: Math.floor(Date.now() / 1000),
                rich_message: body.rich_message,
              });
            }
          }

          // Exact final-text match: split into rich bubbles before the combined one goes out.
          if (armed && armed.takeoverChatId === undefined) {
            const text = norm(richRaw);
            const expected = norm(armed.text);
            if (expected && text === expected) {
              const bubbles = computeBubbles(expected, maxBubbles);
              if (bubbles.length <= 1) {
                armed = undefined;
                await animateBeforeBubble(token, chatId, text);
                return forwardRichAsPlain(token, method, body, init, input);
              }
              const long = expected.length > TELEGRAM_RICH_LIMIT;
              if (!claimTakeover(chatId, undefined, { long })) {
                return forwardRichAsPlain(token, method, body, init, input);
              }
              if (long) {
                armed.swallowChatId = chatId;
                armed.chunks = undefined;
              }
              return await runTakeover(token, chatId, expected, bubbles, "sendMessage");
            }

            // First chunk of a long rich reply (prefix of armed text).
            if (
              expected &&
              text &&
              text !== expected &&
              expected.startsWith(text) &&
              expected.length > TELEGRAM_RICH_LIMIT
            ) {
              const bubbles = computeBubbles(expected, maxBubbles);
              if (bubbles.length <= 1) {
                armed = undefined;
                return forwardRichAsPlain(token, method, body, init, input);
              }
              if (!claimTakeover(chatId, undefined, { long: true, consumesFirstChunk: true })) {
                return forwardRichAsPlain(token, method, body, init, input);
              }
              armed.swallowChatId = chatId;
              armed.chunks = undefined;
              return await runTakeover(token, chatId, expected, bubbles, "sendMessage");
            }
          }
        }
        // Any other text rich send for this chat (unarmed reply, formatting that
        // differs from the armed text, ...) still goes out as ordinary text.
        return forwardRichAsPlain(token, method, body, init, input);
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
            if (method === "sendMessage") await animateBeforeBubble(token, chatId, text);
            return baseFetch(input, init);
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

      if (method === "sendRichMessageDraft" && body) {
        return forwardRichAsPlain(token, method, body, init, input);
      }
      if (method === "sendRichMessage" && body && chatId !== undefined) {
        return forwardRichAsPlain(token, method, body, init, input);
      }

      return baseFetch(input, init);
    } catch {
      // Never break pi-telegram with a full-text resend after partial bubble delivery.
      if (armed && armed.bubblesSent > 0) {
        return jsonResponse({ message_id: 0, partial: true });
      }
      try {
        if (
          (method === "sendRichMessage" || method === "sendRichMessageDraft") &&
          body &&
          chatId !== undefined
        ) {
          return await forwardRichAsPlain(token, method, body, init, input);
        }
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
      endAckTurn();
      incoming.length = 0;
      steeredAt.clear();
      onMidTurnMessage = undefined;
      armed = undefined;
      previews.clear();
      draftStreams.clear();
      draftChats.clear();
    },
    get installed() {
      return installed;
    },
    getActiveChatId() {
      if (!ackTurn || ackTurn.ended || ackTurn.awaitingChat) return undefined;
      return ackTurn.chatId;
    },
    setMidTurnHandler(handler: MidTurnTelegramHandler | undefined) {
      onMidTurnMessage = handler;
    },
    noteSteered(fingerprint: string) {
      noteSteeredFp(fingerprint);
    },
    wasSteered(fingerprint: string) {
      return wasSteeredFp(fingerprint);
    },
    beginTelegramTurn() {
      endAckTurn();
      if (!installed) return;
      // Oldest first, matching pi-telegram's queue order. After "stop", queued
      // messages are replayed as history inside the next turn, whose current
      // message is the newest one.
      let msg = incoming.shift();
      if (historyMerged) {
        if (incoming.length > 0) msg = incoming[incoming.length - 1];
        incoming.length = 0;
      }
      historyMerged = false;
      if (!msg) {
        // Still open a turn so mid-turn steer can latch the chat from outbound
        // typing/sendMessage when getUpdates bypassed our fetch wrap.
        ackTurn = {
          token: "",
          chatId: 0,
          arrivedAt: nowFn(),
          userText: "",
          toolStarted: false,
          visible: false,
          ackSent: false,
          ended: false,
          awaitingChat: true,
        };
        return;
      }
      ackTurn = {
        token: msg.token,
        chatId: msg.chatId,
        arrivedAt: msg.at,
        userText: msg.text,
        toolStarted: false,
        visible: false,
        ackSent: false,
        ended: false,
      };
    },
    beginOtherTurn() {
      endAckTurn();
    },
    noteToolStart() {
      const t = ackTurn;
      if (!t || t.toolStarted) return;
      t.toolStarted = true;
      scheduleAck(t);
    },
    endTurn() {
      endAckTurn();
    },
  };
}
