import { awaitWithTimeout, pickAckPhrase } from "../delivery-core.ts";
import { parseOneBotEnvelopeRoute, stripOneBotEnvelope } from "../envelope.ts";
import type { OneBotFeatureConfig } from "../platforms/types.ts";
import { norm } from "../telegram/chunks.ts";
import { conversationKey, type OneBotConversationRoute } from "./segments.ts";
import { isOneBotInboundAllowed, type ExtractedOneBotInbound } from "./steer.ts";

const INCOMING_TTL_MS = 10 * 60 * 1000;
const MAX_INCOMING = 30;

interface IncomingOneBotMsg {
  route: OneBotConversationRoute;
  conversationKey: string;
  senderId: string;
  originKey: string;
  at: number;
  text: string;
}

interface OneBotAckTurn {
  originKey: string;
  route: OneBotConversationRoute;
  conversationKey: string;
  senderId?: string;
  tag: string;
  arrivedAt: number;
  userText: string;
  toolStarted: boolean;
  activeTools: number;
  visible: boolean;
  ackSent: boolean;
  ended: boolean;
  speculative?: boolean;
  awaitingChat?: boolean;
  noInboundObserved?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export interface ActiveOneBotTarget {
  conversationKey: string;
  route: OneBotConversationRoute;
  senderId?: string;
  tag: string;
}

export interface OneBotAckTrackerOptions {
  sendAckMessage: (
    originKey: string,
    route: OneBotConversationRoute,
    text: string,
  ) => Promise<void>;
  sleepFn?: (ms: number) => Promise<void>;
  ackDelayMs: number;
  ackWaitCapMs: number;
  nowFn: () => number;
  randomFn: () => number;
  isInstalled: () => boolean;
  isAckEnabled: () => boolean;
}

export class OneBotAckTracker {
  private readonly opts: OneBotAckTrackerOptions;
  private readonly incoming: IncomingOneBotMsg[] = [];
  private ackTurn: OneBotAckTurn | undefined;
  private ackSending: Promise<void> | undefined;
  private lastAckPhrase = "";
  private historyMerged = false;

  constructor(opts: OneBotAckTrackerOptions) {
    this.opts = opts;
  }

  get activeTarget(): ActiveOneBotTarget | undefined {
    const t = this.ackTurn;
    if (!t || t.ended || t.awaitingChat || !t.conversationKey) return undefined;
    return {
      conversationKey: t.conversationKey,
      route: t.route,
      senderId: t.senderId,
      tag: t.tag,
    };
  }

  get hasInFlightAck(): boolean {
    return this.ackSending !== undefined;
  }

  reset(): void {
    this.endTurn();
    this.incoming.length = 0;
    this.historyMerged = false;
  }

  cancelPendingAck(): void {
    this.clearTimer(this.ackTurn);
  }

  recordInbound(
    msg: ExtractedOneBotInbound,
    originKey: string,
    features: Pick<OneBotFeatureConfig, "groupRequireAt" | "allowedUsers" | "allowedGroups">,
  ): void {
    const at = this.opts.nowFn();
    this.pruneIncoming(at);

    if (!isOneBotInboundAllowed(msg, features)) return;

    const lower = msg.text.toLowerCase();
    if (lower === "stop" || lower === "/stop") {
      this.historyMerged = true;
      if (this.ackTurn && this.ackTurn.conversationKey === msg.conversationKey) {
        this.endTurn();
      }
      return;
    }
    if (msg.text.startsWith("/")) return;
    if (!msg.text && !msg.hasMedia) return;

    this.incoming.push({
      route: msg.route,
      conversationKey: msg.conversationKey,
      senderId: msg.senderId,
      originKey,
      at,
      text: msg.text,
    });

    while (this.incoming.length > MAX_INCOMING) this.incoming.shift();
  }

