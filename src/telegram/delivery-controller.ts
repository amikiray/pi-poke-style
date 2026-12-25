import {
  cleanSanitizedOutboundText,
  streamingBubbles,
  TELEGRAM_LIMIT,
  toBubbles,
} from "../bubbles.ts";
import {
  BUBBLE_PAUSE_MS,
  deliverBubbles,
  PLAIN_PUSH_CAPABILITIES,
  type EnhancedMessageSink,
} from "../delivery-core.ts";
import type { PlatformTransportController } from "../platforms/types.ts";
import {
  stripTrailingChatPeriod,
  telegramMethodFromUrl,
  transformTelegramBody,
} from "../punctuation.ts";
import {
  findMidTurnSteerCandidates,
  neuterSteeredUpdates,
  steerIdentityKey,
} from "../telegram-steer.ts";
import { AckTracker } from "./ack-tracker.ts";
import {
  asChatId,
  norm,
  previewMatchesFinal,
  sameChunk,
  telegramChunks,
} from "./chunks.ts";
import { createSafeFetchProxy, type FetchFn } from "./fetch-proxy.ts";
import {
  buildBubbleEditBody,
  buildBubbleSendBody,
  buildChatActionBody,
  buildDraftBody,
  extractRouteMetadata,
  mergeRouteMetadata,
  type TelegramRouteMetadata,
} from "./metadata.ts";
import {
  extractRichMessageText,
  richMarkdownToPlainText,
  richMatchesArmed,
  richMessageToPlain,
  TELEGRAM_RICH_LIMIT,
  telegramOutboundText,
} from "./rich-to-plain.ts";

