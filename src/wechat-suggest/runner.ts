import type { WeChatSuggestConfig } from "./config.ts";
import {
  callOpenAiChatCompletion,
  formatClockHHMM,
  generatePokeSuggestions,
  renderWeChatMessageText,
  type ChatCompletionFn,
  type IncomingImageAttachment,
  type ReplyCandidate,
} from "./generator.ts";
import {
  appendContextMessage,
  appendRecentCandidates,
  loadMultiSuggestState,
  loadSuggestState,
  rememberSeenKey,
  saveMultiSuggestState,
  saveSuggestState,
  type MultiSourceSuggestState,
  type WeChatSuggestState,
} from "./state.ts";
import {
  WeChatAgentClient,
  WeChatAgentHttpError,
  type WeChatMessageItem,
  type WeChatSendOutcome,
} from "./wechat-client.ts";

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

export interface WeChatSuggestRunnerDeps {
  client?: WeChatAgentClient;
  completeFn?: ChatCompletionFn;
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

const RETRYABLE_FLUSH_REASONS = new Set([
  "draft_occupied",
  "desktop_unavailable",
  "server_busy",
  "idle_active",
  "idle_unavailable",
  "ui_busy",
]);

const MAX_BOOTSTRAP_PAGES = 200;
const DEFAULT_MAX_IMAGES_PER_BURST = 3;
const MAX_FLUSH_RETRIES = 2;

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
  const header = clock
    ? `${opts.sourceDisplayName} · ${clock}`
    : opts.sourceDisplayName;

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
    body = body.slice(0, Math.max(1, opts.summaryMaxChars - 1)).trimEnd() + "…";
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
  private readonly completeFn: ChatCompletionFn;
  private readonly logger: SuggestLogger;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly persistStateFn: (state: WeChatSuggestState) => Promise<void>;
  private readonly withReadLock: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly withDeliveryLock: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly initialPollDelayMs: number;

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
  private burstRetryNotBefore = 0;

  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private activeCyclePromise: Promise<void> | null = null;