  beginTurn(promptHint?: string): void {
    this.endTurn();
    if (!this.opts.isInstalled()) return;

    const now = this.opts.nowFn();
    this.pruneIncoming(now);

    const routeHint = parseOneBotEnvelopeRoute(promptHint);
    const tag = routeHint?.tag ?? "onebot";
    const cleanedHint = promptHint !== undefined ? norm(stripOneBotEnvelope(promptHint)) : "";

    let msg: IncomingOneBotMsg | undefined;
    let matchedExact = false;

    const hasExplicitRoute = Boolean(
      routeHint?.groupId || routeHint?.userId || routeHint?.chatType,
    );

    const routeMatches = (item: IncomingOneBotMsg): boolean => {
      if (!routeHint) return true;
      if (routeHint.chatType && item.route.chatType !== routeHint.chatType) return false;
      if (routeHint.groupId && item.route.groupId !== routeHint.groupId) return false;
      if (routeHint.userId && item.senderId !== routeHint.userId) return false;
      return true;
    };

    if (this.historyMerged) {
      for (let i = this.incoming.length - 1; i >= 0; i--) {
        if (routeMatches(this.incoming[i]!)) {
          msg = this.incoming[i];
          break;
        }
      }
      if (!msg && !hasExplicitRoute && this.incoming.length > 0) {
        msg = this.incoming[this.incoming.length - 1];
      }
      if (msg) {
        for (let i = this.incoming.length - 1; i >= 0; i--) {
          if (this.incoming[i]!.conversationKey === msg.conversationKey) {
            this.incoming.splice(i, 1);
          }
        }
      } else if (!hasExplicitRoute) {
        this.incoming.length = 0;
      }
      this.historyMerged = false;
    } else if (promptHint !== undefined) {
      if (cleanedHint) {
        const exactIdx = this.incoming.findIndex(
          (item) => routeMatches(item) && item.text && norm(item.text) === cleanedHint,
        );
        if (exactIdx >= 0) {
          msg = this.incoming[exactIdx];
          this.incoming.splice(exactIdx, 1);
          matchedExact = true;
        } else {
          let bestIdx = -1;
          let bestLen = 0;
          for (let i = 0; i < this.incoming.length; i++) {
            const item = this.incoming[i]!;
            if (!routeMatches(item)) continue;
            const itemNorm = norm(item.text);
            if (itemNorm.length < 4) continue;
            if (cleanedHint.includes(itemNorm) && itemNorm.length > bestLen) {
              bestLen = itemNorm.length;
              bestIdx = i;
            }
          }
          if (bestIdx >= 0) {
            msg = this.incoming[bestIdx];
            this.incoming.splice(bestIdx, 1);
          }
        }
      }
      if (!msg && (routeHint?.groupId || routeHint?.userId)) {
        const idx = this.incoming.findIndex((item) => routeMatches(item));
        if (idx >= 0) {
          msg = this.incoming[idx];
          this.incoming.splice(idx, 1);
          matchedExact = true;
        }
      }
      if (!msg && !hasExplicitRoute) {
        msg = this.incoming.shift();
      }
    } else {
      msg = this.incoming.shift();
    }

    if (!msg) {
      const fallbackRoute: OneBotConversationRoute | undefined = routeHint?.groupId
        ? { chatType: "group", groupId: routeHint.groupId, userId: routeHint.userId }
        : routeHint?.userId
          ? { chatType: "private", userId: routeHint.userId }
          : undefined;
      this.ackTurn = {
        originKey: "",
        route: fallbackRoute ?? { chatType: "private" },
        conversationKey: fallbackRoute ? conversationKey(fallbackRoute) : "",
        senderId: routeHint?.userId,
        tag,
        arrivedAt: now,
        userText: cleanedHint,
        toolStarted: false,
        activeTools: 0,
        visible: false,
        ackSent: false,
        ended: false,
        awaitingChat: !fallbackRoute,
        noInboundObserved: true,
      };
      return;
    }

    this.ackTurn = {
      originKey: msg.originKey,
      route: msg.route,
      conversationKey: msg.conversationKey,
      senderId: msg.senderId,
      tag,
      arrivedAt: msg.at,
      userText: msg.text,
      toolStarted: false,
      activeTools: 0,
      visible: false,
      ackSent: false,
      ended: false,
      speculative: !matchedExact,
    };
  }

  beginOtherTurn(): void {
    this.endTurn();
  }

  latchOutbound(originKey: string, route: OneBotConversationRoute): void {
    const t = this.ackTurn;
    if (!t || t.ended) return;
    const key = conversationKey(route);
    if (t.awaitingChat) {
      t.originKey = originKey;
      t.route = route;
      t.conversationKey = key;
      t.awaitingChat = false;
      return;
    }
    if (!t.originKey && originKey && t.conversationKey === key) {
      t.originKey = originKey;
      return;
    }
    if (t.conversationKey !== key && t.speculative && !t.ackSent) {
      this.clearTimer(t);
      t.originKey = originKey;
      t.route = route;
      t.conversationKey = key;
      t.senderId = route.userId;
      t.speculative = false;
      t.noInboundObserved = true;
    }
  }

