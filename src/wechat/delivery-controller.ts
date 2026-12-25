import { cleanSanitizedOutboundText, toBubbles } from "../bubbles.ts";
import { resolveAgentDir } from "../config.ts";
import { awaitWithTimeout, BUBBLE_PAUSE_MS, pickAckPhrase } from "../delivery-core.ts";
import { parseWeChatEnvelopeRoute, stripChatEnvelope } from "../envelope.ts";
import { splitUtf16Safe } from "../markdown-spans.ts";
import type {
  PlatformFeatureConfig,
  PlatformTransportController,
} from "../platforms/types.ts";
import { normalizeChinesePunctuation, stripTrailingChatPeriod } from "../punctuation.ts";
import { norm } from "../telegram/chunks.ts";
import { richMarkdownToPlainText } from "../telegram/rich-to-plain.ts";

const WECHAT_BUBBLE_CHAR_LIMIT = 1800;
const BRIDGE_REGISTRY_KEY = "__piWeChatBridgeRegistry__";
const STEER_TTL_MS = 120_000;

interface WeChatBridgeSendResult {
  status: "sent" | "rejected" | "failed" | "held";
  reason: string | null;
  uncertainDelivery: boolean;
}

interface WeChatBridgeEndpoint {
  readonly agentDir: string;
  getActiveTurnTarget():
    | { chat: string; kind: "private" | "group"; scopeKey: string }
    | undefined;
  sendBridgeText(
    chat: string,
    text: string,
    kind?: "reply" | "ack" | "progress",
  ): Promise<WeChatBridgeSendResult>;
}

type WeChatStyleDeliverer = (opts: {
  chat: string;
  scopeKey: string;
  rawText: string;
  send: (bubbleText: string) => Promise<WeChatBridgeSendResult>;
}) => Promise<{
  handled: boolean;
  sentCount?: number;
  lastResult?: WeChatBridgeSendResult;
}>;

interface WeChatBridgeRegistryLike {
  readonly version: 1;
  registerEndpoint: (endpoint: WeChatBridgeEndpoint) => () => void;
  getEndpoint: (agentDir: string) => WeChatBridgeEndpoint | undefined;
  registerStyleDeliverer: (
    agentDir: string,
    deliverer: WeChatStyleDeliverer,
  ) => () => void;
  getStyleDeliverer: (agentDir: string) => WeChatStyleDeliverer | undefined;
}

