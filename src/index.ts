/**
 * pi-poke-style — Poke-inspired chat tone for the Pi coding agent.
 *
 * Layers:
 * 1. before_agent_start — inject style section + live user-style hints (+ prior lint feedback)
 * 2. message_end — lint assistant prose; stash issues for the next turn
 * 3. registerMarkdownTransformer — optional visual bubble separators in the TUI
 * 4. /poke on|off|status|bubbles — session controls
 *
 * Telegram: style injection works with any bridge that prefixes inbound with
 * "[telegram]". True multi-bubble sending needs the companion package under
 * integrations/pi-telegram-poke (a delivery fork of badlogic/pi-telegram).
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

  const refreshTransformer = (): void => {
    if (config.enabled && config.terminalBubbles) {
      pi.registerMarkdownTransformer(terminalBubbleTransform, {
        messageTypes: ["assistant"],
      });
    } else {
      // Replace with identity so prior transformer is cleared
      pi.registerMarkdownTransformer((md) => md, { messageTypes: ["assistant"] });
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    config = await loadConfig();
    previousIssues = [];
    lastUserFeatures = undefined;
    refreshTransformer();
    setStatus(ctx, config.enabled ? "poke on" : "poke off");
  });

  pi.registerCommand("poke", {
    description: "Poke-style tone: /poke on|off|status|bubbles",
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim().toLowerCase();
      if (!arg || arg === "status") {
        ctx.ui.notify(
          `poke-style: ${config.enabled ? "on" : "off"}; terminal bubbles: ${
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
        await saveConfig(config);
        refreshTransformer();
        setStatus(ctx, "poke off");
        ctx.ui.notify("poke-style disabled", "info");
        return;
      }
      if (arg === "bubbles" || arg === "bubbles on") {
        config.terminalBubbles = true;
        await saveConfig(config);
        refreshTransformer();
        ctx.ui.notify("terminal bubbles on", "info");
        return;
      }
      if (arg === "bubbles off") {
        config.terminalBubbles = false;
        await saveConfig(config);
        refreshTransformer();
        ctx.ui.notify("terminal bubbles off", "info");
        return;
      }
      ctx.ui.notify("usage: /poke on|off|status|bubbles|bubbles off", "warning");
    },
  });

  pi.on("before_agent_start", async (event) => {
    if (!config.enabled) {
      if (event.systemPromptOptions?.sections) {
        delete event.systemPromptOptions.sections.poke_style;
      }
      return;
    }

    const prompt =
      "prompt" in event && typeof event.prompt === "string" ? event.prompt : undefined;
    lastUserFeatures = featuresFromPrompt(prompt);
    const telegram = isTelegramPrompt(prompt);

    const section = buildStyleSection({
      features: lastUserFeatures,
      previousIssues,
      telegram,
    });

    if (!event.systemPromptOptions.sections) {
      event.systemPromptOptions.sections = {};
    }
    event.systemPromptOptions.sections.poke_style = section;

    // Clear spent feedback so it only applies once
    previousIssues = [];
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
    if (message.stopReason === "error" || message.stopReason === "aborted") return;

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

    // Optional severe-path rewrite is intentionally off by default:
    // rewriting coding replies with a second model needs an API key and
    // can hurt fidelity. Enable later via config.rewriteOnSevere if desired.
    return undefined;
  });
}
