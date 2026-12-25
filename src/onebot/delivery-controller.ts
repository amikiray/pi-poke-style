import { toBubbles } from "../bubbles.ts";
import {
  BUBBLE_PAUSE_MS,
  deliverBubbles,
  PLAIN_PUSH_CAPABILITIES,
  type EnhancedMessageSink,
} from "../delivery-core.ts";
import { toOneBotNumericOrStringId } from "../platforms/onebot.ts";
import type {
  OneBotFeatureConfig,
  PlatformTransportController,
} from "../platforms/types.ts";
import { createSafeFetchProxy, type FetchFn } from "../proxies/fetch-proxy.ts";
import {
  createSafeWebSocketProxy,
  type FrameVerdict,
  type WebSocketCtor,
  type WebSocketSessionHooks,
  type WebSocketSocketBridge,
} from "../proxies/websocket-proxy.ts";
import { normalizeChinesePunctuation, stripTrailingChatPeriod } from "../punctuation.ts";
import { norm } from "../telegram/chunks.ts";
import { richMarkdownToPlainText } from "../telegram/rich-to-plain.ts";
import { OneBotAckTracker, type ActiveOneBotTarget } from "./ack-tracker.ts";
import {
  asEntityId,
  buildOutboundBubblePayload,
  conversationKey,
  extractActionRoute,
  normalizeOneBotPayloadText,
  ONEBOT_LIMIT,
  parseOutboundOneBotMessage,
  type OneBotConversationRoute,
  type ParsedOutboundOneBotMessage,
} from "./segments.ts";
import {
  canSteerOneBotMidTurn,
  extractOneBotInboundMessage,
  oneBotSteerIdentityKey,
} from "./steer.ts";

const INTERNAL_ECHO_PREFIX = "__poke_ob_";
const STEER_ID_TTL_MS = 120_000;
const STEER_TEXT_FALLBACK_TTL_MS = 1_500;
const CHUNK_PREFIX_MIN_LEN = 200;

const ONEBOT_SEND_ACTIONS = new Set(["send_private_msg", "send_group_msg", "send_msg"]);

const ONEBOT_KNOWN_ACTIONS = new Set([
  "send_private_msg",
  "send_group_msg",
  "send_msg",
  "delete_msg",
  "get_msg",
  "get_forward_msg",
  "send_forward_msg",
  "send_private_forward_msg",
  "send_group_forward_msg",
  "send_like",
  "set_group_kick",
  "set_group_ban",
  "set_group_whole_ban",
  "set_group_admin",
  "set_group_card",
  "set_group_name",
  "set_group_leave",
  "set_group_special_title",
  "set_friend_add_request",
  "set_group_add_request",
  "get_login_info",
  "get_stranger_info",
  "get_friend_list",
  "get_group_info",
  "get_group_list",
  "get_group_member_info",
  "get_group_member_list",
  "get_group_honor_info",
  "get_cookies",
  "get_csrf_token",
  "get_credentials",
  "get_record",
  "get_image",
  "can_send_image",
  "can_send_record",
  "get_status",
  "get_version_info",
  "set_restart",
  "clean_cache",
  "set_msg_emoji_like",
  "mark_msg_as_read",
  "send_poke",
  "group_poke",
  "friend_poke",
]);