const BOT_API_RE = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/([A-Za-z0-9_]+)(?:\?[^#]*)?$/;
const MAX_SESSIONS = 200;
const REVEAL_STEPS = 3;
const REVEAL_STEP_MS = 110;
const STEER_ID_TTL_MS = 120_000;
const STEER_TEXT_FALLBACK_TTL_MS = 1_500;

export interface MidTurnTelegramMessage {
  chatId: number;
  text: string;
  updateId?: number;
  messageId?: number;
}

export type MidTurnTelegramHandler = (msg: MidTurnTelegramMessage) => boolean | void;

export interface TelegramRuntimeFeatures {
  bubbles: boolean;
  steer: boolean;
  slowAck: boolean;
  progressBubbles: boolean;
  normalizePunctuation: boolean;
}

export interface TelegramBubbleController extends PlatformTransportController {
  readonly platform: "telegram";
  configure(features: Partial<TelegramRuntimeFeatures>): void;
  beginTelegramTurn(promptHint?: string): void;
  getActiveChatId(): number | undefined;
  setMidTurnHandler(handler: MidTurnTelegramHandler | undefined): void;
}

interface PreviewState {
  token: string;
  chatId: number;
  messageId: number;
  lastText: string;
  meta?: TelegramRouteMetadata;
}

interface DraftStreamState {
  lastDraft: string;
  committed: string[];
  firstResult?: unknown;
  closed: boolean;
  meta?: TelegramRouteMetadata;
}

interface ChatSession {
  token: string;
  draftModeSeen: boolean;
  draftId: number;
  animOff: boolean;
  rich: boolean;
  preview?: PreviewState;
  draftStream?: DraftStreamState;
  draftChain: Promise<void>;
}

interface PreparedBubblePair {
  raw: string;
  out: string;
}

type SwallowMode = "none" | "plain_chunks" | "rich_chunks";

interface ArmedState {
  text: string;
  bubblesSent: number;
  takeoverChatId?: number;
  takeoverMessageId?: number;
  swallowChatId?: number;
  swallowMode: SwallowMode;
  chunks?: string[];
  chunkCursor: number;
  richRemaining?: string;
  takeover?: Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
}

function jsonResponse(result: unknown, httpOk = true): Response {
  return new Response(JSON.stringify({ ok: true, result }), {
    status: httpOk ? 200 : 500,
    headers: { "content-type": "application/json" },
  });
}

function parseBody(init?: RequestInit): Record<string, unknown> | null {
  if (!init || typeof init.body !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(init.body);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function revealPrefixes(text: string): string[] {
  const chars = Array.from(text);
  if (chars.length <= 1) return [text];
  const steps = Math.min(REVEAL_STEPS, chars.length);
  const out: string[] = [];
  for (let k = 1; k <= steps; k++) {
    const p = chars.slice(0, Math.max(1, Math.round((chars.length * k) / steps))).join("");
    if (out[out.length - 1] !== p) out.push(p);
  }
  return out;
}

function isPrefixOf(prefix: string[], all: string[]): boolean {
  return prefix.length <= all.length && prefix.every((b, i) => norm(b) === norm(all[i]!));
}

function isFirstLongChunk(text: string, expected: string): boolean {
  if (expected.length <= TELEGRAM_LIMIT) return false;
  const chunks = telegramChunks(expected);
  return chunks.length >= 2 && sameChunk(text, chunks[0]!);
}

export function createTelegramBubbleFetch(options?: {
  fetchImpl?: FetchFn;
  sleepFn?: (ms: number) => Promise<void>;
  ackDelayMs?: number;
  ackFetchTimeoutMs?: number;
  ackWaitCapMs?: number;
  nowFn?: () => number;
  randomFn?: () => number;
  onMidTurnMessage?: MidTurnTelegramHandler;
  features?: Partial<TelegramRuntimeFeatures>;
}): TelegramBubbleController {
  const sleepFn = options?.sleepFn ?? sleep;
  const nowFn = options?.nowFn ?? Date.now;
  const randomFn = options?.randomFn ?? Math.random;
  let onMidTurnMessage: MidTurnTelegramHandler | undefined = options?.onMidTurnMessage;

  let features: TelegramRuntimeFeatures = {
    bubbles: true,
    steer: true,
    slowAck: true,
    progressBubbles: false,
    normalizePunctuation: true,
    ...options?.features,
  };

  let armed: ArmedState | undefined;
  const suppressedIntermediates: Array<{ exact: string; plain: string }> = [];
  const sessions = new Map<number, ChatSession>();
  const steeredAt = new Map<string, number>();

  let currentPassthrough: FetchFn =
    options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  const transportFetch: FetchFn = async (input, init) => {
    if (init && typeof init.body === "string") {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = telegramMethodFromUrl(url);
      const transformed = transformTelegramBody(method, init.body, {
        normalizePunctuation: features.normalizePunctuation,
      });
      if (transformed.emptyDraft) {
        return jsonResponse(true);
      }
      if (transformed.body !== init.body) init = { ...init, body: transformed.body };
    }
    return currentPassthrough(input, init);
  };

  const proxy = createSafeFetchProxy(async (input, init, passthrough) => {
    currentPassthrough = passthrough;
    return handleFetch(input, init);
  }, options?.fetchImpl);

  const ackTracker = new AckTracker({
    baseFetch: transportFetch,
    ...(options?.sleepFn ? { sleepFn: options.sleepFn } : {}),
    ackDelayMs: options?.ackDelayMs ?? 10000,
    ackFetchTimeoutMs: options?.ackFetchTimeoutMs ?? 8000,
    ackWaitCapMs: options?.ackWaitCapMs ?? 8000,
    nowFn,
    randomFn,
    isInstalled: () => proxy.installed,
    isAckEnabled: () => proxy.installed && features.slowAck,
  });

  const getSession = (
    chatId: number,
    token?: string,
    opts?: { draftId?: unknown; rich?: boolean; sawDraft?: boolean },
  ): ChatSession => {
    let s = sessions.get(chatId);
    if (!s) {
      if (sessions.size >= MAX_SESSIONS) {
        const oldestKey = sessions.keys().next().value;
        if (oldestKey !== undefined) sessions.delete(oldestKey);
      }
      s = {
        token: token ?? "",
        draftModeSeen: false,
        draftId: 1,
        animOff: false,
        rich: false,
        draftChain: Promise.resolve(),
      };
      sessions.set(chatId, s);
    } else {
      sessions.delete(chatId);
      sessions.set(chatId, s);
    }
    if (token) s.token = token;
    if (opts?.sawDraft) s.draftModeSeen = true;
    if (typeof opts?.draftId === "number" && Number.isInteger(opts.draftId) && opts.draftId !== 0) {
      s.draftId = opts.draftId;
    }
    if (opts?.rich) s.rich = true;
    return s;
  };

  const plainForChat = (chatId: number, text: string): string =>
    sessions.get(chatId)?.rich === true ? richMarkdownToPlainText(text) : text;

  const maybeStripPeriod = (text: string): string =>
    features.normalizePunctuation ? stripTrailingChatPeriod(text) : text;

  const prepareBubblePairs = (chatId: number, rawBubbles: string[]): PreparedBubblePair[] =>
    rawBubbles
      .map((raw) => ({
        raw,
        out: maybeStripPeriod(plainForChat(chatId, raw)),
      }))
      .filter((item) => item.out.trim().length > 0);

  const sendDraftStep = async (
    token: string,
    chatId: number,
    text: string,
    meta?: TelegramRouteMetadata,
  ): Promise<boolean> => {
    if (!proxy.installed) return false;
    if (!text.trim() || /^(\.\.\.|…)$/.test(text.trim())) return true;
    const s = getSession(chatId, token);
    try {
      const url = `https://api.telegram.org/bot${token}/sendMessageDraft`;
      const payload = buildDraftBody(chatId, s.draftId, text, meta);
      const res = await transportFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as { ok?: boolean };
      if (!data.ok) {
        s.animOff = true;
        return false;
      }
      return true;
    } catch {
      s.animOff = true;
      return false;
    }
  };

  const animateBeforeSingleBubble = async (
    token: string,
    chatId: number,
    rawText: string,
    meta?: TelegramRouteMetadata,
  ): Promise<boolean> => {
    const s = sessions.get(chatId);
    if (!s || !s.draftModeSeen || s.animOff) return false;
    const cleaned = cleanSanitizedOutboundText(rawText);
    if (!cleaned.trim()) return false;
    ackTracker.noteVisible(chatId);
    await sleepFn(BUBBLE_PAUSE_MS);
    if (!proxy.installed) return false;
    const prepared = maybeStripPeriod(plainForChat(chatId, cleaned));
    for (const p of revealPrefixes(prepared)) {
      if (!(await sendDraftStep(token, chatId, p, meta))) break;
      await sleepFn(REVEAL_STEP_MS);
    }
    return true;
  };

  const rememberPreview = (
    token: string,
    chatId: number,
    messageId: number,
    text: string,
    meta?: TelegramRouteMetadata,
  ): void => {
    const s = getSession(chatId, token);
    const prevMeta = s.preview?.messageId === messageId ? s.preview.meta : undefined;
    s.preview = {
      token,
      chatId,
      messageId,
      lastText: norm(text),
      meta: mergeRouteMetadata(prevMeta, meta),
    };
  };

  const clearPreview = (chatId: number, messageId?: number): void => {
    const s = sessions.get(chatId);
    if (!s?.preview) return;
    if (messageId === undefined || s.preview.messageId === messageId) {
      s.preview = undefined;
    }
  };

  const deliverPreparedPairs = async (opts: {
    token: string;
    chatId: number;
    pairs: PreparedBubblePair[];
    startIndex: number;
    totalCount: number;
    meta?: TelegramRouteMetadata;
    armedRef?: ArmedState;
    onBubbleCommitted?: (rawBubble: string, result: unknown) => void;
  }): Promise<{ firstResult: unknown; sent: number }> => {
    const { token, chatId, pairs, startIndex, totalCount, meta, armedRef } = opts;
    if (pairs.length === 0 || !proxy.installed) return { firstResult: { message_id: 0 }, sent: 0 };

    const s = getSession(chatId, token);
    const useDrafts = s.draftModeSeen && !s.animOff;

    let firstResult: unknown;
    let sent = 0;
    let cursor = 0;

    const sink: EnhancedMessageSink = {
      async sendMessage(text: string) {
        if (!proxy.installed) return false;
        const pair = pairs[cursor]!;
        const globalIndex = startIndex + cursor;
        cursor++;

        if (ackTracker.hasInFlightAck) await ackTracker.awaitSettled();
        if (!proxy.installed) return false;
        ackTracker.noteVisible(chatId);

        const url = `https://api.telegram.org/bot${token}/sendMessage`;
        const payload = buildBubbleSendBody(chatId, text, globalIndex, totalCount, meta);
        const res = await transportFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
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
            rememberPreview(token, chatId, data.result.message_id, text, meta);
          }
        }
        sent++;
        if (armedRef) armedRef.bubblesSent++;
        opts.onBubbleCommitted?.(pair.raw, data.result);
      },
      async showDraft(text: string) {
        if (!proxy.installed) return false;
        ackTracker.noteVisible(chatId);
        return sendDraftStep(token, chatId, text, meta);
      },
      async showTyping() {
        if (!proxy.installed) return;
        await transportFetch(`https://api.telegram.org/bot${token}/sendChatAction`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(buildChatActionBody(chatId, meta)),
        }).catch(() => {});
      },
    };

    await deliverBubbles(
      sink,
      pairs.map((p) => p.out),
      {
        capabilities: useDrafts
          ? { drafts: true, typingIndicator: false }
          : { ...PLAIN_PUSH_CAPABILITIES, typingIndicator: true },
        pauseMs: BUBBLE_PAUSE_MS,
        sleepFn,
        revealPrefixes: useDrafts ? revealPrefixes : undefined,
        revealStepMs: REVEAL_STEP_MS,
      },
    );

    return { firstResult: firstResult ?? { message_id: 0 }, sent };
  };

  const sendBubbles = async (
    token: string,
    chatId: number,
    rawBubbles: string[],
    via: "sendMessage" | "editMessageText",
    editMessageId?: number,
    meta?: TelegramRouteMetadata,
    armedRef?: ArmedState,
  ): Promise<{ firstResult: unknown; sent: number }> => {
    const pairs = prepareBubblePairs(chatId, rawBubbles);
    if (pairs.length === 0) return { firstResult: { message_id: 0 }, sent: 0 };

    if (via === "editMessageText" && editMessageId !== undefined) {
      if (ackTracker.hasInFlightAck) await ackTracker.awaitSettled();
      if (!proxy.installed) return { firstResult: { message_id: 0 }, sent: 0 };
      ackTracker.noteVisible(chatId);
      const firstText = pairs[0]!.out;
      const editBody = buildBubbleEditBody(
        chatId,
        editMessageId,
        firstText,
        pairs.length === 1,
        meta,
      );
      const res = await transportFetch(`https://api.telegram.org/bot${token}/editMessageText`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(editBody),
      });
      const data = (await res.json()) as { ok?: boolean; result?: unknown; description?: string };
      if (!data.ok) throw new Error(data.description || "editMessageText failed");

      if (armedRef) armedRef.bubblesSent = 1;
      rememberPreview(token, chatId, editMessageId, firstText, meta);
      if (pairs.length <= 1) return { firstResult: data.result, sent: 1 };

      const rest = await deliverPreparedPairs({
        token,
        chatId,
        pairs: pairs.slice(1),
        startIndex: 1,
        totalCount: pairs.length,
        meta,
        armedRef,
      });
      return { firstResult: data.result, sent: 1 + rest.sent };
    }

    return deliverPreparedPairs({
      token,
      chatId,
      pairs,
      startIndex: 0,
      totalCount: pairs.length,
      meta,
      armedRef,
    });
  };

  const claimTakeover = (
    chatId: number,
    messageId: number | undefined,
    opts: { swallowMode: SwallowMode; consumesFirstChunk?: boolean; firstRichChunk?: string },
  ): boolean => {
    if (!armed || armed.takeoverChatId !== undefined) return false;
    armed.takeoverChatId = chatId;
    if (messageId !== undefined) armed.takeoverMessageId = messageId;
    armed.swallowMode = opts.swallowMode;

    if (opts.swallowMode === "plain_chunks") {
      armed.swallowChatId = chatId;
      armed.chunks = telegramChunks(armed.text);
      armed.chunkCursor = opts.consumesFirstChunk ? 1 : 0;
    } else if (opts.swallowMode === "rich_chunks") {
      armed.swallowChatId = chatId;
      const fullNorm = norm(armed.text);
      const firstNorm = opts.firstRichChunk ? norm(opts.firstRichChunk) : "";
      armed.richRemaining =
        opts.consumesFirstChunk && firstNorm && fullNorm.startsWith(firstNorm)
          ? fullNorm.slice(firstNorm.length).trimStart()
          : fullNorm;
    }
    return true;
  };

  const finishTakeover = (
    claimed: ArmedState,
    chatId: number,
    swallowMode: SwallowMode,
  ): void => {
    if (armed !== claimed) return;
    if (swallowMode !== "none") {
      if (
        (swallowMode === "plain_chunks" &&
          claimed.chunks &&
          claimed.chunkCursor >= claimed.chunks.length) ||
        (swallowMode === "rich_chunks" && !claimed.richRemaining)
      ) {
        armed = undefined;
      } else {
        claimed.swallowChatId = chatId;
      }
    } else {
      armed = undefined;
    }
    clearPreview(chatId);
  };

  const runTakeover = async (opts: {
    token: string;
    chatId: number;
    claimed: ArmedState;
    bubbles: string[];
    via: "sendMessage" | "editMessageText";
    swallowMode: SwallowMode;
    editMessageId?: number;
    meta?: TelegramRouteMetadata;
  }): Promise<Response> => {
    const { claimed } = opts;
    try {
      const { firstResult, sent } = await sendBubbles(
        opts.token,
        opts.chatId,
        opts.bubbles,
        opts.via,
        opts.editMessageId,
        opts.meta,
        claimed,
      );
      if (sent > 0) finishTakeover(claimed, opts.chatId, opts.swallowMode);
      return jsonResponse(firstResult);
    } catch (err) {
      if (claimed.bubblesSent > 0) {
        if (armed === claimed) {
          if (opts.swallowMode !== "none") claimed.swallowChatId = opts.chatId;
          else armed = undefined;
        }
        return jsonResponse({ message_id: 0, partial: true });
      }
      if (armed === claimed && claimed.takeoverChatId === opts.chatId) {
        claimed.takeoverChatId = undefined;
        claimed.takeoverMessageId = undefined;
        claimed.swallowChatId = undefined;
        claimed.swallowMode = "none";
        claimed.chunks = undefined;
        claimed.chunkCursor = 0;
        claimed.richRemaining = undefined;
      }
      throw err;
    }
  };

  const forwardRichAsPlain = async (
    token: string,
    method: string,
    body: Record<string, unknown>,
    init: RequestInit | undefined,
    input: RequestInfo | URL,
  ): Promise<Response> => {
    const rich = body.rich_message;
    const plain = richMessageToPlain(rich);
    if (!plain) return transportFetch(input, init);
    const draft = method === "sendRichMessageDraft";
    if (draft && (!plain.text.trim() || /^(\.\.\.|…)$/.test(plain.text.trim()))) {
      return jsonResponse(true);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body)) {
      if (k !== "rich_message" && k !== "__richDraft") out[k] = v;
    }
    out.text = plain.text;
    if (plain.parseMode) out.parse_mode = plain.parseMode;
    return transportFetch(
      `https://api.telegram.org/bot${token}/${draft ? "sendMessageDraft" : "sendMessage"}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(out),
        ...(init?.signal ? { signal: init.signal } : {}),
      },
    );
  };

  const handleDraft = async (
    token: string,
    chatId: number,
    body: Record<string, unknown>,
    init: RequestInit | undefined,
    input: RequestInfo | URL,
  ): Promise<Response> => {
    const raw = typeof body.text === "string" ? body.text : "";
    const text = norm(raw);
    const meta = extractRouteMetadata(body);
    const s = getSession(chatId, token, {
      draftId: body.draft_id,
      rich: body.__richDraft === true,
      sawDraft: true,
    });
    let st = s.draftStream;

    if (!text) {
      if (st && !st.closed && st.committed.length === 0) s.draftStream = undefined;
      return jsonResponse(true);
    }

    if (st?.closed) {
      if (text === st.lastDraft || st.lastDraft.startsWith(text)) {
        return jsonResponse(true);
      }
      s.draftStream = undefined;
      st = undefined;
    }

    if (!st) {
      st = { lastDraft: "", committed: [], closed: false, meta };
      s.draftStream = st;
    } else if (st.lastDraft && !text.startsWith(st.lastDraft) && !st.lastDraft.startsWith(text)) {
      st.committed = [];
      st.firstResult = undefined;
      st.meta = meta;
    } else {
      st.meta = mergeRouteMetadata(st.meta, meta);
    }

    st.lastDraft = text;
    s.animOff = false;

    const { complete } = streamingBubbles(raw);
    if (st.committed.length > 0 && !isPrefixOf(st.committed, complete)) {
      ackTracker.noteVisible(chatId);
      if (body.__richDraft === true) {
        return forwardRichAsPlain(token, "sendRichMessageDraft", body, init, input);
      }
      return transportFetch(input, init);
    }

    const pendingRaw = complete.slice(st.committed.length);
    if (pendingRaw.length > 0) {
      const committedPairsCount = prepareBubblePairs(chatId, st.committed).length;
      const pendingItems = pendingRaw.map((rawBubble) => ({
        raw: rawBubble,
        out: maybeStripPeriod(plainForChat(chatId, rawBubble)),
      }));
      const pendingPairs = pendingItems.filter((it) => it.out.trim().length > 0);
      if (pendingPairs.length === 0) {
        for (const item of pendingItems) st.committed.push(item.raw);
        return jsonResponse(true);
      }
      let nextRawIdx = 0;
      const flushEmptyPrefix = (): void => {
        while (
          nextRawIdx < pendingItems.length &&
          pendingItems[nextRawIdx]!.out.trim().length === 0
        ) {
          st!.committed.push(pendingItems[nextRawIdx]!.raw);
          nextRawIdx++;
        }
      };
      flushEmptyPrefix();
      try {
        await deliverPreparedPairs({
          token,
          chatId,
          pairs: pendingPairs,
          startIndex: committedPairsCount,
          totalCount: committedPairsCount + pendingPairs.length + 1,
          meta: st.meta,
          onBubbleCommitted(rawBubble, result) {
            if (st!.firstResult === undefined) st!.firstResult = result;
            st!.committed.push(rawBubble);
            nextRawIdx++;
            flushEmptyPrefix();
          },
        });
      } catch {
        // Retry remaining bubbles on next draft flush or final send
      }
    }

    return jsonResponse(true);
  };

  const finishStreamed = async (
    token: string,
    chatId: number,
    st: DraftStreamState,
    expected: string,
    claimed: ArmedState,
    meta?: TelegramRouteMetadata,
  ): Promise<Response> => {
    st.closed = true;
    st.lastDraft = norm(expected);
    const effectiveMeta = mergeRouteMetadata(st.meta, meta);
    const bubbles = toBubbles(expected, { limit: TELEGRAM_LIMIT, splitSingleNewlines: false });
    if (!isPrefixOf(st.committed, bubbles)) {
      st.committed = [];
      st.firstResult = undefined;
    }

    const allPairs = prepareBubblePairs(chatId, bubbles);
    const committedPairsCount = prepareBubblePairs(chatId, st.committed).length;
    if (committedPairsCount > 0) {
      claimed.bubblesSent += committedPairsCount;
    }
    const restPairs = allPairs.slice(committedPairsCount);
    let firstResult: unknown =
      committedPairsCount > 0 && st.firstResult !== undefined ? st.firstResult : { message_id: 0 };

    if (restPairs.length > 0) {
      try {
        const res = await deliverPreparedPairs({
          token,
          chatId,
          pairs: restPairs,
          startIndex: committedPairsCount,
          totalCount: allPairs.length,
          meta: effectiveMeta,
          armedRef: claimed,
        });
        if (committedPairsCount === 0) firstResult = res.firstResult;
      } catch {
        // Partial failure: never resend full text
      }
    }

    st.committed = [];
    st.firstResult = undefined;
    st.meta = undefined;
    return jsonResponse(firstResult);
  };

  const rewritePreviewIfReady = (expected: string): void => {
    if (!features.bubbles || !armed || armed.text !== expected) return;
    if (armed.takeoverChatId !== undefined) return;

    const bubbles = toBubbles(expected, { limit: TELEGRAM_LIMIT, splitSingleNewlines: false });
    if (bubbles.length <= 1) return;

    const activeChat = ackTracker.activeChatId;
    const candidateSessions =
      activeChat !== undefined
        ? ([sessions.get(activeChat)].filter(Boolean) as ChatSession[])
        : [...sessions.values()];

    for (const s of candidateSessions) {
      const prev = s.preview;
      if (!prev || !previewMatchesFinal(prev.lastText, expected)) continue;
      if (prepareBubblePairs(prev.chatId, bubbles).length <= 1) continue;
      const swallowMode: SwallowMode =
        expected.length > TELEGRAM_LIMIT ? "plain_chunks" : "none";
      const claimed = armed;
      if (!claimTakeover(prev.chatId, prev.messageId, { swallowMode })) return;
      const job = runTakeover({
        token: prev.token,
        chatId: prev.chatId,
        claimed,
        bubbles,
        via: "editMessageText",
        swallowMode,
        editMessageId: prev.messageId,
        meta: prev.meta,
      }).then(
        () => undefined,
        () => undefined,
      );
      claimed.takeover = job;
      return;
    }
  };

  const maybeRewriteAfterPreview = async (
    token: string,
    chatId: number,
    messageId: number,
    text: string,
    meta?: TelegramRouteMetadata,
  ): Promise<void> => {
    if (!features.bubbles || !armed) return;
    const expected = armed.text;
    if (!previewMatchesFinal(text, expected)) return;
    if (armed.takeoverChatId !== undefined) return;

    const bubbles = toBubbles(expected, { limit: TELEGRAM_LIMIT, splitSingleNewlines: false });
    if (prepareBubblePairs(chatId, bubbles).length <= 1) {
      armed = undefined;
      return;
    }
    const swallowMode: SwallowMode =
      expected.length > TELEGRAM_LIMIT ? "plain_chunks" : "none";
    const claimed = armed;
    if (!claimTakeover(chatId, messageId, { swallowMode })) return;
    const prevMeta = sessions.get(chatId)?.preview?.meta;
    await runTakeover({
      token,
      chatId,
      claimed,
      bubbles,
      via: "editMessageText",
      swallowMode,
      editMessageId: messageId,
      meta: mergeRouteMetadata(prevMeta, meta),
    });
  };

  const pruneSteered = (): void => {
    const now = nowFn();
    for (const [key, at] of steeredAt) {
      const ttl = key.startsWith("txt:") ? STEER_TEXT_FALLBACK_TTL_MS : STEER_ID_TTL_MS;
      if (now - at > ttl) steeredAt.delete(key);
    }
  };

  const noteSteeredKey = (key: string): void => {
    pruneSteered();
    steeredAt.set(key, nowFn());
  };

  const wasSteeredKey = (key: string): boolean => {
    pruneSteered();
    return steeredAt.has(key);
  };

  const observeUpdates = async (
    token: string,
    url: string,
    reqBody: Record<string, unknown> | null,
    res: Response,
  ): Promise<Response> => {
    if (reqBody && (reqBody.offset === -1 || reqBody.offset === "-1")) return res;
    if (url.includes("?")) {
      try {
        if (new URL(url).searchParams.get("offset") === "-1") return res;
      } catch {}
    }
    try {
      const data = (await res.clone().json()) as { ok?: boolean; result?: unknown };
      if (!data.ok || !Array.isArray(data.result)) return res;

      const activeChatId = ackTracker.activeChatId;
      const steerCandidates =
        proxy.installed && features.steer && activeChatId !== undefined
          ? findMidTurnSteerCandidates(data.result as unknown[], activeChatId)
          : [];
      const steeredIndices: number[] = [];

      for (const c of steerCandidates) {
        const idKey = steerIdentityKey(c);
        if (wasSteeredKey(idKey)) {
          steeredIndices.push(c.updateIndex);
          continue;
        }
        let ok = false;
        try {
          if (onMidTurnMessage) {
            const result = onMidTurnMessage({
              chatId: c.chatId,
              text: c.text,
              updateId: c.updateId,
              messageId: c.messageId,
            });
            ok = result !== false;
          }
        } catch {
          ok = false;
        }
        if (ok || wasSteeredKey(idKey)) {
          noteSteeredKey(idKey);
          steeredIndices.push(c.updateIndex);
        }
      }

      const steeredIndexSet = new Set(steeredIndices);
      if (steeredIndices.length > 0) {
        neuterSteeredUpdates(data, steeredIndices);
      }

      ackTracker.recordInboundUpdates(token, data.result as unknown[], steeredIndexSet);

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

  const handleFetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const match = BOT_API_RE.exec(url);
    if (!match) {
      return transportFetch(input, init);
    }

    const token = match[1]!;
    const method = match[2]!;
    const body = parseBody(init);
    const chatId = body ? asChatId(body.chat_id) : undefined;
    const meta = extractRouteMetadata(body);

    if (
      chatId !== undefined &&
      (method === "sendChatAction" ||
        method === "sendMessage" ||
        method === "sendMessageDraft" ||
        method === "sendRichMessage" ||
        method === "sendRichMessageDraft" ||
        method === "editMessageText")
    ) {
      ackTracker.latchOutboundChat(token, chatId, meta);
    }

    if (
      chatId !== undefined &&
      (method === "sendRichMessage" || method === "sendRichMessageDraft")
    ) {
      getSession(chatId, token, { draftId: body?.draft_id, rich: true });
    }

    if (method === "getUpdates") {
      const res = await transportFetch(input, init);
      return await observeUpdates(token, url, body, res);
    }

    {
      const visibleText = telegramOutboundText(method, body);
      if (
        suppressedIntermediates.length > 0 &&
        typeof visibleText === "string" &&
        visibleText.trim()
      ) {
        const cand = norm(visibleText);
        const candPlain = norm(richMarkdownToPlainText(visibleText));
        const isDraftMethod = method === "sendMessageDraft" || method === "sendRichMessageDraft";
        if (isDraftMethod) {
          const hit = suppressedIntermediates.some(
            (it) =>
              it.exact === cand ||
              (Boolean(it.plain) && it.plain === candPlain) ||
              it.exact.startsWith(cand) ||
              (Boolean(it.plain) && Boolean(candPlain) && it.plain.startsWith(candPlain)),
          );
          if (hit) {
            if (chatId !== undefined) {
              const s = sessions.get(chatId);
              if (s) s.draftStream = undefined;
            }
            return jsonResponse(true);
          }
        } else if (
          method === "sendMessage" ||
          method === "editMessageText" ||
          method === "sendRichMessage"
        ) {
          const idx = suppressedIntermediates.findIndex(
            (it) =>
              it.exact === cand ||
              it.exact === candPlain ||
              (Boolean(it.plain) && (it.plain === cand || it.plain === candPlain)),
          );
          if (idx >= 0) {
            suppressedIntermediates.splice(idx, 1);
            if (chatId !== undefined) {
              const s = sessions.get(chatId);
              if (s) s.draftStream = undefined;
            }
            return jsonResponse({
              message_id: Date.now() % 1_000_000_000,
              chat: { id: chatId ?? 0, type: "private" },
              date: Math.floor(Date.now() / 1000),
              text: visibleText,
            });
          }
        }
      }
      if (
        chatId !== undefined &&
        (method === "sendMessage" ||
          method === "editMessageText" ||
          method === "sendRichMessage") &&
        typeof visibleText === "string" &&
        visibleText.trim()
      ) {
        ackTracker.noteVisible(chatId);
        if (ackTracker.hasInFlightAck) await ackTracker.awaitSettled();
      }
    }

    if (!features.bubbles) {
      if (method === "sendRichMessageDraft" && body) {
        return forwardRichAsPlain(token, method, body, init, input);
      }
      if (method === "sendRichMessage" && body && chatId !== undefined) {
        return forwardRichAsPlain(token, method, body, init, input);
      }
      return transportFetch(input, init);
    }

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
        const s = getSession(chatId, token, {
          draftId: body.draft_id,
          rich: method === "sendRichMessageDraft",
          sawDraft: true,
        });
        const draftBody: Record<string, unknown> = { ...body, text: draftText };
        if (method === "sendRichMessageDraft") draftBody.__richDraft = true;
        const run = s.draftChain
          .catch(() => {})
          .then(() => handleDraft(token, chatId, draftBody, init, input));
        s.draftChain = run.then(
          () => undefined,
          () => undefined,
        );
        return await run;
      }
    }

    if (method === "sendRichMessage" && body && chatId !== undefined) {
      const s = getSession(chatId, token, { rich: true });
      const richRaw = extractRichMessageText(body.rich_message);
      if (typeof richRaw === "string") {
        if (armed) {
          let chain = s.draftChain;
          while (true) {
            await chain.catch(() => {});
            if (s.draftChain === chain) break;
            chain = s.draftChain;
          }
        }
        const st = s.draftStream;
        if (st && st.committed.length > 0 && armed && armed.takeoverChatId === undefined) {
          const text = norm(richRaw);
          const expected = norm(armed.text);
          const isFinal = richMatchesArmed(body.rich_message, richRaw, armed.text);
          const isLongFirst =
            !isFinal &&
            expected.length > TELEGRAM_RICH_LIMIT &&
            expected.startsWith(text) &&
            text.length > 0;
          if (isFinal || isLongFirst) {
            const swallowMode: SwallowMode = isLongFirst ? "rich_chunks" : "none";
            const claimed = armed;
            if (
              claimTakeover(chatId, undefined, {
                swallowMode,
                consumesFirstChunk: isLongFirst,
                firstRichChunk: richRaw,
              })
            ) {
              const res = await finishStreamed(token, chatId, st, expected, claimed, meta);
              finishTakeover(claimed, chatId, swallowMode);
              return res;
            }
          }
        }

        if (
          armed &&
          armed.swallowMode === "rich_chunks" &&
          armed.swallowChatId === chatId &&
          armed.takeoverChatId !== undefined &&
          armed.richRemaining
        ) {
          const chunk = norm(richRaw);
          if (chunk && armed.richRemaining.startsWith(chunk)) {
            armed.richRemaining = armed.richRemaining.slice(chunk.length).trimStart();
            if (!armed.richRemaining) armed = undefined;
            return jsonResponse({
              message_id: Date.now() % 1_000_000_000,
              chat: { id: chatId, type: "private" },
              date: Math.floor(Date.now() / 1000),
              rich_message: body.rich_message,
            });
          }
        }

        if (armed && armed.takeoverChatId === undefined) {
          const text = norm(richRaw);
          const expected = norm(armed.text);
          if (expected && richMatchesArmed(body.rich_message, richRaw, armed.text)) {
            const bubbles = toBubbles(expected, {
              limit: TELEGRAM_LIMIT,
              splitSingleNewlines: false,
            });
            if (prepareBubblePairs(chatId, bubbles).length <= 1) {
              armed = undefined;
              await animateBeforeSingleBubble(token, chatId, expected, meta);
              return forwardRichAsPlain(token, method, body, init, input);
            }
            const swallowMode: SwallowMode = "none";
            const claimed = armed;
            if (!claimTakeover(chatId, undefined, { swallowMode })) {
              return forwardRichAsPlain(token, method, body, init, input);
            }
            try {
              return await runTakeover({
                token,
                chatId,
                claimed,
                bubbles,
                via: "sendMessage",
                swallowMode,
                meta,
              });
            } catch {
              return forwardRichAsPlain(token, method, body, init, input);
            }
          }

          if (
            expected &&
            text &&
            text !== expected &&
            expected.startsWith(text) &&
            expected.length > TELEGRAM_RICH_LIMIT
          ) {
            const bubbles = toBubbles(expected, {
              limit: TELEGRAM_LIMIT,
              splitSingleNewlines: false,
            });
            if (prepareBubblePairs(chatId, bubbles).length <= 1) {
              armed = undefined;
              return forwardRichAsPlain(token, method, body, init, input);
            }
            const claimed = armed;
            if (
              !claimTakeover(chatId, undefined, {
                swallowMode: "rich_chunks",
                consumesFirstChunk: true,
                firstRichChunk: richRaw,
              })
            ) {
              return forwardRichAsPlain(token, method, body, init, input);
            }
            try {
              return await runTakeover({
                token,
                chatId,
                claimed,
                bubbles,
                via: "sendMessage",
                swallowMode: "rich_chunks",
                meta,
              });
            } catch {
              return forwardRichAsPlain(token, method, body, init, input);
            }
          }
        }
      }
      return forwardRichAsPlain(token, method, body, init, input);
    }

    if (method === "sendMessage" && body && chatId !== undefined && typeof body.text === "string") {
      const s = sessions.get(chatId);
      if (s && armed) {
        let chain = s.draftChain;
        while (true) {
          await chain.catch(() => {});
          if (s.draftChain === chain) break;
          chain = s.draftChain;
        }
      }
      const st = s?.draftStream;
      if (s && st && st.committed.length > 0 && armed && armed.takeoverChatId === undefined) {
        const text = norm(body.text);
        const expected = norm(armed.text);
        const isFinal = text === expected;
        const isLongFirst = !isFinal && isFirstLongChunk(text, expected);
        if (isFinal || isLongFirst) {
          const swallowMode: SwallowMode = isLongFirst ? "plain_chunks" : "none";
          const claimed = armed;
          if (claimTakeover(chatId, undefined, { swallowMode, consumesFirstChunk: isLongFirst })) {
            const res = await finishStreamed(token, chatId, st, expected, claimed, meta);
            finishTakeover(claimed, chatId, swallowMode);
            return res;
          }
        }
      }
    }

    if (
      method === "sendMessage" &&
      body &&
      armed &&
      armed.swallowMode === "plain_chunks" &&
      armed.swallowChatId === chatId &&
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

    if (
      body &&
      chatId !== undefined &&
      typeof body.text === "string" &&
      (method === "sendMessage" || method === "editMessageText")
    ) {
      const text = norm(body.text);
      const expected = armed ? norm(armed.text) : "";

      if (armed && expected && text === expected && armed.takeoverChatId === undefined) {
        const bubbles = toBubbles(expected, {
          limit: TELEGRAM_LIMIT,
          splitSingleNewlines: false,
        });
        if (prepareBubblePairs(chatId, bubbles).length <= 1) {
          armed = undefined;
          if (method === "sendMessage") {
            await animateBeforeSingleBubble(token, chatId, text, meta);
          }
          return transportFetch(input, init);
        }

        const swallowMode: SwallowMode = "none";

        if (method === "sendMessage") {
          const claimed = armed;
          if (!claimTakeover(chatId, undefined, { swallowMode })) {
            return transportFetch(input, init);
          }
          try {
            return await runTakeover({
              token,
              chatId,
              claimed,
              bubbles,
              via: "sendMessage",
              swallowMode,
              meta,
            });
          } catch {
            return transportFetch(input, init);
          }
        }

        if (method === "editMessageText" && typeof body.message_id === "number") {
          const claimed = armed;
          if (!claimTakeover(chatId, body.message_id, { swallowMode })) {
            return transportFetch(input, init);
          }
          const prevMeta = sessions.get(chatId)?.preview?.meta;
          try {
            return await runTakeover({
              token,
              chatId,
              claimed,
              bubbles,
              via: "editMessageText",
              swallowMode,
              editMessageId: body.message_id,
              meta: mergeRouteMetadata(prevMeta, meta),
            });
          } catch {
            return transportFetch(input, init);
          }
        }
      }

      if (
        armed &&
        expected &&
        method === "sendMessage" &&
        isFirstLongChunk(text, expected) &&
        armed.takeoverChatId === undefined
      ) {
        const bubbles = toBubbles(expected, {
          limit: TELEGRAM_LIMIT,
          splitSingleNewlines: false,
        });
        if (prepareBubblePairs(chatId, bubbles).length <= 1) {
          armed = undefined;
          return transportFetch(input, init);
        }
        const prev = sessions.get(chatId)?.preview;
        if (prev && previewMatchesFinal(prev.lastText, expected)) {
          const claimed = armed;
          if (
            !claimTakeover(chatId, prev.messageId, {
              swallowMode: "plain_chunks",
              consumesFirstChunk: true,
            })
          ) {
            return transportFetch(input, init);
          }
          const job = runTakeover({
            token,
            chatId,
            claimed,
            bubbles,
            via: "editMessageText",
            swallowMode: "plain_chunks",
            editMessageId: prev.messageId,
            meta: mergeRouteMetadata(prev.meta, meta),
          });
          claimed.takeover = job.then(
            () => undefined,
            () => undefined,
          );
          try {
            await job;
          } catch {
            return transportFetch(input, init);
          }
          return jsonResponse({
            message_id: Date.now() % 1_000_000_000,
            chat: { id: chatId, type: "private" },
            date: Math.floor(Date.now() / 1000),
            text,
          });
        }
        const claimed = armed;
        if (
          !claimTakeover(chatId, undefined, {
            swallowMode: "plain_chunks",
            consumesFirstChunk: true,
          })
        ) {
          return transportFetch(input, init);
        }
        try {
          return await runTakeover({
            token,
            chatId,
            claimed,
            bubbles,
            via: "sendMessage",
            swallowMode: "plain_chunks",
            meta,
          });
        } catch {
          return transportFetch(input, init);
        }
      }

      const res = await transportFetch(input, init);
      try {
        const data = (await res.clone().json()) as {
          ok?: boolean;
          result?: { message_id?: number };
        };
        if (data.ok && data.result) {
          if (method === "sendMessage" && typeof data.result.message_id === "number") {
            rememberPreview(token, chatId, data.result.message_id, text, meta);
            if (armed) {
              await maybeRewriteAfterPreview(token, chatId, data.result.message_id, text, meta);
            }
          } else if (method === "editMessageText" && typeof body.message_id === "number") {
            rememberPreview(token, chatId, body.message_id, text, meta);
            if (armed) {
              await maybeRewriteAfterPreview(token, chatId, body.message_id, text, meta);
            }
          }
        }
      } catch {
        // Ignore non-JSON responses on passthrough
      }
      return res;
    }

    if (
      method === "deleteMessage" &&
      body &&
      chatId !== undefined &&
      typeof body.message_id === "number"
    ) {
      const res = await transportFetch(input, init);
      clearPreview(chatId, body.message_id);
      return res;
    }

    if (method === "sendRichMessageDraft" && body) {
      return forwardRichAsPlain(token, method, body, init, input);
    }
    if (method === "sendRichMessage" && body && chatId !== undefined) {
      return forwardRichAsPlain(token, method, body, init, input);
    }

    return transportFetch(input, init);
  };

  return {
    platform: "telegram",
    arm(text: string) {
      if (!features.bubbles) {
        armed = undefined;
        return;
      }
      const t = norm(text);
      armed = t ? { text: t, bubblesSent: 0, chunkCursor: 0, swallowMode: "none" } : undefined;
      if (!armed) return;
      rewritePreviewIfReady(t);
    },
    disarm() {
      armed = undefined;
    },
    suppressIntermediate(rawText: string) {
      const exact = norm(rawText);
      if (!exact) return;
      const plain = norm(richMarkdownToPlainText(rawText));
      if (!suppressedIntermediates.some((it) => it.exact === exact)) {
        suppressedIntermediates.push({ exact, plain });
      }
      const activeChat = ackTracker.activeChatId;
      if (activeChat !== undefined) {
        const s = sessions.get(activeChat);
        if (s) s.draftStream = undefined;
      } else {
        for (const s of sessions.values()) {
          s.draftStream = undefined;
        }
      }
    },
    sendProgressBubble(text: string) {
      ackTracker.sendProgressBubble(text);
    },
    configure(next: Partial<TelegramRuntimeFeatures>) {
      features = { ...features, ...next };
      if (!features.bubbles) armed = undefined;
      if (!features.slowAck) ackTracker.cancelPendingAck();
    },
    install() {
      proxy.install();
    },
    uninstall() {
      proxy.uninstall();
      ackTracker.reset();
      steeredAt.clear();
      suppressedIntermediates.length = 0;
      onMidTurnMessage = undefined;
      armed = undefined;
      sessions.clear();
    },
    get installed() {
      return proxy.installed;
    },
    getActiveChatId() {
      return ackTracker.activeChatId;
    },
    setMidTurnHandler(handler: MidTurnTelegramHandler | undefined) {
      onMidTurnMessage = handler;
    },
    noteSteered(key: string) {
      noteSteeredKey(key);
    },
    wasSteered(key: string) {
      return wasSteeredKey(key);
    },
    beginTurn(promptHint?: string) {
      suppressedIntermediates.length = 0;
      ackTracker.beginTelegramTurn(promptHint);
    },
    beginTelegramTurn(promptHint?: string) {
      suppressedIntermediates.length = 0;
      ackTracker.beginTelegramTurn(promptHint);
    },
    beginOtherTurn() {
      suppressedIntermediates.length = 0;
      ackTracker.beginOtherTurn();
    },
    noteToolStart() {
      ackTracker.noteToolStart();
    },
    noteToolEnd() {
      ackTracker.noteToolEnd();
    },
    endTurn() {
      suppressedIntermediates.length = 0;
      const activeChat = ackTracker.activeChatId;
      if (activeChat !== undefined) {
        clearPreview(activeChat);
      }
      ackTracker.endTurn();
    },
  };
}
