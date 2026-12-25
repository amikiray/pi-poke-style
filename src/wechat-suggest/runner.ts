import { sliceUtf16Safe } from "../markdown-spans.ts";
import { resolveEffectiveSourcePersona, type WeChatSuggestConfig } from "./config.ts";
import {
  formatClockHHMM,
  hasSubstantivePeerQuestion,
  renderWeChatMessageText,
  type IncomingImageAttachment,
  type ReplyCandidate,
} from "./drafter-ext.ts";
import {
  SuggestSessionPool,
  type DraftSuggestionsInput,
  type DraftSuggestionsResult,
} from "./session-pool.ts";
import {
  appendContextMessage,
  appendRecentCandidates,
  loadMultiSuggestState,
  loadSuggestState,
  mergeReadOnlyCursorSnapshot,
  openSyncedCursorStore,
  rememberSeenKey,
  saveMultiSuggestState,
  saveSuggestState,
  type MultiSourceSuggestState,
  type StoredContextMessage,
  type WeChatSuggestState,
} from "./state.ts";
import {
  WeChatAgentClient,
  WeChatAgentHttpError,
  type WeChatMessageItem,
  type WeChatSendOutcome,
} from "./transport.ts";

export interface SuggestLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export interface BurstDeliveryRecord {
  burstCount: number;
  imageCount?: number;
  imageSummary?: string | null;
  summaryText: string;
  candidates: ReplyCandidate[];
  outcomes: WeChatSendOutcome[];
  dryRun: boolean;
  haltedByHeld: boolean;
  repaired: boolean;
  attempts: number;
}

export type DraftSuggestionsFn = (
  input: DraftSuggestionsInput,
) => Promise<DraftSuggestionsResult>;

export interface WeChatSuggestRunnerDeps {
  client?: WeChatAgentClient;
  sessionPool?: SuggestSessionPool;
  inMemorySessionPool?: boolean;
  draftFn?: DraftSuggestionsFn;
  ownsClient?: boolean;
  ownsSessionPool?: boolean;
  syncCursorFn?: (
    target: string,
    afterSeq: number,
    observedKeys: readonly string[],
  ) => Promise<void>;
  logger?: SuggestLogger;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  initialState?: WeChatSuggestState;
  persistStateFn?: (state: WeChatSuggestState) => Promise<void>;
  withReadLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  withDeliveryLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  initialPollDelayMs?: number;
}

const ANGLE_LABEL_ZH: Record<string, string> = {
  warm: "稳妥",
  wit: "轻调侃",
  direct: "直球",
};

const DESKTOP_WAIT_FLUSH_REASONS = new Set([
  "desktop_unavailable",
  "idle_unavailable",
]);

const RETRYABLE_FLUSH_REASONS = new Set([
  "draft_occupied",
  "desktop_unavailable",
  "server_busy",
  "idle_active",
  "idle_unavailable",
  "ui_busy",
]);

const PRE_BOUNDARY_STAGES = new Set([
  "preflight",
  "window_bound",
  "target_verified",
  "chat_opened",
  "draft_checked",
]);

const MAX_BOOTSTRAP_PAGES = 200;
const DEFAULT_MAX_IMAGES_PER_BURST = 3;
const MAX_FLUSH_RETRIES = 2;
const MAX_DESKTOP_WAIT_MS = 12 * 60 * 60 * 1000;
const MAX_IMMEDIATE_COALESCE_REDRAFTS = 2;
const CLOSING_ACK_MAX_LAG_SEC = 1800;

const TERMINAL_CLOSING_ACK_RE =
  /^(?:666+|哈哈哈+|啊哈哈+|呵呵+|嗯+|嗯嗯+|哦+|噢+|好|好的|好滴|好嘞|行|行吧|可以|收到|明白|了解了?|确实|也是|那确实|有道理|没毛病|ok|okay|kk|lol|lmao|[~～。.]+)$/iu;

const SELF_QUESTION_TAIL_RE =
  /[?？¿]|(?:吗|呢|啥|哪|谁|怎么|咋|几|多少|要不要|好不好|行不行|是不是|对不对|没)[~～。.！!）)\s]*$/u;

const PENDING_INTERJECTION_RE =
  /^(?:啊+|诶+|欸+|唉+|哎+|咦+|唔+|不是|那个|卧槽|我去|我靠|妈呀|天哪|跟你说|我跟你说|笑死|救命|绝了)[！!~～，,。.]*$/u;
const PENDING_CONTINUATION_LEADIN_RE =
  /^(?:以前|之前|本来|刚才|结果|主要是|不过|但是|而且|关键是|问题是|重点是|最离谱的是|然后|其实|话说|讲真)[^?？¿。.！!]{0,6}[，,、~～]?$/u;

function looksLikePendingContinuation(item: WeChatMessageItem | undefined): boolean {
  if (!item || item.kind !== "text") return false;
  const trimmed = (item.text ?? "").trim();
  if (!trimmed) return false;
  return (
    PENDING_INTERJECTION_RE.test(trimmed) ||
    PENDING_CONTINUATION_LEADIN_RE.test(trimmed)
  );
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function createJsonLogger(stream: NodeJS.WritableStream = process.stdout): SuggestLogger {
  const write = (level: string, event: string, fields?: Record<string, unknown>) => {
    const record = {
      ts: new Date().toISOString(),
      level,
      event,
      ...(fields ?? {}),
    };
    stream.write(JSON.stringify(record) + "\n");
  };
  return {
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields),
  };
}

function isVisualOnlyBurst(burst: readonly WeChatMessageItem[]): boolean {
  if (!burst.some((m) => m.kind === "image")) return false;
  return burst.every(
    (m) => (m.kind === "image" && !(m.text ?? "").trim()) || m.kind === "emoji",
  );
}

export function shouldSkipClosingAckBurst(opts: {
  burst: readonly WeChatMessageItem[];
  recentMessages: readonly StoredContextMessage[];
  skipLowSignalAck: boolean;
}): boolean {
  if (!opts.skipLowSignalAck || opts.burst.length !== 1) return false;
  const msg = opts.burst[0]!;
  if (msg.kind !== "text") return false;
  const text = (msg.text ?? "").trim();
  if (!text || !TERMINAL_CLOSING_ACK_RE.test(text)) return false;
  if (opts.recentMessages.length === 0) return false;
  const prev = opts.recentMessages[opts.recentMessages.length - 1]!;
  if (prev.role !== "self") return false;
  if (msg.ts > 0 && prev.ts > 0 && msg.ts - prev.ts > CLOSING_ACK_MAX_LAG_SEC) {
    return false;
  }
  const selfLines: string[] = [];
  let anchorSelfTs = prev.ts;
  for (let i = opts.recentMessages.length - 1; i >= 0; i--) {
    const item = opts.recentMessages[i]!;
    if (item.role !== "self") break;
    if (anchorSelfTs > 0 && item.ts > 0 && anchorSelfTs - item.ts > 180) break;
    const clean = (item.text ?? "").trim();
    if (clean) selfLines.push(clean);
    if (item.ts > 0) anchorSelfTs = item.ts;
  }
  selfLines.reverse();
  const prevText = selfLines.join("\n").trim();
  if (
    !prevText ||
    SELF_QUESTION_TAIL_RE.test(prevText) ||
    hasSubstantivePeerQuestion(prevText)
  ) {
    return false;
  }
  return true;
}

function findTargetImageIndex(
  items: readonly WeChatMessageItem[],
  fetchedImageKeys?: ReadonlySet<string>,
): number {
  if (fetchedImageKeys !== undefined) {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it?.kind === "image" && fetchedImageKeys.has(it.key)) return i;
    }
    return -1;
  }
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]?.kind === "image") return i;
  }
  return -1;
}

export function formatIncomingSummary(opts: {
  sourceDisplayName: string;
  burstMessages: WeChatMessageItem[];
  candidates: ReplyCandidate[];
  imageSummary?: string | null;
  fetchedImageKeys?: ReadonlySet<string>;
  summaryMaxChars: number;
  includeAngleHintInSummary: boolean;
  timeZone?: string;
}): string {
  const latestTs =
    opts.burstMessages[opts.burstMessages.length - 1]?.ts || Math.floor(Date.now() / 1000);
  const clock = formatClockHHMM(latestTs, opts.timeZone);
  const header = clock ? `${opts.sourceDisplayName} · ${clock}` : opts.sourceDisplayName;

  const lastImgIdx = opts.imageSummary
    ? findTargetImageIndex(opts.burstMessages, opts.fetchedImageKeys)
    : -1;
  const renderedLines = opts.burstMessages
    .map((m, idx) =>
      renderWeChatMessageText(m, {
        imageSummary: idx === lastImgIdx ? opts.imageSummary : null,
      })
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean);
  let body = renderedLines.join(" / ");
  if (!body) body = "[空消息]";
  if (body.length > opts.summaryMaxChars) {
    body = sliceUtf16Safe(body, 0, Math.max(1, opts.summaryMaxChars - 1)).chunk.trimEnd() + "…";
  }

  const count = opts.candidates.length;
  let footer = `↓ ${count} 条 Poke 建议`;
  if (opts.includeAngleHintInSummary && count > 0) {
    const tags = opts.candidates
      .map((c) => ANGLE_LABEL_ZH[c.angle] ?? c.angle)
      .join(" / ");
    footer += `\n角度：${tags}`;
  }

  return `${header}\n来信：${body}\n${footer}`;
}

export class WeChatSuggestRunner {
  private readonly config: WeChatSuggestConfig;
  private readonly client: WeChatAgentClient;
  private readonly sessionPool: SuggestSessionPool;
  private readonly draftFn: DraftSuggestionsFn;
  private readonly hasCustomDraftFn: boolean;
  private readonly ownsClient: boolean;
  private readonly ownsSessionPool: boolean;
  private readonly logger: SuggestLogger;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly persistStateFn: (state: WeChatSuggestState) => Promise<void>;
  private readonly withReadLock: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly withDeliveryLock: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly initialPollDelayMs: number;
  private syncCursorFn?: (
    target: string,
    afterSeq: number,
    observedKeys: readonly string[],
  ) => Promise<void>;
  private cursorStoreInitPromise: Promise<void> | null = null;
  private trunkSeeded = false;

