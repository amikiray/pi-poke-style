/**
 * pi-poke-style — Poke-inspired chat tone for the Pi coding agent.
 *
 * Layers:
 * 1. before_agent_start — inject style via sections.poke_style; if another
 *    extension already set forceSystemPrompt (e.g. badlogic/pi-telegram), append
 *    the same content to the forced prompt so load order does not matter.
 * 2. message_end — lint assistant prose; stash issues for the next turn;
 *    arm optional Telegram multi-bubble fetch wrap for stock pi-telegram.
 * 3. registerMarkdownTransformer — optional visual bubble separators in the TUI
 * 4. /poke on|off|status|bubbles — session controls
 *
 * Telegram: works with stock badlogic/pi-telegram and @llblab/pi-telegram.
 * Multi-bubble sending observes Bot API traffic (see telegram-bubbles-fetch.ts).
 * Mid-turn messages are steered into the active Pi run without reactions/emoji
 * (see telegram-steer.ts / telegram-llblab.ts).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig, saveConfig, type PokeConfig } from "./config.ts";
import { terminalBubbleTransform } from "./display.ts";
import { lintReply, type LintIssue } from "./lint.ts";
import {
  buildStyleSection,
  featuresFromPrompt,
  isTelegramPrompt,
} from "./style.ts";
import { createTelegramBubbleFetch, type TelegramBubbleController } from "./telegram-bubbles-fetch.ts";
import {
  extractPrivateUserText,
  registerLlblabUpdateHandler,
} from "./telegram-llblab.ts";
import {
  formatTelegramSteerPrompt,
  fingerprintTelegramPrompt,
  telegramMessageHasMedia,
} from "./telegram-steer.ts";

const POKE_SECTION = "poke_style";
const POKE_OPEN = `<${POKE_SECTION}>`;
const POKE_CLOSE = `</${POKE_SECTION}>`;

function wrapPokeSection(body: string): string {
  return `${POKE_OPEN}\n${body}\n${POKE_CLOSE}`;
}

/** Remove a previously appended poke_style block from a forced system prompt. */
export function stripPokeSection(systemPrompt: string): string {
  const start = systemPrompt.indexOf(POKE_OPEN);
  if (start < 0) return systemPrompt;
  const end = systemPrompt.indexOf(POKE_CLOSE, start);
  if (end < 0) return systemPrompt;
  const before = systemPrompt.slice(0, start).trimEnd();
  const after = systemPrompt.slice(end + POKE_CLOSE.length).trimStart();
  return [before, after].filter(Boolean).join("\n\n");
}

/** Insert or replace poke_style in a forced system prompt string. */
export function mergePokeIntoForcedPrompt(systemPrompt: string, sectionBody: string): string {
  const stripped = stripPokeSection(systemPrompt);
  const block = wrapPokeSection(sectionBody);
  return stripped.trimEnd() + "\n\n" + block;
}

function assistantText(message: { role?: string; content?: unknown }): string {
  if (!message || message.role !== "assistant") return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text?: string } => !!b && typeof b === "object")
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
}

function setStatus(ctx: ExtensionContext, text: string): void {
  try {
    ctx.ui.setStatus?.("poke-style", text);
  } catch {
    // older pi builds may not have setStatus
  }
}

const BRIDGE_COMMANDS = new Set(["stop", "/stop", "/status", "/compact", "/help", "/start"]);

