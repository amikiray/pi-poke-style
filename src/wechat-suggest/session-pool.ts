import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { analyzeUserStyle, type UserStyleFeatures } from "../analyze.ts";
import { stripChatEnvelope } from "../envelope.ts";
import pokeStyleExtension from "../index.ts";
import { extractRecentAssistantHooks, findRepeatedPhrases } from "../lint.ts";
import type {
  ReasoningEffort,
  WeChatSuggestConfig,
  WeChatSuggestLlmConfig,
  WeChatSuggestStyleConfig,
} from "./config.ts";
import {
  candidateSimilarity,
  classifyTurnDynamicsFromLastTurn,
  createSuggestDrafterExtension,
  evaluateCandidates,
  extractImmediatePeerUtterance,
  mergeCandidatePools,
  parseSuggestResponseFromRawOutput,
  renderWeChatMessageText,
  type IncomingImageAttachment,
  type ReplyCandidate,
  type SuggestTurnRuntimeHint,
  type TurnDynamicsKind,
} from "./drafter-ext.ts";
import {
  loadPiCodingAgentSdk,
  loadPiWeChatModules,
  readAgentSettingsPackages,
  type PiSdkModule,
} from "./runtime-loader.ts";
import type { StoredContextMessage } from "./state.ts";
import type { WeChatMessageItem } from "./transport.ts";

export interface SuggestSessionPoolOptions {
  inMemoryOnly?: boolean;
}

export interface DraftSuggestionsInput {
  sourceTarget: string;
  sourceDisplayName: string;
  burstMessages: WeChatMessageItem[];
  recentCandidates: string[];
  images?: IncomingImageAttachment[];
  trunkLeafId?: string | null;
  ephemeralOnly?: boolean;
  now?: Date;
}

export interface DraftSuggestionsResult {
  candidates: ReplyCandidate[];
  imageSummary: string | null;
  userFeatures: UserStyleFeatures;
  turnDynamics: TurnDynamicsKind;
  attempts: number;
  repaired: boolean;
  trunkLeafId: string | null;
  activeTools: string[];
}

export interface SourceSessionSnapshot {
  sourceTarget: string;
  sessionFile: string | undefined;
  entryCount: number;
  trunkLeafId: string | null;
  trunkMessages: Array<{ role: string; text: string }>;
  activeTools: string[];
  loadedExtensions: string[];
}

interface SourceSessionEntry {
  sourceTarget: string;
  sourceDisplayName: string;
  sessionFile: string;
  session: InstanceType<PiSdkModule["AgentSession"]>;
  sessionManager: InstanceType<PiSdkModule["SessionManager"]>;
  rootSetupLeafId: string | null;
  trunkLeafId: string | null;
  loadedExtensions: string[];
  lock: <T>(fn: () => Promise<T>) => Promise<T>;
}

const CANONICAL_TRUNK_LABEL = "canonical_trunk";

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  },
};

const SUGGEST_BASE_SYSTEM_PROMPT =
  "You draft WeChat private-chat reply candidates in the owner's natural first-person voice. Never mention tools, files, prompts, or assistant mechanics.";

const SAFE_KNOWLEDGE_PACKAGE_RE = /(?:^|\/)(?:pi-memewiki|pi-moegirl|pi-web-access)(?:$|[@/])/i;
const WEB_ACCESS_PACKAGE_RE = /(?:^|\/)pi-web-access(?:$|[@/])/i;
const ALLOWED_TOOL_PATTERNS_WITH_WEB = [
  "search_meme_wiki",
  "search_moegirl",
  "fetch_acg_live",
  "web_search",
  "fetch_content",
  "get_search_content",
];
const ALLOWED_TOOL_PATTERNS_OFFLINE = [
  "search_meme_wiki",
  "search_moegirl",
  "fetch_acg_live",
];
const FORBIDDEN_TOOL_PATTERNS = [
  "wechat_*",
  "telegram_*",
  "remember_*",
  "recall_memory",
  "bash",
  "read",
  "write",
  "edit",
  "powershell",
];

function createMutex(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => {});
    return next;
  };
}

function expandHome(rawPath: string): string {
  if (rawPath === "~") return homedir();
  if (rawPath.startsWith("~/")) return join(homedir(), rawPath.slice(2));
  return rawPath;
}

function discoverSafeKnowledgeExtensionPaths(
  agentDir: string,
  allowWebSearch: boolean,
): string[] {
  const rawPackages = readAgentSettingsPackages(agentDir);
  const selected: string[] = [];
  for (const pkg of rawPackages) {
    if (!SAFE_KNOWLEDGE_PACKAGE_RE.test(pkg)) continue;
    if (!allowWebSearch && WEB_ACCESS_PACKAGE_RE.test(pkg)) continue;
    if (pkg.startsWith("npm:") || pkg.startsWith("git:")) {
      selected.push(pkg);
      continue;
    }
    const expanded = expandHome(pkg);
    const full = isAbsolute(expanded) ? resolve(expanded) : resolve(agentDir, expanded);
    if (existsSync(full)) {
      selected.push(full);
    }
  }
  return [...new Set(selected)];
}

function mapReasoningToThinkingLevel(effort?: ReasoningEffort): string {
  if (!effort || effort === "none") return "off";
  if (effort === "minimal" || effort === "low") return "low";
  if (effort === "medium") return "medium";
  if (effort === "high") return "high";
  if (effort === "xhigh") return "xhigh";
  return "max";
}

function parseDataUrlToImageContent(att: IncomingImageAttachment): {
  type: "image";
  data: string;
  mimeType: string;
} | null {
  const raw = att.dataUrl?.trim() ?? "";
  const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(raw);
  if (match?.[1] && match[2]) {
    return {
      type: "image",
      mimeType: att.mimeType || match[1].trim(),
      data: match[2].replace(/\s+/g, ""),
    };
  }
  if (raw && att.mimeType) {
    return {
      type: "image",
      mimeType: att.mimeType,
      data: raw,
    };
  }
  return null;
}

function extractMessagePlainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type?: unknown; text?: unknown } => Boolean(b) && typeof b === "object")
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n")
    .trim();
}

function formatFallbackTimeTrailer(tsSec: number, timeZone?: string): string {
  const date = tsSec > 0 ? new Date(tsSec * 1000) : new Date();
  const fallbackTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  let tz = timeZone || fallbackTz;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date);
  } catch {
    tz = "UTC";
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date);
  }
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const hh = get("hour") === "24" ? "00" : get("hour").padStart(2, "0");
  const mm = get("minute").padStart(2, "0");
  return `[time] ${get("year")}-${get("month")}-${get("day")} ${hh}:${mm} ${tz}`;
}