  noteToolStart(): void {
    const t = this.ackTurn;
    if (!t) return;
    t.toolStarted = true;
    t.activeTools++;
    this.scheduleAck(t);
  }

  noteToolEnd(): void {
    const t = this.ackTurn;
    if (!t) return;
    t.activeTools = Math.max(0, t.activeTools - 1);
    if (t.activeTools === 0) {
      this.clearTimer(t);
    }
  }

  sendProgressBubble(rawText: string): void {
    const text = rawText.trim();
    const t = this.ackTurn;
    if (
      !text ||
      !this.opts.isInstalled() ||
      !t ||
      t.ended ||
      t.awaitingChat ||
      t.noInboundObserved ||
      !t.conversationKey
    ) {
      return;
    }
    t.visible = true;
    this.clearTimer(t);
    const originKey = t.originKey;
    const route = { ...t.route };
    const prev = this.ackSending ?? Promise.resolve();
    const p = prev
      .catch(() => {})
      .then(async () => {
        if (t.ended || !this.opts.isInstalled()) return;
        try {
          await this.opts.sendAckMessage(originKey, route, text);
        } catch {}
      });
    this.ackSending = p;
    void p.finally(() => {
      if (this.ackSending === p) this.ackSending = undefined;
    });
  }

  noteVisible(convKey: string): void {
    const t = this.ackTurn;
    if (t && !t.awaitingChat && t.conversationKey === convKey && !t.visible) {
      t.visible = true;
      this.clearTimer(t);
    }
  }

  async awaitSettled(): Promise<void> {
    if (!this.ackSending) return;
    await awaitWithTimeout(this.ackSending, this.opts.ackWaitCapMs, this.opts.sleepFn);
  }

  endTurn(): void {
    if (this.ackTurn) {
      this.ackTurn.ended = true;
      this.clearTimer(this.ackTurn);
    }
    this.ackTurn = undefined;
  }

  private pruneIncoming(now: number): void {
    const cutoff = now - INCOMING_TTL_MS;
    while (this.incoming.length > 0 && this.incoming[0]!.at < cutoff) {
      this.incoming.shift();
    }
  }

  private clearTimer(t: OneBotAckTurn | undefined): void {
    if (t?.timer) {
      clearTimeout(t.timer);
      t.timer = undefined;
    }
  }

  private ackStillWanted(t: OneBotAckTurn): boolean {
    return (
      this.opts.isInstalled() &&
      this.opts.isAckEnabled() &&
      this.ackTurn === t &&
      !t.ended &&
      !t.ackSent &&
      !t.visible &&
      t.toolStarted &&
      t.activeTools > 0 &&
      !t.awaitingChat &&
      !t.noInboundObserved &&
      !!t.conversationKey
    );
  }

  private scheduleAck(t: OneBotAckTurn): void {
    if (t.timer || !this.ackStillWanted(t)) return;
    const wait = Math.max(0, t.arrivedAt + this.opts.ackDelayMs - this.opts.nowFn());
    t.timer = setTimeout(() => {
      t.timer = undefined;
      const prev = this.ackSending ?? Promise.resolve();
      const p = prev.catch(() => {}).then(() => this.sendAck(t));
      this.ackSending = p;
      void p.finally(() => {
        if (this.ackSending === p) this.ackSending = undefined;
      });
    }, wait);
    t.timer.unref?.();
  }

  private async sendAck(t: OneBotAckTurn): Promise<void> {
    if (!this.ackStillWanted(t)) return;
    if (this.opts.nowFn() - t.arrivedAt < this.opts.ackDelayMs) {
      this.scheduleAck(t);
      return;
    }
    t.ackSent = true;
    const text = pickAckPhrase(t.userText, {
      lastPhrase: this.lastAckPhrase,
      randomFn: this.opts.randomFn,
    });
    this.lastAckPhrase = text;
    try {
      await this.opts.sendAckMessage(t.originKey, t.route, text);
    } catch {
      // Best-effort acknowledgement
    }
  }
}
