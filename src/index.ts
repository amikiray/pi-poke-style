import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_POKE_CONFIG,
  loadConfig,
  saveConfig,
  type PokeConfig,
  type TelegramFeatureConfig,
} from "./config.ts";
import { terminalBubbleTransform } from "./display.ts";
import { lintReply, type LintIssue } from "./lint.ts";
import {
  isPersonaDisabled,
  listPersonas,
  resolvePersona,
  userPersonasDir,
} from "./personas.ts";
import {
  buildStyleSection,
  featuresFromPrompt,
  formatLocalTimeContext,
  isTelegramPrompt,
} from "./style.ts";
import {
  createTelegramBubbleFetch,
  type TelegramBubbleController,
} from "./telegram-bubbles-fetch.ts";
import {
  extractPrivateUserText,
  registerLlblabUpdateHandler,
} from "./telegram-llblab.ts";
import {
  formatTelegramSteerPrompt,
  steerIdentityKey,
  telegramMessageHasMedia,
} from "./telegram-steer.ts";

const POKE_SECTION = "poke_style";
const POKE_OPEN = `<${POKE_SECTION}>`;
const POKE_CLOSE = `</${POKE_SECTION}>`;
const STANDALONE_BLOCK_RE = /(?:^|\r?\n+)<poke_style>\r?\n[\s\S]*?\r?\n<\/poke_style>(?:\r?\n+|$)/g;

function wrapPokeSection(body: string): string {
  return `${POKE_OPEN}\n${body}\n${POKE_CLOSE}`;
}

export function stripPokeSection(systemPrompt: string): string {
  if (!systemPrompt.includes(POKE_OPEN)) return systemPrompt;
  const next = systemPrompt.replace(STANDALONE_BLOCK_RE, (match, offset, full: string) => {
    const atStart = offset === 0;
    const atEnd = offset + match.length === full.length;
    return atStart || atEnd ? "" : "\n\n";
  });
  return next === systemPrompt ? systemPrompt : next.trim();
}

export function mergePokeIntoForcedPrompt(systemPrompt: string, sectionBody: string): string {
  const stripped = stripPokeSection(systemPrompt);
  const block = wrapPokeSection(sectionBody);
  return stripped ? stripped.trimEnd() + "\n\n" + block : block;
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
    // Ignore on older Pi builds without setStatus
  }
}

function anyTelegramFeatureEnabled(tg: TelegramFeatureConfig): boolean {
  return tg.bubbles || tg.steer || tg.slowAck || tg.normalizePunctuation;
}

function formatActiveStatus(config: PokeConfig): string {
  if (!config.enabled) return "poke off";
  if (config.persona && !isPersonaDisabled(config.persona)) {
    const resolved = resolvePersona(config.persona);
    return resolved ? `poke: ${resolved.id}` : `poke: ${config.persona} (missing)`;
  }
  return "poke on";
}

function formatPersonaList(activeId: string | null): string {
  const personas = listPersonas();
  const resolved = activeId ? resolvePersona(activeId) : null;
  const activeLabel = !activeId
    ? "none (pure Poke)"
    : resolved
      ? `${resolved.id} (${resolved.displayName})`
      : `${activeId} (missing — falling back to pure Poke)`;

  const lines = [
    `Active persona: ${activeLabel}`,
    `Custom personas folder: ${userPersonasDir()}`,
  ];
  if (personas.length === 0) {
    lines.push("Available personas: (none found)");
  } else {
    lines.push("Available personas:");
    for (const p of personas) {
      const marker = activeId === p.id ? "*" : " ";
      const desc = p.description ? ` — ${p.description}` : "";
      lines.push(`${marker} ${p.id} (${p.displayName}, ${p.source})${desc}`);
    }
  }
  lines.push("Use `/poke persona <name>` to switch, or `/poke persona none` for pure Poke.");
  return lines.join("\n");
}

export interface PokeExtensionOptions {
  ackDelayMs?: number;
}