  private state: WeChatSuggestState;
  private running = false;
  private inFlight = false;
  private stopRequested = false;
  private consecutiveReadErrors = 0;
  private waitingReadLogged = false;

  private pendingBurst: WeChatMessageItem[] = [];
  private pendingKeys = new Set<string>();
  private pendingMaxSeq = 0;
  private burstFirstAt = 0;
  private burstLastAt = 0;
  private burstFlushRetries = 0;
  private desktopWaitRetries = 0;
  private burstRetryNotBefore = 0;
  private preemptionEpoch = 0;
  private cachedBurstDraft: {
    signature: string;
    genResult: DraftSuggestionsResult;
    images: IncomingImageAttachment[];
  } | null = null;

  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private activeCyclePromise: Promise<void> | null = null;

  constructor(config: WeChatSuggestConfig, deps: WeChatSuggestRunnerDeps = {}) {
    this.config = config;
    this.ownsClient = deps.ownsClient ?? !deps.client;
    this.client =
      deps.client ??
      new WeChatAgentClient({
        agentDir: config.agentDir,
        wechat: config.wechat,
        delivery: config.delivery,
        sleepFn: deps.sleepFn,
      });
    this.ownsSessionPool = deps.ownsSessionPool ?? !deps.sessionPool;
    this.sessionPool =
      deps.sessionPool ??
      new SuggestSessionPool(config, { inMemoryOnly: deps.inMemorySessionPool });
    this.hasCustomDraftFn = Boolean(deps.draftFn);
    this.draftFn = deps.draftFn ?? ((input) => this.sessionPool.draftSuggestions(input));
    this.syncCursorFn = deps.syncCursorFn;
    this.logger = deps.logger ?? createJsonLogger();
    this.nowFn = deps.nowFn ?? (() => Date.now());
    this.sleepFn = deps.sleepFn ?? defaultSleep;
    this.persistStateFn =
      deps.persistStateFn ?? ((st) => saveSuggestState(config.stateFile, st));
    this.withReadLock = deps.withReadLock ?? ((fn) => fn());
    this.withDeliveryLock = deps.withDeliveryLock ?? ((fn) => fn());
    this.initialPollDelayMs = Math.max(0, Math.floor(deps.initialPollDelayMs ?? 0));
    this.state =
      deps.initialState ??
      loadSuggestState(config.stateFile, config.wechat.sourceTarget, {
        contextWindowMessages: config.polling.contextWindowMessages,
        recentCandidatesLimit: config.polling.recentCandidatesLimit,
      });
  }

  getState(): WeChatSuggestState {
    return this.state;
  }

  getSessionPool(): SuggestSessionPool {
    return this.sessionPool;
  }

  getPendingCount(): number {
    return this.pendingBurst.length;
  }

  private async ensureRuntimeStoresInitialized(dryRun = false): Promise<void> {
    if (!dryRun && !this.syncCursorFn && !this.cursorStoreInitPromise) {
      this.cursorStoreInitPromise = (async () => {
        try {
          const store = await openSyncedCursorStore({
            cursorFile: this.config.cursorFile,
            agentDir: this.config.agentDir,
            states: { [this.config.wechat.sourceTarget]: this.state },
          });
          this.syncCursorFn = async (target, afterSeq, keys) => {
            await store.advance(target, afterSeq, keys);
          };
        } catch {
          this.syncCursorFn = async () => {};
        }
      })();
    }
    if (this.cursorStoreInitPromise) {
      await this.cursorStoreInitPromise;
    }

    if (!this.trunkSeeded && !this.hasCustomDraftFn && !dryRun) {
      this.trunkSeeded = true;
      if (this.state.recentMessages.length > 0 || this.state.trunkLeafId) {
        const nextLeaf = await this.sessionPool.seedHistoryIfEmpty({
          sourceTarget: this.config.wechat.sourceTarget,
          sourceDisplayName: this.config.wechat.sourceDisplayName,
          items: this.state.recentMessages,
          trunkLeafId: this.state.trunkLeafId,
        });
        if (nextLeaf !== this.state.trunkLeafId) {
          this.state.trunkLeafId = nextLeaf;
          await this.persistStateFn(this.state);
        }
      }
    }
  }

  private async persistAndSyncState(observedKeys: readonly string[] = []): Promise<void> {
    await this.persistStateFn(this.state);
    if (this.syncCursorFn) {
      await this.syncCursorFn(
        this.config.wechat.sourceTarget,
        this.state.afterSeq,
        observedKeys.length > 0 ? observedKeys : this.state.seenKeys.slice(-32),
      );
    }
  }

  private clearTimers(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private clearPendingBurst(): void {
    this.pendingBurst = [];
    this.pendingKeys.clear();
    this.pendingMaxSeq = 0;
    this.burstFirstAt = 0;
    this.burstLastAt = 0;
    this.burstFlushRetries = 0;
    this.desktopWaitRetries = 0;
    this.burstRetryNotBefore = 0;
    this.cachedBurstDraft = null;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private scheduleDesktopWaitBackoff(): void {
    this.desktopWaitRetries++;
    const now = this.nowFn();
    const delay = Math.min(
      this.config.polling.maxBackoffMs,
      Math.max(
        this.config.polling.debounceMs,
        this.config.delivery.busyRetryDelayMs * Math.min(this.desktopWaitRetries, 6),
      ),
    );
    this.burstRetryNotBefore = now + delay;
  }

  private consumeDeliveredBurstPrefix(
    deliveredBurst: readonly WeChatMessageItem[],
    windowStartMs: number,
  ): void {
    const deliveredKeys = new Set(deliveredBurst.map((m) => m.key));
    const remaining = this.pendingBurst.filter((m) => !deliveredKeys.has(m.key));
    if (remaining.length === 0) {
      this.clearPendingBurst();
      return;
    }
    const now = this.nowFn();
    const resolveArrivalMs = (item: WeChatMessageItem): number => {
      if (item.ts > 0) {
        const ms = item.ts * 1000 + 999;
        if (ms >= windowStartMs - 1000 && ms <= now) return ms;
      }
      return now;
    };
    this.pendingBurst = remaining;
    this.pendingKeys = new Set(remaining.map((m) => m.key));
    this.pendingMaxSeq = remaining.reduce(
      (acc, m) => (m.sort_seq > acc ? m.sort_seq : acc),
      this.state.afterSeq,
    );
    this.burstFirstAt = resolveArrivalMs(remaining[0]!);
    this.burstLastAt = Math.max(
      this.burstFirstAt,
      resolveArrivalMs(remaining[remaining.length - 1]!),
    );
    this.burstFlushRetries = 0;
    this.desktopWaitRetries = 0;
    this.burstRetryNotBefore = 0;
    this.cachedBurstDraft = null;
    if (this.running && !this.stopRequested) {
      this.scheduleFlushCheck();
    }
  }

  private effectiveDebounceMs(): number {
    const base = this.config.polling.debounceMs;
    const latest = this.pendingBurst[this.pendingBurst.length - 1];
    if (base >= 4000 && looksLikePendingContinuation(latest)) {
      return Math.min(this.config.polling.maxDebounceMs, base + 5000);
    }
    return base;
  }

  private scheduleNextPoll(delayMs: number): void {
    if (!this.running || this.stopRequested) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.triggerCycle();
    }, Math.max(50, delayMs));
  }

