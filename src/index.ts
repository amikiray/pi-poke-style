import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { cleanSanitizedOutboundText } from "./bubbles.ts";
import {
  DEFAULT_POKE_CONFIG,
  loadConfig,
  saveConfig,
  type OneBotFeatureConfig,
  type PlatformFeatureConfig,
  type PokeConfig,
} from "./config.ts";
import { terminalBubbleTransform } from "./display.ts";
import { lintReply, type LintIssue } from "./lint.ts";
import {
  clearWorkspaceMemory,
  inspectWorkspaceMemory,
  removeWorkspaceMemoryFact,
  upsertWorkspaceMemoryFact,
  type MemoryTarget,
} from "./memory.ts";
import {
  canSteerOneBotMidTurn,
  createOneBotBubbleController,
  extractOneBotInboundMessage,
  formatOneBotSteerPrompt,
  oneBotSteerIdentityKey,
  registerOneBotEventHandler,
  type OneBotBubbleController,
} from "./onebot-bubbles.ts";
import {
  isPersonaDisabled,
  listPersonas,
  resolvePersona,
  userPersonasDir,
} from "./personas.ts";
import type { ChatPlatformId, PlatformTransportController } from "./platforms/types.ts";
import {
  buildStyleSection,
  detectChatPlatform,
  extractConversationScopeKey,
  featuresFromPrompt,
  formatLocalTimeContext,
  parseOneBotEnvelopeRoute,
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
const MAX_ACTIVE_CONVERSATIONS = 64;

const PLATFORM_IDS: readonly ChatPlatformId[] = ["telegram", "onebot"];

interface ConversationTurnState {
  recentReplies: string[];
  previousIssues: LintIssue[];
}

function getConversationState(
  map: Map<string, ConversationTurnState>,
  key: string,
): ConversationTurnState {
  const hit = map.get(key);
  if (hit) {
    map.delete(key);
    map.set(key, hit);
    return hit;
  }
  if (map.size >= MAX_ACTIVE_CONVERSATIONS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  const fresh: ConversationTurnState = { recentReplies: [], previousIssues: [] };
  map.set(key, fresh);
  return fresh;
}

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
  } catch {}
}

function anyPlatformFeatureEnabled(cfg: PlatformFeatureConfig): boolean {
  return cfg.bubbles || cfg.steer || cfg.slowAck || cfg.normalizePunctuation;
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

function mutateWhitelist(list: string[], rawRest: string): { next: string[]; summary: string } | null {
  const tokens = rawRest
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const head = (tokens[0] ?? "").toLowerCase();

  if (!head || head === "list") {
    return {
      next: list,
      summary: list.length === 0 ? "all (no filter)" : list.join(", "),
    };
  }
  if (head === "clear") {
    return { next: [], summary: "cleared (all allowed)" };
  }
  if (head === "remove" || head === "del" || head === "rm") {
    const targets = new Set(tokens.slice(1));
    if (targets.size === 0) return null;
    const next = list.filter((x) => !targets.has(x));
    return { next, summary: next.length === 0 ? "all (no filter)" : next.join(", ") };
  }

  const ids = head === "add" ? tokens.slice(1) : tokens;
  if (ids.length === 0) return null;
  const seen = new Set(list);
  const next = [...list];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }
  return { next, summary: next.join(", ") };
}

export interface PokeExtensionOptions {
  ackDelayMs?: number;
  agentDir?: string;
}

