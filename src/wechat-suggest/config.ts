import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  DEFAULT_POKE_CONFIG,
  loadConfigSync,
  resolveEffectivePokeConfig,
} from "../config.ts";

export type BootstrapMode = "latest" | "from_zero";
export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface WeChatSuggestSourceConfig {
  target: string;
  displayName: string;
  persona?: string | null;
}

export interface WeChatSuggestWeChatConfig {
  agentUrl: string;
  token: string;
  sourceTarget: string;
  sourceDisplayName: string;
  sources: WeChatSuggestSourceConfig[];
  sinkTarget: string;
  fetchImages: boolean;
  maxImageBytes: number;
  maxImagesPerBurst: number;
  imageFetchRetries: number;
  imageFetchRetryDelayMs: number;
  healthTimeoutMs: number;
  statusTimeoutMs: number;
  readTimeoutMs: number;
  mediaTimeoutMs: number;
  sendTimeoutMs: number;
}

export interface WeChatSuggestLlmConfig {
  provider?: string;
  baseUrl: string;
  apiKey: string;
  modelsJsonPath?: string;
  model: string;
  visionModel?: string;
  reasoningEffort?: ReasoningEffort;
  timeoutMs: number;
  temperature?: number;
  maxTokens: number;
  visionMaxTokens?: number;
  extraHeaders?: Record<string, string>;
}

export interface WeChatSuggestStyleConfig {
  persona: string | null;
  inheritDefaultPersona?: boolean;
  agentDir: string;
  allowWebSearch: boolean;
  userProfilePath?: string | null;
  normalizePunctuation: boolean;
  stripTrailingPeriod: boolean;
  candidateCount: number;
  maxRepairAttempts: number;
  timeZone?: string;
}

export interface WeChatSuggestPollingConfig {
  bootstrap: BootstrapMode;
  pollIntervalMs: number;
  maxBackoffMs: number;
  debounceMs: number;
  maxDebounceMs: number;
  skipLowSignalAck: boolean;
  readLimit: number;
  fresh: boolean;
  contextWindowMessages: number;
  maxSessionEntries: number;
  sessionGapMinutes: number;
  contextMaxChars: number;
  recentCandidatesLimit: number;
}

export interface WeChatSuggestDeliveryConfig {
  sendGapMs: number;
  maxBusyRetries: number;
  busyRetryDelayMs: number;
  summaryMaxChars: number;
  includeAngleHintInSummary: boolean;
  streamCandidates: boolean;
}

export interface WeChatSuggestConfig {
  enabled: boolean;
  configPath?: string;
  agentDir: string;
  stateFile: string;
  cursorFile: string;
  sessionDir: string;
  wechat: WeChatSuggestWeChatConfig;
  llm: WeChatSuggestLlmConfig;
  style: WeChatSuggestStyleConfig;
  polling: WeChatSuggestPollingConfig;
  delivery: WeChatSuggestDeliveryConfig;
}

export const DEFAULT_SUGGEST_PERSONA = DEFAULT_POKE_CONFIG.persona ?? "perlica";