  constructor(config: WeChatSuggestConfig, deps: WeChatSuggestRunnerDeps = {}) {
    this.config = config;
    this.client =
      deps.client ??
      new WeChatAgentClient({
        wechat: config.wechat,
        delivery: config.delivery,
        sleepFn: deps.sleepFn,
      });
    this.completeFn = deps.completeFn ?? callOpenAiChatCompletion;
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

  getPendingCount(): number {
    return this.pendingBurst.length;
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
    this.burstRetryNotBefore = 0;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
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
    const waitQuiet = Math.max(0, this.burstLastAt + this.config.polling.debounceMs - now);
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
    const quietElapsed = now - this.burstLastAt >= this.config.polling.debounceMs;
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
    this.logger.info("daemon_start", {
      sourceTarget: this.config.wechat.sourceTarget,
      sinkTarget: this.config.wechat.sinkTarget,
      model: this.config.llm.model,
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
    this.logger.info("daemon_stop", {
      afterSeq: this.state.afterSeq,
      pendingCount: this.pendingBurst.length,
    });
  }

  async bootstrapLatest(): Promise<{ advancedPages: number; afterSeq: number; seededContext: number }> {
    let cursor = this.state.afterSeq;
    let pages = 0;
    let hasMore = true;

    while (hasMore && pages < MAX_BOOTSTRAP_PAGES) {
      const res = await this.withReadLock(() =>
        this.client.readMessages({
          chat: this.config.wechat.sourceTarget,
          afterSeq: cursor,
          limit: this.config.polling.readLimit,
          fresh: pages === 0 ? this.config.polling.fresh : false,
        }),
      );
      pages++;
      for (const item of res.items) {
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
      if (res.next_seq > cursor) cursor = res.next_seq;
      hasMore = Boolean(res.has_more) && res.items.length > 0;
    }

    this.state.afterSeq = cursor;
    this.state.bootstrapped = true;
    this.state.lastError = null;
    await this.persistStateFn(this.state);

    this.logger.info("bootstrap_complete", {
      sourceTarget: this.config.wechat.sourceTarget,
      advancedPages: pages,
      afterSeq: cursor,
      seededContext: this.state.recentMessages.length,
    });
    return {
      advancedPages: pages,
      afterSeq: cursor,
      seededContext: this.state.recentMessages.length,
    };
  }

  private async fetchSingleImageWithRetry(
    key: string,
    dryRun = false,
  ): Promise<IncomingImageAttachment | null> {
    const maxRetries = this.config.wechat.imageFetchRetries ?? 2;
    const retryDelayMs = this.config.wechat.imageFetchRetryDelayMs ?? 900;
    let lastError: unknown = null;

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
          return null;
        }
        return {
          key,
          dataUrl: `data:${media.contentType};base64,${media.bytes.toString("base64")}`,
          mimeType: media.contentType,
          byteLength: media.bytes.length,
          variant: media.variant,
        };
      } catch (err) {
        lastError = err;
        if (this.stopRequested && !dryRun) return null;
        const msg = err instanceof Error ? err.message : String(err);
        const isTooLarge =
          (err instanceof WeChatAgentHttpError && err.code === "media_too_large") ||
          /exceeds limit/i.test(msg);
        if (isTooLarge) {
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
    const imageItems = burst
      .filter((m) => m.kind === "image" && m.key)
      .slice(-maxImages);
    const out: IncomingImageAttachment[] = [];
    for (const item of imageItems) {
      if (this.stopRequested && !dryRun) break;
      const fetched = await this.fetchSingleImageWithRetry(item.key, dryRun);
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
  ): Promise<void> {
    const lastImgIdx = imageSummary
      ? findTargetImageIndex(burst, fetchedImageKeys)
      : -1;
    for (let idx = 0; idx < burst.length; idx++) {
      const item = burst[idx]!;
      rememberSeenKey(this.state, item.key);
      if (item.sort_seq > this.state.afterSeq) {
        this.state.afterSeq = item.sort_seq;
      }
      const rendered = renderWeChatMessageText(item, {
        imageSummary: idx === lastImgIdx ? imageSummary : null,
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
    if (candidates.length > 0) {
      appendRecentCandidates(
        this.state,
        candidates.map((c) => c.text),
        this.config.polling.recentCandidatesLimit,
      );
    }
    if (delivered) {
      this.state.lastDeliveredAt = this.nowFn();
    }
    this.state.lastError = lastError;
    await this.persistStateFn(this.state);
  }

  async flushPendingBurst(opts: { dryRun?: boolean } = {}): Promise<BurstDeliveryRecord | null> {
    if (this.pendingBurst.length === 0) return null;
    const burst = [...this.pendingBurst];
    const maxSeq = this.pendingMaxSeq;
    const dryRun = Boolean(opts.dryRun);

    const images = await this.fetchBurstImages(burst, dryRun);
    if (this.stopRequested && !dryRun) {
      return null;
    }
    const fetchedImageKeys = new Set(
      images.map((img) => img.key).filter((k): k is string => Boolean(k)),
    );
    const startedAt = this.nowFn();

    let genResult;
    try {
      genResult = await generatePokeSuggestions(
        {
          sourceDisplayName: this.config.wechat.sourceDisplayName,
          burstMessages: burst,
          recentMessages: this.state.recentMessages,
          recentCandidates: this.state.recentCandidates,
          images,
          style: this.config.style,
          llm: this.config.llm,
          sessionGapMinutes: this.config.polling.sessionGapMinutes,
          contextMaxChars: this.config.polling.contextMaxChars,
          now: new Date(this.nowFn()),
        },
        this.completeFn,
      );
    } catch (err) {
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
        await this.commitBurstToState(burst, maxSeq, [], null, fetchedImageKeys, `generation_failed:${msg}`, false);
        this.clearPendingBurst();
      } else {
        const now = this.nowFn();
        this.burstLastAt = now;
        this.burstRetryNotBefore =
          now + Math.max(this.config.polling.debounceMs, this.config.delivery.busyRetryDelayMs * this.burstFlushRetries);
      }
      return null;
    }

    if (this.stopRequested && !dryRun) {
      return null;
    }

    const summaryText = formatIncomingSummary({
      sourceDisplayName: this.config.wechat.sourceDisplayName,
      burstMessages: burst,
      candidates: genResult.candidates,
      imageSummary: genResult.imageSummary,
      fetchedImageKeys,
      summaryMaxChars: this.config.delivery.summaryMaxChars,
      includeAngleHintInSummary: this.config.delivery.includeAngleHintInSummary,
      timeZone: this.config.style.timeZone,
    });

    const outboundMessages = [summaryText, ...genResult.candidates.map((c) => c.text)];
    const outcomes: WeChatSendOutcome[] = [];
    let haltedByHeld = false;
    let abortedBeforeSend = false;
    let firstMessageRetryableFailure: string | null = null;
    let terminalError: string | null = null;

    if (!dryRun) {
      await this.withDeliveryLock(async () => {
        for (let i = 0; i < outboundMessages.length; i++) {
          if (i === 0 && this.stopRequested) {
            abortedBeforeSend = true;
            break;
          }
          if (i > 0 && this.config.delivery.sendGapMs > 0) {
            await this.sleepFn(this.config.delivery.sendGapMs);
          }
          const outcome = await this.client.sendText(
            this.config.wechat.sinkTarget,
            outboundMessages[i]!,
          );
          outcomes.push(outcome);

          if (outcome.status === "sent") {
            if (i === 0) {
              await this.commitBurstToState(burst, maxSeq, [], genResult.imageSummary, fetchedImageKeys, null, true);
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

          if (i === 0 && outcome.reason && RETRYABLE_FLUSH_REASONS.has(outcome.reason)) {
            firstMessageRetryableFailure = outcome.reason;
            this.logger.warn("delivery_deferred_preflight", {
              sourceTarget: this.config.wechat.sourceTarget,
              reason: outcome.reason,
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

    if (firstMessageRetryableFailure && this.burstFlushRetries < MAX_FLUSH_RETRIES) {
      this.burstFlushRetries++;
      const now = this.nowFn();
      this.burstLastAt = now;
      this.burstRetryNotBefore =
        now + Math.max(this.config.polling.debounceMs, this.config.delivery.busyRetryDelayMs * this.burstFlushRetries);
      return {
        burstCount: burst.length,
        imageCount: images.length,
        imageSummary: genResult.imageSummary,
        summaryText,
        candidates: genResult.candidates,
        outcomes,
        dryRun,
        haltedByHeld: false,
        repaired: genResult.repaired,
        attempts: genResult.attempts,
      };
    }

    const deliveredAny =
      !dryRun && outcomes.some((o) => o.status === "sent");
    const deliveredCandidates = genResult.candidates.filter((_, idx) => {
      const out = outcomes[idx + 1];
      return Boolean(out && (out.status === "sent" || out.status === "held" || out.uncertainDelivery));
    });
    if (!dryRun) {
      await this.commitBurstToState(
        burst,
        maxSeq,
        deliveredCandidates,
        genResult.imageSummary,
        fetchedImageKeys,
        terminalError ?? (firstMessageRetryableFailure ? `delivery_deferred_exhausted:${firstMessageRetryableFailure}` : null),
        deliveredAny,
      );
      this.clearPendingBurst();
    } else {
      this.clearPendingBurst();
    }

    this.logger.info("burst_processed", {
      sourceTarget: this.config.wechat.sourceTarget,
      burstCount: burst.length,
      imageCount: images.length,
      hasImageSummary: Boolean(genResult.imageSummary),
      candidateCount: genResult.candidates.length,
      sentCount: outcomes.filter((o) => o.status === "sent").length,
      totalMessages: outboundMessages.length,
      repaired: genResult.repaired,
      haltedByHeld,
      dryRun,
      elapsedMs: this.nowFn() - startedAt,
      lintCodes: genResult.candidates.flatMap((c) => c.issues.map((x) => x.code)),
    });

    return {
      burstCount: burst.length,
      imageCount: images.length,
      imageSummary: genResult.imageSummary,
      summaryText,
      candidates: genResult.candidates,
      outcomes,
      dryRun,
      haltedByHeld,
      repaired: genResult.repaired,
      attempts: genResult.attempts,
    };
  }

  async pollOnce(
    opts: { flushImmediately?: boolean; dryRun?: boolean } = {},
  ): Promise<BurstDeliveryRecord | null> {
    if (!this.config.enabled) return null;

    try {
      if (!this.state.bootstrapped && this.state.afterSeq === 0 && this.config.polling.bootstrap === "latest") {
        await this.bootstrapLatest();
        if (this.consecutiveReadErrors > 0) {
          this.logger.info("read_channel_recovered", {
            afterErrors: this.consecutiveReadErrors,
          });
          this.consecutiveReadErrors = 0;
          this.waitingReadLogged = false;
        }
        return null;
      }

      if (!this.state.bootstrapped) {
        this.state.bootstrapped = true;
      }

      let cursor = Math.max(this.state.afterSeq, this.pendingMaxSeq);
      let pages = 0;
      let hasMore = true;
      let stateDirty = false;
      const now = this.nowFn();

      while (hasMore && pages < 20) {
        const res = await this.withReadLock(() =>
          this.client.readMessages({
            chat: this.config.wechat.sourceTarget,
            afterSeq: cursor,
            limit: this.config.polling.readLimit,
            fresh: pages === 0 ? this.config.polling.fresh : false,
          }),
        );
        pages++;

        if (this.consecutiveReadErrors > 0) {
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
            this.pendingBurst.push(item);
            this.pendingKeys.add(item.key);
            if (item.sort_seq > this.pendingMaxSeq) this.pendingMaxSeq = item.sort_seq;
            if (this.burstFirstAt === 0) this.burstFirstAt = now;
            this.burstLastAt = now;
            continue;
          }

          if (item.sender_role === "self") {
            if (opts.dryRun) {
              if (this.pendingBurst.length > 0) this.clearPendingBurst();
              continue;
            }
            // User already replied directly in WeChat: cancel any pending suggestion burst.
            if (this.pendingBurst.length > 0) {
              this.logger.info("burst_preempted_by_self_reply", {
                droppedPendingCount: this.pendingBurst.length,
              });
              for (const pending of this.pendingBurst) {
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
              this.clearPendingBurst();
            }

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
            }
            stateDirty = true;
            continue;
          }

          // System or ignored role: advance cursor only if no burst is currently buffered.
          if (opts.dryRun) continue;
          if (this.pendingBurst.length === 0) {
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
        await this.persistStateFn(this.state);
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
        (err.code === "read_failed" || err.code === "not_found" || err.code === "forbidden");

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
      return null;
    }

    if (
      !this.stopRequested &&
      this.pendingBurst.length > 0 &&
      (opts.flushImmediately || this.isBurstReadyToFlush())
    ) {
      return await this.flushPendingBurst({ dryRun: opts.dryRun });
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

/**
 * Coordinates one or more monitored WeChat source sessions simultaneously.
 *
 * Each source maintains isolated cursor, debounce timer, and conversation context,
 * while sharing a single FIFO delivery lock so 4-message candidate bundles from
 * different sources never interleave inside the sink group.
 */
export class MultiSourceSuggestRunner {
  private readonly runners: Map<string, WeChatSuggestRunner>;
  private readonly store: MultiSourceSuggestState;

  constructor(config: WeChatSuggestConfig, deps: WeChatSuggestRunnerDeps = {}) {
    const sharedClient =
      deps.client ??
      new WeChatAgentClient({
        wechat: config.wechat,
        delivery: config.delivery,
        sleepFn: deps.sleepFn,
      });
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
      };
      const initialState = this.store.sources[src.target]!;
      const runner = new WeChatSuggestRunner(sourceConfig, {
        ...deps,
        client: sharedClient,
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

  getStates(): Record<string, WeChatSuggestState> {
    const out: Record<string, WeChatSuggestState> = {};
    for (const [target, runner] of this.runners.entries()) {
      out[target] = runner.getState();
    }
    return out;
  }

  async start(): Promise<void> {
    await Promise.all([...this.runners.values()].map((r) => r.start()));
  }

  async stop(): Promise<void> {
    await Promise.all([...this.runners.values()].map((r) => r.stop()));
  }

  async pollOnce(
    opts: { flushImmediately?: boolean; dryRun?: boolean } = {},
  ): Promise<Record<string, BurstDeliveryRecord | null>> {
    const entries = await Promise.all(
      [...this.runners.entries()].map(async ([target, runner]) => {
        const rec = await runner.pollOnce(opts);
        return [target, rec] as const;
      }),
    );
    return Object.fromEntries(entries);
  }
}