export function formatPeerWeChatEnvelope(opts: {
  targetAlias: string;
  displayName: string;
  lines: readonly string[];
  timestampSec: number;
  timeZone?: string;
}): string {
  const slug =
    opts.displayName
      .replace(/[\r\n\t|[\]=:;,]+/g, " ")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || opts.targetAlias.toLowerCase();
  const header = `[wechat|chat=${opts.targetAlias}|type=private|sender=${slug}|owner=0]`;
  const body = opts.lines.filter(Boolean).join("\n") || "[消息]";
  const trailer = formatFallbackTimeTrailer(opts.timestampSec, opts.timeZone);
  return `${header} ${body}\n\n${trailer}`;
}

function hasConversationMessages(
  sessionManager: InstanceType<PiSdkModule["SessionManager"]>,
): boolean {
  return sessionManager.getEntries().some((e) => {
    if (e.type !== "message") return false;
    const role = (e.message as { role?: string } | undefined)?.role;
    return role === "user" || role === "assistant";
  });
}

function findRootSetupLeafId(
  sessionManager: InstanceType<PiSdkModule["SessionManager"]>,
): string | null {
  let rootSetup: string | null = null;
  for (const e of sessionManager.getEntries()) {
    if (e.type === "model_change" || e.type === "thinking_level_change") {
      if (e.parentId === null || e.parentId === rootSetup) {
        rootSetup = e.id;
        continue;
      }
    }
    break;
  }
  return rootSetup;
}

function findLabeledCanonicalTrunkLeafId(
  sessionManager: InstanceType<PiSdkModule["SessionManager"]>,
): string | null {
  const entries = sessionManager.getEntries();
  for (let i = entries.length - 1; i >= 0; i--) {
    const id = entries[i]!.id;
    if (sessionManager.getLabel(id) === CANONICAL_TRUNK_LABEL) {
      return id;
    }
  }
  return null;
}

function isPureSeededTranscript(
  sessionManager: InstanceType<PiSdkModule["SessionManager"]>,
): boolean {
  const entries = sessionManager.getEntries();
  let sawConversation = false;
  for (const e of entries) {
    if (e.type !== "message") continue;
    const msg = e.message as { role?: string; responseId?: unknown; content?: unknown };
    if (msg.role === "system") return false;
    if (msg.role === "user" || msg.role === "assistant") sawConversation = true;
    if (msg.role === "assistant") {
      if (msg.responseId) return false;
      if (
        Array.isArray(msg.content) &&
        msg.content.some(
          (part) =>
            Boolean(part) &&
            typeof part === "object" &&
            (part as { type?: unknown }).type === "thinking",
        )
      ) {
        return false;
      }
    }
  }
  return sawConversation;
}

function markCanonicalTrunkLeaf(
  sessionManager: InstanceType<PiSdkModule["SessionManager"]>,
  prevTrunkLeafId: string | null,
  nextTrunkLeafId: string | null,
): void {
  if (!nextTrunkLeafId || !sessionManager.getEntry(nextTrunkLeafId)) return;
  if (
    prevTrunkLeafId &&
    prevTrunkLeafId !== nextTrunkLeafId &&
    sessionManager.getEntry(prevTrunkLeafId) &&
    sessionManager.getLabel(prevTrunkLeafId) === CANONICAL_TRUNK_LABEL
  ) {
    sessionManager.appendLabelChange(prevTrunkLeafId, undefined);
  }
  if (sessionManager.getLabel(nextTrunkLeafId) !== CANONICAL_TRUNK_LABEL) {
    sessionManager.appendLabelChange(nextTrunkLeafId, CANONICAL_TRUNK_LABEL);
  }
  sessionManager.branch(nextTrunkLeafId);
}

function loadPreloadedFileEntriesReadOnly(filePath: string): unknown[] | undefined {
  if (!filePath || !existsSync(filePath)) return undefined;
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      parsed.push(JSON.parse(trimmed));
    }
    return parsed.length > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function tightenSessionPermissions(filePath: string | undefined): Promise<void> {
  if (!filePath || !existsSync(filePath)) return;
  try {
    await chmod(filePath, 0o600);
  } catch {}
}

export class SuggestSessionPool {
  private readonly config: WeChatSuggestConfig;
  private readonly inMemoryOnly: boolean;
  private readonly turnHints = new Map<string, SuggestTurnRuntimeHint>();
  private readonly sessions = new Map<string, Promise<SourceSessionEntry>>();
  private runtimeInitPromise: Promise<{
    sdk: PiSdkModule;
    modelRuntime: InstanceType<PiSdkModule["ModelRuntime"]>;
    settingsManager: InstanceType<PiSdkModule["SettingsManager"]>;
    safeExtensionPaths: string[];
  }> | null = null;

  constructor(config: WeChatSuggestConfig, options: SuggestSessionPoolOptions = {}) {
    this.config = config;
    this.inMemoryOnly = Boolean(options.inMemoryOnly);
  }

  private ensureSharedRuntime() {
    if (!this.runtimeInitPromise) {
      this.runtimeInitPromise = (async () => {
        const sdk = await loadPiCodingAgentSdk();
        await loadPiWeChatModules(this.config.agentDir).catch(() => null);
        if (!this.inMemoryOnly) {
          await mkdir(this.config.sessionDir, { recursive: true, mode: 0o700 });
        }

        const modelsPath =
          this.config.llm.modelsJsonPath ??
          (existsSync(join(this.config.agentDir, "models.json"))
            ? join(this.config.agentDir, "models.json")
            : null);
        const authPath = join(this.config.agentDir, "auth.json");

        const modelRuntime = await sdk.ModelRuntime.create({
          modelsPath,
          authPath,
          allowModelNetwork: false,
          refreshOnCreate: false,
        });

        this.ensureConfiguredProviderModels(modelRuntime, this.config.llm);

        const settingsManager = sdk.SettingsManager.create(
          this.config.agentDir,
          this.config.agentDir,
        );
        const safeExtensionPaths = discoverSafeKnowledgeExtensionPaths(
          this.config.agentDir,
          this.config.style.allowWebSearch,
        );

        return {
          sdk,
          modelRuntime,
          settingsManager,
          safeExtensionPaths,
        };
      })();
    }
    return this.runtimeInitPromise;
  }