const ONEBOT_HTTP_ACTION_RE =
  /^(https?:\/\/[^/?#]+)(?:\/[^?#]*?)?\/(send_private_msg|send_group_msg|send_msg)(?:\/)?(?:\?[^#]*)?$/;

export interface MidTurnOneBotMessage {
  route: OneBotConversationRoute;
  conversationKey: string;
  senderId: string;
  text: string;
  messageId?: string;
  tag: string;
}

export type MidTurnOneBotHandler = (msg: MidTurnOneBotMessage) => boolean | void;

export interface OneBotBubbleController extends PlatformTransportController {
  readonly platform: "onebot";
  configure(features: Partial<OneBotFeatureConfig>): void;
  getActiveTarget(): ActiveOneBotTarget | undefined;
  setMidTurnHandler(handler: MidTurnOneBotHandler | undefined): void;
  attachSocket(socket: WebSocket): () => void;
}

interface PendingInternalAction {
  resolve: (frame: Record<string, unknown>) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface SocketSession {
  readonly bridge: WebSocketSocketBridge;
  readonly originKey: string;
  readonly pathname: string;
  isOneBot: boolean;
  seenOutboundAction: boolean;
  closed: boolean;
  pendingActions: Map<string, PendingInternalAction>;
  loginEchoes: Set<string>;
  outboundChain: Promise<void>;
  hasDeferredOutbound: boolean;
}

interface ArmedOneBotState {
  text: string;
  bubblesSent: number;
  takeoverConvKey?: string;
  swallowConvKey?: string;
  remainingNorm?: string;
  usePlainMd?: boolean;
  takeoverDone?: Promise<void>;
  takeoverFailed?: boolean;
  takeoverInFlight?: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
}

function parseWsOriginAndPath(rawUrl: string): { originKey: string; pathname: string } {
  try {
    const u = new URL(rawUrl);
    return {
      originKey: `${u.protocol}//${u.host}`,
      pathname: u.pathname.replace(/\/+$/, "") || "/",
    };
  } catch {
    return { originKey: rawUrl, pathname: "/" };
  }
}

function httpToWsOrigin(httpBase: string): string {
  try {
    const u = new URL(httpBase);
    const proto = u.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${u.host}`;
  } catch {
    return httpBase;
  }
}

function oneBotOkResponse(data: unknown, echo?: unknown): Record<string, unknown> {
  const res: Record<string, unknown> = {
    status: "ok",
    retcode: 0,
    data,
  };
  if (echo !== undefined) res.echo = echo;
  return res;
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

interface MatchedArmedPlan {
  usePlainMd: boolean;
  isLongFirst: boolean;
  fullNorm: string;
  chunkNorm: string;
}

function matchArmedText(bodyText: string, armedRaw: string): MatchedArmedPlan | undefined {
  const bodyNorm = norm(bodyText);
  const fullExact = norm(armedRaw);
  if (!bodyNorm || !fullExact) return undefined;

  if (bodyNorm === fullExact) {
    return { usePlainMd: false, isLongFirst: false, fullNorm: fullExact, chunkNorm: bodyNorm };
  }

  const fullPlain = norm(richMarkdownToPlainText(armedRaw));
  if (fullPlain && bodyNorm === fullPlain) {
    return { usePlainMd: true, isLongFirst: false, fullNorm: fullPlain, chunkNorm: bodyNorm };
  }

  if (bodyNorm.length >= CHUNK_PREFIX_MIN_LEN) {
    if (fullExact.length > bodyNorm.length && fullExact.startsWith(bodyNorm)) {
      return { usePlainMd: false, isLongFirst: true, fullNorm: fullExact, chunkNorm: bodyNorm };
    }
    if (fullPlain.length > bodyNorm.length && fullPlain.startsWith(bodyNorm)) {
      return { usePlainMd: true, isLongFirst: true, fullNorm: fullPlain, chunkNorm: bodyNorm };
    }
  }

  return undefined;
}

export function createOneBotBubbleController(options?: {
  webSocketImpl?: WebSocketCtor;
  fetchImpl?: FetchFn;
  sleepFn?: (ms: number) => Promise<void>;
  ackDelayMs?: number;
  actionTimeoutMs?: number;
  ackWaitCapMs?: number;
  nowFn?: () => number;
  randomFn?: () => number;
  onMidTurnMessage?: MidTurnOneBotHandler;
  features?: Partial<OneBotFeatureConfig>;
}): OneBotBubbleController {
  const sleepFn = options?.sleepFn ?? sleep;
  const nowFn = options?.nowFn ?? Date.now;
  const randomFn = options?.randomFn ?? Math.random;
  const actionTimeoutMs = options?.actionTimeoutMs ?? 8_000;
  let onMidTurnMessage: MidTurnOneBotHandler | undefined = options?.onMidTurnMessage;

  let features: OneBotFeatureConfig = {
    bubbles: true,
    steer: true,
    slowAck: true,
    progressBubbles: false,
    normalizePunctuation: true,
    groupRequireAt: true,
    allowedUsers: [],
    allowedGroups: [],
    ...options?.features,
  };

  let armed: ArmedOneBotState | undefined;
  const suppressedIntermediates: Array<{ exact: string; plain: string }> = [];
  let internalSeq = 0;
  let syntheticMsgSeq = 900_000_000;
  const sockets = new Set<SocketSession>();
  const selfIdsByOrigin = new Map<string, string>();
  const httpBasesByOrigin = new Map<
    string,
    { baseUrl: string; authHeader?: string; accessTokenQuery?: string }
  >();
  const steeredAt = new Map<string, number>();

  const consumeSuppressedIntermediate = (bodyText: string): boolean => {
    if (suppressedIntermediates.length === 0) return false;
    const cand = norm(bodyText);
    if (!cand) return false;
    const candPlain = norm(richMarkdownToPlainText(bodyText));
    const idx = suppressedIntermediates.findIndex(
      (it) =>
        it.exact === cand ||
        it.exact === candPlain ||
        (Boolean(it.plain) && (it.plain === cand || it.plain === candPlain)),
    );
    if (idx < 0) return false;
    suppressedIntermediates.splice(idx, 1);
    return true;
  };

  let currentFetchPassthrough: FetchFn =
    options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  const nextInternalEcho = (kind: string): string => `${INTERNAL_ECHO_PREFIX}${kind}_${++internalSeq}__`;
  const nextSyntheticMsgId = (): number => ++syntheticMsgSeq;

  const pruneSteered = (): void => {
    const now = nowFn();
    for (const [key, at] of steeredAt) {
      const ttl = key.startsWith("ob:txt:") ? STEER_TEXT_FALLBACK_TTL_MS : STEER_ID_TTL_MS;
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

  const prepareBubbles = (rawText: string, usePlainMd: boolean): string[] => {
    const rawBubbles = toBubbles(rawText, {
      limit: ONEBOT_LIMIT,
      splitSingleNewlines: false,
    });
    return rawBubbles
      .map((raw) => {
        let out = usePlainMd ? richMarkdownToPlainText(raw) : raw;
        if (features.normalizePunctuation) {
          out = stripTrailingChatPeriod(normalizeChinesePunctuation(out));
        }
        return out;
      })
      .filter((item) => item.trim().length > 0);
  };

  const pickActionSocket = (originKey: string): SocketSession | undefined => {
    const isOpen = (s: SocketSession) => !s.closed && s.bridge.getReadyState() === 1;
    for (const s of sockets) {
      if (s.originKey === originKey && s.seenOutboundAction && isOpen(s)) return s;
    }
    for (const s of sockets) {
      if (s.originKey === originKey && s.isOneBot && s.pathname !== "/event" && isOpen(s)) {
        return s;
      }
    }
    for (const s of sockets) {
      if (s.seenOutboundAction && isOpen(s)) return s;
    }
    for (const s of sockets) {
      if (s.isOneBot && s.pathname !== "/event" && isOpen(s)) return s;
    }
    return undefined;
  };

  const sendWsActionAndWait = (
    session: SocketSession,
    action: string,
    params: Record<string, unknown>,
    kind = "act",
  ): Promise<Record<string, unknown>> => {
    return new Promise((resolve, reject) => {
      if (session.closed || session.bridge.getReadyState() !== 1) {
        reject(new Error("OneBot WebSocket not open"));
        return;
      }
      const echo = nextInternalEcho(kind);
      const timer = setTimeout(() => {
        session.pendingActions.delete(echo);
        resolve({ status: "failed", retcode: -1, msg: "OneBot action timeout", data: null });
      }, actionTimeoutMs);
      timer.unref?.();

      session.pendingActions.set(echo, {
        timer,
        resolve: (frame) => resolve(frame),
      });

      try {
        session.bridge.sendRaw(JSON.stringify({ action, params, echo }));
      } catch (err) {
        clearTimeout(timer);
        session.pendingActions.delete(echo);
        reject(err);
      }
    });
  };

  const sendAckOverTransport = async (
    originKey: string,
    route: OneBotConversationRoute,
    rawPhrase: string,
  ): Promise<void> => {
    const text = features.normalizePunctuation
      ? stripTrailingChatPeriod(normalizeChinesePunctuation(rawPhrase))
      : rawPhrase;
    const action = route.chatType === "group" ? "send_group_msg" : "send_private_msg";
    const idValue =
      route.chatType === "group"
        ? toOneBotNumericOrStringId(route.groupId)
        : toOneBotNumericOrStringId(route.userId);
    const params: Record<string, unknown> =
      route.chatType === "group"
        ? { group_id: idValue, message: text }
        : { user_id: idValue, message: text };

    const wsSession = pickActionSocket(originKey);
    if (wsSession) {
      await sendWsActionAndWait(wsSession, action, params, "ack");
      return;
    }

    const httpTarget =
      httpBasesByOrigin.get(originKey) ??
      (httpBasesByOrigin.size === 1 ? [...httpBasesByOrigin.values()][0] : undefined);
    if (httpTarget) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (httpTarget.authHeader) headers.authorization = httpTarget.authHeader;
      const suffix = httpTarget.accessTokenQuery ? `?${httpTarget.accessTokenQuery}` : "";
      const res = await currentFetchPassthrough(`${httpTarget.baseUrl}/${action}${suffix}`, {
        method: "POST",
        headers,
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(actionTimeoutMs),
      });
      void res.body?.cancel?.();
    }
  };

  const wsProxy = createSafeWebSocketProxy((bridge) => createSocketHooks(bridge), options?.webSocketImpl);
  const fetchProxy = createSafeFetchProxy(async (input, init, passthrough) => {
    currentFetchPassthrough = passthrough;
    return handleHttpFetch(input, init);
  }, options?.fetchImpl);

  const isInstalled = (): boolean => wsProxy.installed || fetchProxy.installed;

  const ackTracker = new OneBotAckTracker({
    sendAckMessage: sendAckOverTransport,
    ...(options?.sleepFn ? { sleepFn: options.sleepFn } : {}),
    ackDelayMs: options?.ackDelayMs ?? 10_000,
    ackWaitCapMs: options?.ackWaitCapMs ?? 8_000,
    nowFn,
    randomFn,
    isInstalled,
    isAckEnabled: () => isInstalled() && features.slowAck,
  });

  const claimTakeover = (convKey: string, plan: MatchedArmedPlan): ArmedOneBotState | undefined => {
    if (!armed || armed.takeoverConvKey !== undefined) return undefined;
    armed.takeoverConvKey = convKey;
    armed.usePlainMd = plan.usePlainMd;
    armed.takeoverInFlight = true;
    armed.takeoverFailed = false;
    if (plan.isLongFirst) {
      armed.swallowConvKey = convKey;
      armed.remainingNorm = plan.fullNorm.slice(plan.chunkNorm.length).trimStart();
    }
    return armed;
  };

  const finishTakeover = (claimed: ArmedOneBotState, isLongFirst: boolean): void => {
    claimed.takeoverInFlight = false;
    if (armed !== claimed) return;
    if (!isLongFirst || !claimed.remainingNorm) {
      armed = undefined;
    }
  };

  const runWsTakeover = async (opts: {
    session: SocketSession;
    claimed: ArmedOneBotState;
    action: string;
    baseParams: Record<string, unknown>;
    parsed: ParsedOutboundOneBotMessage;
    bubbles: string[];
    isLongFirst: boolean;
    originalEcho: unknown;
  }): Promise<void> => {
    const { claimed } = opts;
    let firstData: unknown;
    let firstFailedFrame: Record<string, unknown> | undefined;
    let cursor = 0;
    let sentCount = 0;

    const sink: EnhancedMessageSink = {
      async sendMessage(bubbleText: string) {
        if (!isInstalled() || opts.session.closed) return false;
        const index = cursor++;
        if (ackTracker.hasInFlightAck) await ackTracker.awaitSettled();
        if (!isInstalled() || opts.session.closed) return false;
        ackTracker.noteVisible(
          conversationKey(extractActionRoute(opts.action, opts.baseParams) ?? { chatType: "private" }),
        );

        const payload = buildOutboundBubblePayload(opts.parsed, bubbleText, index);
        const nextParams = { ...opts.baseParams, message: payload };
        const frame = await sendWsActionAndWait(opts.session, opts.action, nextParams, "bubble");
        const failed =
          frame.status === "failed" ||
          (typeof frame.retcode === "number" && frame.retcode !== 0 && frame.retcode !== 1);
        if (failed) {
          if (index === 0) firstFailedFrame = frame;
          throw new Error(String(frame.msg ?? frame.wording ?? "OneBot send failed"));
        }
        if (index === 0) {
          firstData = frame.data ?? { message_id: nextSyntheticMsgId() };
        }
        sentCount++;
        claimed.bubblesSent++;
      },
    };

    try {
      await deliverBubbles(sink, opts.bubbles, {
        capabilities: PLAIN_PUSH_CAPABILITIES,
        pauseMs: BUBBLE_PAUSE_MS,
        sleepFn,
      });
      finishTakeover(claimed, opts.isLongFirst);
      if (opts.originalEcho !== undefined && !opts.session.closed) {
        opts.session.bridge.dispatchInbound(
          JSON.stringify(
            oneBotOkResponse(firstData ?? { message_id: nextSyntheticMsgId() }, opts.originalEcho),
          ),
        );
      }
    } catch {
      claimed.takeoverInFlight = false;
      if (sentCount === 0) {
        claimed.takeoverFailed = true;
        if (armed === claimed) {
          claimed.takeoverConvKey = undefined;
          claimed.swallowConvKey = undefined;
          claimed.remainingNorm = undefined;
        }
        if (opts.originalEcho !== undefined && !opts.session.closed) {
          const errFrame = firstFailedFrame
            ? { ...firstFailedFrame, echo: opts.originalEcho }
            : { status: "failed", retcode: -1, data: null, echo: opts.originalEcho };
          opts.session.bridge.dispatchInbound(JSON.stringify(errFrame));
        }
        return;
      }
      if (armed === claimed && (!opts.isLongFirst || !claimed.remainingNorm)) {
        armed = undefined;
      }
      if (opts.originalEcho !== undefined && !opts.session.closed) {
        opts.session.bridge.dispatchInbound(
          JSON.stringify(
            oneBotOkResponse(firstData ?? { message_id: nextSyntheticMsgId() }, opts.originalEcho),
          ),
        );
      }
    }
  };

  function createSocketHooks(bridge: WebSocketSocketBridge): WebSocketSessionHooks {
    const { originKey, pathname } = parseWsOriginAndPath(bridge.url);
    const session: SocketSession = {
      bridge,
      originKey,
      pathname,
      isOneBot: false,
      seenOutboundAction: false,
      closed: false,
      pendingActions: new Map(),
      loginEchoes: new Set(),
      outboundChain: Promise.resolve(),
      hasDeferredOutbound: false,
    };
    sockets.add(session);

    const cleanupSession = (): void => {
      session.closed = true;
      sockets.delete(session);
      for (const [, pending] of session.pendingActions) {
        clearTimeout(pending.timer);
        pending.resolve({ status: "failed", retcode: -1, data: null });
      }
      session.pendingActions.clear();
      session.loginEchoes.clear();
    };

    return {
      onServerFrame(rawData: unknown): FrameVerdict {
        if (session.closed) return "pass";
        const textData =
          typeof rawData === "string"
            ? rawData
            : rawData instanceof Uint8Array
              ? new TextDecoder().decode(rawData)
              : rawData instanceof ArrayBuffer
                ? new TextDecoder().decode(new Uint8Array(rawData))
                : undefined;
        if (!textData) return "pass";

        const frame = parseJsonObject(textData);
        if (!frame) return "pass";

        if (typeof frame.echo === "string" && frame.echo.startsWith(INTERNAL_ECHO_PREFIX)) {
          const pending = session.pendingActions.get(frame.echo);
          if (pending) {
            clearTimeout(pending.timer);
            session.pendingActions.delete(frame.echo);
            pending.resolve(frame);
          }
          return "consume";
        }

        if (frame.echo !== undefined && session.loginEchoes.has(String(frame.echo))) {
          session.loginEchoes.delete(String(frame.echo));
          const dataObj =
            frame.data && typeof frame.data === "object"
              ? (frame.data as Record<string, unknown>)
              : undefined;
          const uid = asEntityId(dataObj?.user_id);
          if (uid) selfIdsByOrigin.set(session.originKey, uid);
          return "pass";
        }

        if (typeof frame.post_type === "string" && (frame.self_id !== undefined || frame.time !== undefined)) {
          session.isOneBot = true;
          const sid = asEntityId(frame.self_id);
          if (sid) selfIdsByOrigin.set(session.originKey, sid);

          if (frame.post_type === "message") {
            const knownSelfId = sid ?? selfIdsByOrigin.get(session.originKey);
            const extracted = extractOneBotInboundMessage(frame, knownSelfId);
            if (!extracted) return "pass";

            const active = ackTracker.activeTarget;
            if (isInstalled() && features.steer && canSteerOneBotMidTurn(extracted, active, features)) {
              const idKey = oneBotSteerIdentityKey({
                conversationKey: extracted.conversationKey,
                messageId: extracted.messageId,
                text: extracted.text,
              });
              if (wasSteeredKey(idKey)) return "consume";

              let steeredOk = false;
              try {
                if (onMidTurnMessage) {
                  const res = onMidTurnMessage({
                    route: extracted.route,
                    conversationKey: extracted.conversationKey,
                    senderId: extracted.senderId,
                    text: extracted.text,
                    messageId: extracted.messageId,
                    tag: active?.tag ?? "onebot",
                  });
                  steeredOk = res !== false;
                }
              } catch {
                steeredOk = false;
              }
              if (steeredOk || wasSteeredKey(idKey)) {
                noteSteeredKey(idKey);
                return "consume";
              }
            }

            ackTracker.recordInbound(extracted, session.originKey, features);
          }
        }

        return "pass";
      },

      onClientFrame(rawData: string): FrameVerdict {
        if (session.closed) return "pass";
        const frame = parseJsonObject(rawData);
        if (!frame || typeof frame.action !== "string") return "pass";

        const action = frame.action;
        if (!ONEBOT_KNOWN_ACTIONS.has(action)) return "pass";

        session.isOneBot = true;
        session.seenOutboundAction = true;

        if (action === "get_login_info") {
          if (frame.echo !== undefined) {
            if (session.loginEchoes.size >= 32) session.loginEchoes.clear();
            session.loginEchoes.add(String(frame.echo));
          }
          return "pass";
        }

        if (!ONEBOT_SEND_ACTIONS.has(action)) return "pass";

        const params =
          frame.params && typeof frame.params === "object" && !Array.isArray(frame.params)
            ? (frame.params as Record<string, unknown>)
            : undefined;
        const route = extractActionRoute(action, params);
        const parsed = params
          ? parseOutboundOneBotMessage(params.message, params.auto_escape === true)
          : undefined;
        if (!params || !route || !parsed) return "pass";

        const convKey = conversationKey(route);
        ackTracker.latchOutbound(session.originKey, route);

        if (parsed.splittable && consumeSuppressedIntermediate(parsed.bodyText)) {
          if (frame.echo !== undefined && !session.closed) {
            session.bridge.dispatchInbound(
              JSON.stringify(oneBotOkResponse({ message_id: nextSyntheticMsgId() }, frame.echo)),
            );
          }
          return "consume";
        }

        if (parsed.bodyText.trim().length > 0 || !parsed.splittable) {
          ackTracker.noteVisible(convKey);
        }

        if (
          features.bubbles &&
          armed &&
          armed.swallowConvKey === convKey &&
          armed.remainingNorm &&
          parsed.splittable
        ) {
          const candidateChunk = armed.usePlainMd
            ? norm(richMarkdownToPlainText(parsed.bodyText))
            : norm(parsed.bodyText);
          if (candidateChunk && armed.remainingNorm.startsWith(candidateChunk)) {
            const claimed = armed;
            claimed.remainingNorm = (claimed.remainingNorm ?? "").slice(candidateChunk.length).trimStart();
            const pendingDone = claimed.takeoverDone;
            if (!claimed.remainingNorm && !claimed.takeoverInFlight) {
              armed = undefined;
            }
            if (frame.echo !== undefined) {
              const echo = frame.echo;
              void (pendingDone ?? Promise.resolve()).finally(() => {
                if (!session.closed) {
                  const resp = claimed.takeoverFailed
                    ? { status: "failed", retcode: -1, data: null, echo }
                    : oneBotOkResponse({ message_id: nextSyntheticMsgId() }, echo);
                  session.bridge.dispatchInbound(JSON.stringify(resp));
                }
              });
            }
            return "consume";
          }
        }

        if (
          features.bubbles &&
          armed &&
          armed.takeoverConvKey === undefined &&
          parsed.splittable
        ) {
          const plan = matchArmedText(parsed.bodyText, armed.text);
          if (plan) {
            const expectedRaw = armed.text;
            const bubbles = prepareBubbles(expectedRaw, plan.usePlainMd);
            if (bubbles.length <= 1) {
              armed = undefined;
            } else {
              const claimed = claimTakeover(convKey, plan);
              if (claimed) {
                const job = runWsTakeover({
                  session,
                  claimed,
                  action,
                  baseParams: params,
                  parsed,
                  bubbles,
                  isLongFirst: plan.isLongFirst,
                  originalEcho: frame.echo,
                });
                claimed.takeoverDone = job;
                return "consume";
              }
            }
          }
        }

        const nextMessage = normalizeOneBotPayloadText(params.message, {
          normalizePunct: features.normalizePunctuation,
          stripPeriod: features.normalizePunctuation,
          autoEscape: params.auto_escape === true,
        });
        const outPayload =
          nextMessage === params.message
            ? rawData
            : JSON.stringify({ ...frame, params: { ...params, message: nextMessage } });

        if (ackTracker.hasInFlightAck || session.hasDeferredOutbound) {
          session.hasDeferredOutbound = true;
          const nextChain = session.outboundChain
            .catch(() => {})
            .then(() => (ackTracker.hasInFlightAck ? ackTracker.awaitSettled() : undefined))
            .then(() => {
              if (!session.closed) {
                try {
                  session.bridge.sendRaw(outPayload);
                } catch {}
              }
            });
          session.outboundChain = nextChain;
          void nextChain.finally(() => {
            if (session.outboundChain === nextChain) {
              session.hasDeferredOutbound = false;
            }
          });
          return "consume";
        }

        if (outPayload === rawData) return "pass";
        session.bridge.sendRaw(outPayload);
        return "consume";
      },

      onClose() {
        cleanupSession();
      },
    };
  }

  const handleHttpFetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const match = ONEBOT_HTTP_ACTION_RE.exec(url);
    if (!match || !init || typeof init.body !== "string") {
      return currentFetchPassthrough(input, init);
    }

    const httpBase = url.replace(/\/(send_private_msg|send_group_msg|send_msg)(?:\/)?(?:\?.*)?$/, "");
    const action = match[2]!;
    const params = parseJsonObject(init.body);
    if (!params || params.message === undefined) {
      return currentFetchPassthrough(input, init);
    }

    const route = extractActionRoute(action, params);
    const parsed = parseOutboundOneBotMessage(params.message, params.auto_escape === true);
    if (!route || !parsed) {
      return currentFetchPassthrough(input, init);
    }

    const wsOrigin = httpToWsOrigin(match[1]!);
    const headersObj = new Headers(init.headers);
    const authHeader = headersObj.get("authorization") ?? undefined;
    let accessTokenQuery: string | undefined;
    if (url.includes("?")) {
      try {
        const tok = new URL(url).searchParams.get("access_token");
        if (tok) accessTokenQuery = `access_token=${encodeURIComponent(tok)}`;
      } catch {}
    }
    httpBasesByOrigin.set(wsOrigin, {
      baseUrl: httpBase,
      ...(authHeader ? { authHeader } : {}),
      ...(accessTokenQuery ? { accessTokenQuery } : {}),
    });

    const convKey = conversationKey(route);
    ackTracker.latchOutbound(wsOrigin, route);

    const jsonOk = (data: unknown): Response =>
      new Response(JSON.stringify(oneBotOkResponse(data)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    if (parsed.splittable && consumeSuppressedIntermediate(parsed.bodyText)) {
      return jsonOk({ message_id: nextSyntheticMsgId() });
    }

    if (parsed.bodyText.trim().length > 0 || !parsed.splittable) {
      ackTracker.noteVisible(convKey);
      if (ackTracker.hasInFlightAck) await ackTracker.awaitSettled();
    }

    if (
      features.bubbles &&
      armed &&
      armed.swallowConvKey === convKey &&
      armed.remainingNorm &&
      parsed.splittable
    ) {
      const candidateChunk = armed.usePlainMd
        ? norm(richMarkdownToPlainText(parsed.bodyText))
        : norm(parsed.bodyText);
      if (candidateChunk && armed.remainingNorm.startsWith(candidateChunk)) {
        const claimed = armed;
        claimed.remainingNorm = (claimed.remainingNorm ?? "").slice(candidateChunk.length).trimStart();
        const pendingDone = claimed.takeoverDone;
        if (!claimed.remainingNorm && !claimed.takeoverInFlight) {
          armed = undefined;
        }
        if (pendingDone) {
          await pendingDone.catch(() => {});
        }
        if (claimed.takeoverFailed) {
          return new Response(JSON.stringify({ status: "failed", retcode: -1, data: null }), {
            status: 502,
            headers: { "content-type": "application/json" },
          });
        }
        return jsonOk({ message_id: nextSyntheticMsgId() });
      }
    }

    if (features.bubbles && armed && armed.takeoverConvKey === undefined && parsed.splittable) {
      const plan = matchArmedText(parsed.bodyText, armed.text);
      if (plan) {
        const expectedRaw = armed.text;
        const bubbles = prepareBubbles(expectedRaw, plan.usePlainMd);
        if (bubbles.length <= 1) {
          armed = undefined;
        } else {
          const claimed = claimTakeover(convKey, plan);
          if (claimed) {
            let firstData: unknown;
            let cursor = 0;
            let sentCount = 0;
            const sink: EnhancedMessageSink = {
              async sendMessage(bubbleText: string) {
                if (!isInstalled()) return false;
                const idx = cursor++;
                const payload = buildOutboundBubblePayload(parsed, bubbleText, idx);
                const res = await currentFetchPassthrough(input, {
                  ...init,
                  body: JSON.stringify({ ...params, message: payload }),
                });
                let data:
                  | {
                      status?: string;
                      retcode?: number;
                      data?: unknown;
                    }
                  | undefined;
                try {
                  data = (await res.json()) as {
                    status?: string;
                    retcode?: number;
                    data?: unknown;
                  };
                } catch {
                  data = undefined;
                }
                if (
                  !res.ok ||
                  !data ||
                  data.status === "failed" ||
                  (typeof data.retcode === "number" && data.retcode !== 0 && data.retcode !== 1)
                ) {
                  throw new Error(`OneBot HTTP send failed (HTTP ${res.status})`);
                }
                if (idx === 0) firstData = data.data ?? { message_id: nextSyntheticMsgId() };
                sentCount++;
                claimed.bubblesSent++;
              },
            };

            let resolveDone!: () => void;
            claimed.takeoverDone = new Promise<void>((r) => {
              resolveDone = r;
            });
            try {
              await deliverBubbles(sink, bubbles, {
                capabilities: PLAIN_PUSH_CAPABILITIES,
                pauseMs: BUBBLE_PAUSE_MS,
                sleepFn,
              });
              if (sentCount === 0 && !isInstalled()) {
                claimed.takeoverInFlight = false;
                claimed.takeoverFailed = true;
                if (armed === claimed) armed = undefined;
                return currentFetchPassthrough(input, init);
              }
              finishTakeover(claimed, plan.isLongFirst);
              return jsonOk(firstData ?? { message_id: nextSyntheticMsgId() });
            } catch (err) {
              claimed.takeoverInFlight = false;
              if (sentCount > 0) {
                if (armed === claimed && (!plan.isLongFirst || !claimed.remainingNorm)) {
                  armed = undefined;
                }
                return jsonOk(firstData ?? { message_id: nextSyntheticMsgId() });
              }
              claimed.takeoverFailed = true;
              if (armed === claimed) {
                claimed.takeoverConvKey = undefined;
                claimed.swallowConvKey = undefined;
                claimed.remainingNorm = undefined;
              }
              throw err;
            } finally {
              resolveDone();
            }
          }
        }
      }
    }

    const nextMessage = normalizeOneBotPayloadText(params.message, {
      normalizePunct: features.normalizePunctuation,
      stripPeriod: features.normalizePunctuation,
      autoEscape: params.auto_escape === true,
    });
    if (nextMessage !== params.message) {
      init = { ...init, body: JSON.stringify({ ...params, message: nextMessage }) };
    }
    return currentFetchPassthrough(input, init);
  };

  return {
    platform: "onebot",

    arm(text: string) {
      if (!features.bubbles) {
        armed = undefined;
        return;
      }
      const t = norm(text);
      armed = t ? { text: t, bubblesSent: 0 } : undefined;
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
    },

    sendProgressBubble(text: string) {
      ackTracker.sendProgressBubble(text);
    },

    configure(next: Partial<OneBotFeatureConfig>) {
      features = {
        ...features,
        ...next,
        allowedUsers: next.allowedUsers ? [...next.allowedUsers] : features.allowedUsers,
        allowedGroups: next.allowedGroups ? [...next.allowedGroups] : features.allowedGroups,
      };
      if (!features.bubbles) armed = undefined;
      if (!features.slowAck) ackTracker.cancelPendingAck();
    },

    install() {
      wsProxy.install();
      fetchProxy.install();
    },

    uninstall() {
      fetchProxy.uninstall();
      wsProxy.uninstall();
      ackTracker.reset();
      steeredAt.clear();
      suppressedIntermediates.length = 0;
      onMidTurnMessage = undefined;
      armed = undefined;
      for (const s of sockets) {
        s.closed = true;
        for (const [, p] of s.pendingActions) {
          clearTimeout(p.timer);
          p.resolve({ status: "failed", retcode: -1, data: null });
        }
        s.pendingActions.clear();
        s.loginEchoes.clear();
      }
      sockets.clear();
      selfIdsByOrigin.clear();
      httpBasesByOrigin.clear();
    },

    get installed() {
      return isInstalled();
    },

    getActiveTarget() {
      return ackTracker.activeTarget;
    },

    setMidTurnHandler(handler: MidTurnOneBotHandler | undefined) {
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
      ackTracker.beginTurn(promptHint);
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
      ackTracker.endTurn();
    },

    attachSocket(socket: WebSocket): () => void {
      const hooks = createSocketHooks({
        url: socket.url || "ws://127.0.0.1/",
        sendRaw: (data: string) => origSend(data),
        dispatchInbound: (data: string) => {
          socket.dispatchEvent(new MessageEvent("message", { data }));
        },
        getReadyState: () => socket.readyState,
      });

      const origSend = socket.send.bind(socket);
      socket.send = ((data: string | ArrayBufferLike | Blob | ArrayBufferView) => {
        if (typeof data === "string") {
          const verdict = hooks.onClientFrame(data);
          if (verdict === "consume") return;
        }
        origSend(data);
      }) as typeof socket.send;

      const onMsg = (ev: Event) => {
        const msg = ev as MessageEvent;
        if (hooks.onServerFrame(msg.data) === "consume") {
          ev.stopImmediatePropagation();
        }
      };
      const onClose = (ev: Event) => {
        const ce = ev as CloseEvent;
        hooks.onClose?.(ce.code ?? 1000, ce.reason ?? "");
      };

      socket.addEventListener("message", onMsg);
      socket.addEventListener("close", onClose);
      return () => {
        socket.send = origSend;
        socket.removeEventListener("message", onMsg);
        socket.removeEventListener("close", onClose);
        hooks.onClose?.(1000, "detached");
      };
    },
  };
}