const HTTP_SCHEME = ["ht", "tp://"].join("");
const TARGET_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOKEN_RE = /^[\x21-\x7e]+$/;
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const EXPLICIT_NONE_PERSONA_VALUES = new Set(["none", "off"]);
const INHERIT_PERSONA_VALUES = new Set(["default", "inherit"]);
const REASONING_EFFORTS = new Set<ReasoningEffort>([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const TOP_LEVEL_KEYS = new Set([
  "enabled",
  "agentDir",
  "stateFile",
  "cursorFile",
  "sessionDir",
  "wechat",
  "llm",
  "style",
  "polling",
  "delivery",
]);
const WECHAT_KEYS = new Set([
  "agentUrl",
  "token",
  "tokenFile",
  "sourceTarget",
  "sourceDisplayName",
  "sources",
  "sinkTarget",
  "fetchImages",
  "maxImageBytes",
  "maxImagesPerBurst",
  "imageFetchRetries",
  "imageFetchRetryDelayMs",
  "healthTimeoutMs",
  "statusTimeoutMs",
  "readTimeoutMs",
  "mediaTimeoutMs",
  "sendTimeoutMs",
]);
const SOURCE_ENTRY_KEYS = new Set(["target", "displayName", "persona"]);
const LLM_KEYS = new Set([
  "baseUrl",
  "apiKey",
  "modelsJsonPath",
  "provider",
  "model",
  "visionModel",
  "reasoningEffort",
  "timeoutMs",
  "temperature",
  "maxTokens",
  "visionMaxTokens",
  "extraHeaders",
]);
const STYLE_KEYS = new Set([
  "persona",
  "agentDir",
  "allowWebSearch",
  "userProfilePath",
  "normalizePunctuation",
  "stripTrailingPeriod",
  "candidateCount",
  "maxRepairAttempts",
  "timeZone",
]);
const POLLING_KEYS = new Set([
  "bootstrap",
  "pollIntervalMs",
  "maxBackoffMs",
  "debounceMs",
  "maxDebounceMs",
  "skipLowSignalAck",
  "readLimit",
  "fresh",
  "contextWindowMessages",
  "maxSessionEntries",
  "sessionGapMinutes",
  "contextMaxChars",
  "recentCandidatesLimit",
]);
const DELIVERY_KEYS = new Set([
  "sendGapMs",
  "maxBusyRetries",
  "busyRetryDelayMs",
  "summaryMaxChars",
  "includeAngleHintInSummary",
  "streamCandidates",
]);

function assertClosedKeys(
  obj: Record<string, unknown>,
  allowed: Set<string>,
  section: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown config key "${section ? `${section}.${key}` : key}"`);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function expandHome(rawPath: string): string {
  if (rawPath === "~") return homedir();
  if (rawPath.startsWith("~/")) return join(homedir(), rawPath.slice(2));
  return rawPath;
}

function resolveMaybeRelative(rawPath: string, baseDir?: string): string {
  const expanded = expandHome(rawPath.trim());
  if (isAbsolute(expanded)) return resolve(expanded);
  return resolve(baseDir ?? process.cwd(), expanded);
}

function normalizeHttpBaseUrl(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`${label} must be a non-empty URL string`);
  }
  const trimmed = raw.trim();
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
    ? trimmed
    : `${HTTP_SCHEME}${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`${label} must use http or https`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not embed credentials`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol}//${parsed.host}${cleanPath}`;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null) return fallback;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampFloat(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null) return fallback;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function optBool(raw: unknown, fallback: boolean): boolean {
  return typeof raw === "boolean" ? raw : fallback;
}

function reqTargetAlias(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !TARGET_ALIAS_RE.test(raw.trim())) {
    throw new Error(`${label} must be a valid wechat-agent target alias`);
  }
  return raw.trim();
}

function parseSuggestPersonaOption(
  raw: unknown,
): { mode: "inherit" } | { mode: "explicit"; persona: string | null } {
  if (raw === undefined) return { mode: "inherit" };
  if (raw === null) return { mode: "explicit", persona: null };
  if (typeof raw !== "string") {
    throw new Error("persona must be a string or null");
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || INHERIT_PERSONA_VALUES.has(lower)) {
    return { mode: "inherit" };
  }
  if (EXPLICIT_NONE_PERSONA_VALUES.has(lower)) {
    return { mode: "explicit", persona: null };
  }
  return { mode: "explicit", persona: trimmed };
}

function parseReasoningEffort(raw: unknown): ReasoningEffort | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("llm.reasoningEffort must be a non-empty string");
  }
  const norm = raw.trim().toLowerCase() as ReasoningEffort;
  if (!REASONING_EFFORTS.has(norm)) {
    throw new Error(
      `Invalid llm.reasoningEffort "${raw}" (expected one of: ${[...REASONING_EFFORTS].join(", ")})`,
    );
  }
  return norm;
}

