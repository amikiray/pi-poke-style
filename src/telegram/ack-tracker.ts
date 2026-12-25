import {
  awaitWithTimeout,
  pickAckPhrase as pickAckPhraseCore,
} from "../delivery-core.ts";
import { stripTelegramEnvelope } from "../style.ts";
import { telegramMessageHasMedia } from "../telegram-steer.ts";
import { asChatId, norm } from "./chunks.ts";
import type { FetchFn } from "./fetch-proxy.ts";
import type { TelegramRouteMetadata } from "./metadata.ts";

const INCOMING_TTL_MS = 10 * 60 * 1000;
const MAX_INCOMING = 20;

interface IncomingMsg {
  chatId: number;
  token: string;
  at: number;
  text: string;
  mediaGroupId?: string;
  threadFields: Record<string, unknown>;
}

interface AckTurn {
  token: string;
  chatId: number;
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
  threadFields: Record<string, unknown>;
  timer?: ReturnType<typeof setTimeout>;
}

export interface AckTrackerOptions {
  baseFetch: FetchFn;
  sleepFn?: (ms: number) => Promise<void>;
  ackDelayMs: number;
  ackFetchTimeoutMs: number;
  ackWaitCapMs: number;
  nowFn: () => number;
  randomFn: () => number;
  isInstalled: () => boolean;
  isAckEnabled: () => boolean;
}

export class AckTracker {
  private readonly opts: AckTrackerOptions;
  private readonly incoming: IncomingMsg[] = [];
  private ackTurn: AckTurn | undefined;
  private ackSending: Promise<void> | undefined;
  private lastAckPhrase = "";
  private historyMerged = false;

  constructor(opts: AckTrackerOptions) {
    this.opts = opts;
  }

