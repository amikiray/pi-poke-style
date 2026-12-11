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
 * Telegram: works with stock badlogic/pi-telegram. Multi-bubble sending observes
 * Bot API traffic (see telegram-bubbles-fetch.ts): rewrites draft finals,
 * message-mode finals (including when the preview already shows the final text),
 * and >4096 chunked sends — without forking or replacing pi-telegram. Terminal
 * bubbles always work locally.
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

export default function pokeStyleExtension(pi: ExtensionAPI): void {
  let config: PokeConfig = {
    enabled: true,
    terminalBubbles: true,
    rewriteOnSevere: false,
  };
  let previousIssues: LintIssue[] = [];
  let lastUserFeatures:
    | ReturnType<typeof featuresFromPrompt>
    | undefined;
  let lastTurnWasTelegram = false;

  const telegramBubbles: TelegramBubbleController = createTelegramBubbleFetch();

  const syncTelegramFetch = (): void => {
    if (config.enabled && config.terminalBubbles) {
      telegramBubbles.install();
    } else {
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
    telegramBubbles.disarm();
    refreshTransformer();
    setStatus(ctx, config.enabled ? "poke on" : "poke off");
  });

  pi.on("session_shutdown", async () => {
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
      telegramBubbles.beginOtherTurn();
      if (options.sections) delete options.sections[POKE_SECTION];
      // If a prior handler forced the prompt and somehow included our block, strip it.
      if (options.forceSystemPrompt && options.forceSystemPrompt.includes(POKE_OPEN)) {
        return { systemPrompt: stripPokeSection(options.forceSystemPrompt) };
      }
      return;
    }

    // Custom turns may omit `prompt` — never assume it exists.
    const prompt =
      "prompt" in event && typeof (event as { prompt?: unknown }).prompt === "string"
        ? (event as { prompt: string }).prompt
        : undefined;
    lastUserFeatures = featuresFromPrompt(prompt);
    lastTurnWasTelegram = isTelegramPrompt(prompt);
    telegramBubbles.disarm();
    if (lastTurnWasTelegram && config.terminalBubbles) {
      telegramBubbles.beginTelegramTurn();
    } else {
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

    // Pi ignores sections when forceSystemPrompt is set. If an earlier extension
    // (e.g. pi-telegram) already forced the prompt, append our block there too.
    if (options.forceSystemPrompt !== undefined) {
      return {
        systemPrompt: mergePokeIntoForcedPrompt(event.systemPrompt, section),
      };
    }
  });

  // Slow Telegram turns that start using tools get one short acknowledgement
  // bubble ("我去看看") if nothing of the reply is visible after ~3 s.
  pi.on("tool_execution_start", async () => {
    if (!config.enabled || !config.terminalBubbles || !lastTurnWasTelegram) return;
    telegramBubbles.noteToolStart();
  });

  pi.on("agent_end", async () => {
    telegramBubbles.endTurn();
  });

  pi.on("agent_settled", async () => {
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

    // Arm fetch wrap before pi-telegram's agent_end finalizes delivery.
    if (config.terminalBubbles && lastTurnWasTelegram && telegramBubbles.installed) {
      telegramBubbles.arm(text);
    } else {
      telegramBubbles.disarm();
    }

    return undefined;
  });
}
