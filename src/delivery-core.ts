/**
 * Platform-neutral chat delivery core for pi-poke-style.
 *
 * Baseline: a chat surface that only pushes messages over simple HTTP —
 * one message per send, no typing indicator, no draft preview. Split the
 * reply into bubbles, pause briefly before each, send them one by one.
 *
 * Platform adapters (see src/platforms/) may add optional enhancements such as
 * Telegram draft reveals or typing actions. Those must never be required for
 * correct delivery on a plain push transport.
 */

import { toBubbles, type BubbleOptions } from "./bubbles.ts";

/** Pause before each bubble on every platform (Telegram and plain HTTP alike). */
export const BUBBLE_PAUSE_MS = 450;

export const ACK_PHRASES_ZH = ["我去看看", "我查一下", "稍等，我看看", "我看一下", "稍等，我查查"] as const;
export const ACK_PHRASES_EN = ["Let me check", "One sec, I'll take a look", "Let me have a look"] as const;

export interface ChatCapabilities {
  /** Platform can show a live draft / partial message the user sees. */
  drafts: boolean;
  /** Platform can show a typing / composing indicator. */
  typingIndicator: boolean;
}

/** Plain HTTP push: one message per send, nothing else. */
export const PLAIN_PUSH_CAPABILITIES: ChatCapabilities = {
  drafts: false,
  typingIndicator: false,
};

export interface OutgoingBubble {
  text: string;
  /** Milliseconds to wait before sending this bubble. */
  pauseBeforeMs: number;
}

/**
 * Minimal sink every platform must implement. One call = one user-visible message.
 */
export interface MessageSink {
  sendMessage(text: string): Promise<void>;
}

/**
 * Optional enhancements. Adapters that lack drafts/typing leave these undefined.
 */
export interface EnhancedMessageSink extends MessageSink {
  /** Show a non-empty draft/partial. Never called with empty or "..."/"…". */
  showDraft?(text: string): Promise<boolean>;
  /** Best-effort typing indicator; ignored on plain push. */
  showTyping?(): Promise<void>;
}

/** Split an assistant reply into outbound bubbles (shared across platforms). */
export function splitReplyBubbles(text: string, options?: BubbleOptions): string[] {
  return toBubbles(text, options);
}

/** Plan pauses for a plain-push or enhanced delivery: pause before every bubble. */
export function planBubbleDelivery(bubbles: string[], pauseMs: number = BUBBLE_PAUSE_MS): OutgoingBubble[] {
  return bubbles
    .map((b) => b.trim())
    .filter(Boolean)
    .map((text) => ({ text, pauseBeforeMs: pauseMs }));
}

export function pickAckPhrase(
  userText: string,
  options?: { lastPhrase?: string; randomFn?: () => number },
): string {
  const cjk = /[\u3400-\u9fff]/.test(userText);
  const latin = /[A-Za-z]/.test(userText);
  const pool = !cjk && latin ? ACK_PHRASES_EN : ACK_PHRASES_ZH;
  const last = options?.lastPhrase ?? "";
  const choices = pool.filter((p) => p !== last);
  const list = choices.length > 0 ? choices : [...pool];
  const randomFn = options?.randomFn ?? Math.random;
  return list[Math.min(list.length - 1, Math.floor(randomFn() * list.length))]!;
}

/**
 * Send bubbles one by one with the planned pause. Optional draft reveal runs
 * only when the sink exposes showDraft and capabilities.drafts is true.
 * Never sends empty or literal "..." / "…" drafts.
 */
export async function deliverBubbles(
  sink: EnhancedMessageSink,
  bubbles: string[],
  options?: {
    capabilities?: ChatCapabilities;
    pauseMs?: number;
    sleepFn?: (ms: number) => Promise<void>;
    /** Growing prefixes for an optional draft reveal (Telegram). */
    revealPrefixes?: (bubble: string) => string[];
    revealStepMs?: number;
  },
): Promise<void> {
  const caps = options?.capabilities ?? PLAIN_PUSH_CAPABILITIES;
  const sleepFn = options?.sleepFn ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const planned = planBubbleDelivery(bubbles, options?.pauseMs ?? BUBBLE_PAUSE_MS);
  const reveal = caps.drafts ? options?.revealPrefixes : undefined;
  const stepMs = options?.revealStepMs ?? 110;

  for (const item of planned) {
    if (caps.typingIndicator && sink.showTyping) {
      try {
        await sink.showTyping();
      } catch {
        /* optional */
      }
    }
    await sleepFn(item.pauseBeforeMs);
    if (reveal && sink.showDraft) {
      for (const prefix of reveal(item.text)) {
        const trimmed = prefix.trim();
        if (!trimmed || trimmed === "..." || trimmed === "…") continue;
        const ok = await sink.showDraft(prefix);
        if (!ok) break;
        await sleepFn(stepMs);
      }
    }
    await sink.sendMessage(item.text);
  }
}