function readJsonObject(filePath: string, label: string): Record<string, unknown> {
  if (!existsSync(filePath)) {
    throw new Error(`${label} file not found`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    throw new Error(`${label} file contains invalid JSON`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`${label} file must contain a JSON object`);
  }
  return parsed;
}

function resolveWeChatCredentials(
  rawWechat: Record<string, unknown>,
  baseDir?: string,
): { agentUrl: string; token: string } {
  let agentUrl =
    typeof rawWechat.agentUrl === "string" && rawWechat.agentUrl.trim()
      ? rawWechat.agentUrl.trim()
      : (process.env.WECHAT_AGENT_URL?.trim() ?? "");
  let token =
    typeof rawWechat.token === "string" && rawWechat.token.trim()
      ? rawWechat.token.trim()
      : (process.env.WECHAT_AGENT_TOKEN?.trim() ?? "");

  if (typeof rawWechat.tokenFile === "string" && rawWechat.tokenFile.trim()) {
    const tokenPath = resolveMaybeRelative(rawWechat.tokenFile, baseDir);
    const doc = readJsonObject(tokenPath, "wechat.tokenFile");
    if (!token) {
      if (typeof doc.token === "string" && doc.token.trim()) {
        token = doc.token.trim();
      } else if (
        isRecord(doc.server) &&
        typeof doc.server.token === "string" &&
        doc.server.token.trim()
      ) {
        token = doc.server.token.trim();
      }
    }
    if (!agentUrl) {
      if (typeof doc.agent_url === "string" && doc.agent_url.trim()) {
        agentUrl = doc.agent_url.trim();
      } else if (typeof doc.base_url === "string" && doc.base_url.trim()) {
        agentUrl = doc.base_url.trim();
      } else if (typeof doc.agentUrl === "string" && doc.agentUrl.trim()) {
        agentUrl = doc.agentUrl.trim();
      } else if (
        isRecord(doc.server) &&
        typeof doc.server.bind === "string" &&
        typeof doc.server.port === "number"
      ) {
        agentUrl = `${HTTP_SCHEME}${doc.server.bind}:${doc.server.port}`;
      }
    }
  }

  if (!token) {
    throw new Error("wechat.token (or wechat.tokenFile) is required");
  }
  if (!TOKEN_RE.test(token)) {
    throw new Error("wechat.token contains invalid characters");
  }
  const normalizedUrl = normalizeHttpBaseUrl(agentUrl || "127.0.0.1:8765", "wechat.agentUrl");
  return { agentUrl: normalizedUrl, token };
}

function resolveLlmSettings(
  rawLlm: Record<string, unknown>,
  agentDir: string,
  baseDir?: string,
): {
  provider?: string;
  baseUrl: string;
  apiKey: string;
  modelsJsonPath?: string;
  model: string;
  settingsThinkingLevel?: ReasoningEffort;
} {
  let provider =
    typeof rawLlm.provider === "string" && rawLlm.provider.trim()
      ? rawLlm.provider.trim()
      : undefined;
  let baseUrl = typeof rawLlm.baseUrl === "string" ? rawLlm.baseUrl.trim() : "";
  let apiKey =
    typeof rawLlm.apiKey === "string" && rawLlm.apiKey.trim()
      ? rawLlm.apiKey.trim()
      : (process.env.PI_WECHAT_SUGGEST_LLM_API_KEY?.trim() ?? "");
  let model = typeof rawLlm.model === "string" ? rawLlm.model.trim() : "";
  let settingsThinkingLevel: ReasoningEffort | undefined;

  const settingsJsonPath = join(agentDir, "settings.json");
  if (existsSync(settingsJsonPath)) {
    try {
      const settings = JSON.parse(readFileSync(settingsJsonPath, "utf8")) as Record<
        string,
        unknown
      >;
      if (!provider && typeof settings.defaultProvider === "string" && settings.defaultProvider.trim()) {
        provider = settings.defaultProvider.trim();
      }
      if (!model && typeof settings.defaultModel === "string" && settings.defaultModel.trim()) {
        model = settings.defaultModel.trim();
      }
      if (
        typeof settings.defaultThinkingLevel === "string" &&
        REASONING_EFFORTS.has(settings.defaultThinkingLevel.trim().toLowerCase() as ReasoningEffort)
      ) {
        settingsThinkingLevel = settings.defaultThinkingLevel
          .trim()
          .toLowerCase() as ReasoningEffort;
      }
    } catch {}
  }

  let modelsJsonPath: string | undefined;
  if (typeof rawLlm.modelsJsonPath === "string" && rawLlm.modelsJsonPath.trim()) {
    modelsJsonPath = resolveMaybeRelative(rawLlm.modelsJsonPath, baseDir);
  } else {
    const candidateModelsPath = join(agentDir, "models.json");
    if (!baseUrl && existsSync(candidateModelsPath)) {
      modelsJsonPath = candidateModelsPath;
    }
  }

  if (modelsJsonPath) {
    const doc = readJsonObject(modelsJsonPath, "llm.modelsJsonPath");
    const providers = isRecord(doc.providers) ? doc.providers : undefined;
    if (!providers) {
      throw new Error("llm.modelsJsonPath missing providers object");
    }
    const requestedProvider = provider ?? Object.keys(providers)[0];
    if (!requestedProvider || !isRecord(providers[requestedProvider])) {
      throw new Error("llm.provider not found in models.json");
    }
    provider = requestedProvider;
    const providerObj = providers[requestedProvider] as Record<string, unknown>;
    if (!baseUrl && typeof providerObj.baseUrl === "string") {
      baseUrl = providerObj.baseUrl.trim();
    }
    if (!apiKey && typeof providerObj.apiKey === "string") {
      apiKey = providerObj.apiKey.trim();
    }
    if (!model && Array.isArray(providerObj.models)) {
      const firstModel = providerObj.models.find((m) => isRecord(m) && typeof m.id === "string");
      if (isRecord(firstModel) && typeof firstModel.id === "string") {
        model = firstModel.id.trim();
      }
    }
  }

  if (!apiKey && typeof process.env.OPENAI_API_KEY === "string") {
    apiKey = process.env.OPENAI_API_KEY.trim();
  }
  if (!baseUrl) {
    throw new Error("llm.baseUrl (or llm.modelsJsonPath / agentDir models.json) is required");
  }
  if (!model) {
    throw new Error("llm.model is required");
  }

  return {
    provider,
    baseUrl: normalizeHttpBaseUrl(baseUrl, "llm.baseUrl"),
    apiKey,
    modelsJsonPath,
    model,
    settingsThinkingLevel,
  };
}

export function defaultSuggestConfigPath(agentDir?: string): string {
  const dir = resolve(
    agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
  );
  return join(dir, "wechat-suggest.json");
}

export function parseWeChatSuggestConfig(
  raw: unknown,
  opts: { baseDir?: string; configPath?: string } = {},
): WeChatSuggestConfig {
  if (!isRecord(raw)) {
    throw new Error("wechat-suggest config must be a JSON object");
  }
  assertClosedKeys(raw, TOP_LEVEL_KEYS, "");
  if (!isRecord(raw.wechat)) {
    throw new Error("wechat section is required");
  }
  assertClosedKeys(raw.wechat, WECHAT_KEYS, "wechat");

  const rawLlm = raw.llm === undefined ? {} : raw.llm;
  if (!isRecord(rawLlm)) {
    throw new Error("llm section must be an object");
  }
  assertClosedKeys(rawLlm, LLM_KEYS, "llm");

  const rawStyle = isRecord(raw.style) ? raw.style : {};
  const rawPolling = isRecord(raw.polling) ? raw.polling : {};
  const rawDelivery = isRecord(raw.delivery) ? raw.delivery : {};
  if (raw.style !== undefined && !isRecord(raw.style)) {
    throw new Error("style section must be an object");
  }
  if (raw.polling !== undefined && !isRecord(raw.polling)) {
    throw new Error("polling section must be an object");
  }
  if (raw.delivery !== undefined && !isRecord(raw.delivery)) {
    throw new Error("delivery section must be an object");
  }
  assertClosedKeys(rawStyle, STYLE_KEYS, "style");
  assertClosedKeys(rawPolling, POLLING_KEYS, "polling");
  assertClosedKeys(rawDelivery, DELIVERY_KEYS, "delivery");

  const resolvedAgentDir =
    typeof raw.agentDir === "string" && raw.agentDir.trim()
      ? resolveMaybeRelative(raw.agentDir, opts.baseDir)
      : typeof rawStyle.agentDir === "string" && rawStyle.agentDir.trim()
        ? resolveMaybeRelative(rawStyle.agentDir, opts.baseDir)
        : resolve(
            opts.baseDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"),
          );

  const wechatCreds = resolveWeChatCredentials(raw.wechat, opts.baseDir ?? resolvedAgentDir);
  const sinkTarget = reqTargetAlias(raw.wechat.sinkTarget, "wechat.sinkTarget");

  const sources: WeChatSuggestSourceConfig[] = [];
  if (raw.wechat.sources !== undefined) {
    if (
      raw.wechat.sourceTarget !== undefined ||
      raw.wechat.sourceDisplayName !== undefined
    ) {
      throw new Error(
        "Specify either wechat.sources or wechat.sourceTarget/sourceDisplayName, not both",
      );
    }
    if (!Array.isArray(raw.wechat.sources) || raw.wechat.sources.length === 0) {
      throw new Error("wechat.sources must be a non-empty array");
    }
    const seenLower = new Set<string>();
    for (let i = 0; i < raw.wechat.sources.length; i++) {
      const entry = raw.wechat.sources[i];
      if (!isRecord(entry)) {
        throw new Error(`wechat.sources[${i}] must be an object`);
      }
      assertClosedKeys(entry, SOURCE_ENTRY_KEYS, `wechat.sources[${i}]`);
      const target = reqTargetAlias(entry.target, `wechat.sources[${i}].target`);
      const lower = target.toLowerCase();
      if (lower === sinkTarget.toLowerCase()) {
        throw new Error(`wechat.sources[${i}].target and wechat.sinkTarget must be distinct targets`);
      }
      if (seenLower.has(lower)) {
        throw new Error(`Duplicate source target "${target}" in wechat.sources`);
      }
      seenLower.add(lower);
      const displayName =
        typeof entry.displayName === "string" && entry.displayName.trim()
          ? entry.displayName.trim()
          : target;
      const sourcePersonaOpt = parseSuggestPersonaOption(entry.persona);
      sources.push({
        target,
        displayName,
        ...(sourcePersonaOpt.mode === "explicit"
          ? { persona: sourcePersonaOpt.persona }
          : {}),
      });
    }
  } else {
    const sourceTarget = reqTargetAlias(raw.wechat.sourceTarget, "wechat.sourceTarget");
    if (sourceTarget.toLowerCase() === sinkTarget.toLowerCase()) {
      throw new Error("wechat.sourceTarget and wechat.sinkTarget must be distinct targets");
    }
    const sourceDisplayName =
      typeof raw.wechat.sourceDisplayName === "string" && raw.wechat.sourceDisplayName.trim()
        ? raw.wechat.sourceDisplayName.trim()
        : sourceTarget;
    sources.push({ target: sourceTarget, displayName: sourceDisplayName });
  }

  const primarySource = sources[0]!;
  const sourceTarget = primarySource.target;
  const sourceDisplayName = primarySource.displayName;

  const llmSettings = resolveLlmSettings(rawLlm, resolvedAgentDir, opts.baseDir);
  const explicitReasoning = parseReasoningEffort(rawLlm.reasoningEffort);
  const reasoningEffort = explicitReasoning ?? llmSettings.settingsThinkingLevel;
  let extraHeaders: Record<string, string> | undefined;
  if (isRecord(rawLlm.extraHeaders)) {
    extraHeaders = {};
    for (const [k, v] of Object.entries(rawLlm.extraHeaders)) {
      if (typeof v === "string" && k.trim()) extraHeaders[k.trim()] = v;
    }
  }

  const bootstrapRaw = rawPolling.bootstrap;
  const bootstrap: BootstrapMode =
    bootstrapRaw === "from_zero" || bootstrapRaw === "latest" ? bootstrapRaw : "latest";

  const debounceMs = clampInt(rawPolling.debounceMs, 15_000, 0, 60_000);
  const maxDebounceMs = Math.max(
    debounceMs,
    clampInt(rawPolling.maxDebounceMs, 45_000, 0, 180_000),
  );

  const stateFile =
    typeof raw.stateFile === "string" && raw.stateFile.trim()
      ? resolveMaybeRelative(raw.stateFile, opts.baseDir ?? resolvedAgentDir)
      : join(resolvedAgentDir, "state", "wechat-suggest-state.json");

  const cursorFile =
    typeof raw.cursorFile === "string" && raw.cursorFile.trim()
      ? resolveMaybeRelative(raw.cursorFile, opts.baseDir ?? resolvedAgentDir)
      : join(dirname(stateFile), "wechat-suggest-cursors.json");

  const sessionDir =
    typeof raw.sessionDir === "string" && raw.sessionDir.trim()
      ? resolveMaybeRelative(raw.sessionDir, opts.baseDir ?? resolvedAgentDir)
      : join(resolvedAgentDir, "sessions", "wechat-suggest");

  const stylePersonaOpt = parseSuggestPersonaOption(rawStyle.persona);
  const inheritDefaultPersona = stylePersonaOpt.mode === "inherit";
  const persona =
    stylePersonaOpt.mode === "explicit"
      ? stylePersonaOpt.persona
      : loadConfigSync(resolvedAgentDir).config.persona;

  let userProfilePath: string | null | undefined;
  if (rawStyle.userProfilePath === null) {
    userProfilePath = null;
  } else if (typeof rawStyle.userProfilePath === "string") {
    const trimmed = rawStyle.userProfilePath.trim();
    userProfilePath =
      !trimmed || trimmed.toLowerCase() === "none"
        ? null
        : resolveMaybeRelative(trimmed, resolvedAgentDir);
  }

  const hasReasoning = Boolean(reasoningEffort && reasoningEffort !== "none");
  const defaultMaxTokens = hasReasoning ? 6144 : 1600;
  const maxTokens = clampInt(rawLlm.maxTokens, defaultMaxTokens, 128, 32768);
  const visionModel =
    typeof rawLlm.visionModel === "string" && rawLlm.visionModel.trim()
      ? rawLlm.visionModel.trim()
      : undefined;
  const defaultVisionMaxTokens = Math.max(maxTokens, hasReasoning ? 6144 : 3200);
  const visionMaxTokens =
    rawLlm.visionMaxTokens !== undefined && rawLlm.visionMaxTokens !== null
      ? clampInt(rawLlm.visionMaxTokens, defaultVisionMaxTokens, 256, 32768)
      : defaultVisionMaxTokens;

  const temperature =
    rawLlm.temperature !== undefined && rawLlm.temperature !== null
      ? clampFloat(rawLlm.temperature, 1.0, 0, 1.5)
      : undefined;

  return {
    enabled: optBool(raw.enabled, true),
    configPath: opts.configPath,
    agentDir: resolvedAgentDir,
    stateFile,
    cursorFile,
    sessionDir,
    wechat: {
      agentUrl: wechatCreds.agentUrl,
      token: wechatCreds.token,
      sourceTarget,
      sourceDisplayName,
      sources,
      sinkTarget,
      fetchImages: optBool(raw.wechat.fetchImages, true),
      maxImageBytes: clampInt(raw.wechat.maxImageBytes, 12 * 1024 * 1024, 65_536, 20 * 1024 * 1024),
      maxImagesPerBurst: clampInt(raw.wechat.maxImagesPerBurst, 3, 1, 5),
      imageFetchRetries: clampInt(raw.wechat.imageFetchRetries, 2, 0, 4),
      imageFetchRetryDelayMs: clampInt(raw.wechat.imageFetchRetryDelayMs, 900, 50, 10_000),
      healthTimeoutMs: clampInt(raw.wechat.healthTimeoutMs, 5000, 1000, 30_000),
      statusTimeoutMs: clampInt(raw.wechat.statusTimeoutMs, 10_000, 1000, 60_000),
      readTimeoutMs: clampInt(raw.wechat.readTimeoutMs, 60_000, 2000, 180_000),
      mediaTimeoutMs: clampInt(raw.wechat.mediaTimeoutMs, 30_000, 2000, 180_000),
      sendTimeoutMs: clampInt(raw.wechat.sendTimeoutMs, 180_000, 5000, 600_000),
    },
    llm: {
      provider: llmSettings.provider,
      baseUrl: llmSettings.baseUrl,
      apiKey: llmSettings.apiKey,
      modelsJsonPath: llmSettings.modelsJsonPath,
      model: llmSettings.model,
      visionModel,
      reasoningEffort,
      timeoutMs: clampInt(rawLlm.timeoutMs, 90_000, 3000, 300_000),
      ...(temperature !== undefined ? { temperature } : {}),
      maxTokens,
      visionMaxTokens,
      extraHeaders,
    },
    style: {
      persona,
      inheritDefaultPersona,
      agentDir: resolvedAgentDir,
      allowWebSearch: optBool(rawStyle.allowWebSearch, true),
      userProfilePath,
      normalizePunctuation: optBool(rawStyle.normalizePunctuation, true),
      stripTrailingPeriod: optBool(rawStyle.stripTrailingPeriod, true),
      candidateCount: clampInt(rawStyle.candidateCount, 3, 1, 5),
      maxRepairAttempts: clampInt(rawStyle.maxRepairAttempts, 1, 0, 2),
      timeZone:
        typeof rawStyle.timeZone === "string" && rawStyle.timeZone.trim()
          ? rawStyle.timeZone.trim()
          : undefined,
    },
    polling: {
      bootstrap,
      pollIntervalMs: clampInt(rawPolling.pollIntervalMs, 2500, 500, 120_000),
      maxBackoffMs: clampInt(rawPolling.maxBackoffMs, 30_000, 2000, 300_000),
      debounceMs,
      maxDebounceMs,
      skipLowSignalAck: optBool(rawPolling.skipLowSignalAck, true),
      readLimit: clampInt(rawPolling.readLimit, 50, 1, 200),
      fresh: optBool(rawPolling.fresh, false),
      contextWindowMessages: clampInt(rawPolling.contextWindowMessages, 16, 0, 40),
      maxSessionEntries: clampInt(rawPolling.maxSessionEntries, 400, 40, 5000),
      sessionGapMinutes: clampInt(rawPolling.sessionGapMinutes, 90, 5, 1440),
      contextMaxChars: clampInt(rawPolling.contextMaxChars, 2400, 400, 8000),
      recentCandidatesLimit: clampInt(rawPolling.recentCandidatesLimit, 12, 0, 30),
    },
    delivery: {
      sendGapMs: clampInt(rawDelivery.sendGapMs, 700, 0, 10_000),
      maxBusyRetries: clampInt(rawDelivery.maxBusyRetries, 4, 0, 10),
      busyRetryDelayMs: clampInt(rawDelivery.busyRetryDelayMs, 2000, 100, 30_000),
      summaryMaxChars: clampInt(rawDelivery.summaryMaxChars, 220, 40, 1000),
      includeAngleHintInSummary: optBool(rawDelivery.includeAngleHintInSummary, false),
      streamCandidates: optBool(rawDelivery.streamCandidates, false),
    },
  };
}

export function resolveEffectiveSourcePersona(
  config: Pick<WeChatSuggestConfig, "agentDir" | "wechat" | "style">,
  sourceTarget?: string,
): string | null {
  const target = (sourceTarget || config.wechat.sourceTarget || "").trim();
  if (target) {
    const lower = target.toLowerCase();
    const matched = config.wechat.sources.find(
      (s) => s.target.toLowerCase() === lower,
    );
    if (matched && matched.persona !== undefined) {
      return matched.persona;
    }
  }
  if (config.style.inheritDefaultPersona === false) {
    return config.style.persona;
  }
  const pokeCfg = loadConfigSync(config.agentDir).config;
  const scopeKey = target
    ? `wechat:private:${target.toLowerCase()}`
    : "local:default";
  return resolveEffectivePokeConfig(pokeCfg, scopeKey).persona;
}

export function loadWeChatSuggestConfig(configPath?: string): WeChatSuggestConfig {
  const resolvedPath = resolve(expandHome(configPath || defaultSuggestConfigPath()));
  const raw = readJsonObject(resolvedPath, "wechat-suggest config");
  return parseWeChatSuggestConfig(raw, {
    baseDir: dirname(resolvedPath),
    configPath: resolvedPath,
  });
}