  get activeChatId(): number | undefined {
    if (!this.ackTurn || this.ackTurn.ended || this.ackTurn.awaitingChat) return undefined;
    return this.ackTurn.chatId;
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

  recordInboundUpdates(
    token: string,
    updates: unknown[],
    steeredIndexSet: Set<number>,
  ): void {
    const at = this.opts.nowFn();
    this.pruneIncoming(at);

    for (let i = 0; i < updates.length; i++) {
      if (steeredIndexSet.has(i)) continue;
      const u = updates[i] as Record<string, any> | null;
      const m = u?.message as Record<string, any> | undefined;
      if (!m || !m.chat || m.chat.type !== "private" || m.from?.is_bot) continue;
      const chatId = asChatId(m.chat.id);
      if (chatId === undefined) continue;

      const text = String(m.text ?? m.caption ?? "").trim();
      const lower = text.toLowerCase();
      if (lower === "stop" || lower === "/stop") {
        this.historyMerged = true;
        if (this.ackTurn && this.ackTurn.chatId === chatId) this.endTurn();
        continue;
      }
      if (text.startsWith("/")) {
        continue;
      }

      const mediaGroupId =
        typeof m.media_group_id === "string" && m.media_group_id ? m.media_group_id : undefined;
      if (
        mediaGroupId &&
        this.incoming.some((x) => x.mediaGroupId === mediaGroupId && x.chatId === chatId)
      ) {
        continue;
      }

      if (!text && !telegramMessageHasMedia(m)) continue;

      const threadFields: Record<string, unknown> = {};
      if (m.message_thread_id !== undefined) threadFields.message_thread_id = m.message_thread_id;
      if (m.business_connection_id !== undefined) {
        threadFields.business_connection_id = m.business_connection_id;
      }

      this.incoming.push({ chatId, token, at, text, mediaGroupId, threadFields });
    }

    while (this.incoming.length > MAX_INCOMING) this.incoming.shift();
  }

  beginTelegramTurn(promptHint?: string): void {
    this.endTurn();
    if (!this.opts.isInstalled()) return;

    const now = this.opts.nowFn();
    this.pruneIncoming(now);

    let msg: IncomingMsg | undefined;
    let matchedExact = false;

    if (this.historyMerged) {
      msg = this.incoming.length > 0 ? this.incoming[this.incoming.length - 1] : undefined;
      this.incoming.length = 0;
      this.historyMerged = false;
    } else if (promptHint !== undefined) {
      const cleanedHint = norm(stripTelegramEnvelope(promptHint));
      if (cleanedHint) {
        const exactIdx = this.incoming.findIndex(
          (item) => item.text && norm(item.text) === cleanedHint,
        );
        if (exactIdx >= 0) {
          msg = this.incoming[exactIdx];
          this.incoming.splice(exactIdx, 1);
          matchedExact = true;
        } else {
          // Fallback to longest non-trivial substring match, kept speculative so latchOutboundChat can correct.
          let bestIdx = -1;
          let bestLen = 0;
          for (let i = 0; i < this.incoming.length; i++) {
            const itemNorm = norm(this.incoming[i]!.text);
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
      if (!msg) {
        msg = this.incoming.shift();
      }
    } else {
      msg = this.incoming.shift();
    }

    if (!msg) {
      this.ackTurn = {
        token: "",
        chatId: 0,
        arrivedAt: now,
        userText: "",
        toolStarted: false,
        activeTools: 0,
        visible: false,
        ackSent: false,
        ended: false,
        awaitingChat: true,
        noInboundObserved: true,
        threadFields: {},
      };
      return;
    }

    this.ackTurn = {
      token: msg.token,
      chatId: msg.chatId,
      arrivedAt: msg.at,
      userText: msg.text,
      toolStarted: false,
      activeTools: 0,
      visible: false,
      ackSent: false,
      ended: false,
      speculative: !matchedExact,
      threadFields: msg.threadFields,
    };
  }

  beginOtherTurn(): void {
    this.endTurn();
  }

  latchOutboundChat(token: string, chatId: number, meta?: TelegramRouteMetadata): void {
    const t = this.ackTurn;
    if (!t || t.ended) return;
    if (t.awaitingChat) {
      t.token = token;
      t.chatId = chatId;
      t.awaitingChat = false;
      if (meta?.draft) t.threadFields = { ...meta.draft, ...t.threadFields };
      return;
    }
    if (t.chatId !== chatId && t.speculative && !t.ackSent) {
      this.clearTimer(t);
      t.token = token;
      t.chatId = chatId;
      t.speculative = false;
      t.noInboundObserved = true;
      t.threadFields = { ...meta?.draft };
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
      !t.token
    ) {
      return;
    }
    t.visible = true;
    this.clearTimer(t);
    const token = t.token;
    const chatId = t.chatId;
    const threadFields = { ...t.threadFields };
    const prev = this.ackSending ?? Promise.resolve();
    const p = prev
      .catch(() => {})
      .then(async () => {
        if (t.ended || !this.opts.isInstalled()) return;
        try {
          await this.opts.baseFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ...threadFields,
              chat_id: chatId,
              text,
            }),
            signal: AbortSignal.timeout(this.opts.ackFetchTimeoutMs),
          });
        } catch {}
      });
    this.ackSending = p;
    void p.finally(() => {
      if (this.ackSending === p) this.ackSending = undefined;
    });
  }

  noteVisible(chatId: number): void {
    const t = this.ackTurn;
    if (t && !t.awaitingChat && t.chatId === chatId && !t.visible) {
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

  private clearTimer(t: AckTurn | undefined): void {
    if (t?.timer) {
      clearTimeout(t.timer);
      t.timer = undefined;
    }
  }

  private ackStillWanted(t: AckTurn): boolean {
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
      !!t.token
    );
  }

  private scheduleAck(t: AckTurn): void {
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

  private async sendAck(t: AckTurn): Promise<void> {
    if (!this.ackStillWanted(t)) return;
    if (this.opts.nowFn() - t.arrivedAt < this.opts.ackDelayMs) {
      this.scheduleAck(t);
      return;
    }
    t.ackSent = true;
    const text = pickAckPhraseCore(t.userText, {
      lastPhrase: this.lastAckPhrase,
      randomFn: this.opts.randomFn,
    });
    this.lastAckPhrase = text;
    try {
      await this.opts.baseFetch(`https://api.telegram.org/bot${t.token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...t.threadFields,
          chat_id: t.chatId,
          text,
        }),
        signal: AbortSignal.timeout(this.opts.ackFetchTimeoutMs),
      });
    } catch {
      // Best-effort acknowledgement
    }
  }
}