  private scheduleFlushCheck(): void {
    if (!this.running || this.stopRequested || this.pendingBurst.length === 0) return;
    const now = this.nowFn();
    const effDebounce = this.effectiveDebounceMs();
    const waitQuiet = Math.max(0, this.burstLastAt + effDebounce - now);
    const waitCap = Math.max(0, this.burstFirstAt + this.config.polling.maxDebounceMs - now);
    const debounceDelay = Math.min(waitQuiet, waitCap);
    const retryWait = Math.max(0, this.burstRetryNotBefore - now);
    const delay = Math.max(debounceDelay, retryWait);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.triggerCycle();
    }, Math.max(20, delay));
  }

  private isBurstReadyToFlush(): boolean {
    if (this.pendingBurst.length === 0) return false;
    const now = this.nowFn();
    if (now < this.burstRetryNotBefore) return false;
    const quietElapsed = now - this.burstLastAt >= this.effectiveDebounceMs();
    const maxElapsed = now - this.burstFirstAt >= this.config.polling.maxDebounceMs;
    return quietElapsed || maxElapsed;
  }

  private triggerCycle(): void {
    if (this.inFlight || this.stopRequested) return;
    this.activeCyclePromise = this.runCycle()
      .catch((err) => {
        this.logger.error("cycle_unexpected_error", {
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.activeCyclePromise = null;
        if (this.running && !this.stopRequested) {
          const delay =
            this.consecutiveReadErrors > 0
              ? Math.min(
                  this.config.polling.maxBackoffMs,
                  this.config.polling.pollIntervalMs *
                    Math.pow(2, Math.min(this.consecutiveReadErrors - 1, 4)),
                )
              : this.config.polling.pollIntervalMs;
          this.scheduleNextPoll(delay);
          if (this.pendingBurst.length > 0) {
            this.scheduleFlushCheck();
          }
        }
      });
  }

  private async runCycle(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      await this.pollOnce({ flushImmediately: false, dryRun: false });
    } finally {
      this.inFlight = false;
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopRequested = false;
    await this.ensureRuntimeStoresInitialized(false);
    this.logger.info("daemon_start", {
      sourceTarget: this.config.wechat.sourceTarget,
      sinkTarget: this.config.wechat.sinkTarget,
      model: this.config.llm.model,
      persona: resolveEffectiveSourcePersona(
        this.config,
        this.config.wechat.sourceTarget,
      ),
      reasoningEffort: this.config.llm.reasoningEffort ?? null,
      bootstrap: this.config.polling.bootstrap,
      afterSeq: this.state.afterSeq,
      bootstrapped: this.state.bootstrapped,
    });
    if (this.initialPollDelayMs > 0) {
      this.scheduleNextPoll(this.initialPollDelayMs);
    } else {
      this.triggerCycle();
    }
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    this.running = false;
    this.clearTimers();
    if (this.activeCyclePromise) {
      await this.activeCyclePromise;
    }
    if (this.ownsSessionPool) {
      await this.sessionPool.dispose().catch(() => {});
    }
    if (this.ownsClient) {
      await this.client.close().catch(() => {});
    }
    this.logger.info("daemon_stop", {
      afterSeq: this.state.afterSeq,
      pendingCount: this.pendingBurst.length,
    });
  }

  async bootstrapLatest(): Promise<{
    advancedPages: number;
    afterSeq: number;
    seededContext: number;
  }> {
    let cursor = this.state.afterSeq;
    let pages = 0;
    let hasMore = true;
    const observedKeys: string[] = [];

    const recordItems = (items: readonly WeChatMessageItem[]) => {
      for (const item of items) {
        if (item.key) observedKeys.push(item.key);
        rememberSeenKey(this.state, item.key);
        if (item.sort_seq > cursor) cursor = item.sort_seq;
        if (item.sender_role === "self" || item.sender_role === "peer") {
          const text = renderWeChatMessageText(item);
          if (text) {
            appendContextMessage(
              this.state,
              {
                key: item.key,
                ts: item.ts,
                role: item.sender_role,
                kind: item.kind,
                text,
              },
              this.config.polling.contextWindowMessages,
            );
          }
        }
      }
    };

    if (typeof this.client.readLatestMessages === "function") {
      const latestLimit = Math.max(
        this.config.polling.readLimit,
        this.config.polling.contextWindowMessages,
      );
      const res = await this.withReadLock(() =>
        this.client.readLatestMessages({
          chat: this.config.wechat.sourceTarget,
          limit: latestLimit,
          fresh: true,
        }),
      );
      if (res.items.length > 0 || res.next_seq > cursor) {
        pages = 1;
        recordItems(res.items);
        if (res.next_seq > cursor) cursor = res.next_seq;
        hasMore = Boolean(res.has_more) && res.items.length > 0;
      }
    }
    if (hasMore) {
      while (hasMore && pages < MAX_BOOTSTRAP_PAGES) {
        const res = await this.withReadLock(() =>
          this.client.readMessages({
            chat: this.config.wechat.sourceTarget,
            afterSeq: cursor,
            limit: this.config.polling.readLimit,
            fresh: pages === 0 ? true : false,
          }),
        );
        pages++;
        recordItems(res.items);
        if (res.next_seq > cursor) cursor = res.next_seq;
        hasMore = Boolean(res.has_more) && res.items.length > 0;
      }
    }

    if (!hasMore && !this.hasCustomDraftFn && this.state.recentMessages.length > 0) {
      this.state.trunkLeafId = await this.sessionPool.seedHistoryIfEmpty({
        sourceTarget: this.config.wechat.sourceTarget,
        sourceDisplayName: this.config.wechat.sourceDisplayName,
        items: this.state.recentMessages,
        trunkLeafId: this.state.trunkLeafId,
      });
      this.trunkSeeded = true;
    }

    this.state.afterSeq = cursor;
    if (!hasMore) {
      this.state.bootstrapped = true;
    }
    this.state.lastError = null;
    await this.persistAndSyncState(observedKeys);

    this.logger.info("bootstrap_complete", {
      sourceTarget: this.config.wechat.sourceTarget,
      advancedPages: pages,
      afterSeq: cursor,
      seededContext: this.state.recentMessages.length,
      trunkLeafId: this.state.trunkLeafId,
    });
    return {
      advancedPages: pages,
      afterSeq: cursor,
      seededContext: this.state.recentMessages.length,
    };
  }

  private async fetchSingleImageWithRetry(
    item: Pick<WeChatMessageItem, "key" | "media">,
    dryRun = false,
  ): Promise<IncomingImageAttachment | null> {
    const key = item.key;
    const expectedBytes = item.media?.size ?? 0;
    const maxRetries = this.config.wechat.imageFetchRetries ?? 2;
    const retryDelayMs = this.config.wechat.imageFetchRetryDelayMs ?? 900;
    let lastError: unknown = null;
    let fallbackThumb: IncomingImageAttachment | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (this.stopRequested && !dryRun) return null;
      if (attempt > 0 && retryDelayMs > 0) {
        await this.sleepFn(retryDelayMs * attempt);
        if (this.stopRequested && !dryRun) return null;
      }
      const fresh = attempt > 0;
      try {
        const media = await this.withReadLock(() =>
          this.client.fetchMedia({
            chat: this.config.wechat.sourceTarget,
            key,
            variant: "auto",
            fresh,
          }),
        );
        if (!media.contentType.startsWith("image/") || media.bytes.length === 0) {
          return fallbackThumb;
        }
        const attachment: IncomingImageAttachment = {
          key,
          dataUrl: `data:${media.contentType};base64,${media.bytes.toString("base64")}`,
          mimeType: media.contentType,
          byteLength: media.bytes.length,
          variant: media.variant,
        };
        const shouldRetryForOriginal =
          media.variant === "thumb" &&
          attempt < maxRetries &&
          ((expectedBytes > media.bytes.length * 2 &&
            expectedBytes <= this.config.wechat.maxImageBytes) ||
            (expectedBytes === 0 && media.bytes.length < 32 * 1024));
        if (shouldRetryForOriginal) {
          fallbackThumb = attachment;
          continue;
        }
        return attachment;
      } catch (err) {
        lastError = err;
        if (this.stopRequested && !dryRun) return null;
        const msg = err instanceof Error ? err.message : String(err);
        const isTooLarge =
          (err instanceof WeChatAgentHttpError && err.code === "media_too_large") ||
          /exceeds limit/i.test(msg);
        if (isTooLarge) {
          if (fallbackThumb) {
            return fallbackThumb;
          }
          try {
            const thumb = await this.withReadLock(() =>
              this.client.fetchMedia({
                chat: this.config.wechat.sourceTarget,
                key,
                variant: "thumb",
                fresh,
              }),
            );
            if (thumb.contentType.startsWith("image/") && thumb.bytes.length > 0) {
              return {
                key,
                dataUrl: `data:${thumb.contentType};base64,${thumb.bytes.toString("base64")}`,
                mimeType: thumb.contentType,
                byteLength: thumb.bytes.length,
                variant: thumb.variant ?? "thumb",
              };
            }
          } catch (thumbErr) {
            lastError = thumbErr;
          }
          break;
        }

        const retryableNotReady =
          err instanceof WeChatAgentHttpError &&
          (err.code === "media_not_found" ||
            err.code === "media_decrypt_failed" ||
            err.retryable);
        if (!retryableNotReady || attempt >= maxRetries) {
          break;
        }
      }
    }

    if (fallbackThumb) {
      return fallbackThumb;
    }
    if (this.stopRequested && !dryRun) return null;
    this.logger.warn("image_fetch_degraded", {
      sourceTarget: this.config.wechat.sourceTarget,
      key,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    });
    return null;
  }

  private async fetchBurstImages(
    burst: WeChatMessageItem[],
    dryRun = false,
  ): Promise<IncomingImageAttachment[]> {
    if (!this.config.wechat.fetchImages) return [];
    const maxImages = this.config.wechat.maxImagesPerBurst ?? DEFAULT_MAX_IMAGES_PER_BURST;
    const imageItems = burst.filter((m) => m.kind === "image" && m.key).slice(-maxImages);
    const out: IncomingImageAttachment[] = [];
    for (const item of imageItems) {
      if (this.stopRequested && !dryRun) break;
      const fetched = await this.fetchSingleImageWithRetry(item, dryRun);
      if (fetched) {
        out.push(fetched);
      }
    }
    return out;
  }

  private async commitBurstToState(
    burst: WeChatMessageItem[],
    maxSeq: number,
    candidates: ReplyCandidate[],
    imageSummary: string | null,
    fetchedImageKeys: ReadonlySet<string>,
    lastError: string | null,
    delivered: boolean,
    trunkLeafId?: string | null,
    renderOpts?: { imageUnloaded?: boolean },
  ): Promise<void> {
    const lastImgIdx = imageSummary
      ? findTargetImageIndex(burst, fetchedImageKeys)
      : -1;
    const observedKeys: string[] = [];
    for (let idx = 0; idx < burst.length; idx++) {
      const item = burst[idx]!;
      if (item.key) observedKeys.push(item.key);
      rememberSeenKey(this.state, item.key);
      if (item.sort_seq > this.state.afterSeq) {
        this.state.afterSeq = item.sort_seq;
      }
      const rendered = renderWeChatMessageText(item, {
        imageSummary: idx === lastImgIdx ? imageSummary : null,
        imageUnloaded: Boolean(renderOpts?.imageUnloaded && item.kind === "image"),
      });
      if (rendered) {
        appendContextMessage(
          this.state,
          {
            key: item.key,
            ts: item.ts,
            role: "peer",
            kind: item.kind,
            text: rendered,
          },
          this.config.polling.contextWindowMessages,
        );
      }
    }
    if (maxSeq > this.state.afterSeq) {
      this.state.afterSeq = maxSeq;
    }
    if (trunkLeafId !== undefined) {
      this.state.trunkLeafId = trunkLeafId;
    }
    if (candidates.length > 0) {
      const latestBurstTs =
        burst[burst.length - 1]?.ts || Math.floor(this.nowFn() / 1000);
      appendRecentCandidates(
        this.state,
        candidates.map((c) => c.text),
        this.config.polling.recentCandidatesLimit,
        latestBurstTs,
      );
    }
    if (delivered) {
      this.state.lastDeliveredAt = this.nowFn();
    }
    this.state.lastError = lastError;
    await this.persistAndSyncState(observedKeys);
  }

  private formatBurstSignature(items: readonly WeChatMessageItem[]): string {
    return items.map((m) => `${m.key}:${m.sort_seq}`).join("|");
  }

  private async ingestIncomingMessages(
    opts: {
      dryRun?: boolean;
      forceFresh?: boolean;
      swallowReadError?: boolean;
      inFlightSinceMs?: number;
    } = {},
  ): Promise<boolean> {
    try {
      let cursor = Math.max(this.state.afterSeq, this.pendingMaxSeq);
      let pages = 0;
      let hasMore = true;
      let stateDirty = false;
      const observedKeys: string[] = [];
      const now = this.nowFn();

      while (hasMore && pages < 20) {
        const res = await this.withReadLock(() =>
          this.client.readMessages({
            chat: this.config.wechat.sourceTarget,
            afterSeq: cursor,
            limit: this.config.polling.readLimit,
            fresh: pages === 0 ? Boolean(opts.forceFresh || this.config.polling.fresh) : false,
          }),
        );
        pages++;

        if (!opts.swallowReadError && this.consecutiveReadErrors > 0) {
          this.logger.info("read_channel_recovered", {
            afterErrors: this.consecutiveReadErrors,
          });
          this.consecutiveReadErrors = 0;
          this.waitingReadLogged = false;
        }

        for (const item of res.items) {
          if (item.sort_seq > cursor) cursor = item.sort_seq;
          if (this.state.seenKeys.includes(item.key) || this.pendingKeys.has(item.key)) {
            continue;
          }

          if (item.sender_role === "peer") {
            let arrivalMs = now;
            if (
              typeof opts.inFlightSinceMs === "number" &&
              opts.inFlightSinceMs > 0 &&
              item.ts > 0
            ) {
              const itemTsMs = item.ts * 1000 + 999;
              if (itemTsMs >= opts.inFlightSinceMs - 1000 && itemTsMs <= now) {
                arrivalMs = Math.max(this.burstLastAt, itemTsMs);
              }
            }
            this.pendingBurst.push(item);
            this.pendingKeys.add(item.key);
            if (item.sort_seq > this.pendingMaxSeq) this.pendingMaxSeq = item.sort_seq;
            if (this.burstFirstAt === 0) this.burstFirstAt = arrivalMs;
            if (arrivalMs >= this.burstLastAt) this.burstLastAt = arrivalMs;
            continue;
          }

          if (item.sender_role === "self") {
            if (opts.dryRun) {
              if (this.pendingBurst.length > 0) this.clearPendingBurst();
              continue;
            }
            if (this.pendingBurst.length > 0) {
              const preempted = [...this.pendingBurst];
              this.logger.info("burst_preempted_by_self_reply", {
                sourceTarget: this.config.wechat.sourceTarget,
                droppedPendingCount: preempted.length,
              });
              for (const pending of preempted) {
                if (pending.key) observedKeys.push(pending.key);
                rememberSeenKey(this.state, pending.key);
                if (pending.sort_seq > this.state.afterSeq) {
                  this.state.afterSeq = pending.sort_seq;
                }
                const renderedPending = renderWeChatMessageText(pending);
                if (renderedPending) {
                  appendContextMessage(
                    this.state,
                    {
                      key: pending.key,
                      ts: pending.ts,
                      role: "peer",
                      kind: pending.kind,
                      text: renderedPending,
                    },
                    this.config.polling.contextWindowMessages,
                  );
                }
              }
              if (!this.hasCustomDraftFn) {
                this.state.trunkLeafId = await this.sessionPool.commitPeerMessagesToTrunk({
                  sourceTarget: this.config.wechat.sourceTarget,
                  sourceDisplayName: this.config.wechat.sourceDisplayName,
                  messages: preempted,
                  trunkLeafId: this.state.trunkLeafId,
                });
              }
              this.preemptionEpoch++;
              this.clearPendingBurst();
            }

            if (item.key) observedKeys.push(item.key);
            rememberSeenKey(this.state, item.key);
            if (item.sort_seq > this.state.afterSeq) {
              this.state.afterSeq = item.sort_seq;
            }
            const renderedSelf = renderWeChatMessageText(item);
            if (renderedSelf) {
              appendContextMessage(
                this.state,
                {
                  key: item.key,
                  ts: item.ts,
                  role: "self",
                  kind: item.kind,
                  text: renderedSelf,
                },
                this.config.polling.contextWindowMessages,
              );
              if (!this.hasCustomDraftFn) {
                this.state.trunkLeafId = await this.sessionPool.commitSelfMessageToTrunk({
                  sourceTarget: this.config.wechat.sourceTarget,
                  sourceDisplayName: this.config.wechat.sourceDisplayName,
                  text: renderedSelf,
                  timestampSec: item.ts,
                  trunkLeafId: this.state.trunkLeafId,
                });
              }
            }
            stateDirty = true;
            continue;
          }

          if (opts.dryRun) continue;
          if (this.pendingBurst.length === 0) {
            if (item.key) observedKeys.push(item.key);
            rememberSeenKey(this.state, item.key);
            if (item.sort_seq > this.state.afterSeq) {
              this.state.afterSeq = item.sort_seq;
            }
            stateDirty = true;
          } else if (item.sort_seq > this.pendingMaxSeq) {
            this.pendingMaxSeq = item.sort_seq;
          }
        }

        if (!opts.dryRun) {
          if (this.pendingBurst.length === 0 && res.next_seq > this.state.afterSeq) {
            this.state.afterSeq = res.next_seq;
            stateDirty = true;
          } else if (this.pendingBurst.length > 0 && res.next_seq > this.pendingMaxSeq) {
            this.pendingMaxSeq = res.next_seq;
          }
        }

        hasMore = Boolean(res.has_more) && res.items.length > 0;
      }

      if (stateDirty && !opts.dryRun) {
        this.state.lastError = null;
        await this.persistAndSyncState(observedKeys);
      }
      return true;
    } catch (err) {
      if (opts.swallowReadError) {
        return false;
      }
      this.consecutiveReadErrors++;
      const code =
        err instanceof WeChatAgentHttpError
          ? `${err.statusCode}:${err.code}`
          : err instanceof Error
            ? err.message
            : String(err);
      const isReadWaiting =
        err instanceof WeChatAgentHttpError &&
        (err.code === "read_failed" ||
          err.code === "not_found" ||
          err.code === "forbidden");

      if (!this.waitingReadLogged || this.consecutiveReadErrors % 10 === 0) {
        this.waitingReadLogged = true;
        this.logger.warn(isReadWaiting ? "waiting_for_read_channel" : "poll_read_error", {
          sourceTarget: this.config.wechat.sourceTarget,
          consecutiveErrors: this.consecutiveReadErrors,
          code,
          hint: isReadWaiting
            ? "Check ~/Library/Application Support/wechat-agent/keystore.json (0600) and contact.db match"
            : undefined,
        });
      }
      return false;
    }
  }

  private async peekIncomingDuringStream(): Promise<{
    preemptedBySelf: boolean;
    newPeerArrived: boolean;
  }> {
    try {
      let cursor = Math.max(this.state.afterSeq, this.pendingMaxSeq);
      let pages = 0;
      let hasMore = true;
      let preemptedBySelf = false;
      let newPeerArrived = false;

      while (hasMore && pages < 20) {
        const res = await this.withReadLock(() =>
          this.client.readMessages({
            chat: this.config.wechat.sourceTarget,
            afterSeq: cursor,
            limit: this.config.polling.readLimit,
            fresh: pages === 0,
          }),
        );
        pages++;
        for (const item of res.items) {
          if (item.sort_seq > cursor) cursor = item.sort_seq;
          if (this.state.seenKeys.includes(item.key) || this.pendingKeys.has(item.key)) {
            continue;
          }
          if (item.sender_role === "self") {
            return { preemptedBySelf: true, newPeerArrived };
          }
          if (item.sender_role === "peer") {
            newPeerArrived = true;
          }
        }
        hasMore = Boolean(res.has_more) && res.items.length > 0;
      }
      return { preemptedBySelf, newPeerArrived };
    } catch {
      return { preemptedBySelf: false, newPeerArrived: false };
    }
  }

  async flushPendingBurst(
    opts: { dryRun?: boolean; flushImmediately?: boolean } = {},
  ): Promise<BurstDeliveryRecord | null> {
    if (this.pendingBurst.length === 0) return null;
    const dryRun = Boolean(opts.dryRun);
    let baseTrunkLeafId = this.state.trunkLeafId;
    const startedAt = this.nowFn();
    let draftPreemptionEpoch = this.preemptionEpoch;

    let burst = [...this.pendingBurst];
    let maxSeq = this.pendingMaxSeq;
    let images: IncomingImageAttachment[] = [];
    let fetchedImageKeys = new Set<string>();
    let genResult: DraftSuggestionsResult | null = null;
    let preDeliveryCheckedAt = 0;

    let streamedDeliveryHandled = false;
    let streamedSummaryText = "";
    let streamedSummarySent = false;
    let streamedPreemptedMidDelivery = false;
    const streamedOutcomes: WeChatSendOutcome[] = [];
    const streamedCandidates: ReplyCandidate[] = [];
    let streamedImageSummary: string | null = null;
    let streamedHaltedByHeld = false;
    let streamedAbortedBeforeSend = false;
    let streamedDesktopWait: string | null = null;
    let streamedRetryableFailure: string | null = null;
    let streamedTerminalError: string | null = null;

    const isPreempted = (batch: readonly WeChatMessageItem[]): boolean =>
      this.preemptionEpoch !== draftPreemptionEpoch ||
      this.pendingBurst.length === 0 ||
      !batch.every((m) => this.pendingKeys.has(m.key));

    const computeBatchCommitSeq = (batch: readonly WeChatMessageItem[]): number => {
      const batchKeys = new Set(batch.map((m) => m.key));
      const hasTrailingUndelivered = this.pendingBurst.some(
        (m) => !batchKeys.has(m.key),
      );
      if (!hasTrailingUndelivered) return maxSeq;
      return batch.reduce((acc, m) => (m.sort_seq > acc ? m.sort_seq : acc), 0);
    };

    for (
      let coalescePass = 0;
      coalescePass <= MAX_IMMEDIATE_COALESCE_REDRAFTS;
      coalescePass++
    ) {
      if (this.pendingBurst.length === 0) return null;
      baseTrunkLeafId = this.state.trunkLeafId;
      draftPreemptionEpoch = this.preemptionEpoch;
      burst = [...this.pendingBurst];
      maxSeq = this.pendingMaxSeq;

      if (
        !dryRun &&
        shouldSkipClosingAckBurst({
          burst,
          recentMessages: this.state.recentMessages,
          skipLowSignalAck: this.config.polling.skipLowSignalAck,
        })
      ) {
        this.logger.info("burst_skipped_closing_ack", {
          sourceTarget: this.config.wechat.sourceTarget,
          key: burst[0]?.key,
          text: burst[0]?.text,
        });
        let nextLeaf = baseTrunkLeafId;
        if (!this.hasCustomDraftFn) {
          nextLeaf = await this.sessionPool.commitPeerMessagesToTrunk({
            sourceTarget: this.config.wechat.sourceTarget,
            sourceDisplayName: this.config.wechat.sourceDisplayName,
            messages: burst,
            trunkLeafId: baseTrunkLeafId,
          });
        }
        await this.commitBurstToState(
          burst,
          computeBatchCommitSeq(burst),
          [],
          null,
          new Set(),
          null,
          false,
          nextLeaf,
        );
        this.consumeDeliveredBurstPrefix(burst, startedAt);
        return null;
      }

      const burstSignature = this.formatBurstSignature(burst);
      if (!dryRun && this.cachedBurstDraft && this.cachedBurstDraft.signature !== burstSignature) {
        this.cachedBurstDraft = null;
      }
      let reusableDraft =
        !dryRun && this.cachedBurstDraft?.signature === burstSignature
          ? this.cachedBurstDraft
          : null;

      if (
        !dryRun &&
        this.desktopWaitRetries > 0 &&
        reusableDraft?.images.some((img) => img.variant === "thumb") &&
        typeof this.client.health === "function"
      ) {
        let desktopNowAwake = false;
        try {
          const h = await this.client.health();
          desktopNowAwake = Boolean(h && h.desktop === true);
        } catch {}
        if (desktopNowAwake) {
          this.cachedBurstDraft = null;
          reusableDraft = null;
        }
      }

      if (!dryRun && !reusableDraft && this.desktopWaitRetries > 0) {
        let desktopStillUnavailable = false;
        if (typeof this.client.health === "function") {
          try {
            const h = await this.client.health();
            if (h && h.desktop === false) {
              desktopStillUnavailable = true;
            }
          } catch {}
        }
        if (desktopStillUnavailable) {
          const now = this.nowFn();
          if (this.burstFirstAt > 0 && now - this.burstFirstAt >= MAX_DESKTOP_WAIT_MS) {
            let nextLeaf = baseTrunkLeafId;
            if (!this.hasCustomDraftFn) {
              nextLeaf = await this.sessionPool
                .commitPeerMessagesToTrunk({
                  sourceTarget: this.config.wechat.sourceTarget,
                  sourceDisplayName: this.config.wechat.sourceDisplayName,
                  messages: burst,
                  trunkLeafId: baseTrunkLeafId,
                })
                .catch(() => baseTrunkLeafId);
            }
            await this.commitBurstToState(
              burst,
              computeBatchCommitSeq(burst),
              [],
              null,
              new Set(),
              "delivery_deferred_expired:desktop_unavailable",
              false,
              nextLeaf,
            );
            this.consumeDeliveredBurstPrefix(burst, startedAt);
            return null;
          }
          this.scheduleDesktopWaitBackoff();
          return null;
        }
      }

      images = reusableDraft
        ? reusableDraft.images
        : await this.fetchBurstImages(burst, dryRun);
      if (this.stopRequested && !dryRun) {
        return null;
      }

      if (
        !dryRun &&
        !reusableDraft &&
        this.config.wechat.fetchImages &&
        isVisualOnlyBurst(burst) &&
        images.length === 0
      ) {
        this.logger.warn("burst_skipped_unreadable_image", {
          sourceTarget: this.config.wechat.sourceTarget,
          burstCount: burst.length,
          keys: burst.map((m) => m.key),
        });
        let nextLeaf = baseTrunkLeafId;
        if (!this.hasCustomDraftFn) {
          nextLeaf = await this.sessionPool
            .commitPeerMessagesToTrunk({
              sourceTarget: this.config.wechat.sourceTarget,
              sourceDisplayName: this.config.wechat.sourceDisplayName,
              messages: burst,
              trunkLeafId: baseTrunkLeafId,
              imageUnloaded: true,
            })
            .catch(() => baseTrunkLeafId);
        }
        await this.commitBurstToState(
          burst,
          computeBatchCommitSeq(burst),
          [],
          null,
          new Set(),
          "image_unavailable_skipped",
          false,
          nextLeaf,
          { imageUnloaded: true },
        );
        this.consumeDeliveredBurstPrefix(burst, startedAt);
        return null;
      }

      fetchedImageKeys = new Set(
        images.map((img) => img.key).filter((k): k is string => Boolean(k)),
      );

      let streamCoalesceNeeded = false;
      if (reusableDraft) {
        genResult = reusableDraft.genResult;
      } else {
        const useStreaming =
          !dryRun &&
          !this.hasCustomDraftFn &&
          this.config.delivery.streamCandidates &&
          !this.config.delivery.includeAngleHintInSummary;
        let streamPreemptedBeforeSend = false;
        let lastStreamSendAt = 0;
        const canCoalesceDuringStream = () =>
          coalescePass < MAX_IMMEDIATE_COALESCE_REDRAFTS ||
          (!opts.flushImmediately &&
            (this.burstFirstAt === 0 ||
              this.nowFn() - this.burstFirstAt < this.config.polling.maxDebounceMs));

        try {
          if (useStreaming) {
            const lockWaitStart = this.nowFn();
            genResult = await this.withDeliveryLock(async () => {
              if (this.stopRequested) {
                streamedAbortedBeforeSend = true;
                return null;
              }
              // If another source held the delivery lock while we waited, re-check for
              // owner preemption or newly arrived peer messages before spending an LLM call.
              if (this.nowFn() - lockWaitStart >= 500) {
                const prePeek = await this.peekIncomingDuringStream();
                if (prePeek.preemptedBySelf) {
                  streamPreemptedBeforeSend = true;
                  return null;
                }
                if (prePeek.newPeerArrived && canCoalesceDuringStream()) {
                  streamCoalesceNeeded = true;
                  return null;
                }
              }
              return this.draftFn({
                sourceTarget: this.config.wechat.sourceTarget,
                sourceDisplayName: this.config.wechat.sourceDisplayName,
                burstMessages: burst,
                recentCandidates: this.state.recentCandidates,
                recentCandidateEntries: this.state.recentCandidateEntries,
                images,
                trunkLeafId: baseTrunkLeafId,
                ephemeralOnly: true,
                shouldAbort: () => this.stopRequested,
                now: new Date(this.nowFn()),
                onCandidateReady: async (evt) => {
                  if (this.stopRequested) {
                    if (!streamedSummarySent) streamedAbortedBeforeSend = true;
                    return false;
                  }

                  const peek = await this.peekIncomingDuringStream();
                  if (peek.preemptedBySelf) {
                    if (!streamedSummarySent) {
                      streamPreemptedBeforeSend = true;
                    } else {
                      streamedPreemptedMidDelivery = true;
                      this.logger.info("burst_stream_aborted_preempted", {
                        sourceTarget: this.config.wechat.sourceTarget,
                        sentCandidates: Math.max(0, streamedOutcomes.length - 1),
                      });
                    }
                    return false;
                  }
                  if (!streamedSummarySent && peek.newPeerArrived && canCoalesceDuringStream()) {
                    streamCoalesceNeeded = true;
                    return false;
                  }

                  streamedDeliveryHandled = true;
                  streamedCandidates.push(evt.candidate);
                  if (evt.imageSummary && !streamedImageSummary) {
                    streamedImageSummary = evt.imageSummary;
                  }

                  if (!streamedSummarySent) {
                    streamedSummaryText = formatIncomingSummary({
                      sourceDisplayName: this.config.wechat.sourceDisplayName,
                      burstMessages: burst,
                      candidates: [evt.candidate],
                      imageSummary: evt.imageSummary,
                      fetchedImageKeys,
                      summaryMaxChars: this.config.delivery.summaryMaxChars,
                      includeAngleHintInSummary: false,
                      timeZone: this.config.style.timeZone,
                    });

                    let sumOutcome: WeChatSendOutcome;
                    try {
                      sumOutcome = await this.client.sendText(
                        this.config.wechat.sinkTarget,
                        streamedSummaryText,
                      );
                    } catch (err) {
                      const msg = err instanceof Error ? err.message : String(err);
                      if (err instanceof WeChatAgentHttpError && err.retryable) {
                        streamedRetryableFailure = err.code ?? "send_retryable_error";
                        this.logger.warn("delivery_deferred_preflight", {
                          sourceTarget: this.config.wechat.sourceTarget,
                          reason: streamedRetryableFailure,
                          error: msg,
                          retry: this.burstFlushRetries + 1,
                        });
                      } else {
                        const code =
                          err instanceof WeChatAgentHttpError ? err.code : "send_exception";
                        streamedTerminalError = `delivery_error_step_0:${code ?? msg}`;
                        this.logger.error("delivery_aborted", {
                          sourceTarget: this.config.wechat.sourceTarget,
                          step: 0,
                          totalSteps: evt.totalSlots + 1,
                          code,
                          error: msg,
                        });
                      }
                      return false;
                    }
                    streamedOutcomes.push(sumOutcome);

                    if (sumOutcome.status === "sent") {
                      streamedSummarySent = true;
                      this.desktopWaitRetries = 0;
                      lastStreamSendAt = this.nowFn();
                      // Persist cursor/seenKeys right away without acquiring sessionPool lock.
                      await this.commitBurstToState(
                        burst,
                        computeBatchCommitSeq(burst),
                        [],
                        evt.imageSummary,
                        fetchedImageKeys,
                        null,
                        true,
                        undefined,
                      );
                    } else if (sumOutcome.status === "held" || sumOutcome.uncertainDelivery) {
                      streamedHaltedByHeld = true;
                      streamedTerminalError = `delivery_held_step_0:${sumOutcome.reason ?? "uncertain"}`;
                      this.logger.warn("delivery_halted_held", {
                        sourceTarget: this.config.wechat.sourceTarget,
                        step: 0,
                        totalSteps: evt.totalSlots + 1,
                        reason: sumOutcome.reason,
                        stage: sumOutcome.stage,
                      });
                      return false;
                    } else if (
                      sumOutcome.reason &&
                      DESKTOP_WAIT_FLUSH_REASONS.has(sumOutcome.reason)
                    ) {
                      streamedDesktopWait = sumOutcome.reason;
                      if (this.desktopWaitRetries === 0 || this.desktopWaitRetries % 20 === 0) {
                        this.logger.warn("delivery_deferred_desktop", {
                          sourceTarget: this.config.wechat.sourceTarget,
                          reason: sumOutcome.reason,
                          waitCount: this.desktopWaitRetries + 1,
                        });
                      }
                      return false;
                    } else if (
                      (sumOutcome.reason && RETRYABLE_FLUSH_REASONS.has(sumOutcome.reason)) ||
                      (sumOutcome.status === "failed" &&
                        sumOutcome.stage &&
                        PRE_BOUNDARY_STAGES.has(sumOutcome.stage))
                    ) {
                      streamedRetryableFailure =
                        sumOutcome.reason ?? sumOutcome.stage ?? "ui_busy";
                      this.logger.warn("delivery_deferred_preflight", {
                        sourceTarget: this.config.wechat.sourceTarget,
                        reason: sumOutcome.reason,
                        stage: sumOutcome.stage,
                        retry: this.burstFlushRetries + 1,
                      });
                      return false;
                    } else {
                      streamedTerminalError = `delivery_${sumOutcome.status}_step_0:${sumOutcome.reason ?? "unknown"}`;
                      this.logger.error("delivery_aborted", {
                        sourceTarget: this.config.wechat.sourceTarget,
                        step: 0,
                        totalSteps: evt.totalSlots + 1,
                        status: sumOutcome.status,
                        reason: sumOutcome.reason,
                      });
                      return false;
                    }
                  }

                  const stepIdx = streamedOutcomes.length;
                  const remainGap =
                    this.config.delivery.sendGapMs - (this.nowFn() - lastStreamSendAt);
                  if (remainGap > 0) {
                    await this.sleepFn(remainGap);
                  }

                  let candOutcome: WeChatSendOutcome;
                  try {
                    candOutcome = await this.client.sendText(
                      this.config.wechat.sinkTarget,
                      evt.candidate.text,
                    );
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    const code =
                      err instanceof WeChatAgentHttpError ? err.code : "send_exception";
                    streamedTerminalError = `delivery_error_step_${stepIdx}:${code ?? msg}`;
                    this.logger.error("delivery_aborted", {
                      sourceTarget: this.config.wechat.sourceTarget,
                      step: stepIdx,
                      totalSteps: evt.totalSlots + 1,
                      code,
                      error: msg,
                    });
                    return false;
                  }
                  streamedOutcomes.push(candOutcome);

                  if (candOutcome.status === "sent") {
                    lastStreamSendAt = this.nowFn();
                    return true;
                  }
                  if (candOutcome.status === "held" || candOutcome.uncertainDelivery) {
                    streamedHaltedByHeld = true;
                    streamedTerminalError = `delivery_held_step_${stepIdx}:${candOutcome.reason ?? "uncertain"}`;
                    this.logger.warn("delivery_halted_held", {
                      sourceTarget: this.config.wechat.sourceTarget,
                      step: stepIdx,
                      totalSteps: evt.totalSlots + 1,
                      reason: candOutcome.reason,
                      stage: candOutcome.stage,
                    });
                    return false;
                  }
                  streamedTerminalError = `delivery_${candOutcome.status}_step_${stepIdx}:${candOutcome.reason ?? "unknown"}`;
                  this.logger.error("delivery_aborted", {
                    sourceTarget: this.config.wechat.sourceTarget,
                    step: stepIdx,
                    totalSteps: evt.totalSlots + 1,
                    status: candOutcome.status,
                    reason: candOutcome.reason,
                  });
                  return false;
                },
              });
            });
          } else {
            genResult = await this.draftFn({
              sourceTarget: this.config.wechat.sourceTarget,
              sourceDisplayName: this.config.wechat.sourceDisplayName,
              burstMessages: burst,
              recentCandidates: this.state.recentCandidates,
              recentCandidateEntries: this.state.recentCandidateEntries,
              images,
              trunkLeafId: baseTrunkLeafId,
              // Keep drafting strictly ephemeral on DAG; commit peer burst once at actual commit point.
              ephemeralOnly: dryRun || !this.hasCustomDraftFn,
              shouldAbort: () => this.stopRequested && !dryRun,
              now: new Date(this.nowFn()),
            });
            if (!dryRun) {
              this.cachedBurstDraft = {
                signature: burstSignature,
                genResult,
                images,
              };
            }
          }
        } catch (err) {
          if (streamedSummarySent) {
            // Summary was already sent before a later failure; synthesize a partial result so
            // trunk commit, state commit, and consumeDeliveredBurstPrefix still run cleanly.
            const msg = err instanceof Error ? err.message : String(err);
            streamedTerminalError = streamedTerminalError ?? `stream_generation_error:${msg}`;
            genResult = genResult ?? {
              candidates: [...streamedCandidates],
              imageSummary: streamedImageSummary,
              userFeatures: {
                text: "",
                length: 0,
                wordCount: 0,
                hasCjk: false,
                hasLatin: false,
                isLowercase: false,
                hasEmoji: false,
                emojis: [],
                isShort: false,
                isGreeting: false,
                languageHint: "other",
              },
              turnDynamics: "peer_sharing_or_bantering",
              attempts: 1,
              repaired: false,
              trunkLeafId: baseTrunkLeafId,
              activeTools: [],
            };
            break;
          }
          if (this.stopRequested && !dryRun) {
            return null;
          }
          const msg = err instanceof Error ? err.message : String(err);
          this.burstFlushRetries++;
          this.logger.error("generation_failed", {
            sourceTarget: this.config.wechat.sourceTarget,
            burstCount: burst.length,
            imageCount: images.length,
            retry: this.burstFlushRetries,
            error: msg,
          });
          if (this.burstFlushRetries > MAX_FLUSH_RETRIES) {
            let nextLeaf = baseTrunkLeafId;
            if (!this.hasCustomDraftFn && !dryRun) {
              nextLeaf = await this.sessionPool
                .commitPeerMessagesToTrunk({
                  sourceTarget: this.config.wechat.sourceTarget,
                  sourceDisplayName: this.config.wechat.sourceDisplayName,
                  messages: burst,
                  trunkLeafId: baseTrunkLeafId,
                })
                .catch(() => baseTrunkLeafId);
            }
            await this.commitBurstToState(
              burst,
              computeBatchCommitSeq(burst),
              [],
              null,
              fetchedImageKeys,
              `generation_failed:${msg}`,
              false,
              nextLeaf,
            );
            this.consumeDeliveredBurstPrefix(burst, startedAt);
          } else {
            const now = this.nowFn();
            this.burstLastAt = now;
            this.burstRetryNotBefore =
              now +
              Math.max(
                this.config.polling.debounceMs,
                this.config.delivery.busyRetryDelayMs * this.burstFlushRetries,
              );
          }
          return null;
        }

        if (streamedDeliveryHandled) {
          break;
        }
        if (streamPreemptedBeforeSend) {
          await this.ingestIncomingMessages({
            dryRun: false,
            forceFresh: true,
            swallowReadError: true,
            inFlightSinceMs: startedAt,
          });
          this.logger.info("burst_aborted_preempted_during_draft", {
            sourceTarget: this.config.wechat.sourceTarget,
            draftedCount: burst.length,
          });
          return null;
        }
        if (streamCoalesceNeeded) {
          // Fall through to post-draft ingestIncomingMessages to handle coalescing cleanly.
        }
      }

      if (this.stopRequested && !dryRun) {
        return null;
      }

      if (!dryRun) {
        preDeliveryCheckedAt = this.nowFn();
        await this.ingestIncomingMessages({
          dryRun: false,
          forceFresh: true,
          swallowReadError: true,
          inFlightSinceMs: startedAt,
        });
        if (isPreempted(burst)) {
          this.cachedBurstDraft = null;
          this.logger.info("burst_aborted_preempted_during_draft", {
            sourceTarget: this.config.wechat.sourceTarget,
            draftedCount: burst.length,
          });
          return null;
        }
        const latestSignature = this.formatBurstSignature(this.pendingBurst);
        if (latestSignature !== burstSignature) {
          const shouldDefer = !opts.flushImmediately && !this.isBurstReadyToFlush();
          const canRedraftNow = coalescePass < MAX_IMMEDIATE_COALESCE_REDRAFTS;
          if (shouldDefer || canRedraftNow) {
            this.cachedBurstDraft = null;
            if (shouldDefer) {
              this.logger.info("burst_coalesced_during_draft", {
                sourceTarget: this.config.wechat.sourceTarget,
                previousCount: burst.length,
                pendingCount: this.pendingBurst.length,
              });
              this.scheduleFlushCheck();
              return null;
            }
            this.logger.info("burst_redrafting_coalesced_immediately", {
              sourceTarget: this.config.wechat.sourceTarget,
              pass: coalescePass + 1,
              previousCount: burst.length,
              pendingCount: this.pendingBurst.length,
            });
            continue;
          }
        }
        if (streamCoalesceNeeded && !streamedDeliveryHandled) {
          // A transient read failure prevented ingesting the new peer message we already peeked;
          // defer rather than falling through to batch-send a truncated 1-candidate draft.
          this.scheduleFlushCheck();
          return null;
        }
      }

      break;
    }

    if (!genResult) {
      return null;
    }

    const activeGenResult = genResult;
    const summaryText =
      streamedDeliveryHandled && streamedSummaryText
        ? streamedSummaryText
        : formatIncomingSummary({
            sourceDisplayName: this.config.wechat.sourceDisplayName,
            burstMessages: burst,
            candidates: activeGenResult.candidates,
            imageSummary: activeGenResult.imageSummary,
            fetchedImageKeys,
            summaryMaxChars: this.config.delivery.summaryMaxChars,
            includeAngleHintInSummary: this.config.delivery.includeAngleHintInSummary,
            timeZone: this.config.style.timeZone,
          });

    const outboundMessages = [summaryText, ...activeGenResult.candidates.map((c) => c.text)];
    const outcomes: WeChatSendOutcome[] = streamedDeliveryHandled ? streamedOutcomes : [];
    let haltedByHeld = streamedDeliveryHandled ? streamedHaltedByHeld : false;
    let abortedBeforeSend = streamedDeliveryHandled ? streamedAbortedBeforeSend : false;
    let firstMessageDesktopWait: string | null = streamedDeliveryHandled
      ? streamedDesktopWait
      : null;
    let firstMessageRetryableFailure: string | null = streamedDeliveryHandled
      ? streamedRetryableFailure
      : null;
    let terminalError: string | null = streamedDeliveryHandled ? streamedTerminalError : null;
    let committedTrunkLeafId: string | null = activeGenResult.trunkLeafId;
    let trunkCommittedForBurst = false;

    const ensureBurstCommittedToTrunk = async (): Promise<string | null> => {
      if (trunkCommittedForBurst) return committedTrunkLeafId;
      trunkCommittedForBurst = true;
      if (!this.hasCustomDraftFn) {
        committedTrunkLeafId = await this.sessionPool
          .commitPeerMessagesToTrunk({
            sourceTarget: this.config.wechat.sourceTarget,
            sourceDisplayName: this.config.wechat.sourceDisplayName,
            messages: burst,
            trunkLeafId: baseTrunkLeafId,
            imageSummary: activeGenResult.imageSummary,
            attachedImageKeys: fetchedImageKeys,
          })
          .catch(() => baseTrunkLeafId);
      }
      return committedTrunkLeafId;
    };

    if (!dryRun && !streamedDeliveryHandled) {
      await this.withDeliveryLock(async () => {
        for (let i = 0; i < outboundMessages.length; i++) {
          if (i === 0) {
            if (this.stopRequested) {
              abortedBeforeSend = true;
              break;
            }
            if (this.nowFn() - preDeliveryCheckedAt >= 500) {
              await this.ingestIncomingMessages({
                dryRun: false,
                forceFresh: true,
                swallowReadError: true,
                inFlightSinceMs: startedAt,
              });
              if (isPreempted(burst)) {
                this.cachedBurstDraft = null;
                abortedBeforeSend = true;
                this.logger.info("burst_aborted_preempted_before_send", {
                  sourceTarget: this.config.wechat.sourceTarget,
                  draftedCount: burst.length,
                });
                break;
              }
            }
          }
          if (i > 0 && this.config.delivery.sendGapMs > 0) {
            await this.sleepFn(this.config.delivery.sendGapMs);
          }
          let outcome: WeChatSendOutcome;
          try {
            outcome = await this.client.sendText(
              this.config.wechat.sinkTarget,
              outboundMessages[i]!,
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const isRetryableFirst =
              i === 0 && err instanceof WeChatAgentHttpError && err.retryable;
            if (isRetryableFirst) {
              firstMessageRetryableFailure = err.code ?? "send_retryable_error";
              this.logger.warn("delivery_deferred_preflight", {
                sourceTarget: this.config.wechat.sourceTarget,
                reason: firstMessageRetryableFailure,
                error: msg,
                retry: this.burstFlushRetries + 1,
              });
            } else {
              const code = err instanceof WeChatAgentHttpError ? err.code : "send_exception";
              terminalError = `delivery_error_step_${i}:${code ?? msg}`;
              this.logger.error("delivery_aborted", {
                sourceTarget: this.config.wechat.sourceTarget,
                step: i,
                totalSteps: outboundMessages.length,
                code,
                error: msg,
              });
            }
            break;
          }
          outcomes.push(outcome);

          if (outcome.status === "sent") {
            if (i === 0) {
              this.desktopWaitRetries = 0;
              const nextLeaf = await ensureBurstCommittedToTrunk();
              await this.commitBurstToState(
                burst,
                computeBatchCommitSeq(burst),
                [],
                activeGenResult.imageSummary,
                fetchedImageKeys,
                null,
                true,
                nextLeaf,
              );
            }
            continue;
          }

          if (outcome.status === "held" || outcome.uncertainDelivery) {
            haltedByHeld = true;
            terminalError = `delivery_held_step_${i}:${outcome.reason ?? "uncertain"}`;
            this.logger.warn("delivery_halted_held", {
              sourceTarget: this.config.wechat.sourceTarget,
              step: i,
              totalSteps: outboundMessages.length,
              reason: outcome.reason,
              stage: outcome.stage,
            });
            break;
          }

          if (i === 0 && outcome.reason && DESKTOP_WAIT_FLUSH_REASONS.has(outcome.reason)) {
            firstMessageDesktopWait = outcome.reason;
            if (this.desktopWaitRetries === 0 || this.desktopWaitRetries % 20 === 0) {
              this.logger.warn("delivery_deferred_desktop", {
                sourceTarget: this.config.wechat.sourceTarget,
                reason: outcome.reason,
                waitCount: this.desktopWaitRetries + 1,
              });
            }
            break;
          }

          const isPreBoundaryTransient =
            i === 0 &&
            Boolean(
              (outcome.reason && RETRYABLE_FLUSH_REASONS.has(outcome.reason)) ||
                (outcome.status === "failed" &&
                  outcome.stage &&
                  PRE_BOUNDARY_STAGES.has(outcome.stage)),
            );
          if (isPreBoundaryTransient) {
            firstMessageRetryableFailure = outcome.reason ?? outcome.stage ?? "ui_busy";
            this.logger.warn("delivery_deferred_preflight", {
              sourceTarget: this.config.wechat.sourceTarget,
              reason: outcome.reason,
              stage: outcome.stage,
              retry: this.burstFlushRetries + 1,
            });
            break;
          }

          terminalError = `delivery_${outcome.status}_step_${i}:${outcome.reason ?? "unknown"}`;
          this.logger.error("delivery_aborted", {
            sourceTarget: this.config.wechat.sourceTarget,
            step: i,
            totalSteps: outboundMessages.length,
            status: outcome.status,
            reason: outcome.reason,
          });
          break;
        }
      });
    }

    if (abortedBeforeSend) {
      return null;
    }

    if (firstMessageDesktopWait) {
      const now = this.nowFn();
      if (this.burstFirstAt === 0 || now - this.burstFirstAt < MAX_DESKTOP_WAIT_MS) {
        this.scheduleDesktopWaitBackoff();
        return {
          burstCount: burst.length,
          imageCount: images.length,
          imageSummary: activeGenResult.imageSummary,
          summaryText,
          candidates: activeGenResult.candidates,
          outcomes,
          dryRun,
          haltedByHeld: false,
          repaired: activeGenResult.repaired,
          attempts: activeGenResult.attempts,
        };
      }
    }

    if (firstMessageRetryableFailure && this.burstFlushRetries < MAX_FLUSH_RETRIES) {
      this.burstFlushRetries++;
      const now = this.nowFn();
      this.burstLastAt = now;
      this.burstRetryNotBefore =
        now +
        Math.max(
          this.config.polling.debounceMs,
          this.config.delivery.busyRetryDelayMs * this.burstFlushRetries,
        );
      return {
        burstCount: burst.length,
        imageCount: images.length,
        imageSummary: activeGenResult.imageSummary,
        summaryText,
        candidates: activeGenResult.candidates,
        outcomes,
        dryRun,
        haltedByHeld: false,
        repaired: activeGenResult.repaired,
        attempts: activeGenResult.attempts,
      };
    }

    const deliveredAny = !dryRun && outcomes.some((o) => o.status === "sent");
    const deliveredCandidates = activeGenResult.candidates.filter((_, idx) => {
      const out = outcomes[idx + 1];
      return Boolean(
        out && (out.status === "sent" || out.status === "held" || out.uncertainDelivery),
      );
    });
    if (!dryRun) {
      const nextLeaf = await ensureBurstCommittedToTrunk();
      await this.commitBurstToState(
        burst,
        computeBatchCommitSeq(burst),
        deliveredCandidates,
        activeGenResult.imageSummary,
        fetchedImageKeys,
        terminalError ??
          (firstMessageDesktopWait
            ? `delivery_deferred_expired:${firstMessageDesktopWait}`
            : firstMessageRetryableFailure
              ? `delivery_deferred_exhausted:${firstMessageRetryableFailure}`
              : null),
        deliveredAny,
        nextLeaf,
      );
      this.consumeDeliveredBurstPrefix(burst, startedAt);
      if (streamedPreemptedMidDelivery) {
        await this.ingestIncomingMessages({
          dryRun: false,
          forceFresh: true,
          swallowReadError: true,
          inFlightSinceMs: startedAt,
        });
      }
    } else {
      this.clearPendingBurst();
    }

    this.logger.info("burst_processed", {
      sourceTarget: this.config.wechat.sourceTarget,
      burstCount: burst.length,
      imageCount: images.length,
      hasImageSummary: Boolean(activeGenResult.imageSummary),
      turnDynamics: activeGenResult.turnDynamics,
      candidateCount: activeGenResult.candidates.length,
      sentCount: outcomes.filter((o) => o.status === "sent").length,
      totalMessages: outboundMessages.length,
      repaired: activeGenResult.repaired,
      haltedByHeld,
      dryRun,
      elapsedMs: this.nowFn() - startedAt,
      lintCodes: activeGenResult.candidates.flatMap((c) => c.issues.map((x) => x.code)),
    });

    return {
      burstCount: burst.length,
      imageCount: images.length,
      imageSummary: activeGenResult.imageSummary,
      summaryText,
      candidates: activeGenResult.candidates,
      outcomes,
      dryRun,
      haltedByHeld,
      repaired: activeGenResult.repaired,
      attempts: activeGenResult.attempts,
    };
  }

  async pollOnce(
    opts: { flushImmediately?: boolean; dryRun?: boolean } = {},
  ): Promise<BurstDeliveryRecord | null> {
    if (!this.config.enabled) return null;

    await this.ensureRuntimeStoresInitialized(Boolean(opts.dryRun));

    if (!this.state.bootstrapped && this.config.polling.bootstrap === "latest") {
      try {
        await this.bootstrapLatest();
        if (this.consecutiveReadErrors > 0) {
          this.logger.info("read_channel_recovered", {
            afterErrors: this.consecutiveReadErrors,
          });
          this.consecutiveReadErrors = 0;
          this.waitingReadLogged = false;
        }
      } catch (err) {
        this.consecutiveReadErrors++;
        const code =
          err instanceof WeChatAgentHttpError
            ? `${err.statusCode}:${err.code}`
            : err instanceof Error
              ? err.message
              : String(err);
        const isReadWaiting =
          err instanceof WeChatAgentHttpError &&
          (err.code === "read_failed" ||
            err.code === "not_found" ||
            err.code === "forbidden");
        if (!this.waitingReadLogged || this.consecutiveReadErrors % 10 === 0) {
          this.waitingReadLogged = true;
          this.logger.warn(isReadWaiting ? "waiting_for_read_channel" : "poll_read_error", {
            sourceTarget: this.config.wechat.sourceTarget,
            consecutiveErrors: this.consecutiveReadErrors,
            code,
            hint: isReadWaiting
              ? "Check ~/Library/Application Support/wechat-agent/keystore.json (0600) and contact.db match"
              : undefined,
          });
        }
      }
      return null;
    }

    if (!this.state.bootstrapped) {
      this.state.bootstrapped = true;
    }

    const readOk = await this.ingestIncomingMessages({ dryRun: opts.dryRun });
    if (!readOk) {
      return null;
    }

    if (
      !this.stopRequested &&
      this.pendingBurst.length > 0 &&
      (opts.flushImmediately || this.isBurstReadyToFlush())
    ) {
      return await this.flushPendingBurst({
        dryRun: opts.dryRun,
        flushImmediately: opts.flushImmediately,
      });
    }
    return null;
  }
}

function createSerialQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => {});
    return next;
  };
}

