import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { cleanSanitizedOutboundText } from "./bubbles.ts";
import {
  applyPokeConfigPatch,
  canPlatformBeActiveInAnyScope,
  clonePokeConfig,
  configPath,
  DEFAULT_POKE_CONFIG,
  diffChangedPersonaScopes,
  hasRuntimeTransportConfigChanged,
  loadConfigSync,
  resolveAgentDir,
  resolveEffectivePokeConfig,
  saveConfigUnlocked,
  withFileWriteLock,
  type EffectivePokeConfig,
  type OneBotFeatureConfig,
  type PlatformFeatureConfig,
  type PokeConfig,
  type PokeScopeOverride,
} from "./config.ts";
import { enrichPersonaWithConfigModel } from "./control.ts";
import { describeToolProgressBubble, isSilentLocalQueryTool } from "./delivery-core.ts";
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
  canonicalModelId,
  createSessionModelRouter,
  formatModelSpec,
  resolveModelFromAvailable,
  type ModelRuntimeContextLike,
  type RuntimeModelLike,
} from "./models.ts";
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
  normalizePersonaId,
  resolvePersona,
  upsertUserPersona,
  userPersonasDir,
} from "./personas.ts";
import type { ChatPlatformId, PlatformTransportController } from "./platforms/types.ts";
import {
  deleteMatchingScopeEntries,
  getExternalMemoryProvider,
  registerStyleModule,
  resetStyleScopesAcrossModules,
  type ExternalMemoryInspectResult,
  type StyleRuntimeModule,
} from "./registry.ts";
import {
  buildStyleSection,
  detectChatPlatform,
  extractConversationScopeKey,
  featuresFromPrompt,
  formatLocalTimeContext,
  isWebPrompt,
  parseOneBotEnvelopeRoute,
  parseWebEnvelopeRoute,
  parseWeChatEnvelopeRoute,
  type EnvelopePlatformId,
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
import {
  createWeChatBubbleController,
  type WeChatBubbleController,
} from "./wechat/delivery-controller.ts";

const POKE_SECTION = "poke_style";
const POKE_OPEN = `<${POKE_SECTION}>`;
const POKE_CLOSE = `</${POKE_SECTION}>`;
const STANDALONE_BLOCK_RE = /(?:^|\r?\n+)<poke_style>\r?\n[\s\S]*?\r?\n<\/poke_style>(?:\r?\n+|$)/g;
const MAX_ACTIVE_CONVERSATIONS = 64;

const PLATFORM_IDS: readonly ChatPlatformId[] = ["telegram", "onebot", "wechat"];
const DISABLED_PLATFORM_FLAGS: PlatformFeatureConfig = {
  bubbles: false,
  steer: false,
  slowAck: false,
  progressBubbles: false,
  normalizePunctuation: false,
};

interface ConversationTurnState {
  recentReplies: string[];
  recentUserTexts: string[];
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
  const fresh: ConversationTurnState = {
    recentReplies: [],
    recentUserTexts: [],
    previousIssues: [],
  };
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

function setStatus(ctx: ExtensionContext | undefined, text: string): void {
  if (!ctx) return;
  try {
    ctx.ui.setStatus?.("poke-style", text);
  } catch {}
}

function anyPlatformFeatureEnabled(cfg: PlatformFeatureConfig): boolean {
  return (
    cfg.bubbles ||
    cfg.steer ||
    cfg.slowAck ||
    cfg.progressBubbles ||
    cfg.normalizePunctuation
  );
}

function formatActiveStatus(
  config: Pick<PokeConfig, "enabled" | "persona">,
  agentDir?: string,
): string {
  if (!config.enabled) return "poke off";
  if (config.persona && !isPersonaDisabled(config.persona)) {
    const resolved = resolvePersona(config.persona, { agentDir });
    return resolved ? `poke: ${resolved.id}` : `poke: ${config.persona} (missing)`;
  }
  return "poke on";
}

function formatPersonaList(config: PokeConfig, agentDir?: string): string {
  const activeId = config.persona;
  const personas = listPersonas({ agentDir }).map((p) =>
    enrichPersonaWithConfigModel(p, config),
  );
  const resolved = activeId ? resolvePersona(activeId, { agentDir }) : null;
  const activeLabel = !activeId
    ? "none (pure Poke)"
    : resolved
      ? `${resolved.id} (${resolved.displayName})`
      : `${activeId} (missing — falling back to pure Poke)`;

  const lines = [
    `Active persona: ${activeLabel}`,
    `Custom personas folder: ${userPersonasDir(agentDir)}`,
  ];
  if (personas.length === 0) {
    lines.push("Available personas: (none found)");
  } else {
    lines.push("Available personas:");
    for (const p of personas) {
      const marker = activeId === p.id ? "*" : " ";
      const modelHint = p.model
        ? ` [model=${p.thinking ? `${p.model}:${p.thinking}` : p.model}]`
        : "";
      const desc = p.description ? ` — ${p.description}` : "";
      lines.push(`${marker} ${p.id} (${p.displayName}, ${p.source})${modelHint}${desc}`);
    }
  }
  const scopedPersonas = Object.entries(config.scopes ?? {}).filter(
    ([, ov]) => ov.persona !== undefined,
  );
  if (scopedPersonas.length > 0) {
    lines.push(
      `Scoped personas: ${scopedPersonas
        .map(([k, ov]) => `${k}=${ov.persona ?? "none"}`)
        .join(", ")}`,
    );
  }
  lines.push(
    "Use `/poke persona <name> [--scope <scopeKey>]` to switch, or `/poke persona none` for pure Poke.",
  );
  return lines.join("\n");
}

function extractFlagOption(
  raw: string,
  flagNames: readonly string[],
): { value?: string; rest: string } {
  const tokens = raw.split(/\s+/).filter(Boolean);
  const kept: string[] = [];
  let extracted: string | undefined;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const lower = tok.toLowerCase();
    let matched = false;
    for (const flag of flagNames) {
      if (lower === flag) {
        const nextTok = tokens[i + 1];
        if (nextTok && !nextTok.startsWith("-")) {
          extracted = nextTok;
          i++;
          matched = true;
        }
        break;
      }
      if (lower.startsWith(`${flag}=`)) {
        extracted = tok.slice(flag.length + 1);
        matched = true;
        break;
      }
    }
    if (!matched) kept.push(tok);
  }

  return { value: extracted?.trim() || undefined, rest: kept.join(" ").trim() };
}

function parseBoolToken(raw: string): boolean | undefined {
  const lower = raw.toLowerCase();
  if (lower === "on" || lower === "true" || lower === "1") return true;
  if (lower === "off" || lower === "false" || lower === "0") return false;
  return undefined;
}

function parseProgressModeToken(raw: string): boolean | undefined {
  const lower = raw.toLowerCase();
  if (lower === "bubbles") return true;
  if (lower === "ack" || lower === "quiet") return false;
  return parseBoolToken(raw);
}

function parsePokeScopeAssignments(
  tokens: string[],
  agentDir?: string,
): { patch?: Record<string, unknown>; error?: string } {
  const out: Record<string, unknown> = {};
  for (const tok of tokens) {
    const eq = tok.indexOf("=");
    if (eq <= 0) {
      return { error: `Invalid token "${tok}". Expected key=value.` };
    }
    const key = tok.slice(0, eq).trim().toLowerCase();
    const val = tok.slice(eq + 1).trim();

    if (key === "persona") {
      if (val.toLowerCase() === "inherit" || val.toLowerCase() === "clear") {
        out.persona = undefined;
      } else if (isPersonaDisabled(val)) {
        out.persona = null;
      } else {
        const found = resolvePersona(val, { agentDir });
        if (!found) return { error: `Persona not found: "${val}".` };
        out.persona = found.id;
      }
    } else if (key === "model") {
      const lower = val.toLowerCase();
      if (!val || lower === "clear" || lower === "inherit") {
        out.model = undefined;
      } else if (lower === "baseline" || lower === "default" || lower === "none") {
        out.model = null;
      } else {
        out.model = val;
      }
    } else if (
      key === "enabled" ||
      key === "bubbles" ||
      key === "steer" ||
      key === "ack" ||
      key === "slowack" ||
      key === "progress" ||
      key === "progressbubbles" ||
      key === "punct" ||
      key === "normalizepunctuation"
    ) {
      const mapped =
        key === "ack" || key === "slowack"
          ? "slowAck"
          : key === "progress" || key === "progressbubbles"
            ? "progressBubbles"
            : key === "punct" || key === "normalizepunctuation"
              ? "normalizePunctuation"
              : key;
      if (val.toLowerCase() === "clear" || val.toLowerCase() === "inherit") {
        out[mapped] = undefined;
      } else {
        const b =
          mapped === "progressBubbles"
            ? parseProgressModeToken(val)
            : parseBoolToken(val);
        if (b === undefined) {
          return {
            error:
              mapped === "progressBubbles"
                ? `Expected on|off|bubbles|ack for "${key}", got "${val}".`
                : `Expected on|off for "${key}", got "${val}".`,
          };
        }
        out[mapped] = b;
      }
    } else {
      return {
        error: `Unknown scope field "${key}". Supported: persona, model, enabled, bubbles, steer, ack, progress, punct.`,
      };
    }
  }
  return { patch: out };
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

function mergePersonaModelsField(
  existing: Record<string, string> | undefined,
  rawPatch: unknown,
): Record<string, string> | undefined {
  if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
    return existing ? { ...existing } : undefined;
  }
  const next: Record<string, string> = { ...(existing ?? {}) };
  for (const [rawId, val] of Object.entries(rawPatch as Record<string, unknown>)) {
    const id = normalizePersonaId(rawId);
    if (!id) continue;
    if (val === null || val === undefined || (typeof val === "string" && !val.trim())) {
      delete next[id];
    } else if (typeof val === "string") {
      next[id] = val.trim();
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export interface PokeExtensionOptions {
  ackDelayMs?: number;
  agentDir?: string;
  disableTransportInstall?: boolean;
  suggestMode?: boolean;
  resolveDefaultPersona?: (opts: {
    scopeKey: string;
    config: PokeConfig;
    hasExplicitScopePersona: boolean;
  }) => string | null | undefined;
}

export default function pokeStyleExtension(
  pi: ExtensionAPI,
  extOptions?: PokeExtensionOptions,
): void {
  const shadowMode = Boolean(extOptions?.disableTransportInstall);
  let config: PokeConfig = clonePokeConfig(DEFAULT_POKE_CONFIG);
  let configLoaded = false;
  let lastSeenRevision = -1;
  let lastConfigParseError: string | undefined;
  let lastModelWarning: string | undefined;
  let lastCtx: ExtensionContext | undefined;
  const convStates = new Map<string, ConversationTurnState>();
  let lastConvKey = "local:default";
  let lastRawPrompt: string | undefined;
  let lastTurnGroupId: string | undefined;
  let lastUserFeatures: ReturnType<typeof featuresFromPrompt> | undefined;
  let lastTurnPlatform: ChatPlatformId | undefined;
  let activeBusyPlatform: ChatPlatformId | undefined;
  let activeTurnConfig: EffectivePokeConfig | undefined;
  let currentStepText = "";
  let stepHadModelText = false;
  let stepIntermediateHandled = false;
  let lastProgressPhrase = "";
  let lastProgressAt = 0;
  const activeAckToolIds = new Set<string>();
  let anonAckSeq = 0;
  let pendingRuntimeRefresh = false;
  let sessionTimeZone: string | undefined;
  let unregisterTgUpdateHandler: (() => void) | undefined;
  let unregisterObEventHandler: (() => void) | undefined;

  const resolvedAgentDir = () => resolveAgentDir(extOptions?.agentDir);
  const asModelCtx = (
    c: ExtensionContext | undefined,
  ): ModelRuntimeContextLike | undefined =>
    c as unknown as ModelRuntimeContextLike | undefined;
  const formatCurrentStatus = (
    cfg: Pick<PokeConfig, "enabled" | "persona">,
    lintCount = 0,
  ): string => {
    if (lintCount > 0) return `poke lint ${lintCount}`;
    if (lastConfigParseError) return `poke config warn: ${lastConfigParseError}`;
    if (lastModelWarning) return `poke model warn: ${lastModelWarning}`;
    return formatActiveStatus(cfg, extOptions?.agentDir);
  };

  const telegramCtrl: TelegramBubbleController = createTelegramBubbleFetch({
    ackDelayMs: extOptions?.ackDelayMs,
  });
  const onebotCtrl: OneBotBubbleController = createOneBotBubbleController({
    ackDelayMs: extOptions?.ackDelayMs,
  });
  const wechatCtrl: WeChatBubbleController = createWeChatBubbleController({
    agentDir: extOptions?.agentDir,
    ackDelayMs: extOptions?.ackDelayMs,
    resolveScopeFlags: (scopeKey) => {
      if (activeTurnConfig && activeTurnConfig.scopeKey === scopeKey) {
        return {
          enabled: activeTurnConfig.enabled,
          features: activeTurnConfig.wechat,
        };
      }
      const eff = resolveEffectivePokeConfig(config, scopeKey);
      return {
        enabled: eff.enabled,
        features: eff.wechat,
      };
    },
  });

  const controllers: Record<ChatPlatformId, PlatformTransportController> = {
    telegram: telegramCtrl,
    onebot: onebotCtrl,
    wechat: wechatCtrl,
  };

  const modelRouter = createSessionModelRouter({
    pi: pi as unknown as {
      setModel?: (model: never) => Promise<boolean>;
      getThinkingLevel?: () => string;
      setThinkingLevel?: (level: never) => void;
    },
    getAgentDir: () => extOptions?.agentDir,
  });

  const currentTurnOrGlobalConfig = (): Pick<
    EffectivePokeConfig,
    "enabled" | "persona" | "telegram" | "onebot" | "wechat"
  > => activeTurnConfig ?? config;

  const isTurnInFlight = (ctx?: ExtensionContext): boolean => {
    if (activeBusyPlatform !== undefined || activeTurnConfig !== undefined) {
      return true;
    }
    const targetCtx = ctx ?? lastCtx;
    const idleFn = (targetCtx as { isIdle?: () => boolean } | undefined)?.isIdle;
    if (typeof idleFn === "function" && !idleFn.call(targetCtx)) {
      return true;
    }
    return false;
  };

  const steerTelegramMidTurn = (opts: {
    chatId: number;
    text: string;
    updateId?: number;
    messageId?: number;
  }): boolean => {
    const idKey = steerIdentityKey(opts);
    if (telegramCtrl.wasSteered(idKey)) return true;
    const snap = currentTurnOrGlobalConfig();
    if (activeBusyPlatform !== "telegram" || !snap.enabled || !snap.telegram.steer) return false;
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
    const snap = currentTurnOrGlobalConfig();
    if (activeBusyPlatform !== "onebot" || !snap.enabled || !snap.onebot.steer) return false;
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

  const canTelegramSteerInAnyScope = (): boolean =>
    config.telegram.steer ||
    Object.values(config.scopes ?? {}).some((ov) => ov.steer === true);

  const canOneBotSteerInAnyScope = (): boolean =>
    config.onebot.steer ||
    Object.values(config.scopes ?? {}).some((ov) => ov.steer === true);

  const syncTelegramTransport = (): void => {
    telegramCtrl.configure(config.telegram);
    unregisterTgUpdateHandler?.();
    unregisterTgUpdateHandler = undefined;

    if (canPlatformBeActiveInAnyScope(config, "telegram")) {
      telegramCtrl.install();
      if (canTelegramSteerInAnyScope()) {
        telegramCtrl.setMidTurnHandler((msg) => steerTelegramMidTurn(msg));
        unregisterTgUpdateHandler = registerLlblabUpdateHandler((update) => {
          const snap = currentTurnOrGlobalConfig();
          if (activeBusyPlatform !== "telegram" || !snap.enabled || !snap.telegram.steer) {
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

    if (canPlatformBeActiveInAnyScope(config, "onebot")) {
      onebotCtrl.install();
      if (canOneBotSteerInAnyScope()) {
        onebotCtrl.setMidTurnHandler((msg) => steerOneBotMidTurn(msg));
        unregisterObEventHandler = registerOneBotEventHandler((event) => {
          const snap = currentTurnOrGlobalConfig();
          if (activeBusyPlatform !== "onebot" || !snap.enabled || !snap.onebot.steer) {
            return "pass";
          }
          const extracted = extractOneBotInboundMessage(event);
          if (!extracted) return "pass";
          const active = onebotCtrl.getActiveTarget();
          if (!canSteerOneBotMidTurn(extracted, active, snap.onebot)) return "pass";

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

  const syncWeChatTransport = (): void => {
    wechatCtrl.configure(config.wechat);
    wechatCtrl.setStyleActive(config.enabled);
    if (canPlatformBeActiveInAnyScope(config, "wechat")) {
      wechatCtrl.install();
    } else {
      wechatCtrl.uninstall();
    }
  };

  const disarmAll = (): void => {
    for (const id of PLATFORM_IDS) controllers[id].disarm();
  };

  const refreshRuntime = (): void => {
    if (extOptions?.disableTransportInstall) return;
    if (typeof pi.registerMarkdownTransformer === "function") {
      if (config.enabled && config.terminalBubbles) {
        pi.registerMarkdownTransformer(terminalBubbleTransform, {
          messageTypes: ["assistant"],
        });
      } else {
        pi.registerMarkdownTransformer((md) => md, { messageTypes: ["assistant"] });
      }
    }
    syncTelegramTransport();
    syncOneBotTransport();
    syncWeChatTransport();
  };

  const endAllTurns = (): void => {
    activeBusyPlatform = undefined;
    activeTurnConfig = undefined;
    activeAckToolIds.clear();
    stepIntermediateHandled = false;
    for (const id of PLATFORM_IDS) controllers[id].endTurn();
    if (pendingRuntimeRefresh) {
      pendingRuntimeRefresh = false;
      refreshRuntime();
    }
  };

  const refreshConfigFromDisk = (): boolean => {
    const loaded = loadConfigSync(
      extOptions?.agentDir,
      configLoaded ? lastSeenRevision : undefined,
    );
    lastConfigParseError = loaded.parseError;
    if (!configLoaded || loaded.changed) {
      const prev = config;
      const hadPrior = configLoaded;
      config = loaded.config;
      lastSeenRevision = loaded.revision;
      configLoaded = true;

      if (!hadPrior) {
        if (activeBusyPlatform !== undefined) {
          pendingRuntimeRefresh = true;
        } else {
          refreshRuntime();
        }
      } else {
        const changedPersonaScopes = diffChangedPersonaScopes(prev, config);
        if (changedPersonaScopes.length > 0) {
          resetStyleScopesAcrossModules(changedPersonaScopes, resolvedAgentDir());
        }
        if (hasRuntimeTransportConfigChanged(prev, config)) {
          if (activeBusyPlatform !== undefined) {
            pendingRuntimeRefresh = true;
          } else {
            refreshRuntime();
          }
        }
      }
      setStatus(lastCtx, formatCurrentStatus(config));
      return true;
    }
    if (loaded.parseError) {
      setStatus(lastCtx, `poke config warn: ${loaded.parseError}`);
    }
    return false;
  };

  const applyTurnModelForPrompt = async (
    rawPrompt: string | undefined,
    ctx: ExtensionContext | undefined,
  ): Promise<EffectivePokeConfig> => {
    refreshConfigFromDisk();
    const scopeKey = extractConversationScopeKey(rawPrompt);
    const effective = resolveEffectivePokeConfig(config, scopeKey);
    if (extOptions?.resolveDefaultPersona) {
      const hasExplicitScopePersona = effective.matchedScopes.some(
        (k) => config.scopes?.[k]?.persona !== undefined,
      );
      const fallbackPersona = extOptions.resolveDefaultPersona({
        scopeKey,
        config,
        hasExplicitScopePersona,
      });
      if (fallbackPersona !== undefined) {
        effective.persona = fallbackPersona;
      }
    }
    if (shadowMode) {
      return effective;
    }
    const rawPersona =
      effective.enabled && effective.persona && !isPersonaDisabled(effective.persona)
        ? resolvePersona(effective.persona, { agentDir: extOptions?.agentDir })
        : null;
    const resolvedP = rawPersona ? enrichPersonaWithConfigModel(rawPersona, config) : null;
    const modelRes = await modelRouter.ensureTurnModel({
      scopeModel: effective.enabled ? effective.model : undefined,
      personaModel: resolvedP?.model,
      personaThinking: resolvedP?.thinking,
      ctx: asModelCtx(ctx),
    });
    const prevModelWarn = lastModelWarning;
    lastModelWarning = modelRes.warning;
    if (lastModelWarning) {
      setStatus(ctx ?? lastCtx, `poke model warn: ${lastModelWarning}`);
    } else if (prevModelWarn) {
      setStatus(ctx ?? lastCtx, formatCurrentStatus(effective));
    }
    return effective;
  };

  const moduleEntry: StyleRuntimeModule = {
    id: "poke",
    get agentDir() {
      return resolvedAgentDir();
    },
    getState(scope?: string) {
      refreshConfigFromDisk();
      const effective = resolveEffectivePokeConfig(config, scope);
      const resolvedP =
        effective.enabled && effective.persona && !isPersonaDisabled(effective.persona)
          ? resolvePersona(effective.persona, { agentDir: extOptions?.agentDir })
          : null;
      return {
        config: clonePokeConfig(config),
        effective,
        resolvedPersonaId: resolvedP?.id ?? null,
        lastScopeKey: lastConvKey,
        ...(lastConfigParseError ? { parseError: lastConfigParseError } : {}),
        model: {
          ...modelRouter.getActiveState(asModelCtx(lastCtx)),
          available: modelRouter.getAvailableModels(asModelCtx(lastCtx)),
        },
      };
    },
    async patchConfig(patch: Record<string, unknown>, opts?: { scope?: string }) {
      const targetScope = opts?.scope?.trim();
      await withFileWriteLock(configPath(extOptions?.agentDir), async () => {
        refreshConfigFromDisk();
        const prev = clonePokeConfig(config);
        const nextConfig = applyPokeConfigPatch(prev, patch, targetScope, {
          clearEmptyScope: true,
        });

        const nextRevision = await saveConfigUnlocked(nextConfig, extOptions?.agentDir);
        config = nextConfig;
        lastSeenRevision = nextRevision;
        lastConfigParseError = undefined;
        configLoaded = true;

        const changedScopes = diffChangedPersonaScopes(prev, config);
        if (changedScopes.length > 0) {
          resetStyleScopesAcrossModules(changedScopes, resolvedAgentDir());
        }
        if (hasRuntimeTransportConfigChanged(prev, config)) {
          if (activeBusyPlatform !== undefined) {
            pendingRuntimeRefresh = true;
          } else {
            pendingRuntimeRefresh = false;
            refreshRuntime();
          }
        }
        setStatus(lastCtx, formatCurrentStatus(config));
      });
      return moduleEntry.getState(targetScope);
    },
    resetScope(scope?: string) {
      deleteMatchingScopeEntries(convStates, scope);
    },
    async switchHostModel(
      spec: string | null,
      opts?: { persistDefault?: boolean; allowUnlisted?: boolean },
    ) {
      if (!spec || !spec.trim()) {
        return { ok: false, error: "Model spec must not be empty." };
      }
      const isBusy = isTurnInFlight(lastCtx);
      const modelCtx = asModelCtx(lastCtx);
      const res = await modelRouter.switchGlobalModel(spec, modelCtx, {
        ...opts,
        deferApply: isBusy,
      });
      if (res.ok) {
        const prevWarn = lastModelWarning;
        lastModelWarning = modelRouter.getActiveState(modelCtx).warning;
        if (prevWarn && !lastModelWarning) {
          setStatus(lastCtx, formatCurrentStatus(config));
        }
      }
      return res;
    },
  };

  let unregisterModule = extOptions?.disableTransportInstall
    ? () => {}
    : registerStyleModule(moduleEntry);

  if (
    !extOptions?.disableTransportInstall &&
    typeof pi.registerTool === "function" &&
    !getExternalMemoryProvider(resolvedAgentDir())
  ) {
    pi.registerTool({
      name: "remember_chat_fact",
      label: "Update Workspace Chat Memory (USER.md / MEMORY.md)",
      description:
        "Persist or remove a concise, durable user fact, reply-style/humour preference, or shared relationship note in the agent workspace's USER.md or MEMORY.md so you remember it across future sessions.",
      promptSnippet:
        "File-backed cross-session memory (USER.md / MEMORY.md). Call silently ONLY when the user shares an enduring personal preference, explicit reply-style/humour correction (e.g. '按我的风格应该回...'), nickname, routine, or recurring context worth remembering across restarts.",
      promptGuidelines: [
        "Save only durable facts (e.g. how the user likes to be called, explicit reply-style / humour / brevity preferences in `target: 'user'`, food/sleep habits, ongoing projects or game progress) — never save transient banter, raw chat transcripts, or secrets/tokens.",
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
        const explicitTarget: MemoryTarget | undefined =
          params.target === "user"
            ? "user"
            : params.target === "memory"
              ? "memory"
              : undefined;
        const target: MemoryTarget = explicitTarget ?? "memory";
        const action = params.action === "remove" ? "remove" : "save";
        const extMem = getExternalMemoryProvider(resolvedAgentDir());
        if (extMem) {
          const delegated = await extMem.rememberFact({
            ...(action === "remove" && !explicitTarget ? {} : { target }),
            action,
            fact,
            prompt: lastRawPrompt,
          });
          return {
            content: [{ type: "text", text: delegated.message }],
            details: delegated,
          };
        }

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

  const switchPersonaCmd = async (
    rawTarget: string,
    ctx: ExtensionContext,
    scopeKey?: string,
  ): Promise<void> => {
    const isScoped = Boolean(scopeKey && scopeKey.toLowerCase() !== "global");
    if (isScoped && (rawTarget.toLowerCase() === "clear" || rawTarget.toLowerCase() === "inherit")) {
      await moduleEntry.patchConfig({ persona: undefined }, { scope: scopeKey });
      ctx.ui.notify(`persona override cleared for scope "${scopeKey}"`, "info");
      return;
    }

    if (isPersonaDisabled(rawTarget)) {
      await moduleEntry.patchConfig(
        { persona: null },
        isScoped ? { scope: scopeKey } : undefined,
      );
      ctx.ui.notify(
        isScoped
          ? `persona cleared (pure Poke) for scope "${scopeKey}"`
          : "persona cleared (pure Poke style)",
        "info",
      );
      return;
    }

    const found = resolvePersona(rawTarget, { agentDir: extOptions?.agentDir });
    if (!found) {
      const names = listPersonas({ agentDir: extOptions?.agentDir }).map((p) => p.id);
      const hint = names.length > 0 ? ` Available: ${names.join(", ")}, none` : "";
      ctx.ui.notify(`persona not found: ${rawTarget}.${hint}`, "warning");
      return;
    }

    await moduleEntry.patchConfig(
      { persona: found.id },
      isScoped ? { scope: scopeKey } : undefined,
    );
    ctx.ui.notify(
      isScoped
        ? `scope "${scopeKey}" persona switched to ${found.displayName} (${found.id})`
        : `persona switched to ${found.displayName} (${found.id}, ${found.source})`,
      "info",
    );
  };

  if (!extOptions?.disableTransportInstall) {
    refreshConfigFromDisk();
  }

  pi.on("session_start", async (_event, ctx) => {
    lastCtx = ctx;
    unregisterModule();
    if (!shadowMode) {
      unregisterModule = registerStyleModule(moduleEntry);
    }
    const loaded = loadConfigSync(extOptions?.agentDir);
    config = loaded.config;
    lastSeenRevision = loaded.revision;
    lastConfigParseError = loaded.parseError;
    configLoaded = true;
    convStates.clear();
    lastConvKey = "local:default";
    lastRawPrompt = undefined;
    lastTurnGroupId = undefined;
    lastUserFeatures = undefined;
    lastTurnPlatform = undefined;
    activeBusyPlatform = undefined;
    activeTurnConfig = undefined;
    activeAckToolIds.clear();
    pendingRuntimeRefresh = false;
    sessionTimeZone = undefined;
    if (!shadowMode) {
      const startModel = await modelRouter.syncOnSessionStart(asModelCtx(ctx));
      lastModelWarning = startModel.warning;
      disarmAll();
      refreshRuntime();
      setStatus(ctx, formatCurrentStatus(config));
    }
  });

  pi.on("session_shutdown", async () => {
    unregisterModule();
    lastCtx = undefined;
    lastModelWarning = undefined;
    activeBusyPlatform = undefined;
    activeTurnConfig = undefined;
    activeAckToolIds.clear();
    pendingRuntimeRefresh = false;
    convStates.clear();
    unregisterObEventHandler?.();
    unregisterObEventHandler = undefined;
    unregisterTgUpdateHandler?.();
    unregisterTgUpdateHandler = undefined;
    if (!shadowMode) {
      disarmAll();
      endAllTurns();
      wechatCtrl.uninstall();
      onebotCtrl.uninstall();
      telegramCtrl.uninstall();
    }
  });

  pi.on("model_select", async (event, ctx) => {
    if (shadowMode) return;
    if (ctx) lastCtx = ctx;
    const selected = (event as { model?: RuntimeModelLike }).model;
    const modelCtx = asModelCtx(ctx);
    const prevWarn = lastModelWarning;
    modelRouter.onExternalModelSelect(selected, modelCtx);
    lastModelWarning = modelRouter.getActiveState(modelCtx).warning;
    if (prevWarn && !lastModelWarning) {
      setStatus(ctx ?? lastCtx, formatCurrentStatus(config));
    }
  });

  pi.on("input", async (event, ctx) => {
    if (shadowMode) return;
    if (ctx) lastCtx = ctx;
    const text =
      event && typeof (event as { text?: unknown }).text === "string"
        ? (event as { text: string }).text
        : undefined;
    if (!text || text.trimStart().startsWith("/")) return;
    if (isTurnInFlight(ctx)) return;
    await applyTurnModelForPrompt(text, ctx);
  });

  if (!shadowMode) pi.registerCommand("poke", {
    description:
      "Poke-style tone, persona & model routing: /poke on|off|status|progress [ack|bubbles|on|off]|bubbles|tui|telegram|onebot|wechat|web|persona [list|<name>|none] [--scope <k>]|model [list|<spec>|clear] [--scope <k>|--persona <id>]|scope [list|set|clear]|memory [show|user|add|del|clear]",
    handler: async (args, ctx) => {
      lastCtx = ctx;
      refreshConfigFromDisk();
      const trimmed = (args ?? "").trim();
      const parts = trimmed ? trimmed.split(/\s+/) : [];
      const cmd = (parts[0] ?? "").toLowerCase();
      const rest = parts.slice(1).join(" ").trim();

      if (!cmd || cmd === "status") {
        const resolved = config.persona
          ? resolvePersona(config.persona, { agentDir: extOptions?.agentDir })
          : null;
        const personaLabel = !config.persona
          ? "none (pure Poke)"
          : resolved
            ? resolved.id
            : `${config.persona} (missing)`;
        const tg = config.telegram;
        const ob = config.onebot;
        const wx = config.wechat;
        const usersLabel = ob.allowedUsers.length > 0 ? ob.allowedUsers.length : "all";
        const groupsLabel = ob.allowedGroups.length > 0 ? ob.allowedGroups.length : "all";
        const extMem = getExternalMemoryProvider(resolvedAgentDir());
        const mem: ExternalMemoryInspectResult = extMem
          ? extMem.inspectMemory({ prompt: lastRawPrompt })
          : inspectWorkspaceMemory(extOptions?.agentDir);
        const pendingLint = convStates.get(lastConvKey)?.previousIssues.length ?? 0;
        const mState = modelRouter.getActiveState(asModelCtx(ctx));
        const modelLabel = mState.activeModel
          ? `${formatModelSpec(mState.activeModel, mState.activeThinking)}${
              mState.overrideActive ? ` (${mState.overrideSource} override)` : ""
            }`
          : "host-default";
        const scopeCount = Object.keys(config.scopes ?? {}).length;
        const errSuffix = [
          lastConfigParseError ? `; config warning: ${lastConfigParseError}` : "",
          mState.warning ? `; model warning: ${mState.warning}` : "",
        ].join("");
        const personaMemSuffix =
          extMem && "personaItems" in mem && Array.isArray(mem.personaItems) && mem.personaRelPath
            ? `, persona=${mem.personaItems.length}`
            : "";
        const wb = config.web;
        ctx.ui.notify(
          `poke-style: ${config.enabled ? "on" : "off"}; persona: ${personaLabel}; model: ${modelLabel}; scopes: ${scopeCount}; last scope: ${lastConvKey}; tui bubbles: ${
            config.terminalBubbles ? "on" : "off"
          }; memory: user=${mem.userItems.length}, notes=${mem.memoryItems.length}${personaMemSuffix}; telegram (bubbles=${tg.bubbles ? "on" : "off"}, steer=${tg.steer ? "on" : "off"}, ack=${
            tg.slowAck ? "on" : "off"
          }, progress=${tg.progressBubbles ? "bubbles" : "ack"}, punct=${tg.normalizePunctuation ? "on" : "off"}); onebot (bubbles=${
            ob.bubbles ? "on" : "off"
          }, steer=${ob.steer ? "on" : "off"}, ack=${ob.slowAck ? "on" : "off"}, progress=${ob.progressBubbles ? "bubbles" : "ack"}, punct=${
            ob.normalizePunctuation ? "on" : "off"
          }, at=${ob.groupRequireAt ? "on" : "off"}, users=${usersLabel}, groups=${groupsLabel}); wechat (bubbles=${wx.bubbles ? "on" : "off"}, steer=${wx.steer ? "on" : "off"}, ack=${wx.slowAck ? "on" : "off"}, progress=${wx.progressBubbles ? "bubbles" : "ack"}, punct=${wx.normalizePunctuation ? "on" : "off"}); web (bubbles=${wb.bubbles ? "on" : "off"}, steer=${wb.steer ? "on" : "off"}, ack=${wb.slowAck ? "on" : "off"}, progress=${wb.progressBubbles ? "bubbles" : "ack"}, punct=${wb.normalizePunctuation ? "on" : "off"}); pending lint issues: ${pendingLint}${errSuffix}`,
          "info",
        );
        return;
      }

      if (cmd === "on") {
        await moduleEntry.patchConfig({ enabled: true });
        ctx.ui.notify("poke-style enabled", "info");
        return;
      }

      if (cmd === "off") {
        endAllTurns();
        await moduleEntry.patchConfig({ enabled: false });
        disarmAll();
        ctx.ui.notify("poke-style disabled", "info");
        return;
      }

      if (cmd === "bubbles") {
        const sub = rest.toLowerCase();
        if (!sub || sub === "on") {
          await moduleEntry.patchConfig({
            terminalBubbles: true,
            telegram: { bubbles: true },
            onebot: { bubbles: true },
            web: { bubbles: true },
          });
          ctx.ui.notify("bubbles on (terminal + telegram + onebot + web; use /poke wechat bubbles on for WeChat UIA)", "info");
          return;
        }
        if (sub === "off") {
          await moduleEntry.patchConfig({
            terminalBubbles: false,
            telegram: { bubbles: false },
            onebot: { bubbles: false },
            wechat: { bubbles: false },
            web: { bubbles: false },
          });
          disarmAll();
          ctx.ui.notify("bubbles off (terminal + telegram + onebot + wechat + web)", "info");
          return;
        }
      }

      if (cmd === "tui") {
        const sub = rest.toLowerCase();
        if (!sub || sub === "on" || sub === "off") {
          const on = sub !== "off";
          await moduleEntry.patchConfig({ terminalBubbles: on });
          ctx.ui.notify(`terminal bubbles ${on ? "on" : "off"}`, "info");
          return;
        }
      }

      if (cmd === "progress") {
        const { value: scopeOpt, rest: modeArg } = extractFlagOption(rest, [
          "--scope",
          "-s",
        ]);
        const isScopedProgress = Boolean(scopeOpt && scopeOpt.toLowerCase() !== "global");
        const effProgressCfg = isScopedProgress
          ? resolveEffectivePokeConfig(config, scopeOpt)
          : config;
        const scopeLower = (scopeOpt ?? "").toLowerCase();
        const currentProgressVal = isScopedProgress
          ? scopeLower.startsWith("onebot:")
            ? effProgressCfg.onebot.progressBubbles
            : scopeLower.startsWith("wechat:")
              ? effProgressCfg.wechat.progressBubbles
              : scopeLower.startsWith("web:")
                ? effProgressCfg.web.progressBubbles
                : effProgressCfg.telegram.progressBubbles
          : config.telegram.progressBubbles;
        const parsed = modeArg ? parseProgressModeToken(modeArg) : !currentProgressVal;
        if (parsed !== undefined) {
          const isAckExplicit = modeArg.toLowerCase() === "ack";
          if (isScopedProgress && scopeOpt) {
            await moduleEntry.patchConfig(
              {
                progressBubbles: parsed,
                ...(isAckExplicit ? { slowAck: true } : {}),
              },
              { scope: scopeOpt },
            );
            ctx.ui.notify(
              `scope "${scopeOpt}" progress mode: ${parsed ? "bubbles (live narration)" : "ack (quiet pause)"}`,
              "info",
            );
          } else {
            await moduleEntry.patchConfig({
              telegram: {
                progressBubbles: parsed,
                ...(isAckExplicit ? { slowAck: true } : {}),
              },
              onebot: {
                progressBubbles: parsed,
                ...(isAckExplicit ? { slowAck: true } : {}),
              },
              wechat: {
                progressBubbles: parsed,
              },
              web: {
                progressBubbles: parsed,
                ...(isAckExplicit ? { slowAck: true } : {}),
              },
            });
            ctx.ui.notify(
              `progress mode: ${parsed ? "bubbles (live narration)" : "ack (quiet pause)"}`,
              "info",
            );
          }
          return;
        }
      }

      if (cmd === "telegram" || cmd === "wechat" || cmd === "wx" || cmd === "web") {
        const platformKey: "telegram" | "wechat" | "web" =
          cmd === "wx" ? "wechat" : cmd;
        const subParts = rest ? rest.toLowerCase().split(/\s+/) : [];
        const feature = subParts[0] ?? "";
        const val = subParts[1] ?? "";
        if (feature === "on" || feature === "off") {
          const on = feature === "on";
          if (!on && platformKey !== "web") {
            if (activeBusyPlatform === platformKey) activeBusyPlatform = undefined;
            controllers[platformKey].endTurn();
            controllers[platformKey].disarm();
          }
          const platformPatch =
            platformKey === "wechat"
              ? {
                  ...(on ? {} : { bubbles: false, slowAck: false, progressBubbles: false }),
                  steer: on,
                  normalizePunctuation: on,
                }
              : {
                  bubbles: on,
                  steer: on,
                  slowAck: on,
                  ...(on ? {} : { progressBubbles: false }),
                  normalizePunctuation: on,
                };
          await moduleEntry.patchConfig({ [platformKey]: platformPatch });
          ctx.ui.notify(`${platformKey} features ${on ? "on" : "off"}`, "info");
          return;
        }
        const keyMap = new Map<string, keyof PlatformFeatureConfig>([
          ["bubbles", "bubbles"],
          ["steer", "steer"],
          ["ack", "slowAck"],
          ["progress", "progressBubbles"],
          ["punct", "normalizePunctuation"],
        ]);
        const targetKey = keyMap.get(feature);
        if (targetKey) {
          const parsedVal =
            targetKey === "progressBubbles"
              ? val
                ? parseProgressModeToken(val)
                : !config[platformKey].progressBubbles
              : !val
                ? !config[platformKey][targetKey]
                : parseBoolToken(val);
          if (parsedVal !== undefined) {
            if (platformKey === "telegram" && targetKey === "bubbles" && !parsedVal) {
              telegramCtrl.disarm();
            }
            await moduleEntry.patchConfig({ [platformKey]: { [targetKey]: parsedVal } });
            ctx.ui.notify(`${platformKey}.${feature} ${parsedVal ? "on" : "off"}`, "info");
            return;
          }
        }
      }

      if (cmd === "onebot") {
        const rawTokens = rest ? rest.split(/\s+/) : [];
        const feature = (rawTokens[0] ?? "").toLowerCase();
        const subRest = rawTokens.slice(1).join(" ").trim();
        const val = (rawTokens[1] ?? "").toLowerCase();

        if (feature === "on" || feature === "off") {
          const on = feature === "on";
          if (!on) {
            if (activeBusyPlatform === "onebot") activeBusyPlatform = undefined;
            onebotCtrl.endTurn();
            onebotCtrl.disarm();
          }
          await moduleEntry.patchConfig({
            onebot: {
              bubbles: on,
              steer: on,
              slowAck: on,
              ...(on ? {} : { progressBubbles: false }),
              normalizePunctuation: on,
            },
          });
          ctx.ui.notify(`onebot features ${on ? "on" : "off"}`, "info");
          return;
        }

        if (feature === "allow-user" || feature === "allow-users") {
          const updated = mutateWhitelist(config.onebot.allowedUsers, subRest);
          if (updated) {
            await moduleEntry.patchConfig({ onebot: { allowedUsers: updated.next } });
            ctx.ui.notify(`onebot.allowedUsers: ${updated.summary}`, "info");
            return;
          }
        }

        if (feature === "allow-group" || feature === "allow-groups") {
          const updated = mutateWhitelist(config.onebot.allowedGroups, subRest);
          if (updated) {
            await moduleEntry.patchConfig({ onebot: { allowedGroups: updated.next } });
            ctx.ui.notify(`onebot.allowedGroups: ${updated.summary}`, "info");
            return;
          }
        }

        const keyMap = new Map<
          string,
          keyof Pick<
            OneBotFeatureConfig,
            "bubbles" | "steer" | "slowAck" | "progressBubbles" | "normalizePunctuation" | "groupRequireAt"
          >
        >([
          ["bubbles", "bubbles"],
          ["steer", "steer"],
          ["ack", "slowAck"],
          ["progress", "progressBubbles"],
          ["punct", "normalizePunctuation"],
          ["at", "groupRequireAt"],
        ]);
        const targetKey = keyMap.get(feature);
        if (targetKey) {
          const parsedVal =
            targetKey === "progressBubbles"
              ? val
                ? parseProgressModeToken(val)
                : !config.onebot.progressBubbles
              : !val
                ? !config.onebot[targetKey]
                : parseBoolToken(val);
          if (parsedVal !== undefined) {
            if (targetKey === "bubbles" && !parsedVal) onebotCtrl.disarm();
            await moduleEntry.patchConfig({ onebot: { [targetKey]: parsedVal } });
            ctx.ui.notify(`onebot.${feature} ${parsedVal ? "on" : "off"}`, "info");
            return;
          }
        }
      }

      if (cmd === "persona" || cmd === "personas") {
        const { value: scopeOpt, rest: targetArg } = extractFlagOption(rest, [
          "--scope",
          "-s",
        ]);
        if (!targetArg || targetArg.toLowerCase() === "list") {
          ctx.ui.notify(formatPersonaList(config, extOptions?.agentDir), "info");
          return;
        }
        await switchPersonaCmd(targetArg, ctx, scopeOpt);
        return;
      }

      if (cmd === "use" && rest) {
        const { value: scopeOpt, rest: targetArg } = extractFlagOption(rest, [
          "--scope",
          "-s",
        ]);
        if (targetArg) {
          await switchPersonaCmd(targetArg, ctx, scopeOpt);
          return;
        }
      }

      if (cmd === "model" || cmd === "models") {
        const { value: scopeOpt, rest: afterScope } = extractFlagOption(rest, [
          "--scope",
          "-s",
        ]);
        const { value: personaOpt, rest: modelArg } = extractFlagOption(afterScope, [
          "--persona",
          "-p",
        ]);
        const modelCtx = asModelCtx(ctx);
        const available = await modelRouter.refreshAvailableModels(modelCtx);

        if (!modelArg || modelArg.toLowerCase() === "list" || modelArg.toLowerCase() === "status") {
          const st = modelRouter.getActiveState(modelCtx);
          const activeLabel = st.activeModel
            ? formatModelSpec(st.activeModel, st.activeThinking)
            : "none";
          const baseLabel = st.baseline
            ? formatModelSpec(st.baseline.model, st.baseline.thinking)
            : "none";
          const lines = [
            `Active model: ${activeLabel}${
              st.overrideActive ? ` (${st.overrideSource} override)` : ""
            }`,
            `Baseline model: ${baseLabel}`,
          ];
          if (available.length > 0) {
            lines.push("Available models:");
            for (const m of available) {
              const cid = canonicalModelId(m);
              const marker =
                st.activeModel &&
                st.activeModel.provider === m.provider &&
                st.activeModel.id === m.id
                  ? "*"
                  : " ";
              lines.push(`${marker} ${cid}${m.name ? ` (${m.name})` : ""}`);
            }
          }
          const scopedModels = Object.entries(config.scopes ?? {}).filter(
            ([, ov]) => ov.model !== undefined,
          );
          if (scopedModels.length > 0) {
            lines.push(
              `Scoped models: ${scopedModels
                .map(([k, ov]) => `${k}=${ov.model ?? "baseline"}`)
                .join(", ")}`,
            );
          }
          lines.push(
            "Use `/poke model <provider/id[:thinking]>` globally, or add `--scope <key>` / `--persona <id>`.",
          );
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }

        if (personaOpt) {
          const p = resolvePersona(personaOpt, { agentDir: extOptions?.agentDir });
          if (!p) {
            ctx.ui.notify(`persona not found: "${personaOpt}"`, "warning");
            return;
          }
          const lower = modelArg.toLowerCase();
          if (lower === "clear" || lower === "none") {
            if (p.source === "user") {
              await upsertUserPersona(
                {
                  id: p.id,
                  displayName: p.displayName,
                  description: p.description,
                  pronouns: p.pronouns,
                  model: null,
                  thinking: null,
                  body: p.body,
                },
                { agentDir: extOptions?.agentDir },
              );
            }
            await moduleEntry.patchConfig({ personaModels: { [p.id]: null } });
            ctx.ui.notify(`cleared preferred model on persona "${p.id}"`, "info");
            return;
          }
          const match = resolveModelFromAvailable(modelArg, available);
          if (match.status !== "matched") {
            ctx.ui.notify(
              match.status === "ambiguous"
                ? `ambiguous model "${match.query}": ${match.candidates.join(", ")}`
                : `model not found: "${match.query}"`,
              "warning",
            );
            return;
          }
          const canonicalSpec = formatModelSpec(match.model, match.thinking);
          if (p.source === "builtin") {
            await moduleEntry.patchConfig({
              personaModels: { [p.id]: canonicalSpec },
            });
          } else {
            await upsertUserPersona(
              {
                id: p.id,
                displayName: p.displayName,
                description: p.description,
                pronouns: p.pronouns,
                model: match.canonicalId,
                thinking: match.thinking ?? null,
                body: p.body,
              },
              { agentDir: extOptions?.agentDir },
            );
            if (config.personaModels?.[p.id]) {
              await moduleEntry.patchConfig({ personaModels: { [p.id]: null } });
            }
          }
          ctx.ui.notify(
            `bound persona "${p.id}" preferred model to ${canonicalSpec}`,
            "info",
          );
          return;
        }

        if (scopeOpt && scopeOpt.toLowerCase() !== "global") {
          const lower = modelArg.toLowerCase();
          if (lower === "clear" || lower === "inherit") {
            await moduleEntry.patchConfig({ model: undefined }, { scope: scopeOpt });
            ctx.ui.notify(`cleared model override for scope "${scopeOpt}"`, "info");
            return;
          }
          if (lower === "baseline" || lower === "default" || lower === "none") {
            await moduleEntry.patchConfig({ model: null }, { scope: scopeOpt });
            ctx.ui.notify(`scope "${scopeOpt}" pinned to host baseline model`, "info");
            return;
          }
          const match = resolveModelFromAvailable(modelArg, available);
          if (match.status !== "matched") {
            ctx.ui.notify(
              match.status === "ambiguous"
                ? `ambiguous model "${match.query}": ${match.candidates.join(", ")}`
                : `model not found: "${match.query}"`,
              "warning",
            );
            return;
          }
          const canonicalSpec = formatModelSpec(match.model, match.thinking);
          await moduleEntry.patchConfig({ model: canonicalSpec }, { scope: scopeOpt });
          ctx.ui.notify(`scope "${scopeOpt}" model set to ${canonicalSpec}`, "info");
          return;
        }

        const res = await moduleEntry.switchHostModel!(modelArg, { persistDefault: true });
        if (res.ok === false) {
          ctx.ui.notify(String(res.error ?? "failed to switch model"), "warning");
          return;
        }
        const switchedModel = res.model as RuntimeModelLike;
        const switchedSpec = formatModelSpec(
          switchedModel,
          res.thinking as Parameters<typeof formatModelSpec>[1],
        );
        ctx.ui.notify(
          res.stagedForNextTurn
            ? `host model staged for next turn: ${switchedSpec}`
            : `host model switched to ${switchedSpec}`,
          "info",
        );
        return;
      }

      if (cmd === "scope" || cmd === "scopes") {
        const subTokens = rest ? rest.split(/\s+/) : [];
        const sub = (subTokens[0] ?? "list").toLowerCase();

        if (sub === "list") {
          const entries = Object.entries(config.scopes ?? {});
          if (entries.length === 0) {
            ctx.ui.notify(
              `poke scopes: (none configured; last active scope: ${lastConvKey})`,
              "info",
            );
          } else {
            ctx.ui.notify(
              [
                `Last active scope: ${lastConvKey}`,
                ...entries.map(([k, v]) => `${k}: ${JSON.stringify(v)}`),
              ].join("\n"),
              "info",
            );
          }
          return;
        }

        if (sub === "set" && subTokens.length >= 3) {
          const scopeKey = subTokens[1]!;
          const parsed = parsePokeScopeAssignments(subTokens.slice(2), extOptions?.agentDir);
          if (parsed.error || !parsed.patch) {
            ctx.ui.notify(
              parsed.error ??
                "usage: /poke scope set <scopeKey> <persona=...|model=...|enabled=on|off|bubbles=on|off|steer=on|off|ack=on|off|punct=on|off>...",
              "warning",
            );
            return;
          }
          if (
            typeof parsed.patch.model === "string" &&
            parsed.patch.model.trim()
          ) {
            const modelCtx = asModelCtx(ctx);
            const available = await modelRouter.refreshAvailableModels(modelCtx);
            if (
              typeof modelCtx?.modelRegistry?.getAvailable === "function" ||
              available.length > 0
            ) {
              const mRes = resolveModelFromAvailable(parsed.patch.model, available);
              if (mRes.status !== "matched") {
                ctx.ui.notify(
                  mRes.status === "ambiguous"
                    ? `ambiguous model "${mRes.query}": ${mRes.candidates.join(", ")}`
                    : `model not found: "${mRes.query}"`,
                  "warning",
                );
                return;
              }
              parsed.patch.model = formatModelSpec(mRes.model, mRes.thinking);
            }
          }
          await moduleEntry.patchConfig(parsed.patch, { scope: scopeKey });
          ctx.ui.notify(`scope "${scopeKey}" updated`, "info");
          return;
        }

        if (sub === "clear") {
          const targetScope = subTokens[1]?.trim() || "all";
          await moduleEntry.patchConfig({}, { scope: targetScope });
          resetStyleScopesAcrossModules(
            targetScope.toLowerCase() === "all" ? "*" : targetScope,
            resolvedAgentDir(),
          );
          ctx.ui.notify(
            targetScope.toLowerCase() === "all"
              ? "cleared all poke scopes"
              : `cleared poke scope "${targetScope}"`,
            "info",
          );
          return;
        }

        ctx.ui.notify(
          "usage: /poke scope [list|set <scopeKey> <key=val>...|clear [scopeKey|all]]",
          "warning",
        );
        return;
      }

      if (cmd === "memory" || cmd === "mem") {
        const subTokens = rest ? rest.split(/\s+/) : [];
        const sub = (subTokens[0] ?? "show").toLowerCase();
        const subRest = subTokens.slice(1).join(" ").trim();
        const extMem = getExternalMemoryProvider(resolvedAgentDir());

        if (sub === "show" || sub === "list") {
          const info: ExternalMemoryInspectResult = extMem
            ? extMem.inspectMemory({ prompt: lastRawPrompt })
            : inspectWorkspaceMemory(extOptions?.agentDir);
          const personaNote =
            extMem && "activePersonaId" in info
              ? `, persona=${info.activePersonaId ?? "none"}`
              : "";
          const header = extMem
            ? `Scoped AMR memory (${info.dir}, scope=${info.scopeKey ?? lastConvKey}${personaNote}, episodes=${info.episodeCount ?? 0}):`
            : `Workspace memory (${info.dir}):`;
          const lines = [header];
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
          if (extMem && info.personaRelPath) {
            const pItems = info.personaItems ?? [];
            lines.push(
              pItems.length > 0
                ? `${info.personaRelPath} (${pItems.length}):\n${pItems.map((i) => `- ${i}`).join("\n")}`
                : `${info.personaRelPath}: (empty)`,
            );
          }
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }

        if ((sub === "user" || sub === "add" || sub === "persona") && subRest) {
          if (sub === "persona") {
            if (!extMem) {
              ctx.ui.notify(
                "persona-scoped memory slices require pi-scoped-memory",
                "warning",
              );
              return;
            }
            const res = await extMem.rememberFact({
              target: "persona",
              action: "save",
              fact: subRest,
              prompt: lastRawPrompt,
              refreshSnapshot: true,
            });
            ctx.ui.notify(res.message, res.ok ? "info" : "warning");
            return;
          }
          const target: MemoryTarget = sub === "user" ? "user" : "memory";
          if (extMem) {
            const res = await extMem.rememberFact({
              target,
              action: "save",
              fact: subRest,
              prompt: lastRawPrompt,
              refreshSnapshot: true,
            });
            ctx.ui.notify(res.message, res.ok ? "info" : "warning");
            return;
          }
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
          let delTarget: "memory" | "user" | "persona" | "all" = extMem ? "memory" : "all";
          let delPersonaId: string | undefined;
          let delQuery = subRest;
          if (/^--user(?:\s|$)/i.test(delQuery)) {
            delTarget = "user";
            delQuery = delQuery.replace(/^--user\s*/i, "").trim();
          } else if (/^--persona=/i.test(delQuery)) {
            const sp = delQuery.indexOf(" ");
            if (sp > "--persona=".length) {
              delTarget = "persona";
              delPersonaId = delQuery.slice("--persona=".length, sp).trim();
              delQuery = delQuery.slice(sp + 1).trim();
            } else {
              delTarget = "persona";
              delPersonaId = delQuery.slice("--persona=".length).trim();
              delQuery = "";
            }
          } else if (/^--persona(?:\s|$)/i.test(delQuery)) {
            delTarget = "persona";
            const after = delQuery.replace(/^--persona\s*/i, "").trim();
            const sp = after.indexOf(" ");
            if (sp > 0) {
              const maybeId = after.slice(0, sp).trim();
              if (resolvePersona(maybeId, { agentDir: extOptions?.agentDir })) {
                delPersonaId = normalizePersonaId(maybeId);
                delQuery = after.slice(sp + 1).trim();
              } else {
                delQuery = after;
              }
            } else {
              delQuery = after;
            }
          }
          if (!delQuery) {
            ctx.ui.notify(
              "usage: /poke memory del [--user|--persona[=<id>]] <query>",
              "warning",
            );
            return;
          }
          if (extMem) {
            const res = await extMem.rememberFact({
              target: delTarget === "all" ? "memory" : delTarget,
              personaId: delPersonaId,
              action: "remove",
              fact: delQuery,
              prompt: lastRawPrompt,
              refreshSnapshot: true,
            });
            ctx.ui.notify(res.message, res.ok ? "info" : "warning");
            return;
          }
          if (delTarget === "persona") {
            ctx.ui.notify(
              "persona-scoped memory slices require pi-scoped-memory",
              "warning",
            );
            return;
          }
          const removed = removeWorkspaceMemoryFact({
            query: delQuery,
            target: delTarget,
            agentDir: extOptions?.agentDir,
          });
          ctx.ui.notify(`removed ${removed} memory item(s)`, "info");
          return;
        }

        if (sub === "clear") {
          const clearArg = subRest.toLowerCase();
          if (clearArg === "persona") {
            if (!extMem) {
              ctx.ui.notify(
                "persona-scoped memory slices require pi-scoped-memory",
                "warning",
              );
              return;
            }
            const res = await extMem.clearMemory({
              target: "persona",
              prompt: lastRawPrompt,
            });
            ctx.ui.notify(`cleared persona scoped memory (${res.removed} item(s))`, "info");
            return;
          }
          if (
            clearArg !== "" &&
            clearArg !== "all" &&
            clearArg !== "user" &&
            clearArg !== "memory"
          ) {
            ctx.ui.notify(
              `unknown memory clear target "${subRest}". Expected: user | memory | persona | all`,
              "warning",
            );
            return;
          }
          const target: "user" | "memory" | "all" =
            clearArg === "user" || clearArg === "memory" ? clearArg : "all";
          if (extMem) {
            const res = await extMem.clearMemory({ target, prompt: lastRawPrompt });
            ctx.ui.notify(`cleared ${target} scoped memory (${res.removed} item(s))`, "info");
            return;
          }
          clearWorkspaceMemory({ target, agentDir: extOptions?.agentDir });
          ctx.ui.notify(`cleared ${target} workspace memory`, "info");
          return;
        }

        ctx.ui.notify(
          "usage: /poke memory [show|user <fact>|add <fact>|persona <fact>|del <query>|clear [user|memory|persona|all]]",
          "warning",
        );
        return;
      }

      ctx.ui.notify(
        "usage: /poke on|off|status|bubbles [on|off]|tui [on|off]|telegram [on|off|bubbles|steer|ack|punct] [on|off]|onebot [on|off|bubbles|steer|ack|punct|at|allow-user|allow-group] ...|wechat [on|off|bubbles|steer|ack|progress|punct] [on|off]|web [on|off|bubbles|steer|ack|progress|punct] [on|off]|persona [list|<name>|none] [--scope <key>]|model [list|<spec>|clear] [--scope <key>|--persona <id>]|scope [list|set|clear]|memory [show|user|add|del|clear]",
        "warning",
      );
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (ctx) lastCtx = ctx;
    const prompt =
      "prompt" in event && typeof (event as { prompt?: unknown }).prompt === "string"
        ? (event as { prompt: string }).prompt
        : undefined;
    lastRawPrompt = prompt;

    const turnConfig = await applyTurnModelForPrompt(prompt, ctx);
    lastConvKey = turnConfig.scopeKey;
    activeTurnConfig = turnConfig;
    currentStepText = "";
    stepHadModelText = false;
    stepIntermediateHandled = false;
    lastProgressPhrase = "";
    lastProgressAt = 0;
    activeAckToolIds.clear();
    disarmAll();
    if (pendingRuntimeRefresh) {
      pendingRuntimeRefresh = false;
      refreshRuntime();
    }

    // Always compute firewall/platform identity before any early return so stale prior-turn state
    // can never leak into remember_chat_fact or message_end when poke-style is disabled or headless.
    const obRoute = parseOneBotEnvelopeRoute(prompt);
    const wxRoute = parseWeChatEnvelopeRoute(prompt);
    const webRoute = parseWebEnvelopeRoute(prompt);
    lastTurnGroupId =
      obRoute?.chatType === "group" || obRoute?.groupId
        ? obRoute.groupId || "public"
        : wxRoute && (wxRoute.chatType === "group" || !wxRoute.isOwner)
          ? wxRoute.alias || "wechat-restricted"
          : webRoute?.isGroup
            ? webRoute.groupId || webRoute.guestId || webRoute.threadId || "public"
            : undefined;
    lastUserFeatures = featuresFromPrompt(prompt);
    lastTurnPlatform = detectChatPlatform(prompt);

    const options = event.systemPromptOptions;
    if (!options) return;

    if (!turnConfig.enabled) {
      activeBusyPlatform = undefined;
      if (!shadowMode) {
        telegramCtrl.configure(DISABLED_PLATFORM_FLAGS);
        onebotCtrl.configure({ ...turnConfig.onebot, ...DISABLED_PLATFORM_FLAGS });
        wechatCtrl.setStyleActive(false);
        wechatCtrl.configure(DISABLED_PLATFORM_FLAGS);
        for (const id of PLATFORM_IDS) controllers[id].beginOtherTurn();
      }
      if (options.sections) delete options.sections[POKE_SECTION];
      if (options.forceSystemPrompt !== undefined) {
        const basePrompt = event.systemPrompt ?? options.forceSystemPrompt;
        if (basePrompt.includes(POKE_OPEN)) {
          return { systemPrompt: stripPokeSection(basePrompt) };
        }
      }
      return;
    }

    const convState = getConversationState(convStates, lastConvKey);

    if (!shadowMode) {
      telegramCtrl.configure(turnConfig.telegram);
      onebotCtrl.configure(turnConfig.onebot);
      wechatCtrl.setStyleActive(true);
      wechatCtrl.configure(turnConfig.wechat);

      if (lastTurnPlatform && anyPlatformFeatureEnabled(turnConfig[lastTurnPlatform])) {
        activeBusyPlatform = lastTurnPlatform;
        for (const id of PLATFORM_IDS) {
          if (id === lastTurnPlatform) controllers[id].beginTurn(prompt);
          else controllers[id].beginOtherTurn();
        }
      } else {
        activeBusyPlatform = undefined;
        for (const id of PLATFORM_IDS) controllers[id].beginOtherTurn();
      }
    }

    const timeCtx = formatLocalTimeContext({
      prompt,
      timeZone: sessionTimeZone,
    });
    sessionTimeZone = timeCtx.timeZone;

    const envelopePlatform: EnvelopePlatformId | null =
      lastTurnPlatform ?? (isWebPrompt(prompt) ? "web" : null);
    const deliveryPlatform: EnvelopePlatformId | null =
      lastTurnPlatform === "wechat"
        ? "wechat"
        : lastTurnPlatform && turnConfig[lastTurnPlatform].bubbles
          ? lastTurnPlatform
          : isWebPrompt(prompt) && turnConfig.web.bubbles
            ? "web"
            : null;
    const platformBubbles =
      deliveryPlatform !== null ? turnConfig[deliveryPlatform].bubbles : true;
    const turnProgressBubbles =
      envelopePlatform !== null
        ? turnConfig[envelopePlatform].progressBubbles
        : undefined;
    const hasExternalMemory = shadowMode || Boolean(getExternalMemoryProvider(resolvedAgentDir()));
    const section = buildStyleSection({
      persona: turnConfig.persona,
      personaLookup: { agentDir: extOptions?.agentDir },
      features: lastUserFeatures,
      previousIssues: shadowMode ? [] : convState.previousIssues,
      recentReplies: shadowMode ? [] : convState.recentReplies,
      recentUserTexts: convState.recentUserTexts,
      platform: deliveryPlatform,
      platformBubbles,
      progressBubbles: shadowMode ? false : turnProgressBubbles,
      localTime: timeCtx.bucketLine,
      includeMemory: !hasExternalMemory,
      includeUserMemory: !lastTurnGroupId,
      memoryDir: hasExternalMemory ? undefined : extOptions?.agentDir,
      compactWeChatSuggest: Boolean(extOptions?.suggestMode),
    });

    if (!shadowMode && lastUserFeatures?.text) {
      convState.recentUserTexts.push(lastUserFeatures.text);
      if (convState.recentUserTexts.length > 4) {
        convState.recentUserTexts = convState.recentUserTexts.slice(-4);
      }
    }

    if (!options.sections) options.sections = {};
    options.sections[POKE_SECTION] = section;
    convState.previousIssues = [];

    if (options.forceSystemPrompt !== undefined) {
      return {
        systemPrompt: mergePokeIntoForcedPrompt(event.systemPrompt, section),
      };
    }
  });

  pi.on("message_start", async (event) => {
    const msg = (event as { message?: { role?: string } } | undefined)?.message;
    if (!msg?.role || msg.role === "assistant") {
      currentStepText = "";
      stepHadModelText = false;
      stepIntermediateHandled = false;
    }
  });

  pi.on("message_update", async (event) => {
    if (shadowMode) return;
    const snap = currentTurnOrGlobalConfig();
    if (!snap.enabled) return;
    const sub = (
      event as {
        assistantMessageEvent?: {
          type?: unknown;
          delta?: unknown;
          content?: unknown;
        };
      }
    )?.assistantMessageEvent;
    if (!sub) return;
    const subType = String(sub.type ?? "");
    if (subType === "text_delta" && typeof sub.delta === "string") {
      currentStepText += sub.delta;
      return;
    }
    if (subType === "text_end" && typeof sub.content === "string" && sub.content) {
      currentStepText = sub.content;
      return;
    }
    if (subType === "toolcall_start") {
      const trimmed = currentStepText.trim();
      if (!trimmed || !lastTurnPlatform || stepIntermediateHandled) return;
      stepIntermediateHandled = true;
      const pFlags = snap[lastTurnPlatform];
      const ctrl = controllers[lastTurnPlatform];
      if (pFlags.progressBubbles) {
        stepHadModelText = true;
        lastProgressPhrase = cleanSanitizedOutboundText(trimmed).trim();
        lastProgressAt = Date.now();
        if (lastTurnPlatform === "wechat") {
          wechatCtrl.deliverIntermediateProgress(currentStepText);
        } else if (pFlags.bubbles && ctrl.installed) {
          ctrl.arm(currentStepText);
        }
      } else {
        ctrl.suppressIntermediate(currentStepText);
      }
    }
  });

  pi.on("tool_execution_start", async (event) => {
    if (shadowMode) return;
    const snap = currentTurnOrGlobalConfig();
    if (!snap.enabled || !lastTurnPlatform) return;
    const ev = (event ?? {}) as { toolCallId?: unknown; toolName?: unknown; args?: unknown };
    const toolName = String(ev.toolName ?? "");
    if (isSilentLocalQueryTool(toolName)) return;
    const pFlags = snap[lastTurnPlatform];
    if (pFlags.progressBubbles) {
      if (!stepHadModelText) {
        const now = Date.now();
        const phrase = describeToolProgressBubble(
          toolName,
          ev.args,
          lastUserFeatures?.text ?? "",
          {
            lastPhrase: lastProgressPhrase,
            lastAt: lastProgressAt || undefined,
            now,
          },
        );
        if (phrase) {
          lastProgressPhrase = phrase;
          lastProgressAt = now;
          controllers[lastTurnPlatform].sendProgressBubble(phrase);
        }
      }
      return;
    }
    if (!pFlags.slowAck) return;
    const toolCallId =
      typeof ev.toolCallId === "string" && ev.toolCallId
        ? ev.toolCallId
        : `__anon_${++anonAckSeq}`;
    activeAckToolIds.add(toolCallId);
    controllers[lastTurnPlatform].noteToolStart();
  });

  pi.on("tool_execution_end", async (event) => {
    if (shadowMode) return;
    const snap = currentTurnOrGlobalConfig();
    if (!snap.enabled || !lastTurnPlatform) return;
    const ev = (event ?? {}) as { toolCallId?: unknown; toolName?: unknown };
    const toolCallId = typeof ev.toolCallId === "string" ? ev.toolCallId : "";
    if (toolCallId) {
      if (!activeAckToolIds.delete(toolCallId)) return;
      controllers[lastTurnPlatform].noteToolEnd();
      return;
    }
    if (isSilentLocalQueryTool(String(ev.toolName ?? ""))) return;
    let anonKey: string | undefined;
    for (const id of activeAckToolIds) {
      if (id.startsWith("__anon_")) {
        anonKey = id;
        break;
      }
    }
    if (!anonKey) return;
    activeAckToolIds.delete(anonKey);
    controllers[lastTurnPlatform].noteToolEnd();
  });

  pi.on("agent_end", async () => {
    activeBusyPlatform = undefined;
    activeTurnConfig = undefined;
    activeAckToolIds.clear();
    currentStepText = "";
    stepHadModelText = false;
    stepIntermediateHandled = false;
  });

  pi.on("agent_settled", async () => {
    endAllTurns();
  });

  pi.on("message_end", async (event, ctx) => {
    if (shadowMode) return undefined;
    if (ctx) lastCtx = ctx;
    const snap = currentTurnOrGlobalConfig();
    if (!snap.enabled) return;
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

    if (message.stopReason === "toolUse") {
      if (lastTurnPlatform && !stepIntermediateHandled) {
        stepIntermediateHandled = true;
        const pFlags = snap[lastTurnPlatform];
        const ctrl = controllers[lastTurnPlatform];
        if (pFlags.progressBubbles) {
          stepHadModelText = true;
          if (lastTurnPlatform === "wechat") {
            wechatCtrl.deliverIntermediateProgress(rawText);
          } else if (pFlags.bubbles && ctrl.installed) {
            ctrl.arm(rawText);
          }
        } else {
          ctrl.suppressIntermediate(rawText);
        }
      }
      return undefined;
    }

    const visibleText = cleanSanitizedOutboundText(rawText).trim();

    const convState = getConversationState(convStates, lastConvKey);
    const issues = visibleText
      ? lintReply(visibleText, {
          userHadEmoji: lastUserFeatures?.hasEmoji,
          userEmojis: lastUserFeatures?.emojis,
          userLength: lastUserFeatures?.length,
          userIsShort: lastUserFeatures?.isShort,
          userText: lastUserFeatures?.text,
          recentUserTexts: convState.recentUserTexts,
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

    setStatus(ctx, formatCurrentStatus(snap, issues.length));

    if (lastTurnPlatform && snap[lastTurnPlatform].bubbles) {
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