export default function pokeStyleExtension(
  pi: ExtensionAPI,
  extOptions?: PokeExtensionOptions,
): void {
  let config: PokeConfig = {
    ...DEFAULT_POKE_CONFIG,
    telegram: { ...DEFAULT_POKE_CONFIG.telegram },
  };
  let previousIssues: LintIssue[] = [];
  let lastUserFeatures: ReturnType<typeof featuresFromPrompt> | undefined;
  let lastTurnWasTelegram = false;
  let telegramTurnBusy = false;
  let sessionTimeZone: string | undefined;
  let unregisterUpdateHandler: (() => void) | undefined;

  const telegramBubbles: TelegramBubbleController = createTelegramBubbleFetch({
    ackDelayMs: extOptions?.ackDelayMs,
  });

  const steerMidTurn = (opts: {
    chatId: number;
    text: string;
    updateId?: number;
    messageId?: number;
  }): boolean => {
    const idKey = steerIdentityKey(opts);
    if (telegramBubbles.wasSteered(idKey)) return true;
    if (!telegramTurnBusy || !config.telegram.steer) return false;
    try {
      const content = formatTelegramSteerPrompt(opts.text);
      pi.sendUserMessage(content, { deliverAs: "steer" });
      telegramBubbles.noteSteered(idKey);
      return true;
    } catch {
      return false;
    }
  };

  const syncMidTurnHandler = (): void => {
    if (!config.enabled || !config.telegram.steer) {
      telegramBubbles.setMidTurnHandler(undefined);
      return;
    }
    telegramBubbles.setMidTurnHandler((msg) =>
      steerMidTurn({
        chatId: msg.chatId,
        text: msg.text,
        updateId: msg.updateId,
        messageId: msg.messageId,
      }),
    );
  };

  const syncUpdateHandler = (): void => {
    unregisterUpdateHandler?.();
    unregisterUpdateHandler = undefined;
    if (!config.enabled || !config.telegram.steer) return;
    unregisterUpdateHandler = registerLlblabUpdateHandler((update) => {
      if (!telegramTurnBusy || !config.enabled || !config.telegram.steer) return "pass";
      const extracted = extractPrivateUserText(update);
      if (!extracted) return "pass";
      const activeChat = telegramBubbles.getActiveChatId();
      if (activeChat === undefined || extracted.chatId !== activeChat) return "pass";
      if (telegramMessageHasMedia(extracted.message)) return "pass";
      if (extracted.text.toLowerCase() === "stop" || extracted.text.startsWith("/")) return "pass";

      const idKey = steerIdentityKey(extracted);
      if (telegramBubbles.wasSteered(idKey)) return "consume";
      return steerMidTurn(extracted) ? "consume" : "pass";
    });
  };

  const syncTelegramFetch = (): void => {
    telegramBubbles.configure(config.telegram);
    if (config.enabled && anyTelegramFeatureEnabled(config.telegram)) {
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

  const refreshRuntime = (): void => {
    if (config.enabled && config.terminalBubbles) {
      pi.registerMarkdownTransformer(terminalBubbleTransform, {
        messageTypes: ["assistant"],
      });
    } else {
      pi.registerMarkdownTransformer((md) => md, { messageTypes: ["assistant"] });
    }
    syncTelegramFetch();
  };

  const switchPersona = async (rawTarget: string, ctx: ExtensionContext): Promise<void> => {
    if (isPersonaDisabled(rawTarget)) {
      config.persona = null;
      await saveConfig(config);
      setStatus(ctx, formatActiveStatus(config));
      ctx.ui.notify("persona cleared (pure Poke style)", "info");
      return;
    }

    const found = resolvePersona(rawTarget);
    if (!found) {
      const names = listPersonas().map((p) => p.id);
      const hint = names.length > 0 ? ` Available: ${names.join(", ")}, none` : "";
      ctx.ui.notify(`persona not found: ${rawTarget}.${hint}`, "warning");
      return;
    }

    config.persona = found.id;
    await saveConfig(config);
    setStatus(ctx, formatActiveStatus(config));
    ctx.ui.notify(`persona switched to ${found.displayName} (${found.id}, ${found.source})`, "info");
  };

  pi.on("session_start", async (_event, ctx) => {
    config = await loadConfig();
    previousIssues = [];
    lastUserFeatures = undefined;
    lastTurnWasTelegram = false;
    telegramTurnBusy = false;
    sessionTimeZone = undefined;
    telegramBubbles.disarm();
    refreshRuntime();
    setStatus(ctx, formatActiveStatus(config));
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
    description:
      "Poke-style tone & persona: /poke on|off|status|bubbles|tui|telegram|persona [list|<name>|none]",
    handler: async (args, ctx) => {
      const trimmed = (args ?? "").trim();
      const parts = trimmed ? trimmed.split(/\s+/) : [];
      const cmd = (parts[0] ?? "").toLowerCase();
      const rest = parts.slice(1).join(" ").trim();

      if (!cmd || cmd === "status") {
        const resolved = config.persona ? resolvePersona(config.persona) : null;
        const personaLabel = !config.persona
          ? "none (pure Poke)"
          : resolved
            ? resolved.id
            : `${config.persona} (missing)`;
        const tg = config.telegram;
        ctx.ui.notify(
          `poke-style: ${config.enabled ? "on" : "off"}; persona: ${personaLabel}; tui bubbles: ${
            config.terminalBubbles ? "on" : "off"
          }; telegram (bubbles=${tg.bubbles ? "on" : "off"}, steer=${tg.steer ? "on" : "off"}, ack=${
            tg.slowAck ? "on" : "off"
          }, punct=${tg.normalizePunctuation ? "on" : "off"}); pending lint issues: ${
            previousIssues.length
          }`,
          "info",
        );
        return;
      }

      if (cmd === "on") {
        config.enabled = true;
        await saveConfig(config);
        refreshRuntime();
        setStatus(ctx, formatActiveStatus(config));
        ctx.ui.notify("poke-style enabled", "info");
        return;
      }

      if (cmd === "off") {
        config.enabled = false;
        telegramTurnBusy = false;
        telegramBubbles.endTurn();
        await saveConfig(config);
        telegramBubbles.disarm();
        refreshRuntime();
        setStatus(ctx, "poke off");
        ctx.ui.notify("poke-style disabled", "info");
        return;
      }

      if (cmd === "bubbles") {
        const sub = rest.toLowerCase();
        if (!sub || sub === "on") {
          config.terminalBubbles = true;
          config.telegram.bubbles = true;
          await saveConfig(config);
          refreshRuntime();
          ctx.ui.notify("bubbles on (terminal + telegram)", "info");
          return;
        }
        if (sub === "off") {
          config.terminalBubbles = false;
          config.telegram.bubbles = false;
          await saveConfig(config);
          telegramBubbles.disarm();
          refreshRuntime();
          ctx.ui.notify("bubbles off (terminal + telegram)", "info");
          return;
        }
      }

      if (cmd === "tui") {
        const sub = rest.toLowerCase();
        if (!sub || sub === "on" || sub === "off") {
          config.terminalBubbles = sub !== "off";
          await saveConfig(config);
          refreshRuntime();
          ctx.ui.notify(`terminal bubbles ${config.terminalBubbles ? "on" : "off"}`, "info");
          return;
        }
      }

      if (cmd === "telegram") {
        const subParts = rest ? rest.toLowerCase().split(/\s+/) : [];
        const feature = subParts[0] ?? "";
        const val = subParts[1] ?? "";
        if (feature === "on" || feature === "off") {
          const on = feature === "on";
          config.telegram = {
            bubbles: on,
            steer: on,
            slowAck: on,
            normalizePunctuation: on,
          };
          if (!on) {
            telegramTurnBusy = false;
            telegramBubbles.endTurn();
            telegramBubbles.disarm();
          }
          await saveConfig(config);
          refreshRuntime();
          ctx.ui.notify(`telegram features ${on ? "on" : "off"}`, "info");
          return;
        }
        const keyMap: Record<string, keyof TelegramFeatureConfig> = {
          bubbles: "bubbles",
          steer: "steer",
          ack: "slowAck",
          punct: "normalizePunctuation",
        };
        const targetKey = keyMap[feature];
        if (targetKey && (!val || val === "on" || val === "off")) {
          const on = val ? val === "on" : !config.telegram[targetKey];
          config.telegram[targetKey] = on;
          if (targetKey === "bubbles" && !on) telegramBubbles.disarm();
          await saveConfig(config);
          refreshRuntime();
          ctx.ui.notify(`telegram.${feature} ${on ? "on" : "off"}`, "info");
          return;
        }
      }

      if (cmd === "persona" || cmd === "personas") {
        if (!rest || rest.toLowerCase() === "list") {
          ctx.ui.notify(formatPersonaList(config.persona), "info");
          return;
        }
        await switchPersona(rest, ctx);
        return;
      }

      if (cmd === "use" && rest) {
        await switchPersona(rest, ctx);
        return;
      }

      ctx.ui.notify(
        "usage: /poke on|off|status|bubbles [on|off]|tui [on|off]|telegram [on|off|bubbles|steer|ack|punct] [on|off]|persona [list|<name>|none]|use <name>",
        "warning",
      );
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

    if (lastTurnWasTelegram && anyTelegramFeatureEnabled(config.telegram)) {
      telegramTurnBusy = true;
      telegramBubbles.beginTelegramTurn(prompt);
    } else {
      telegramTurnBusy = false;
      telegramBubbles.beginOtherTurn();
    }

    const timeCtx = formatLocalTimeContext({
      prompt,
      timeZone: sessionTimeZone,
    });
    sessionTimeZone = timeCtx.timeZone;

    const section = buildStyleSection({
      persona: config.persona,
      features: lastUserFeatures,
      previousIssues,
      telegram: lastTurnWasTelegram && config.telegram.bubbles,
      localTime: timeCtx.line,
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
    if (!config.enabled || !config.telegram.slowAck || !lastTurnWasTelegram) return;
    telegramBubbles.noteToolStart();
  });

  pi.on("agent_end", async () => {
    telegramTurnBusy = false;
  });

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
      userEmojis: lastUserFeatures?.emojis,
      userLength: lastUserFeatures?.length,
      userIsShort: lastUserFeatures?.isShort,
      userText: lastUserFeatures?.text,
    });
    previousIssues = issues;

    if (issues.length > 0) {
      setStatus(ctx, `poke lint ${issues.length}`);
    } else {
      setStatus(ctx, formatActiveStatus(config));
    }

    if (config.telegram.bubbles && lastTurnWasTelegram && telegramBubbles.installed) {
      telegramBubbles.arm(text);
    } else {
      telegramBubbles.disarm();
    }

    return undefined;
  });
}