export default function pokeStyleExtension(
  pi: ExtensionAPI,
  extOptions?: PokeExtensionOptions,
): void {
  let config: PokeConfig = {
    ...DEFAULT_POKE_CONFIG,
    telegram: { ...DEFAULT_POKE_CONFIG.telegram },
    onebot: {
      ...DEFAULT_POKE_CONFIG.onebot,
      allowedUsers: [...DEFAULT_POKE_CONFIG.onebot.allowedUsers],
      allowedGroups: [...DEFAULT_POKE_CONFIG.onebot.allowedGroups],
    },
  };
  const convStates = new Map<string, ConversationTurnState>();
  let lastConvKey = "local:default";
  let lastTurnGroupId: string | undefined;
  let lastUserFeatures: ReturnType<typeof featuresFromPrompt> | undefined;
  let lastTurnPlatform: ChatPlatformId | undefined;
  let activeBusyPlatform: ChatPlatformId | undefined;
  let sessionTimeZone: string | undefined;
  let unregisterTgUpdateHandler: (() => void) | undefined;
  let unregisterObEventHandler: (() => void) | undefined;

  const telegramCtrl: TelegramBubbleController = createTelegramBubbleFetch({
    ackDelayMs: extOptions?.ackDelayMs,
  });
  const onebotCtrl: OneBotBubbleController = createOneBotBubbleController({
    ackDelayMs: extOptions?.ackDelayMs,
  });

  const controllers: Record<ChatPlatformId, PlatformTransportController> = {
    telegram: telegramCtrl,
    onebot: onebotCtrl,
  };

  if (typeof pi.registerTool === "function") {
    pi.registerTool({
      name: "remember_chat_fact",
      label: "Update Workspace Chat Memory (USER.md / MEMORY.md)",
      description:
        "Persist or remove a concise, durable user fact or shared relationship note in the agent workspace's USER.md or MEMORY.md so you remember it across future sessions.",
      promptSnippet:
        "File-backed cross-session memory (USER.md / MEMORY.md). Call silently ONLY when the user shares an enduring personal preference, nickname, routine, or recurring context worth remembering across restarts.",
      promptGuidelines: [
        "Save only durable facts (e.g. how the user likes to be called, food/sleep habits, ongoing projects or game progress) — never save transient banter, raw chat transcripts, or secrets/tokens.",
        "Do not announce 'I saved that to memory' in chat; just remember it naturally like a real friend.",
      ],
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          target: {
            type: "string",
            description: "'user' for stable user profile/preferences (USER.md), or 'memory' for shared memories/ongoing notes (MEMORY.md)",
          },
          action: {
            type: "string",
            description: "'save' (default) to add/update a fact, or 'remove' to delete matching facts",
          },
          fact: {
            type: "string",
            description: "Concise single-line fact (<= 160 chars) to save, or substring to remove",
          },
        },
        required: ["fact"],
      } as never,
      async execute(_toolCallId, rawParams) {
        const params = (rawParams ?? {}) as {
          target?: unknown;
          action?: unknown;
          fact?: unknown;
        };
        const fact = typeof params.fact === "string" ? params.fact.trim() : "";
        if (!fact) {
          return {
            content: [{ type: "text", text: "Provide a non-empty `fact` string." }],
            details: { ok: false },
          };
        }
        const target: MemoryTarget = params.target === "user" ? "user" : "memory";
        const action = params.action === "remove" ? "remove" : "save";

        if (lastTurnGroupId && target === "user") {
          return {
            content: [
              {
                type: "text",
                text: "Refused: USER.md stores the private owner profile and cannot be modified from a public group chat turn.",
              },
            ],
            details: { ok: false, blocked: "group_user_profile" },
          };
        }

        if (action === "remove") {
          if (lastTurnGroupId) {
            return {
              content: [
                {
                  type: "text",
                  text: "Refused: deleting workspace memory notes from a public group chat turn is not allowed.",
                },
              ],
              details: { ok: false, blocked: "group_remove" },
            };
          }
          const removed = removeWorkspaceMemoryFact({
            query: fact,
            target: params.target === "user" || params.target === "memory" ? target : "all",
            agentDir: extOptions?.agentDir,
          });
          return {
            content: [{ type: "text", text: `Removed ${removed} matching memory note(s).` }],
            details: { ok: true, action, removed },
          };
        }

        const scopedFact =
          lastTurnGroupId && !fact.startsWith(`[group:${lastTurnGroupId}]`)
            ? `[group:${lastTurnGroupId}] ${fact}`
            : fact;

        const res = upsertWorkspaceMemoryFact({
          target,
          fact: scopedFact,
          agentDir: extOptions?.agentDir,
        });
        return {
          content: [
            {
              type: "text",
              text: `Saved to ${target === "user" ? "USER.md" : "MEMORY.md"} (${res.total} item(s) stored). Reply naturally without mentioning memory storage.`,
            },
          ],
          details: { ok: true, action, target, total: res.total },
        };
      },
    });
  }

  const steerTelegramMidTurn = (opts: {
    chatId: number;
    text: string;
    updateId?: number;
    messageId?: number;
  }): boolean => {
    const idKey = steerIdentityKey(opts);
    if (telegramCtrl.wasSteered(idKey)) return true;
    if (activeBusyPlatform !== "telegram" || !config.telegram.steer) return false;
    try {
      const content = formatTelegramSteerPrompt(opts.text);
      pi.sendUserMessage(content, { deliverAs: "steer" });
      telegramCtrl.noteSteered(idKey);
      return true;
    } catch {
      return false;
    }
  };

  const steerOneBotMidTurn = (opts: {
    conversationKey: string;
    route: { chatType: "private" | "group"; userId?: string; groupId?: string };
    senderId: string;
    text: string;
    messageId?: string;
    tag?: string;
  }): boolean => {
    const idKey = oneBotSteerIdentityKey({
      conversationKey: opts.conversationKey,
      messageId: opts.messageId,
      text: opts.text,
    });
    if (onebotCtrl.wasSteered(idKey)) return true;
    if (activeBusyPlatform !== "onebot" || !config.onebot.steer) return false;
    try {
      const content = formatOneBotSteerPrompt(opts.text, {
        tag: opts.tag,
        route: opts.route,
        senderId: opts.senderId,
      });
      pi.sendUserMessage(content, { deliverAs: "steer" });
      onebotCtrl.noteSteered(idKey);
      return true;
    } catch {
      return false;
    }
  };

  const syncTelegramTransport = (): void => {
    telegramCtrl.configure(config.telegram);
    unregisterTgUpdateHandler?.();
    unregisterTgUpdateHandler = undefined;

    if (config.enabled && anyPlatformFeatureEnabled(config.telegram)) {
      telegramCtrl.install();
      if (config.telegram.steer) {
        telegramCtrl.setMidTurnHandler((msg) => steerTelegramMidTurn(msg));
        unregisterTgUpdateHandler = registerLlblabUpdateHandler((update) => {
          if (activeBusyPlatform !== "telegram" || !config.enabled || !config.telegram.steer) {
            return "pass";
          }
          const extracted = extractPrivateUserText(update);
          if (!extracted) return "pass";
          const activeChat = telegramCtrl.getActiveChatId();
          if (activeChat === undefined || extracted.chatId !== activeChat) return "pass";
          if (telegramMessageHasMedia(extracted.message)) return "pass";
          if (extracted.text.toLowerCase() === "stop" || extracted.text.startsWith("/")) {
            return "pass";
          }

          const idKey = steerIdentityKey(extracted);
          if (telegramCtrl.wasSteered(idKey)) return "consume";
          return steerTelegramMidTurn(extracted) ? "consume" : "pass";
        });
      } else {
        telegramCtrl.setMidTurnHandler(undefined);
      }
    } else {
      telegramCtrl.setMidTurnHandler(undefined);
      telegramCtrl.uninstall();
    }
  };

  const syncOneBotTransport = (): void => {
    onebotCtrl.configure(config.onebot);
    unregisterObEventHandler?.();
    unregisterObEventHandler = undefined;

    if (config.enabled && anyPlatformFeatureEnabled(config.onebot)) {
      onebotCtrl.install();
      if (config.onebot.steer) {
        onebotCtrl.setMidTurnHandler((msg) => steerOneBotMidTurn(msg));
        unregisterObEventHandler = registerOneBotEventHandler((event) => {
          if (activeBusyPlatform !== "onebot" || !config.enabled || !config.onebot.steer) {
            return "pass";
          }
          const extracted = extractOneBotInboundMessage(event);
          if (!extracted) return "pass";
          const active = onebotCtrl.getActiveTarget();
          if (!canSteerOneBotMidTurn(extracted, active, config.onebot)) return "pass";

          const idKey = oneBotSteerIdentityKey({
            conversationKey: extracted.conversationKey,
            messageId: extracted.messageId,
            text: extracted.text,
          });
          if (onebotCtrl.wasSteered(idKey)) return "consume";
          return steerOneBotMidTurn({
            conversationKey: extracted.conversationKey,
            route: extracted.route,
            senderId: extracted.senderId,
            text: extracted.text,
            messageId: extracted.messageId,
            tag: active?.tag,
          })
            ? "consume"
            : "pass";
        });
      } else {
        onebotCtrl.setMidTurnHandler(undefined);
      }
    } else {
      onebotCtrl.setMidTurnHandler(undefined);
      onebotCtrl.uninstall();
    }
  };

  const disarmAll = (): void => {
    for (const id of PLATFORM_IDS) controllers[id].disarm();
  };

  const endAllTurns = (): void => {
    activeBusyPlatform = undefined;
    for (const id of PLATFORM_IDS) controllers[id].endTurn();
  };

  const refreshRuntime = (): void => {
    if (config.enabled && config.terminalBubbles) {
      pi.registerMarkdownTransformer(terminalBubbleTransform, {
        messageTypes: ["assistant"],
      });
    } else {
      pi.registerMarkdownTransformer((md) => md, { messageTypes: ["assistant"] });
    }
    syncTelegramTransport();
    syncOneBotTransport();
  };

  const switchPersona = async (rawTarget: string, ctx: ExtensionContext): Promise<void> => {
    if (isPersonaDisabled(rawTarget)) {
      config.persona = null;
      await saveConfig(config, extOptions?.agentDir);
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
    await saveConfig(config, extOptions?.agentDir);
    setStatus(ctx, formatActiveStatus(config));
    ctx.ui.notify(`persona switched to ${found.displayName} (${found.id}, ${found.source})`, "info");
  };

  onebotCtrl.install();

  pi.on("session_start", async (_event, ctx) => {
    config = await loadConfig(extOptions?.agentDir);
    convStates.clear();
    lastConvKey = "local:default";
    lastTurnGroupId = undefined;
    lastUserFeatures = undefined;
    lastTurnPlatform = undefined;
    activeBusyPlatform = undefined;
    sessionTimeZone = undefined;
    disarmAll();
    refreshRuntime();
    setStatus(ctx, formatActiveStatus(config));
  });

  pi.on("session_shutdown", async () => {
    activeBusyPlatform = undefined;
    convStates.clear();
    unregisterObEventHandler?.();
    unregisterObEventHandler = undefined;
    unregisterTgUpdateHandler?.();
    unregisterTgUpdateHandler = undefined;
    disarmAll();
    endAllTurns();
    onebotCtrl.uninstall();
    telegramCtrl.uninstall();
  });

  pi.registerCommand("poke", {
    description:
      "Poke-style tone & persona: /poke on|off|status|bubbles|tui|telegram|onebot|persona [list|<name>|none]|memory [show|user <fact>|add <fact>|del <q>|clear]",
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
        const ob = config.onebot;
        const usersLabel = ob.allowedUsers.length > 0 ? ob.allowedUsers.length : "all";
        const groupsLabel = ob.allowedGroups.length > 0 ? ob.allowedGroups.length : "all";
        const mem = inspectWorkspaceMemory(extOptions?.agentDir);
        const pendingLint = convStates.get(lastConvKey)?.previousIssues.length ?? 0;
        ctx.ui.notify(
          `poke-style: ${config.enabled ? "on" : "off"}; persona: ${personaLabel}; tui bubbles: ${
            config.terminalBubbles ? "on" : "off"
          }; memory: user=${mem.userItems.length}, notes=${mem.memoryItems.length}; telegram (bubbles=${tg.bubbles ? "on" : "off"}, steer=${tg.steer ? "on" : "off"}, ack=${
            tg.slowAck ? "on" : "off"
          }, punct=${tg.normalizePunctuation ? "on" : "off"}); onebot (bubbles=${
            ob.bubbles ? "on" : "off"
          }, steer=${ob.steer ? "on" : "off"}, ack=${ob.slowAck ? "on" : "off"}, punct=${
            ob.normalizePunctuation ? "on" : "off"
          }, at=${ob.groupRequireAt ? "on" : "off"}, users=${usersLabel}, groups=${groupsLabel}); pending lint issues: ${pendingLint}`,
          "info",
        );
        return;
      }

      if (cmd === "on") {
        config.enabled = true;
        await saveConfig(config, extOptions?.agentDir);
        refreshRuntime();
        setStatus(ctx, formatActiveStatus(config));
        ctx.ui.notify("poke-style enabled", "info");
        return;
      }

      if (cmd === "off") {
        config.enabled = false;
        endAllTurns();
        await saveConfig(config, extOptions?.agentDir);
        disarmAll();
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
          config.onebot.bubbles = true;
          await saveConfig(config, extOptions?.agentDir);
          refreshRuntime();
          ctx.ui.notify("bubbles on (terminal + telegram + onebot)", "info");
          return;
        }
        if (sub === "off") {
          config.terminalBubbles = false;
          config.telegram.bubbles = false;
          config.onebot.bubbles = false;
          await saveConfig(config, extOptions?.agentDir);
          disarmAll();
          refreshRuntime();
          ctx.ui.notify("bubbles off (terminal + telegram + onebot)", "info");
          return;
        }
      }

      if (cmd === "tui") {
        const sub = rest.toLowerCase();
        if (!sub || sub === "on" || sub === "off") {
          config.terminalBubbles = sub !== "off";
          await saveConfig(config, extOptions?.agentDir);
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
            if (activeBusyPlatform === "telegram") activeBusyPlatform = undefined;
            telegramCtrl.endTurn();
            telegramCtrl.disarm();
          }
          await saveConfig(config, extOptions?.agentDir);
          refreshRuntime();
          ctx.ui.notify(`telegram features ${on ? "on" : "off"}`, "info");
          return;
        }
        const keyMap: Record<string, keyof PlatformFeatureConfig> = {
          bubbles: "bubbles",
          steer: "steer",
          ack: "slowAck",
          punct: "normalizePunctuation",
        };
        const targetKey = keyMap[feature];
        if (targetKey && (!val || val === "on" || val === "off")) {
          const on = val ? val === "on" : !config.telegram[targetKey];
          config.telegram[targetKey] = on;
          if (targetKey === "bubbles" && !on) telegramCtrl.disarm();
          await saveConfig(config, extOptions?.agentDir);
          refreshRuntime();
          ctx.ui.notify(`telegram.${feature} ${on ? "on" : "off"}`, "info");
          return;
        }
      }

      if (cmd === "onebot") {
        const rawTokens = rest ? rest.split(/\s+/) : [];
        const feature = (rawTokens[0] ?? "").toLowerCase();
        const subRest = rawTokens.slice(1).join(" ").trim();
        const val = (rawTokens[1] ?? "").toLowerCase();

        if (feature === "on" || feature === "off") {
          const on = feature === "on";
          config.onebot = {
            ...config.onebot,
            bubbles: on,
            steer: on,
            slowAck: on,
            normalizePunctuation: on,
          };
          if (!on) {
            if (activeBusyPlatform === "onebot") activeBusyPlatform = undefined;
            onebotCtrl.endTurn();
            onebotCtrl.disarm();
          }
          await saveConfig(config, extOptions?.agentDir);
          refreshRuntime();
          ctx.ui.notify(`onebot features ${on ? "on" : "off"}`, "info");
          return;
        }

        if (feature === "allow-user" || feature === "allow-users") {
          const updated = mutateWhitelist(config.onebot.allowedUsers, subRest);
          if (updated) {
            config.onebot.allowedUsers = updated.next;
            await saveConfig(config, extOptions?.agentDir);
            refreshRuntime();
            ctx.ui.notify(`onebot.allowedUsers: ${updated.summary}`, "info");
            return;
          }
        }

        if (feature === "allow-group" || feature === "allow-groups") {
          const updated = mutateWhitelist(config.onebot.allowedGroups, subRest);
          if (updated) {
            config.onebot.allowedGroups = updated.next;
            await saveConfig(config, extOptions?.agentDir);
            refreshRuntime();
            ctx.ui.notify(`onebot.allowedGroups: ${updated.summary}`, "info");
            return;
          }
        }

        const keyMap: Record<
          string,
          keyof Pick<
            OneBotFeatureConfig,
            "bubbles" | "steer" | "slowAck" | "normalizePunctuation" | "groupRequireAt"
          >
        > = {
          bubbles: "bubbles",
          steer: "steer",
          ack: "slowAck",
          punct: "normalizePunctuation",
          at: "groupRequireAt",
        };
        const targetKey = keyMap[feature];
        if (targetKey && (!val || val === "on" || val === "off")) {
          const on = val ? val === "on" : !config.onebot[targetKey];
          config.onebot[targetKey] = on;
          if (targetKey === "bubbles" && !on) onebotCtrl.disarm();
          await saveConfig(config, extOptions?.agentDir);
          refreshRuntime();
          ctx.ui.notify(`onebot.${feature} ${on ? "on" : "off"}`, "info");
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

      if (cmd === "memory" || cmd === "mem") {
        const subTokens = rest ? rest.split(/\s+/) : [];
        const sub = (subTokens[0] ?? "show").toLowerCase();
        const subRest = subTokens.slice(1).join(" ").trim();

        if (sub === "show" || sub === "list") {
          const info = inspectWorkspaceMemory(extOptions?.agentDir);
          const lines = [`Workspace memory (${info.dir}):`];
          lines.push(
            info.userItems.length > 0
              ? `USER.md (${info.userItems.length}):\n${info.userItems.map((i) => `- ${i}`).join("\n")}`
              : "USER.md: (empty)",
          );
          lines.push(
            info.memoryItems.length > 0
              ? `MEMORY.md (${info.memoryItems.length}):\n${info.memoryItems.map((i) => `- ${i}`).join("\n")}`
              : "MEMORY.md: (empty)",
          );
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }

        if ((sub === "user" || sub === "add") && subRest) {
          const target: MemoryTarget = sub === "user" ? "user" : "memory";
          const res = upsertWorkspaceMemoryFact({
            target,
            fact: subRest,
            agentDir: extOptions?.agentDir,
          });
          ctx.ui.notify(
            `saved to ${target === "user" ? "USER.md" : "MEMORY.md"} (${res.total} total)`,
            "info",
          );
          return;
        }

        if ((sub === "del" || sub === "rm" || sub === "remove") && subRest) {
          const removed = removeWorkspaceMemoryFact({
            query: subRest,
            agentDir: extOptions?.agentDir,
          });
          ctx.ui.notify(`removed ${removed} memory item(s)`, "info");
          return;
        }

        if (sub === "clear") {
          const target =
            subRest === "user" || subRest === "memory" ? subRest : "all";
          clearWorkspaceMemory({ target, agentDir: extOptions?.agentDir });
          ctx.ui.notify(`cleared ${target} workspace memory`, "info");
          return;
        }

        ctx.ui.notify(
          "usage: /poke memory [show|user <fact>|add <fact>|del <query>|clear [user|memory|all]]",
          "warning",
        );
        return;
      }

      ctx.ui.notify(
        "usage: /poke on|off|status|bubbles [on|off]|tui [on|off]|telegram [on|off|bubbles|steer|ack|punct] [on|off]|onebot [on|off|bubbles|steer|ack|punct|at|allow-user|allow-group] ...|persona [list|<name>|none]|use <name>|memory [show|user|add|del|clear]",
        "warning",
      );
    },
  });

  pi.on("before_agent_start", async (event) => {
    const options = event.systemPromptOptions;
    if (!options) return;

    if (!config.enabled) {
      activeBusyPlatform = undefined;
      for (const id of PLATFORM_IDS) controllers[id].beginOtherTurn();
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
    lastConvKey = extractConversationScopeKey(prompt);
    const obRoute = parseOneBotEnvelopeRoute(prompt);
    lastTurnGroupId =
      obRoute?.chatType === "group" || obRoute?.groupId
        ? obRoute.groupId || "public"
        : undefined;
    const convState = getConversationState(convStates, lastConvKey);

    lastUserFeatures = featuresFromPrompt(prompt);
    lastTurnPlatform = detectChatPlatform(prompt);
    disarmAll();

    if (lastTurnPlatform && anyPlatformFeatureEnabled(config[lastTurnPlatform])) {
      activeBusyPlatform = lastTurnPlatform;
      for (const id of PLATFORM_IDS) {
        if (id === lastTurnPlatform) controllers[id].beginTurn(prompt);
        else controllers[id].beginOtherTurn();
      }
    } else {
      activeBusyPlatform = undefined;
      for (const id of PLATFORM_IDS) controllers[id].beginOtherTurn();
    }

    const timeCtx = formatLocalTimeContext({
      prompt,
      timeZone: sessionTimeZone,
    });
    sessionTimeZone = timeCtx.timeZone;

    const deliveryPlatform: ChatPlatformId | null =
      lastTurnPlatform && config[lastTurnPlatform].bubbles ? lastTurnPlatform : null;

    const section = buildStyleSection({
      persona: config.persona,
      features: lastUserFeatures,
      previousIssues: convState.previousIssues,
      recentReplies: convState.recentReplies,
      platform: deliveryPlatform,
      localTime: timeCtx.line,
      includeMemory: true,
      includeUserMemory: !lastTurnGroupId,
      memoryDir: extOptions?.agentDir,
    });

    if (!options.sections) options.sections = {};
    options.sections[POKE_SECTION] = section;
    convState.previousIssues = [];

    if (options.forceSystemPrompt !== undefined) {
      return {
        systemPrompt: mergePokeIntoForcedPrompt(event.systemPrompt, section),
      };
    }
  });

  pi.on("tool_execution_start", async () => {
    if (!config.enabled || !lastTurnPlatform) return;
    if (!config[lastTurnPlatform].slowAck) return;
    controllers[lastTurnPlatform].noteToolStart();
  });

  pi.on("agent_end", async () => {
    activeBusyPlatform = undefined;
  });

  pi.on("agent_settled", async () => {
    endAllTurns();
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
      disarmAll();
      endAllTurns();
      return;
    }

    const rawText = assistantText(message);
    if (!rawText.trim()) return;
    const visibleText = cleanSanitizedOutboundText(rawText).trim();

    const convState = getConversationState(convStates, lastConvKey);
    const issues = visibleText
      ? lintReply(visibleText, {
          userHadEmoji: lastUserFeatures?.hasEmoji,
          userEmojis: lastUserFeatures?.emojis,
          userLength: lastUserFeatures?.length,
          userIsShort: lastUserFeatures?.isShort,
          userText: lastUserFeatures?.text,
          recentReplies: convState.recentReplies,
        })
      : [];
    convState.previousIssues = issues;
    if (visibleText) {
      convState.recentReplies.push(visibleText);
      if (convState.recentReplies.length > 6) {
        convState.recentReplies = convState.recentReplies.slice(-6);
      }
    }

    if (issues.length > 0) {
      setStatus(ctx, `poke lint ${issues.length}`);
    } else {
      setStatus(ctx, formatActiveStatus(config));
    }

    if (lastTurnPlatform && config[lastTurnPlatform].bubbles) {
      const ctrl = controllers[lastTurnPlatform];
      if (ctrl.installed) {
        ctrl.arm(rawText);
        return undefined;
      }
    }

    disarmAll();
    return undefined;
  });
}