export class MultiSourceSuggestRunner {
  private readonly config: WeChatSuggestConfig;
  private readonly runners: Map<string, WeChatSuggestRunner>;
  private readonly store: MultiSourceSuggestState;
  private readonly sharedClient: WeChatAgentClient;
  private readonly sharedSessionPool: SuggestSessionPool;
  private readonly ownsClient: boolean;
  private readonly ownsSessionPool: boolean;
  private readonly hasCustomSyncCursorFn: boolean;
  private cursorStorePromise: ReturnType<typeof openSyncedCursorStore> | null = null;
  private readonly ensureSharedCursorsFn: () => ReturnType<typeof openSyncedCursorStore>;

  constructor(config: WeChatSuggestConfig, deps: WeChatSuggestRunnerDeps = {}) {
    this.config = config;
    this.ownsClient = deps.ownsClient ?? !deps.client;
    this.hasCustomSyncCursorFn = Boolean(deps.syncCursorFn);
    this.sharedClient =
      deps.client ??
      new WeChatAgentClient({
        agentDir: config.agentDir,
        wechat: config.wechat,
        delivery: config.delivery,
        sleepFn: deps.sleepFn,
      });
    this.ownsSessionPool = deps.ownsSessionPool ?? !deps.sessionPool;
    this.sharedSessionPool =
      deps.sessionPool ??
      new SuggestSessionPool(config, { inMemoryOnly: deps.inMemorySessionPool });

    const sharedLogger = deps.logger ?? createJsonLogger();
    const readQueue = createSerialQueue();
    const deliveryQueue = createSerialQueue();
    const stateWriteQueue = createSerialQueue();

    const targets = config.wechat.sources.map((s) => s.target);
    this.store = loadMultiSuggestState(config.stateFile, targets, {
      contextWindowMessages: config.polling.contextWindowMessages,
      recentCandidatesLimit: config.polling.recentCandidatesLimit,
    });
    this.runners = new Map();

    const ensureSharedCursors = () => {
      if (!this.cursorStorePromise) {
        const pending = openSyncedCursorStore({
          cursorFile: config.cursorFile,
          agentDir: config.agentDir,
          states: this.store.sources,
        }).catch((err) => {
          if (this.cursorStorePromise === pending) {
            this.cursorStorePromise = null;
          }
          throw err;
        });
        this.cursorStorePromise = pending;
      }
      return this.cursorStorePromise;
    };
    this.ensureSharedCursorsFn = ensureSharedCursors;

    const sourceCount = config.wechat.sources.length;
    const staggerStepMs =
      sourceCount > 1
        ? Math.max(250, Math.floor(config.polling.pollIntervalMs / sourceCount))
        : 0;

    for (let idx = 0; idx < sourceCount; idx++) {
      const src = config.wechat.sources[idx]!;
      const sourceConfig: WeChatSuggestConfig = {
        ...config,
        wechat: {
          ...config.wechat,
          sourceTarget: src.target,
          sourceDisplayName: src.displayName,
        },
        style: {
          ...config.style,
          persona:
            src.persona !== undefined
              ? src.persona
              : resolveEffectiveSourcePersona(config, src.target),
          inheritDefaultPersona:
            src.persona !== undefined
              ? false
              : config.style.inheritDefaultPersona,
        },
      };
      const initialState = this.store.sources[src.target]!;
      const runner = new WeChatSuggestRunner(sourceConfig, {
        ...deps,
        client: this.sharedClient,
        sessionPool: this.sharedSessionPool,
        ownsClient: false,
        ownsSessionPool: false,
        syncCursorFn:
          deps.syncCursorFn ??
          (async (target, afterSeq, keys) => {
            try {
              const cursors = await ensureSharedCursors();
              await cursors.advance(target, afterSeq, keys);
            } catch {}
          }),
        logger: sharedLogger,
        initialState,
        withReadLock: readQueue,
        withDeliveryLock: deliveryQueue,
        initialPollDelayMs: deps.initialPollDelayMs ?? idx * staggerStepMs,
        persistStateFn: (updatedState) =>
          stateWriteQueue(async () => {
            this.store.sources[src.target] = updatedState;
            await saveMultiSuggestState(config.stateFile, this.store);
          }),
      });
      this.runners.set(src.target, runner);
    }
  }