function ensureSharedWeChatBridgeRegistry(): WeChatBridgeRegistryLike {
  const g = globalThis as Record<string, unknown>;
  const existing = g[BRIDGE_REGISTRY_KEY];
  if (
    existing &&
    typeof existing === "object" &&
    (existing as { version?: unknown }).version === 1
  ) {
    return existing as WeChatBridgeRegistryLike;
  }

  const endpoints = new Map<string, WeChatBridgeEndpoint>();
  const deliverers = new Map<string, WeChatStyleDeliverer>();

  const registry: WeChatBridgeRegistryLike = {
    version: 1,
    registerEndpoint(endpoint) {
      const key = resolveAgentDir(endpoint.agentDir);
      endpoints.set(key, endpoint);
      return () => {
        if (endpoints.get(key) === endpoint) endpoints.delete(key);
      };
    },
    getEndpoint(agentDir) {
      return endpoints.get(resolveAgentDir(agentDir));
    },
    registerStyleDeliverer(agentDir, deliverer) {
      const key = resolveAgentDir(agentDir);
      deliverers.set(key, deliverer);
      return () => {
        if (deliverers.get(key) === deliverer) deliverers.delete(key);
      };
    },
    getStyleDeliverer(agentDir) {
      return deliverers.get(resolveAgentDir(agentDir));
    },
  };

  g[BRIDGE_REGISTRY_KEY] = registry;
  return registry;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function chunkPlainSingleMessage(text: string, maxChars: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];
  const lines = trimmed.split("\n");
  const chunks: string[] = [];
  let current = "";
  for (const line of lines) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current) {
      chunks.push(current);
      current = "";
    }
    if (line.length <= maxChars) {
      current = line;
    } else {
      for (const piece of splitUtf16Safe(line, maxChars)) {
        chunks.push(piece);
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export interface WeChatBubbleController extends PlatformTransportController {
  readonly platform: "wechat";
  configure(features: Partial<PlatformFeatureConfig>): void;
  setStyleActive(active: boolean): void;
  deliverIntermediateProgress(rawText: string): void;
}

export function createWeChatBubbleController(options?: {
  agentDir?: string;
  ackDelayMs?: number;
  ackWaitCapMs?: number;
  bubblePauseMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  randomFn?: () => number;
  features?: Partial<PlatformFeatureConfig>;
  resolveScopeFlags?: (scopeKey: string) => {
    enabled: boolean;
    features: PlatformFeatureConfig;
  };
}): WeChatBubbleController {
  const resolvedDir = () => resolveAgentDir(options?.agentDir);
  const ackDelayMs = options?.ackDelayMs ?? 10_000;
  const ackWaitCapMs = options?.ackWaitCapMs ?? 8_000;
  const bubblePauseMs = options?.bubblePauseMs ?? BUBBLE_PAUSE_MS;
  const sleepFn = options?.sleepFn ?? defaultSleep;
  const nowFn = options?.nowFn ?? Date.now;
  const randomFn = options?.randomFn ?? Math.random;

  let features: PlatformFeatureConfig = {
    bubbles: false,
    steer: true,
    slowAck: false,
    progressBubbles: false,
    normalizePunctuation: true,
    ...options?.features,
  };

  let styleActive = true;
  let unregisterDeliverer: (() => void) | undefined;
  let turnActive = false;
  let turnSeq = 0;
  let turnArrivedAt = 0;
  let turnHeld = false;
  let activeChatAlias: string | undefined;
  let activeUserText = "";
  let visibleSentInTurn = false;
  let lastAckPhrase = "";
  let lastIntermediateNorm = "";
  let activeTools = 0;
  let ackTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlightAuxiliary: Promise<unknown> = Promise.resolve();
  const steeredAt = new Map<string, number>();

  const cancelPendingAck = (): void => {
    if (ackTimer) {
      clearTimeout(ackTimer);
      ackTimer = undefined;
    }
  };

  const formatSingleOutboundLine = (
    raw: string,
    activeFeatures: PlatformFeatureConfig = features,
  ): string => {
    const cleaned = cleanSanitizedOutboundText(raw);
    let plain = richMarkdownToPlainText(cleaned).trim();
    if (!plain) return "";
    if (activeFeatures.normalizePunctuation) {
      plain = stripTrailingChatPeriod(normalizeChinesePunctuation(plain)).trim();
    }
    return plain;
  };

  const formatFinalOutboundMessages = (
    rawText: string,
    activeFeatures: PlatformFeatureConfig = features,
  ): string[] => {
    const cleaned = cleanSanitizedOutboundText(rawText).trim();
    if (!cleaned) return [];

    if (activeFeatures.bubbles) {
      const split = toBubbles(cleaned, {
        limit: WECHAT_BUBBLE_CHAR_LIMIT,
        splitSingleNewlines: false,
      });
      return split
        .map((part) => formatSingleOutboundLine(part, activeFeatures))
        .filter((part) => part.length > 0);
    }

    let plain = richMarkdownToPlainText(cleaned).trim();
    if (!plain) return [];
    if (activeFeatures.normalizePunctuation) {
      plain = stripTrailingChatPeriod(normalizeChinesePunctuation(plain)).trim();
    }
    return chunkPlainSingleMessage(plain, WECHAT_BUBBLE_CHAR_LIMIT);
  };

  const resolveActiveChat = (): { endpoint: WeChatBridgeEndpoint; chat: string } | undefined => {
    const endpoint = ensureSharedWeChatBridgeRegistry().getEndpoint(resolvedDir());
    if (!endpoint) return undefined;
    // Prefer authoritative live target name from bridge over sanitized lowercase scope token.
    const chat = endpoint.getActiveTurnTarget()?.chat || activeChatAlias;
    if (!chat) return undefined;
    return { endpoint, chat };
  };

  const enqueueAuxiliarySend = (
    rawText: string,
    kind: "ack" | "progress",
    pauseBefore = false,
  ): void => {
    if (turnHeld) return;
    const formatted = formatSingleOutboundLine(rawText);
    if (!formatted) return;
    const target = resolveActiveChat();
    if (!target) return;
    const seq = turnSeq;
    cancelPendingAck();
    visibleSentInTurn = true;
    const job = inFlightAuxiliary
      .catch(() => {})
      .then(async () => {
        if (!turnActive || turnSeq !== seq || turnHeld || !unregisterDeliverer) return;
        if (pauseBefore && bubblePauseMs > 0) {
          await sleepFn(bubblePauseMs);
          if (!turnActive || turnSeq !== seq || turnHeld || !unregisterDeliverer) return;
        }
        const res = await target.endpoint.sendBridgeText(target.chat, formatted, kind);
        if (res && res.status !== "sent" && turnSeq === seq) {
          turnHeld = true;
        }
      })
      .catch(() => {});
    inFlightAuxiliary = job;
  };

  const deliverer: WeChatStyleDeliverer = async ({ scopeKey, rawText, send }) => {
    const seq = turnSeq;
    cancelPendingAck();
    await awaitWithTimeout(inFlightAuxiliary, ackWaitCapMs, options?.sleepFn);
    if (!unregisterDeliverer) {
      return { handled: false };
    }

    const scoped = scopeKey ? options?.resolveScopeFlags?.(scopeKey) : undefined;
    const effectiveActive = scoped ? scoped.enabled : styleActive;
    const effectiveFeatures = scoped ? scoped.features : features;

    if (!effectiveActive) {
      return { handled: false };
    }

    const messages = formatFinalOutboundMessages(rawText, effectiveFeatures);
    if (messages.length === 0) {
      return { handled: true, sentCount: 0 };
    }

    if (turnSeq === seq) visibleSentInTurn = true;
    let sentCount = 0;
    let lastResult: WeChatBridgeSendResult | undefined;

    for (let i = 0; i < messages.length; i++) {
      if (!unregisterDeliverer) break;
      if (i > 0 && bubblePauseMs > 0) {
        await sleepFn(bubblePauseMs);
        if (!unregisterDeliverer) break;
      }
      lastResult = await send(messages[i]!);
      if (lastResult.status !== "sent") {
        if (turnSeq === seq) turnHeld = true;
        break;
      }
      sentCount++;
    }

    return {
      handled: true,
      sentCount,
      ...(lastResult ? { lastResult } : {}),
    };
  };

  const pruneSteered = (): void => {
    const now = nowFn();
    for (const [k, ts] of steeredAt) {
      if (now - ts > STEER_TTL_MS) steeredAt.delete(k);
    }
  };

  return {
    platform: "wechat",

    get installed() {
      return unregisterDeliverer !== undefined;
    },

    install() {
      if (unregisterDeliverer) return;
      unregisterDeliverer = ensureSharedWeChatBridgeRegistry().registerStyleDeliverer(
        resolvedDir(),
        deliverer,
      );
    },

    uninstall() {
      cancelPendingAck();
      unregisterDeliverer?.();
      unregisterDeliverer = undefined;
      turnActive = false;
      turnSeq++;
      turnHeld = false;
      activeChatAlias = undefined;
      activeUserText = "";
      visibleSentInTurn = false;
      lastIntermediateNorm = "";
      activeTools = 0;
      steeredAt.clear();
    },

    configure(next: Partial<PlatformFeatureConfig>) {
      features = { ...features, ...next };
      if (!features.slowAck || features.progressBubbles) {
        cancelPendingAck();
      }
    },

    setStyleActive(active: boolean) {
      styleActive = active;
      if (!active) cancelPendingAck();
    },

    arm(_text: string) {},

    disarm() {},

    suppressIntermediate(_text: string) {},

    deliverIntermediateProgress(rawText: string) {
      if (!turnActive || !styleActive || !features.progressBubbles || turnHeld) return;
      const candidate = norm(rawText);
      if (!candidate || candidate === lastIntermediateNorm) return;
      lastIntermediateNorm = candidate;
      const pieces = formatFinalOutboundMessages(rawText, features);
      for (let i = 0; i < pieces.length; i++) {
        enqueueAuxiliarySend(pieces[i]!, "progress", i > 0);
      }
    },

    sendProgressBubble(text: string) {
      if (!turnActive || !styleActive || !features.progressBubbles || turnHeld) return;
      enqueueAuxiliarySend(text, "progress");
    },

    beginTurn(promptHint?: string) {
      cancelPendingAck();
      turnActive = true;
      turnSeq++;
      turnArrivedAt = nowFn();
      turnHeld = false;
      visibleSentInTurn = false;
      lastIntermediateNorm = "";
      activeTools = 0;
      const route = parseWeChatEnvelopeRoute(promptHint);
      activeChatAlias = route?.alias;
      activeUserText = stripChatEnvelope(promptHint);
    },

    beginOtherTurn() {
      cancelPendingAck();
      turnActive = false;
      turnSeq++;
      turnHeld = false;
      activeChatAlias = undefined;
      activeUserText = "";
      visibleSentInTurn = false;
      lastIntermediateNorm = "";
      activeTools = 0;
    },

    noteToolStart() {
      if (!turnActive || !styleActive || !features.slowAck || features.progressBubbles || turnHeld) {
        return;
      }
      activeTools++;
      if (visibleSentInTurn || ackTimer) return;
      const seq = turnSeq;
      const wait = Math.max(0, turnArrivedAt + ackDelayMs - nowFn());
      ackTimer = setTimeout(() => {
        ackTimer = undefined;
        if (
          !turnActive ||
          turnSeq !== seq ||
          turnHeld ||
          !styleActive ||
          !features.slowAck ||
          features.progressBubbles ||
          visibleSentInTurn ||
          activeTools <= 0
        ) {
          return;
        }
        const phrase = pickAckPhrase(activeUserText, {
          lastPhrase: lastAckPhrase,
          randomFn,
        });
        lastAckPhrase = phrase;
        enqueueAuxiliarySend(phrase, "ack");
      }, wait);
      ackTimer.unref?.();
    },

    noteToolEnd() {
      activeTools = Math.max(0, activeTools - 1);
      if (activeTools === 0) {
        cancelPendingAck();
      }
    },

    endTurn() {
      cancelPendingAck();
      turnActive = false;
      turnSeq++;
      turnHeld = false;
      activeChatAlias = undefined;
      activeUserText = "";
      visibleSentInTurn = false;
      lastIntermediateNorm = "";
      activeTools = 0;
    },

    noteSteered(key: string) {
      pruneSteered();
      steeredAt.set(key, nowFn());
    },

    wasSteered(key: string) {
      pruneSteered();
      return steeredAt.has(key);
    },
  };
}