  private ensureConfiguredProviderModels(
    modelRuntime: InstanceType<PiSdkModule["ModelRuntime"]>,
    llm: WeChatSuggestLlmConfig,
  ): void {
    const providerId = llm.provider || "suggest-local";
    const neededModelIds = [
      llm.model,
      ...(llm.visionModel && llm.visionModel !== llm.model ? [llm.visionModel] : []),
    ];
    const existingModels = modelRuntime.getModels(providerId);
    const missingIds = neededModelIds.filter((id) => !modelRuntime.getModel(providerId, id));

    if (missingIds.length === 0) {
      const sampleExisting = existingModels[0] as { baseUrl?: string } | undefined;
      const baseUrlChanged =
        Boolean(llm.baseUrl) &&
        Boolean(sampleExisting?.baseUrl) &&
        sampleExisting?.baseUrl !== llm.baseUrl;
      const hasCustomHeaders = Boolean(
        llm.extraHeaders && Object.keys(llm.extraHeaders).length > 0,
      );
      if (baseUrlChanged || hasCustomHeaders) {
        modelRuntime.registerProvider(providerId, {
          baseUrl: llm.baseUrl,
          ...(llm.apiKey ? { apiKey: llm.apiKey } : {}),
          ...(hasCustomHeaders ? { headers: llm.extraHeaders } : {}),
        });
      }
      return;
    }

    const mergedModels = [
      ...existingModels.map((m) => {
        const raw = m as unknown as Record<string, unknown>;
        return {
          ...(raw.thinkingLevelMap ? { thinkingLevelMap: raw.thinkingLevelMap } : {}),
          ...(raw.compat ? { compat: raw.compat } : {}),
          ...(raw.headers ? { headers: raw.headers } : {}),
          ...(typeof raw.api === "string" ? { api: raw.api } : {}),
          id: m.id,
          name: m.name || m.id,
          reasoning: Boolean(m.reasoning),
          input: (m.input as Array<"text" | "image">) ?? ["text", "image"],
          cost: m.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: m.contextWindow || 128_000,
          maxTokens: m.maxTokens || 32_768,
        };
      }),
      ...missingIds.map((id) => ({
        id,
        name: id,
        reasoning: Boolean(llm.reasoningEffort && llm.reasoningEffort !== "none"),
        input: ["text", "image"] as Array<"text" | "image">,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: Math.max(llm.maxTokens, llm.visionMaxTokens ?? llm.maxTokens, 8192),
        thinkingLevelMap: {
          low: "low",
          medium: "medium",
          high: "high",
          xhigh: "xhigh",
          max: "max",
        },
      })),
    ];

    modelRuntime.registerProvider(providerId, {
      baseUrl: llm.baseUrl,
      api: "openai-completions",
      apiKey: llm.apiKey || "local-no-key",
      ...(llm.extraHeaders ? { headers: llm.extraHeaders } : {}),
      models: mergedModels as never,
    });
  }

  private resolveModelObject(
    modelRuntime: InstanceType<PiSdkModule["ModelRuntime"]>,
    modelId: string,
  ) {
    const providerId = this.config.llm.provider || "suggest-local";
    const exact = modelRuntime.getModel(providerId, modelId);
    if (exact) return exact;
    const all = modelRuntime.getModels();
    const byId = all.find((m) => m.id === modelId || `${m.provider}/${m.id}` === modelId);
    if (byId) return byId;
    throw new Error(`Model "${providerId}/${modelId}" not found in Pi ModelRuntime`);
  }

  private resolvePersonaForScope(scopeKey: string): string | null {
    const lower = scopeKey.toLowerCase();
    for (const src of this.config.wechat.sources) {
      if (`wechat:private:${src.target.toLowerCase()}` === lower && src.persona !== undefined) {
        return src.persona;
      }
    }
    return this.config.style.persona;
  }