  getRunner(sourceTarget: string): WeChatSuggestRunner | undefined {
    return this.runners.get(sourceTarget);
  }

  getSessionPool(): SuggestSessionPool {
    return this.sharedSessionPool;
  }

  getStates(): Record<string, WeChatSuggestState> {
    const out: Record<string, WeChatSuggestState> = {};
    for (const [target, runner] of this.runners.entries()) {
      out[target] = runner.getState();
    }
    return out;
  }

  async start(): Promise<void> {
    if (!this.hasCustomSyncCursorFn) {
      await this.ensureSharedCursorsFn().catch(() => {
        mergeReadOnlyCursorSnapshot(this.config.cursorFile, this.store.sources);
      });
    }
    await Promise.all([...this.runners.values()].map((r) => r.start()));
  }

  async stop(): Promise<void> {
    await Promise.all([...this.runners.values()].map((r) => r.stop()));
    if (this.ownsSessionPool) {
      await this.sharedSessionPool.dispose().catch(() => {});
    }
    if (this.ownsClient) {
      await this.sharedClient.close().catch(() => {});
    }
  }

  async pollOnce(
    opts: { flushImmediately?: boolean; dryRun?: boolean } = {},
  ): Promise<Record<string, BurstDeliveryRecord | null>> {
    if (!opts.dryRun && !this.hasCustomSyncCursorFn) {
      await this.ensureSharedCursorsFn().catch(() => {
        mergeReadOnlyCursorSnapshot(this.config.cursorFile, this.store.sources);
      });
    }
    const entries = await Promise.all(
      [...this.runners.entries()].map(async ([target, runner]) => {
        const rec = await runner.pollOnce(opts);
        return [target, rec] as const;
      }),
    );
    return Object.fromEntries(entries);
  }
}