export default function pokeStyleExtension(pi: ExtensionAPI): void {
  let config: PokeConfig = {
    enabled: true,
    terminalBubbles: true,
    rewriteOnSevere: false,
  };
  let previousIssues: LintIssue[] = [];
  let lastUserFeatures: ReturnType<typeof featuresFromPrompt> | undefined;
  let lastTurnWasTelegram = false;
  /** True from a Telegram before_agent_start until agent_settled / shutdown. */
  let telegramTurnBusy = false;
  let unregisterUpdateHandler: (() => void) | undefined;

  const telegramBubbles: TelegramBubbleController = createTelegramBubbleFetch();

  /**
   * Inject mid-turn text into the active Pi run. Returns true only when the
   * message was (or already had been) steered. Callers must not consume/neuter
   * the Telegram update unless this returns true — otherwise the bridge never
   * sees it and the user gets no answer.
   *
   * Only safe while a Telegram turn is busy: deliverAs "steer" while idle
   * starts a brand-new Pi run that llblab/badlogic did not open, so their
   * reply delivery context is missing and Telegram stays silent.
   */
  const steerMidTurn = (text: string): boolean => {
    const content = formatTelegramSteerPrompt(text);
    const fp = fingerprintTelegramPrompt(content);
    if (telegramBubbles.wasSteered(fp)) return true;
    if (!telegramTurnBusy) return false;
    try {
      pi.sendUserMessage(content, { deliverAs: "steer" });
      telegramBubbles.noteSteered(fp);
      return true;
    } catch {
      // Pi may reject if the run already ended; leave the update for the bridge.
      return false;
    }
  };

  const syncMidTurnHandler = (): void => {
    if (!config.enabled || !config.terminalBubbles) {
      telegramBubbles.setMidTurnHandler(undefined);
      return;
    }
    telegramBubbles.setMidTurnHandler((msg) => {
      // Return value is observed by the fetch wrap (neuter only on success).
      return steerMidTurn(msg.text);
    });
  };

  const syncUpdateHandler = (): void => {
    unregisterUpdateHandler?.();
    unregisterUpdateHandler = undefined;
    if (!config.enabled || !config.terminalBubbles) return;
    // llblab polls through this registry. When the https transport bypasses
    // global fetch, consume+steer here is the only way to avoid the default queue.
    unregisterUpdateHandler = registerLlblabUpdateHandler((update) => {
      if (!telegramTurnBusy || !config.enabled || !config.terminalBubbles) return "pass";
      const extracted = extractPrivateUserText(update);
      if (!extracted) return "pass";
      const activeChat = telegramBubbles.getActiveChatId();
      if (activeChat === undefined || extracted.chatId !== activeChat) return "pass";
      if (telegramMessageHasMedia(extracted.message)) return "pass";
      const lower = extracted.text.toLowerCase();
      if (BRIDGE_COMMANDS.has(lower) || extracted.text.startsWith("/")) return "pass";
      const fp = fingerprintTelegramPrompt(formatTelegramSteerPrompt(extracted.text));
      if (telegramBubbles.wasSteered(fp)) {
        // Fetch wrap already steered; consume so llblab never queues a duplicate.
        return "consume";
      }
      // Consume only after a successful steer. A failed steer must "pass" so
      // llblab can queue the message instead of dropping it forever.
      return steerMidTurn(extracted.text) ? "consume" : "pass";
    });
  };

  const syncTelegramFetch = (): void => {
    if (config.enabled && config.terminalBubbles) {
      telegramBubbles.install();
      syncMidTurnHandler();
      syncUpdateHandler();
    } else {
      telegramBubbles.setMidTurnHandler(undefined);
      unregisterUpdateHandler?.();
      unregisterUpdateHandler = undefined;
      telegramBubbles.uninstall();
    }
  };

  const refreshTransformer = (): void => {
    if (config.enabled && config.terminalBubbles) {
      pi.registerMarkdownTransformer(terminalBubbleTransform, {
        messageTypes: ["assistant"],
      });
    } else {
      pi.registerMarkdownTransformer((md) => md, { messageTypes: ["assistant"] });
    }
    syncTelegramFetch();
  };

  pi.on("session_start", async (_event, ctx) => {
    config = await loadConfig();
    previousIssues = [];
    lastUserFeatures = undefined;
    lastTurnWasTelegram = false;
    telegramTurnBusy = false;
    telegramBubbles.disarm();
    refreshTransformer();
    setStatus(ctx, config.enabled ? "poke on" : "poke off");
  });

  pi.on("session_shutdown", async () => {
    telegramTurnBusy = false;
    unregisterUpdateHandler?.();
    unregisterUpdateHandler = undefined;
    telegramBubbles.disarm();
    telegramBubbles.endTurn();
    telegramBubbles.uninstall();
  });

  pi.registerCommand("poke", {
    description: "Poke-style tone: /poke on|off|status|bubbles",
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim().toLowerCase();
      if (!arg || arg === "status") {
        ctx.ui.notify(
          `poke-style: ${config.enabled ? "on" : "off"}; bubbles (terminal + telegram fetch): ${
            config.terminalBubbles ? "on" : "off"
          }; pending lint issues: ${previousIssues.length}`,
          "info",
        );
        return;
      }
      if (arg === "on") {
        config.enabled = true;
        await saveConfig(config);
        refreshTransformer();
        setStatus(ctx, "poke on");
        ctx.ui.notify("poke-style enabled", "info");
        return;
      }
      if (arg === "off") {
        config.enabled = false;
        telegramTurnBusy = false;
        telegramBubbles.endTurn();
        await saveConfig(config);
        telegramBubbles.disarm();
        refreshTransformer();
        setStatus(ctx, "poke off");
        ctx.ui.notify("poke-style disabled", "info");
        return;
      }
      if (arg === "bubbles" || arg === "bubbles on") {
        config.terminalBubbles = true;
        await saveConfig(config);
        refreshTransformer();
        ctx.ui.notify("bubbles on (terminal + telegram fetch wrap)", "info");
        return;
      }
      if (arg === "bubbles off") {
        config.terminalBubbles = false;
        telegramTurnBusy = false;
        telegramBubbles.endTurn();
        await saveConfig(config);
        telegramBubbles.disarm();
        refreshTransformer();
        ctx.ui.notify("bubbles off", "info");
        return;
      }
      ctx.ui.notify("usage: /poke on|off|status|bubbles|bubbles off", "warning");
    },
  });

  pi.on("before_agent_start", async (event) => {
    const options = event.systemPromptOptions;
    if (!options) return;

    if (!config.enabled) {
      telegramTurnBusy = false;
      telegramBubbles.beginOtherTurn();
      if (options.sections) delete options.sections[POKE_SECTION];
      if (options.forceSystemPrompt && options.forceSystemPrompt.includes(POKE_OPEN)) {
        return { systemPrompt: stripPokeSection(options.forceSystemPrompt) };
      }
      return;
    }

    const prompt =
      "prompt" in event && typeof (event as { prompt?: unknown }).prompt === "string"
        ? (event as { prompt: string }).prompt
        : undefined;
    lastUserFeatures = featuresFromPrompt(prompt);
    lastTurnWasTelegram = isTelegramPrompt(prompt);
    telegramBubbles.disarm();
    if (lastTurnWasTelegram && config.terminalBubbles) {
      telegramTurnBusy = true;
      telegramBubbles.beginTelegramTurn();
    } else {
      telegramTurnBusy = false;
      telegramBubbles.beginOtherTurn();
    }

    const section = buildStyleSection({
      features: lastUserFeatures,
      previousIssues,
      telegram: lastTurnWasTelegram,
    });

    if (!options.sections) options.sections = {};
    options.sections[POKE_SECTION] = section;
    previousIssues = [];

    if (options.forceSystemPrompt !== undefined) {
      return {
        systemPrompt: mergePokeIntoForcedPrompt(event.systemPrompt, section),
      };
    }
  });

  pi.on("tool_execution_start", async () => {
    if (!config.enabled || !config.terminalBubbles || !lastTurnWasTelegram) return;
    telegramBubbles.noteToolStart();
  });

  pi.on("agent_end", async () => {
    // Streaming has ended: further "steer" would start a new run without the
    // bridge's delivery context. Clear busy so mid-turn updates fall through to
    // llblab's normal queue instead of being consumed — but keep the ack/active
    // chat latch until agent_settled so outbound rich/plain delivery in the send
    // window can still noteVisible and latchActiveChat.
    telegramTurnBusy = false;
  });

  // llblab starts the next default-lane item from agent_settled once Pi is idle.
  // Outbound sendRichMessage / sendMessage usually lands before this; clearing
  // the turn here (not at agent_end) preserves active chat during delivery.
  pi.on("agent_settled", async () => {
    telegramTurnBusy = false;
    telegramBubbles.endTurn();
  });

  pi.on("message_end", async (event, ctx) => {
    if (!config.enabled) return;
    const message = event.message as {
      role?: string;
      stopReason?: string;
      errorMessage?: string;
      content?: unknown;
    };
    if (message.role !== "assistant") return;
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      telegramTurnBusy = false;
      telegramBubbles.disarm();
      telegramBubbles.endTurn();
      return;
    }

    const text = assistantText(message);
    if (!text.trim()) return;

    const issues = lintReply(text, {
      userHadEmoji: lastUserFeatures?.hasEmoji,
      userLength: lastUserFeatures?.length,
      userIsShort: lastUserFeatures?.isShort,
    });
    previousIssues = issues;

    if (issues.length > 0) {
      setStatus(ctx, `poke lint ${issues.length}`);
    } else {
      setStatus(ctx, "poke on");
    }

    if (config.terminalBubbles && lastTurnWasTelegram && telegramBubbles.installed) {
      telegramBubbles.arm(text);
    } else {
      telegramBubbles.disarm();
    }

    return undefined;
  });
}