  private async createSourceEntry(
    sourceTarget: string,
    sourceDisplayName: string,
    initialTrunkLeafId?: string | null,
    overrideSessionFile?: string,
  ): Promise<SourceSessionEntry> {
    const { sdk, modelRuntime, settingsManager, safeExtensionPaths } =
      await this.ensureSharedRuntime();

    const sessionFile =
      overrideSessionFile ?? join(this.config.sessionDir, `${sourceTarget}.jsonl`);
    let sessionManager: InstanceType<PiSdkModule["SessionManager"]>;
    if (this.inMemoryOnly) {
      const preloaded = loadPreloadedFileEntriesReadOnly(sessionFile);
      sessionManager = sdk.SessionManager.inMemory(
        this.config.agentDir,
        undefined,
        preloaded as never,
      );
    } else {
      await mkdir(this.config.sessionDir, { recursive: true, mode: 0o700 });
      sessionManager = sdk.SessionManager.open(
        sessionFile,
        this.config.sessionDir,
        this.config.agentDir,
      );
    }

    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd: this.config.agentDir,
      agentDir: this.config.agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => SUGGEST_BASE_SYSTEM_PROMPT,
      additionalExtensionPaths: safeExtensionPaths,
      extensionFactories: [
        (pi) =>
          pokeStyleExtension(pi, {
            agentDir: this.config.agentDir,
            disableTransportInstall: true,
            resolveDefaultPersona: ({ scopeKey, hasExplicitScopePersona }) =>
              hasExplicitScopePersona ? undefined : this.resolvePersonaForScope(scopeKey),
          }),
        createSuggestDrafterExtension({
          agentDir: this.config.agentDir,
          userProfilePath: this.config.style.userProfilePath,
          temperature: this.config.llm.temperature,
          contextWindowMessages: this.config.polling.contextWindowMessages,
          contextMaxChars: this.config.polling.contextMaxChars,
          sessionGapMinutes: this.config.polling.sessionGapMinutes,
          getTurnHint: (alias) =>
            this.turnHints.get(alias.toLowerCase()) ??
            this.turnHints.get(sourceTarget.toLowerCase()),
        }),
      ],
    });
    await resourceLoader.reload();

    const defaultModel = this.resolveModelObject(modelRuntime, this.config.llm.model);
    const thinkingLevel = mapReasoningToThinkingLevel(
      this.config.llm.reasoningEffort,
    ) as Parameters<InstanceType<PiSdkModule["AgentSession"]>["setThinkingLevel"]>[0];

    const { session, extensionsResult } = await sdk.createAgentSession({
      cwd: this.config.agentDir,
      agentDir: this.config.agentDir,
      modelRuntime,
      model: defaultModel,
      thinkingLevel,
      sessionManager,
      settingsManager,
      resourceLoader,
      noTools: "builtin",
      tools: this.config.style.allowWebSearch
        ? ALLOWED_TOOL_PATTERNS_WITH_WEB
        : ALLOWED_TOOL_PATTERNS_OFFLINE,
      excludeTools: FORBIDDEN_TOOL_PATTERNS,
    });

    const rootSetupLeafId = !hasConversationMessages(sessionManager)
      ? sessionManager.getLeafId()
      : findRootSetupLeafId(sessionManager);

    let trunkLeafId: string | null = null;
    if (initialTrunkLeafId && sessionManager.getEntry(initialTrunkLeafId)) {
      trunkLeafId = initialTrunkLeafId;
      sessionManager.branch(trunkLeafId);
      session.refreshContext();
    } else {
      const labeledLeaf = findLabeledCanonicalTrunkLeafId(sessionManager);
      if (labeledLeaf && sessionManager.getEntry(labeledLeaf)) {
        trunkLeafId = labeledLeaf;
        sessionManager.branch(trunkLeafId);
        session.refreshContext();
      } else if (isPureSeededTranscript(sessionManager)) {
        trunkLeafId = sessionManager.getLeafId();
      } else if (rootSetupLeafId && sessionManager.getEntry(rootSetupLeafId)) {
        sessionManager.branch(rootSetupLeafId);
        session.refreshContext();
      } else {
        sessionManager.resetLeaf();
        session.refreshContext();
      }
    }

    const loadedExtensions = extensionsResult.extensions.map((ext) => ext.path);

    return {
      sourceTarget,
      sourceDisplayName,
      sessionFile,
      session,
      sessionManager,
      rootSetupLeafId,
      trunkLeafId,
      loadedExtensions,
      lock: createMutex(),
    };
  }

  private getOrCreateSourceSession(
    sourceTarget: string,
    sourceDisplayName: string,
    initialTrunkLeafId?: string | null,
  ): Promise<SourceSessionEntry> {
    const key = sourceTarget.toLowerCase();
    const existing = this.sessions.get(key);
    if (existing) return existing;
    const created = this.createSourceEntry(
      sourceTarget,
      sourceDisplayName,
      initialTrunkLeafId,
    ).catch((err) => {
      this.sessions.delete(key);
      throw err;
    });
    this.sessions.set(key, created);
    return created;
  }

  private rewindEntryToTrunk(entry: SourceSessionEntry, explicitLeafId?: string | null): void {
    if (explicitLeafId !== undefined) {
      if (explicitLeafId && entry.sessionManager.getEntry(explicitLeafId)) {
        entry.trunkLeafId = explicitLeafId;
      } else if (explicitLeafId === null) {
        entry.trunkLeafId = null;
      }
    }

    if (entry.trunkLeafId && entry.sessionManager.getEntry(entry.trunkLeafId)) {
      entry.sessionManager.branch(entry.trunkLeafId);
    } else if (entry.rootSetupLeafId && entry.sessionManager.getEntry(entry.rootSetupLeafId)) {
      entry.trunkLeafId = null;
      entry.sessionManager.branch(entry.rootSetupLeafId);
    } else {
      entry.trunkLeafId = null;
      entry.sessionManager.resetLeaf();
    }
    entry.session.refreshContext();
  }

  private buildAssistantCanonicalMessage(
    entry: SourceSessionEntry,
    text: string,
    tsMs: number,
  ) {
    const activeModel = entry.session.model;
    return {
      role: "assistant" as const,
      content: [{ type: "text" as const, text }],
      api: activeModel?.api ?? "openai-completions",
      provider: activeModel?.provider ?? this.config.llm.provider ?? "suggest-local",
      model: activeModel?.id ?? this.config.llm.model,
      usage: ZERO_USAGE,
      stopReason: "stop" as const,
      timestamp: tsMs,
    };
  }

  async seedHistoryIfEmpty(opts: {
    sourceTarget: string;
    sourceDisplayName: string;
    items: readonly StoredContextMessage[];
    trunkLeafId?: string | null;
  }): Promise<string | null> {
    const entry = await this.getOrCreateSourceSession(
      opts.sourceTarget,
      opts.sourceDisplayName,
      opts.trunkLeafId,
    );
    return entry.lock(async () => {
      if (opts.trunkLeafId && entry.sessionManager.getEntry(opts.trunkLeafId)) {
        entry.trunkLeafId = opts.trunkLeafId;
        entry.sessionManager.branch(entry.trunkLeafId);
        entry.session.refreshContext();
        return entry.trunkLeafId;
      }
      if (entry.trunkLeafId && entry.sessionManager.getEntry(entry.trunkLeafId)) {
        entry.sessionManager.branch(entry.trunkLeafId);
        entry.session.refreshContext();
        return entry.trunkLeafId;
      }
      if (opts.items.length === 0) return null;

      const grouped: Array<{ role: "self" | "peer"; ts: number; lines: string[] }> = [];
      for (const item of opts.items) {
        const clean = item.text.trim();
        if (!clean) continue;
        const prev = grouped[grouped.length - 1];
        if (
          prev &&
          prev.role === item.role &&
          item.ts >= prev.ts &&
          item.ts - prev.ts <= 180
        ) {
          prev.lines.push(clean);
          prev.ts = item.ts;
        } else {
          grouped.push({ role: item.role, ts: item.ts, lines: [clean] });
        }
      }

      if (entry.rootSetupLeafId && entry.sessionManager.getEntry(entry.rootSetupLeafId)) {
        entry.sessionManager.branch(entry.rootSetupLeafId);
      } else {
        entry.sessionManager.resetLeaf();
      }
      const prevLeaf = entry.trunkLeafId;
      let leaf: string | null = null;
      for (const turn of grouped) {
        const tsMs = turn.ts > 0 ? turn.ts * 1000 : Date.now();
        if (turn.role === "peer") {
          const envelope = formatPeerWeChatEnvelope({
            targetAlias: opts.sourceTarget,
            displayName: opts.sourceDisplayName,
            lines: turn.lines,
            timestampSec: turn.ts,
            timeZone: this.config.style.timeZone,
          });
          leaf = entry.sessionManager.appendMessage({
            role: "user",
            content: [{ type: "text", text: envelope }],
            timestamp: tsMs,
          } as never);
        } else {
          leaf = entry.sessionManager.appendMessage(
            this.buildAssistantCanonicalMessage(entry, turn.lines.join("\n"), tsMs) as never,
          );
        }
      }

      markCanonicalTrunkLeaf(entry.sessionManager, prevLeaf, leaf);
      entry.trunkLeafId = leaf;
      entry.session.refreshContext();
      if (!this.inMemoryOnly) {
        await tightenSessionPermissions(entry.sessionManager.getSessionFile());
      }
      return entry.trunkLeafId;
    });
  }

  async commitPeerMessagesToTrunk(opts: {
    sourceTarget: string;
    sourceDisplayName: string;
    messages: readonly WeChatMessageItem[];
    trunkLeafId?: string | null;
    imageUnloaded?: boolean;
  }): Promise<string | null> {
    if (opts.messages.length === 0) return opts.trunkLeafId ?? null;
    const entry = await this.getOrCreateSourceSession(
      opts.sourceTarget,
      opts.sourceDisplayName,
      opts.trunkLeafId,
    );
    return entry.lock(async () => {
      this.rewindEntryToTrunk(entry, opts.trunkLeafId);
      const prevLeaf = entry.trunkLeafId;
      const lines = opts.messages
        .map((m) =>
          renderWeChatMessageText(m, {
            imageUnloaded: Boolean(opts.imageUnloaded && m.kind === "image"),
          }),
        )
        .filter(Boolean);
      if (lines.length === 0) return entry.trunkLeafId;
      const lastTs =
        opts.messages[opts.messages.length - 1]?.ts || Math.floor(Date.now() / 1000);
      const envelope = formatPeerWeChatEnvelope({
        targetAlias: opts.sourceTarget,
        displayName: opts.sourceDisplayName,
        lines,
        timestampSec: lastTs,
        timeZone: this.config.style.timeZone,
      });
      const nextLeaf = entry.sessionManager.appendMessage({
        role: "user",
        content: [{ type: "text", text: envelope }],
        timestamp: lastTs * 1000,
      } as never);
      markCanonicalTrunkLeaf(entry.sessionManager, prevLeaf, nextLeaf);
      entry.trunkLeafId = nextLeaf;
      entry.session.refreshContext();
      if (!this.inMemoryOnly) {
        await tightenSessionPermissions(entry.sessionManager.getSessionFile());
      }
      return entry.trunkLeafId;
    });
  }

  async commitSelfMessageToTrunk(opts: {
    sourceTarget: string;
    sourceDisplayName: string;
    text: string;
    timestampSec: number;
    trunkLeafId?: string | null;
  }): Promise<string | null> {
    const clean = opts.text.trim();
    if (!clean) return opts.trunkLeafId ?? null;
    const entry = await this.getOrCreateSourceSession(
      opts.sourceTarget,
      opts.sourceDisplayName,
      opts.trunkLeafId,
    );
    return entry.lock(async () => {
      this.rewindEntryToTrunk(entry, opts.trunkLeafId);
      const prevLeaf = entry.trunkLeafId;
      const tsMs = opts.timestampSec > 0 ? opts.timestampSec * 1000 : Date.now();
      const nextLeaf = entry.sessionManager.appendMessage(
        this.buildAssistantCanonicalMessage(entry, clean, tsMs) as never,
      );
      markCanonicalTrunkLeaf(entry.sessionManager, prevLeaf, nextLeaf);
      entry.trunkLeafId = nextLeaf;
      entry.session.refreshContext();
      if (!this.inMemoryOnly) {
        await tightenSessionPermissions(entry.sessionManager.getSessionFile());
      }
      return entry.trunkLeafId;
    });
  }

  private extractTrunkConversationSignals(
    entry: SourceSessionEntry,
    anchorTsSec: number,
  ): {
    recentSelfReplies: string[];
    recentPeerTexts: string[];
    lastTurnRole: "self" | "peer" | null;
    lastSelfText: string | null;
    lastSelfLagSec: number | null;
  } {
    const ctx = entry.sessionManager.buildSessionContext();
    const recentSelfReplies: string[] = [];
    const recentPeerTexts: string[] = [];
    let lastTurnRole: "self" | "peer" | null = null;
    let lastSelfText: string | null = null;
    let lastSelfTsMs = 0;

    for (const msg of ctx.messages) {
      const m = msg as { role?: string; content?: unknown; timestamp?: number };
      if (m.role === "assistant") {
        const text = extractMessagePlainText(m.content);
        if (!text) continue;
        recentSelfReplies.push(text);
        lastTurnRole = "self";
        lastSelfText = text;
        if (typeof m.timestamp === "number" && m.timestamp > 0) {
          lastSelfTsMs = m.timestamp;
        }
      } else if (m.role === "user") {
        const raw = extractMessagePlainText(m.content);
        const stripped = stripChatEnvelope(raw).trim();
        if (!stripped) continue;
        recentPeerTexts.push(stripped);
        lastTurnRole = "peer";
      }
    }

    const lastSelfLagSec =
      lastSelfTsMs > 0 && anchorTsSec > 0
        ? Math.max(0, Math.round(anchorTsSec - lastSelfTsMs / 1000))
        : null;

    return {
      recentSelfReplies: recentSelfReplies.slice(-6),
      recentPeerTexts: recentPeerTexts.slice(-6),
      lastTurnRole,
      lastSelfText,
      lastSelfLagSec,
    };
  }

  private async promptWithTimeout(
    session: InstanceType<PiSdkModule["AgentSession"]>,
    text: string,
    images: Array<{ type: "image"; data: string; mimeType: string }>,
    timeoutMs: number,
  ): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      await Promise.race([
        session.prompt(text, {
          ...(images.length > 0 ? { images } : {}),
          expandPromptTemplates: false,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            void session.abort().catch(() => {});
            reject(new Error(`AgentSession prompt timeout after ${timeoutMs}ms`));
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (timedOut) {
      throw new Error(`AgentSession prompt timeout after ${timeoutMs}ms`);
    }

    const branch = session.sessionManager.getBranch();
    const lastEntry = branch[branch.length - 1];
    if (lastEntry && lastEntry.type === "message") {
      const msg = lastEntry.message as {
        role?: string;
        stopReason?: string;
        errorMessage?: string;
      };
      if (msg.role === "assistant" && msg.stopReason === "error") {
        throw new Error(msg.errorMessage || "LLM provider returned an error");
      }
    }

    const output = (session.getLastAssistantText() ?? "").trim();
    if (!output) {
      throw new Error("AgentSession returned empty assistant text");
    }
    return output;
  }

  private findAppendedUserEntryId(
    sessionManager: InstanceType<PiSdkModule["SessionManager"]>,
    existingIdsBefore: ReadonlySet<string>,
  ): string | null {
    for (const e of sessionManager.getBranch()) {
      if (
        !existingIdsBefore.has(e.id) &&
        e.type === "message" &&
        (e.message as { role?: string }).role === "user"
      ) {
        return e.id;
      }
    }
    return null;
  }

  private async maybeRotateBoundedTree(entry: SourceSessionEntry): Promise<void> {
    if (this.inMemoryOnly) return;
    const maxEntries = this.config.polling.maxSessionEntries;
    if (entry.sessionManager.getEntryCount() <= maxEntries) return;

    const canonicalMessages = entry.sessionManager
      .buildSessionContext()
      .messages.filter((m) => {
        const role = (m as { role?: string }).role;
        return role === "user" || role === "assistant";
      })
      .slice(-24);

    const { sdk } = await this.ensureSharedRuntime();
    const rotatedTmpFile = `${entry.sessionFile}.rotate-${process.pid}-${Date.now()}.jsonl`;
    const freshMgr = sdk.SessionManager.open(
      rotatedTmpFile,
      this.config.sessionDir,
      this.config.agentDir,
    );
    freshMgr.resetLeaf();
    let newRootSetupLeafId: string | null = null;
    if (entry.session.model) {
      newRootSetupLeafId = freshMgr.appendModelChange(
        entry.session.model.provider,
        entry.session.model.id,
      );
    }
    if (entry.session.thinkingLevel) {
      newRootSetupLeafId = freshMgr.appendThinkingLevelChange(
        entry.session.thinkingLevel as never,
      );
    }
    let newLeaf: string | null = null;
    for (const msg of canonicalMessages) {
      newLeaf = freshMgr.appendMessage(msg as never);
    }
    markCanonicalTrunkLeaf(freshMgr, null, newLeaf);

    if (existsSync(rotatedTmpFile)) {
      await chmod(rotatedTmpFile, 0o600).catch(() => {});
      await rename(rotatedTmpFile, entry.sessionFile);
    } else {
      await unlink(rotatedTmpFile).catch(() => {});
      return;
    }

    entry.sessionManager.setSessionFile(entry.sessionFile);
    entry.rootSetupLeafId = newRootSetupLeafId ?? findRootSetupLeafId(entry.sessionManager);
    if (newLeaf && entry.sessionManager.getEntry(newLeaf)) {
      entry.trunkLeafId = newLeaf;
      entry.sessionManager.branch(newLeaf);
    } else {
      entry.trunkLeafId = entry.rootSetupLeafId;
      if (entry.rootSetupLeafId) {
        entry.sessionManager.branch(entry.rootSetupLeafId);
      }
    }
    entry.session.refreshContext();
  }

  async draftSuggestions(input: DraftSuggestionsInput): Promise<DraftSuggestionsResult> {
    const entry = await this.getOrCreateSourceSession(
      input.sourceTarget,
      input.sourceDisplayName,
      input.trunkLeafId,
    );

    return entry.lock(async () => {
      const { modelRuntime } = await this.ensureSharedRuntime();
      this.rewindEntryToTrunk(entry, input.trunkLeafId);
      const baseLeafId = entry.trunkLeafId;

      const anchorTsSec =
        input.burstMessages[input.burstMessages.length - 1]?.ts ||
        Math.floor((input.now ?? new Date()).getTime() / 1000);
      const signals = this.extractTrunkConversationSignals(entry, anchorTsSec);

      const images = input.images ?? [];
      const piImages = images
        .map((img) => parseDataUrlToImageContent(img))
        .filter((x): x is { type: "image"; data: string; mimeType: string } => x !== null);
      const hasImages = piImages.length > 0;

      const attachedImageKeys = new Set(
        images.map((img) => img.key).filter((k): k is string => Boolean(k)),
      );
      let seenImgIdx = 0;
      const renderedLines = input.burstMessages
        .map((msg) => {
          let imgIdx: number | undefined;
          let imageUnloaded = false;
          if (msg.kind === "image" && hasImages) {
            const isAttached =
              attachedImageKeys.size === 0 || attachedImageKeys.has(msg.key);
            if (isAttached) {
              seenImgIdx += 1;
              imgIdx = seenImgIdx;
            } else {
              imageUnloaded = true;
            }
          }
          return renderWeChatMessageText(msg, {
            imageIndex: imgIdx,
            imageTotal: hasImages ? piImages.length : undefined,
            imageUnloaded,
          });
        })
        .filter(Boolean);

      const rawUserProse = input.burstMessages
        .map((m) => extractImmediatePeerUtterance(m))
        .filter(Boolean)
        .join("\n");
      const combinedPeerText = renderedLines.join("\n");
      const sessionGapSec = this.config.polling.sessionGapMinutes * 60;
      const isFreshSessionAfterGap =
        signals.lastSelfLagSec !== null &&
        sessionGapSec > 0 &&
        signals.lastSelfLagSec >= sessionGapSec;
      const fallbackText = isFreshSessionAfterGap
        ? signals.recentPeerTexts.slice(-1).join("\n")
        : [
            ...signals.recentSelfReplies.slice(-3),
            ...signals.recentPeerTexts.slice(-3),
          ].join("\n");
      const rawFeatures = rawUserProse ? analyzeUserStyle(rawUserProse) : null;
      const fallbackFeatures = analyzeUserStyle(fallbackText);

      const userFeatures: UserStyleFeatures = rawFeatures
        ? {
            ...rawFeatures,
            isShort: hasImages ? false : rawFeatures.isShort,
            languageHint:
              rawFeatures.languageHint === "other" &&
              fallbackFeatures.languageHint !== "other"
                ? fallbackFeatures.languageHint
                : rawFeatures.languageHint,
            hasCjk:
              rawFeatures.hasCjk ||
              (rawFeatures.languageHint === "other" && fallbackFeatures.hasCjk),
            hasLatin:
              rawFeatures.hasLatin ||
              (rawFeatures.languageHint === "other" && fallbackFeatures.hasLatin),
          }
        : {
            ...fallbackFeatures,
            text: combinedPeerText,
            hasEmoji: false,
            emojis: [],
            isShort: false,
            isGreeting: false,
          };

      const dynamics = classifyTurnDynamicsFromLastTurn({
        sourceDisplayName: input.sourceDisplayName,
        burstMessages: input.burstMessages,
        lastTurnRole: signals.lastTurnRole,
        lastSelfText: signals.lastSelfText,
        lastSelfLagSec: signals.lastSelfLagSec,
        hasAttachedImages: hasImages,
      });

      const recentRepliesForLint = [
        ...signals.recentSelfReplies,
        ...input.recentCandidates,
      ].slice(-8);
      const antiRepeatHooks = extractRecentAssistantHooks(
        recentRepliesForLint,
        signals.recentPeerTexts,
      );

      const targetModelId =
        hasImages && this.config.llm.visionModel
          ? this.config.llm.visionModel
          : this.config.llm.model;
      const targetModel = this.resolveModelObject(modelRuntime, targetModelId);
      if (
        !entry.session.model ||
        entry.session.model.provider !== targetModel.provider ||
        entry.session.model.id !== targetModel.id
      ) {
        await entry.session.setModel(targetModel);
      }
      const desiredThinking = mapReasoningToThinkingLevel(this.config.llm.reasoningEffort);
      if (entry.session.thinkingLevel !== desiredThinking) {
        entry.session.setThinkingLevel(desiredThinking as never);
      }

      const hintKey = input.sourceTarget.toLowerCase();
      this.turnHints.set(hintKey, {
        sourceTarget: input.sourceTarget,
        sourceDisplayName: input.sourceDisplayName,
        candidateCount: this.config.style.candidateCount,
        hasAttachedImages: hasImages,
        turnDynamics: dynamics.kind,
        turnDirective: dynamics.directive,
        antiRepeatHooks,
      });

      const envelopePrompt = formatPeerWeChatEnvelope({
        targetAlias: input.sourceTarget,
        displayName: input.sourceDisplayName,
        lines: renderedLines,
        timestampSec: anchorTsSec,
        timeZone: this.config.style.timeZone,
      });

      const existingIdsBefore = new Set(
        entry.sessionManager.getEntries().map((e) => e.id),
      );

      const targetCount = this.config.style.candidateCount;
      const maxAttempts = 1 + this.config.style.maxRepairAttempts;
      let bestPool: ReplyCandidate[] = [];
      let bestImageSummary: string | null = null;
      let repaired = false;
      let attemptsUsed = 0;
      let userBurstEntryId: string | null = null;
      let succeeded = false;

      try {
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          attemptsUsed = attempt;
          const rawOutput =
            attempt === 1
              ? await this.promptWithTimeout(
                  entry.session,
                  envelopePrompt,
                  piImages,
                  this.config.llm.timeoutMs,
                )
              : await this.promptWithTimeout(
                  entry.session,
                  this.buildRepairPrompt(
                    targetCount,
                    hasImages && !bestImageSummary,
                    bestPool,
                    combinedPeerText,
                    userFeatures,
                    signals.recentPeerTexts,
                    recentRepliesForLint,
                  ),
                  [],
                  this.config.llm.timeoutMs,
                );

          if (attempt === 1) {
            userBurstEntryId = this.findAppendedUserEntryId(
              entry.sessionManager,
              existingIdsBefore,
            );
          }

          const parsed = parseSuggestResponseFromRawOutput(rawOutput, targetCount);
          if (hasImages && parsed.imageSummary && !bestImageSummary) {
            bestImageSummary = parsed.imageSummary;
          }

          const effectivePeerText = bestImageSummary
            ? `${combinedPeerText}\n${bestImageSummary}`
            : combinedPeerText;
          const evalResult = evaluateCandidates(parsed.candidates, {
            style: this.config.style,
            expectedCount: targetCount,
            userFeatures,
            combinedPeerText: effectivePeerText,
            recentPeerTexts: signals.recentPeerTexts,
            recentCandidates: recentRepliesForLint,
          });

          bestPool = mergeCandidatePools(bestPool, evalResult.evaluated);

          if (evalResult.accepted.length >= targetCount) {
            succeeded = true;
            return {
              candidates: evalResult.accepted.slice(0, targetCount),
              imageSummary: bestImageSummary,
              userFeatures,
              turnDynamics: dynamics.kind,
              attempts: attempt,
              repaired: attempt > 1,
              trunkLeafId: this.finalizeDraftBranch(
                entry,
                baseLeafId,
                userBurstEntryId,
                Boolean(input.ephemeralOnly),
                hasImages,
                bestImageSummary,
                input,
                attachedImageKeys,
                anchorTsSec,
              ),
              activeTools: entry.session.getActiveToolNames(),
            };
          }

          if (attempt < maxAttempts) {
            repaired = true;
          }
        }

        const effectivePeerText = bestImageSummary
          ? `${combinedPeerText}\n${bestImageSummary}`
          : combinedPeerText;
        const ranked = [...bestPool].sort((a, b) => a.issues.length - b.issues.length);
        const finalSelection: ReplyCandidate[] = [];
        for (const cand of ranked) {
          if (finalSelection.length >= targetCount) break;
          if (
            finalSelection.some(
              (x) =>
                candidateSimilarity(x.text, cand.text) >= 0.72 ||
                findRepeatedPhrases(cand.text, [x.text], effectivePeerText).length > 0,
            )
          ) {
            continue;
          }
          finalSelection.push(cand);
        }

        if (finalSelection.length === 0) {
          throw new Error("Failed to produce any valid Poke-style reply candidates");
        }

        succeeded = true;
        return {
          candidates: finalSelection,
          imageSummary: bestImageSummary,
          userFeatures,
          turnDynamics: dynamics.kind,
          attempts: attemptsUsed,
          repaired,
          trunkLeafId: this.finalizeDraftBranch(
            entry,
            baseLeafId,
            userBurstEntryId,
            Boolean(input.ephemeralOnly),
            hasImages,
            bestImageSummary,
            input,
            attachedImageKeys,
            anchorTsSec,
          ),
          activeTools: entry.session.getActiveToolNames(),
        };
      } finally {
        this.turnHints.delete(hintKey);
        if (!succeeded) {
          entry.trunkLeafId = baseLeafId;
          this.rewindEntryToTrunk(entry, baseLeafId);
        } else if (!this.inMemoryOnly) {
          if (!input.ephemeralOnly) {
            await this.maybeRotateBoundedTree(entry).catch(() => {});
          }
          await tightenSessionPermissions(entry.sessionManager.getSessionFile());
        }
      }
    });
  }

  private buildRepairPrompt(
    targetCount: number,
    needsImageSummary: boolean,
    pool: readonly ReplyCandidate[],
    combinedPeerText: string,
    userFeatures: UserStyleFeatures,
    recentPeerTexts: string[],
    recentCandidates: string[],
  ): string {
    const evalCheck = evaluateCandidates(
      pool.map((p) => ({ angle: p.angle, text: p.text })),
      {
        style: this.config.style,
        expectedCount: targetCount,
        userFeatures,
        combinedPeerText,
        recentPeerTexts,
        recentCandidates,
      },
    );
    const lines: string[] = [
      `刚才的草稿未全部通过文风校验（需要 ${targetCount} 条零违规、互不雷同的单行短句）：`,
      ...evalCheck.problems.map((p) => `- ${p}`),
      needsImageSummary
        ? "第一行先补上 `[画面: 10-50字客观概括画面事实与关键文字]`，随后换行输出候选。"
        : "",
      `请直接重写完整的 ${targetCount} 条纯文本单行微信短句，严禁用空行分隔，条与条之间必须且只能用单独一行 \`===\` 分隔，绝不输出 JSON、编号、引号或解释。`,
    ].filter(Boolean);
    return lines.join("\n");
  }

  private finalizeDraftBranch(
    entry: SourceSessionEntry,
    baseLeafId: string | null,
    userBurstEntryId: string | null,
    ephemeralOnly: boolean,
    hasImages: boolean,
    imageSummary: string | null,
    input: DraftSuggestionsInput,
    attachedImageKeys: ReadonlySet<string>,
    anchorTsSec: number,
  ): string | null {
    if (ephemeralOnly || !userBurstEntryId) {
      entry.trunkLeafId = baseLeafId;
      this.rewindEntryToTrunk(entry, baseLeafId);
      return entry.trunkLeafId;
    }

    entry.sessionManager.branch(userBurstEntryId);
    let nextTrunkLeaf = userBurstEntryId;

    if (hasImages) {
      let lastAttachedImgIdx = -1;
      for (let i = input.burstMessages.length - 1; i >= 0; i--) {
        const it = input.burstMessages[i];
        if (
          it?.kind === "image" &&
          (attachedImageKeys.size === 0 || attachedImageKeys.has(it.key))
        ) {
          lastAttachedImgIdx = i;
          break;
        }
      }
      const compactLines = input.burstMessages
        .map((m, idx) =>
          renderWeChatMessageText(m, {
            imageSummary: idx === lastAttachedImgIdx ? imageSummary : null,
          }),
        )
        .filter(Boolean);
      const compactEnvelope = formatPeerWeChatEnvelope({
        targetAlias: input.sourceTarget,
        displayName: input.sourceDisplayName,
        lines: compactLines,
        timestampSec: anchorTsSec,
        timeZone: this.config.style.timeZone,
      });
      nextTrunkLeaf = entry.sessionManager.appendContextEdit(userBurstEntryId, {
        content: [{ type: "text", text: compactEnvelope }],
      });
    }

    markCanonicalTrunkLeaf(entry.sessionManager, baseLeafId, nextTrunkLeaf);
    entry.trunkLeafId = nextTrunkLeaf;
    entry.sessionManager.branch(nextTrunkLeaf);
    entry.session.refreshContext();
    return entry.trunkLeafId;
  }

  async inspectSourceSession(
    sourceTarget: string,
    sourceDisplayName = sourceTarget,
    trunkLeafId?: string | null,
  ): Promise<SourceSessionSnapshot> {
    const entry = await this.getOrCreateSourceSession(
      sourceTarget,
      sourceDisplayName,
      trunkLeafId,
    );
    return entry.lock(async () => {
      this.rewindEntryToTrunk(entry, trunkLeafId ?? undefined);
      const ctx = entry.sessionManager.buildSessionContext();
      const trunkMessages = ctx.messages
        .filter((m) => {
          const role = (m as { role?: string }).role;
          return role === "user" || role === "assistant";
        })
        .map((m) => {
          const msg = m as { role?: string; content?: unknown };
          return {
            role: String(msg.role ?? "unknown"),
            text: extractMessagePlainText(msg.content),
          };
        });
      return {
        sourceTarget,
        sessionFile: this.inMemoryOnly
          ? join(this.config.sessionDir, `${sourceTarget}.jsonl`)
          : entry.sessionManager.getSessionFile(),
        entryCount: entry.sessionManager.getEntryCount(),
        trunkLeafId: entry.trunkLeafId,
        trunkMessages,
        activeTools: entry.session.getActiveToolNames(),
        loadedExtensions: [...entry.loadedExtensions],
      };
    });
  }

  async resetSourceSession(sourceTarget: string): Promise<void> {
    const key = sourceTarget.toLowerCase();
    const existingPromise = this.sessions.get(key);
    if (existingPromise) {
      this.sessions.delete(key);
      try {
        const entry = await existingPromise;
        entry.session.dispose();
      } catch {}
    }
    if (!this.inMemoryOnly) {
      const sessionFile = join(this.config.sessionDir, `${sourceTarget}.jsonl`);
      await unlink(sessionFile).catch(() => {});
    }
  }

  async dispose(): Promise<void> {
    const pending = [...this.sessions.values()];
    this.sessions.clear();
    this.turnHints.clear();
    for (const p of pending) {
      try {
        const entry = await p;
        entry.session.dispose();
      } catch {}
    }
    if (this.runtimeInitPromise) {
      try {
        const { modelRuntime } = await this.runtimeInitPromise;
        await modelRuntime.settleCredentialWrites();
      } catch {}
      this.runtimeInitPromise = null;
    }
  }
}

export async function generatePokeSuggestions(input: {
  sourceTarget?: string;
  sourceDisplayName: string;
  burstMessages: WeChatMessageItem[];
  recentMessages?: StoredContextMessage[];
  recentCandidates?: string[];
  images?: IncomingImageAttachment[];
  style: WeChatSuggestStyleConfig;
  llm: WeChatSuggestLlmConfig;
  agentDir?: string;
  sessionDir?: string;
  ephemeralOnly?: boolean;
  now?: Date;
}): Promise<DraftSuggestionsResult> {
  const agentDir = resolve(input.agentDir || input.style.agentDir || process.cwd());
  const sourceTarget = input.sourceTarget || "preview";
  const isEphemeral = input.ephemeralOnly !== false;
  const sessionDir = resolve(
    input.sessionDir || join(agentDir, "sessions", "wechat-suggest-ephemeral"),
  );
  const syntheticConfig: WeChatSuggestConfig = {
    enabled: true,
    agentDir,
    stateFile: join(agentDir, "state", "wechat-suggest-state.json"),
    cursorFile: join(agentDir, "state", "wechat-suggest-cursors.json"),
    sessionDir,
    wechat: {
      agentUrl: "127.0.0.1:8765",
      token: "preview_unused_token_12345678",
      sourceTarget,
      sourceDisplayName: input.sourceDisplayName,
      sources: [{ target: sourceTarget, displayName: input.sourceDisplayName }],
      sinkTarget: "msg_candidates",
      fetchImages: true,
      maxImageBytes: 4 * 1024 * 1024,
      maxImagesPerBurst: 3,
      imageFetchRetries: 0,
      imageFetchRetryDelayMs: 100,
      healthTimeoutMs: 5000,
      statusTimeoutMs: 5000,
      readTimeoutMs: 5000,
      mediaTimeoutMs: 5000,
      sendTimeoutMs: 5000,
    },
    llm: input.llm,
    style: {
      ...input.style,
      agentDir,
    },
    polling: {
      bootstrap: "latest",
      pollIntervalMs: 4000,
      maxBackoffMs: 30_000,
      debounceMs: 8000,
      maxDebounceMs: 20_000,
      skipLowSignalAck: true,
      readLimit: 50,
      fresh: false,
      contextWindowMessages: 16,
      maxSessionEntries: 400,
      sessionGapMinutes: 90,
      contextMaxChars: 2400,
      recentCandidatesLimit: 12,
    },
    delivery: {
      sendGapMs: 700,
      maxBusyRetries: 2,
      busyRetryDelayMs: 1000,
      summaryMaxChars: 220,
      includeAngleHintInSummary: false,
    },
  };

  const pool = new SuggestSessionPool(syntheticConfig, { inMemoryOnly: isEphemeral });
  try {
    let trunkLeafId: string | null = null;
    if (input.recentMessages && input.recentMessages.length > 0) {
      trunkLeafId = await pool.seedHistoryIfEmpty({
        sourceTarget,
        sourceDisplayName: input.sourceDisplayName,
        items: input.recentMessages,
      });
    }
    return await pool.draftSuggestions({
      sourceTarget,
      sourceDisplayName: input.sourceDisplayName,
      burstMessages: input.burstMessages,
      recentCandidates: input.recentCandidates ?? [],
      images: input.images,
      trunkLeafId,
      ephemeralOnly: isEphemeral,
      now: input.now,
    });
  } finally {
    if (isEphemeral) {
      await pool.resetSourceSession(sourceTarget).catch(() => {});
    }
    await pool.dispose();
  }
}
