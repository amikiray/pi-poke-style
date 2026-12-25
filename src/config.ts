import { readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  ChatPlatformId,
  OneBotFeatureConfig,
  PlatformFeatureConfig,
} from "./platforms/types.ts";

export type TelegramFeatureConfig = PlatformFeatureConfig;
export type WebFeatureConfig = PlatformFeatureConfig;
export type WeChatFeatureConfig = PlatformFeatureConfig;
export type { OneBotFeatureConfig, PlatformFeatureConfig };

export interface PokeScopeOverride {
  enabled?: boolean;
  persona?: string | null;
  model?: string | null;
  bubbles?: boolean;
  steer?: boolean;
  slowAck?: boolean;
  progressBubbles?: boolean;
  normalizePunctuation?: boolean;
}

export interface PokeConfig {
  enabled: boolean;
  persona: string | null;
  terminalBubbles: boolean;
  telegram: TelegramFeatureConfig;
  onebot: OneBotFeatureConfig;
  wechat: WeChatFeatureConfig;
  web: WebFeatureConfig;
  personaModels?: Record<string, string>;
  scopes?: Record<string, PokeScopeOverride>;
}

export interface EffectivePokeConfig {
  scopeKey: string;
  matchedScopes: string[];
  enabled: boolean;
  persona: string | null;
  model?: string | null;
  terminalBubbles: boolean;
  telegram: TelegramFeatureConfig;
  onebot: OneBotFeatureConfig;
  wechat: WeChatFeatureConfig;
  web: WebFeatureConfig;
}

const DEFAULT_TELEGRAM: TelegramFeatureConfig = {
  bubbles: true,
  steer: true,
  slowAck: true,
  progressBubbles: false,
  normalizePunctuation: true,
};

const DEFAULT_ONEBOT: OneBotFeatureConfig = {
  bubbles: true,
  steer: true,
  slowAck: true,
  progressBubbles: false,
  normalizePunctuation: true,
  groupRequireAt: true,
  allowedUsers: [],
  allowedGroups: [],
};

const DEFAULT_WECHAT: WeChatFeatureConfig = {
  bubbles: false,
  steer: true,
  slowAck: false,
  progressBubbles: false,
  normalizePunctuation: true,
};

const DEFAULT_WEB: WebFeatureConfig = {
  bubbles: true,
  steer: true,
  slowAck: true,
  progressBubbles: false,
  normalizePunctuation: true,
};

const DEFAULTS: PokeConfig = {
  enabled: true,
  persona: "perlica",
  terminalBubbles: true,
  telegram: { ...DEFAULT_TELEGRAM },
  onebot: { ...DEFAULT_ONEBOT, allowedUsers: [], allowedGroups: [] },
  wechat: { ...DEFAULT_WECHAT },
  web: { ...DEFAULT_WEB },
};

interface CachedPokeConfigFile {
  ino?: number;
  ctimeMs?: number;
  mtimeMs: number;
  size: number;
  revision: number;
  config: PokeConfig;
  parseError?: string;
}

const configCache = new Map<string, CachedPokeConfigFile>();
const fileWriteQueues = new Map<string, Promise<unknown>>();
let revisionSeq = 0;

export function isEnoentError(err: unknown): boolean {
  return (
    !!err &&
    typeof err === "object" &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

export async function withFileWriteLock<T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = fileWriteQueues.get(filePath) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  fileWriteQueues.set(filePath, next);
  try {
    return await next;
  } finally {
    if (fileWriteQueues.get(filePath) === next) {
      fileWriteQueues.delete(filePath);
    }
  }
}

export async function readStrictJsonObjectOrAbsent(
  filePath: string,
): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if (isEnoentError(err)) return undefined;
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Unable to read "${filePath}": ${msg}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Malformed JSON in "${filePath}": ${msg}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object at root of "${filePath}".`);
  }
  return parsed as Record<string, unknown>;
}

function cloneDefaults(): PokeConfig {
  return {
    ...DEFAULTS,
    telegram: { ...DEFAULT_TELEGRAM },
    onebot: { ...DEFAULT_ONEBOT, allowedUsers: [], allowedGroups: [] },
    wechat: { ...DEFAULT_WECHAT },
    web: { ...DEFAULT_WEB },
  };
}

export function clonePokeConfig(config: PokeConfig): PokeConfig {
  const next: PokeConfig = {
    enabled: config.enabled,
    persona: config.persona,
    terminalBubbles: config.terminalBubbles,
    telegram: { ...config.telegram },
    onebot: {
      ...config.onebot,
      allowedUsers: [...config.onebot.allowedUsers],
      allowedGroups: [...config.onebot.allowedGroups],
    },
    wechat: { ...config.wechat },
    web: { ...config.web },
  };
  if (config.personaModels && Object.keys(config.personaModels).length > 0) {
    next.personaModels = { ...config.personaModels };
  }
  if (config.scopes && Object.keys(config.scopes).length > 0) {
    next.scopes = {};
    for (const [k, v] of Object.entries(config.scopes)) {
      next.scopes[k] = { ...v };
    }
  }
  return next;
}

function normalizeIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" && typeof item !== "number") continue;
    const id = String(item).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function normalizePlatformFlags(
  rawSection: Partial<PlatformFeatureConfig> | undefined,
  defaults: PlatformFeatureConfig,
  legacyForceOff: boolean,
): PlatformFeatureConfig {
  return {
    bubbles:
      typeof rawSection?.bubbles === "boolean"
        ? rawSection.bubbles
        : legacyForceOff
          ? false
          : defaults.bubbles,
    steer:
      typeof rawSection?.steer === "boolean"
        ? rawSection.steer
        : legacyForceOff
          ? false
          : defaults.steer,
    slowAck:
      typeof rawSection?.slowAck === "boolean"
        ? rawSection.slowAck
        : legacyForceOff
          ? false
          : defaults.slowAck,
    progressBubbles:
      typeof rawSection?.progressBubbles === "boolean"
        ? rawSection.progressBubbles
        : defaults.progressBubbles,
    normalizePunctuation:
      typeof rawSection?.normalizePunctuation === "boolean"
        ? rawSection.normalizePunctuation
        : legacyForceOff
          ? false
          : defaults.normalizePunctuation,
  };
}

export async function atomicWriteFile(
  filePath: string,
  content: string,
  opts?: { mode?: number },
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(
      tmpPath,
      content,
      opts?.mode !== undefined ? { encoding: "utf8", mode: opts.mode } : "utf8",
    );
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function normalizeConfigPersonaValue(raw: string): string | null {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === "none" || lower === "off" || lower === "default" || lower === "null") {
    return null;
  }
  return lower.replace(/\.md$/i, "");
}

function normalizePersonaModelsMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const id = k.trim().toLowerCase().replace(/\.md$/i, "");
    if (!id || typeof v !== "string") continue;
    const spec = v.trim();
    if (spec) out[id] = spec;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeScopeOverride(raw: unknown): PokeScopeOverride | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: PokeScopeOverride = {};
  if (typeof obj.enabled === "boolean") out.enabled = obj.enabled;
  if (obj.persona === null) out.persona = null;
  else if (typeof obj.persona === "string") {
    const trimmed = obj.persona.trim();
    const lower = trimmed.toLowerCase();
    if (lower !== "clear" && lower !== "inherit") {
      out.persona = normalizeConfigPersonaValue(trimmed);
    }
  }
  if (obj.model === null) out.model = null;
  else if (typeof obj.model === "string") {
    const trimmed = obj.model.trim();
    const lower = trimmed.toLowerCase();
    if (lower !== "clear" && lower !== "inherit") {
      out.model = !trimmed || lower === "baseline" || lower === "default" || lower === "none" ? null : trimmed;
    }
  }
  if (typeof obj.bubbles === "boolean") out.bubbles = obj.bubbles;
  if (typeof obj.steer === "boolean") out.steer = obj.steer;
  if (typeof obj.slowAck === "boolean") out.slowAck = obj.slowAck;
  if (typeof obj.progressBubbles === "boolean") {
    out.progressBubbles = obj.progressBubbles;
  }
  if (typeof obj.normalizePunctuation === "boolean") {
    out.normalizePunctuation = obj.normalizePunctuation;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeScopesMap(raw: unknown): Record<string, PokeScopeOverride> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, PokeScopeOverride> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) continue;
    const norm = normalizeScopeOverride(v);
    if (norm) out[key] = norm;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function resolveAgentDir(agentDir?: string): string {
  return resolve(agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
}

export function configPath(agentDir?: string): string {
  return join(resolveAgentDir(agentDir), "poke-style.json");
}

export function getCachedConfigRevision(agentDir?: string): number {
  return configCache.get(configPath(agentDir))?.revision ?? -1;
}

export function normalizeLoadedConfig(raw: Record<string, unknown> | null | undefined): PokeConfig {
  if (!raw || typeof raw !== "object") {
    return cloneDefaults();
  }

  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : DEFAULTS.enabled;
  const persona =
    raw.persona === null
      ? null
      : typeof raw.persona === "string"
        ? normalizeConfigPersonaValue(raw.persona)
        : DEFAULTS.persona;
  const terminalBubbles =
    typeof raw.terminalBubbles === "boolean" ? raw.terminalBubbles : DEFAULTS.terminalBubbles;

  const rawTg =
    raw.telegram && typeof raw.telegram === "object" && !Array.isArray(raw.telegram)
      ? (raw.telegram as Partial<TelegramFeatureConfig>)
      : undefined;
  const rawOb =
    raw.onebot && typeof raw.onebot === "object" && !Array.isArray(raw.onebot)
      ? (raw.onebot as Partial<OneBotFeatureConfig>)
      : undefined;
  const rawWx =
    raw.wechat && typeof raw.wechat === "object" && !Array.isArray(raw.wechat)
      ? (raw.wechat as Partial<WeChatFeatureConfig>)
      : undefined;
  const rawWeb =
    raw.web && typeof raw.web === "object" && !Array.isArray(raw.web)
      ? (raw.web as Partial<WebFeatureConfig>)
      : undefined;

  const legacyAllFollowTerminal =
    rawTg === undefined &&
    rawOb === undefined &&
    rawWx === undefined &&
    rawWeb === undefined &&
    raw.terminalBubbles === false;

  const telegram = normalizePlatformFlags(rawTg, DEFAULT_TELEGRAM, legacyAllFollowTerminal);
  const wechat = normalizePlatformFlags(rawWx, DEFAULT_WECHAT, legacyAllFollowTerminal);
  const web = normalizePlatformFlags(rawWeb, DEFAULT_WEB, legacyAllFollowTerminal);
  const obBase = normalizePlatformFlags(rawOb, DEFAULT_ONEBOT, legacyAllFollowTerminal);
  const onebot: OneBotFeatureConfig = {
    ...obBase,
    groupRequireAt:
      typeof rawOb?.groupRequireAt === "boolean"
        ? rawOb.groupRequireAt
        : DEFAULT_ONEBOT.groupRequireAt,
    allowedUsers: normalizeIdList(rawOb?.allowedUsers),
    allowedGroups: normalizeIdList(rawOb?.allowedGroups),
  };
  const personaModels = normalizePersonaModelsMap(raw.personaModels);
  const scopes = normalizeScopesMap(raw.scopes);

  return {
    enabled,
    persona,
    terminalBubbles,
    telegram,
    onebot,
    wechat,
    web,
    ...(personaModels ? { personaModels } : {}),
    ...(scopes ? { scopes } : {}),
  };
}

export function resolveEffectivePokeConfig(
  config: PokeConfig,
  rawScopeKey?: string,
): EffectivePokeConfig {
  const scopeKey = (rawScopeKey ?? "").trim() || "local:default";
  const lowerTarget = scopeKey.toLowerCase();
  const matchedScopes: string[] = [];

  let enabled = config.enabled;
  let persona = config.persona;
  let model: string | null | undefined = undefined;
  const telegram: TelegramFeatureConfig = { ...config.telegram };
  const onebot: OneBotFeatureConfig = {
    ...config.onebot,
    allowedUsers: [...config.onebot.allowedUsers],
    allowedGroups: [...config.onebot.allowedGroups],
  };
  const wechat: WeChatFeatureConfig = { ...config.wechat };
  const web: WebFeatureConfig = { ...config.web };

  if (config.scopes) {
    const wildcards: Array<{ key: string; prefixLen: number; ov: PokeScopeOverride }> = [];
    let exact: { key: string; ov: PokeScopeOverride } | undefined;

    for (const [key, ov] of Object.entries(config.scopes)) {
      if (key.endsWith("*")) {
        const prefix = key.slice(0, -1).toLowerCase();
        if (lowerTarget.startsWith(prefix)) {
          wildcards.push({ key, prefixLen: prefix.length, ov });
        }
      } else if (key === scopeKey || (!exact && key.toLowerCase() === lowerTarget)) {
        exact = { key, ov };
      }
    }

    wildcards.sort((a, b) => a.prefixLen - b.prefixLen);
    const ordered = [...wildcards.map((w) => ({ key: w.key, ov: w.ov })), ...(exact ? [exact] : [])];

    for (const item of ordered) {
      matchedScopes.push(item.key);
      const ov = item.ov;
      if (ov.enabled !== undefined) enabled = ov.enabled;
      if (ov.persona !== undefined) persona = ov.persona;
      if (ov.model !== undefined) model = ov.model;
      if (ov.bubbles !== undefined) {
        telegram.bubbles = ov.bubbles;
        onebot.bubbles = ov.bubbles;
        wechat.bubbles = ov.bubbles;
        web.bubbles = ov.bubbles;
      }
      if (ov.steer !== undefined) {
        telegram.steer = ov.steer;
        onebot.steer = ov.steer;
        wechat.steer = ov.steer;
        web.steer = ov.steer;
      }
      if (ov.slowAck !== undefined) {
        telegram.slowAck = ov.slowAck;
        onebot.slowAck = ov.slowAck;
        wechat.slowAck = ov.slowAck;
        web.slowAck = ov.slowAck;
      }
      if (ov.progressBubbles !== undefined) {
        telegram.progressBubbles = ov.progressBubbles;
        onebot.progressBubbles = ov.progressBubbles;
        wechat.progressBubbles = ov.progressBubbles;
        web.progressBubbles = ov.progressBubbles;
      }
      if (ov.normalizePunctuation !== undefined) {
        telegram.normalizePunctuation = ov.normalizePunctuation;
        onebot.normalizePunctuation = ov.normalizePunctuation;
        wechat.normalizePunctuation = ov.normalizePunctuation;
        web.normalizePunctuation = ov.normalizePunctuation;
      }
    }
  }

  return {
    scopeKey,
    matchedScopes,
    enabled,
    persona,
    ...(model !== undefined ? { model } : {}),
    terminalBubbles: config.terminalBubbles,
    telegram,
    onebot,
    wechat,
    web,
  };
}

function anyFeatureOn(cfg: PlatformFeatureConfig): boolean {
  return (
    cfg.bubbles ||
    cfg.steer ||
    cfg.slowAck ||
    cfg.progressBubbles ||
    cfg.normalizePunctuation
  );
}

export function canPlatformBeActiveInAnyScope(
  config: PokeConfig,
  platform: ChatPlatformId,
): boolean {
  const baseFeatures = config[platform];
  if (config.enabled && anyFeatureOn(baseFeatures)) return true;
  if (!config.scopes) return false;

  const probeKeys = new Set<string>([`${platform}:__probe__`]);
  const platformPrefix = `${platform}:`;
  for (const key of Object.keys(config.scopes)) {
    const lower = key.toLowerCase();
    if (lower.endsWith("*")) {
      const prefix = lower.slice(0, -1);
      if (prefix === "" || platformPrefix.startsWith(prefix)) {
        probeKeys.add(`${platform}:__probe__`);
      } else if (prefix.startsWith(platformPrefix)) {
        probeKeys.add(`${prefix}__probe__`);
      }
      continue;
    }
    if (lower.startsWith(platformPrefix)) {
      probeKeys.add(key);
    }
  }

  for (const probeKey of probeKeys) {
    const eff = resolveEffectivePokeConfig(config, probeKey);
    if (eff.enabled && anyFeatureOn(eff[platform])) {
      return true;
    }
  }
  return false;
}

export function diffChangedPersonaScopes(prev: PokeConfig, next: PokeConfig): string[] {
  if ((prev.persona ?? null) !== (next.persona ?? null)) {
    return ["*"];
  }
  const prevScopes = prev.scopes ?? {};
  const nextScopes = next.scopes ?? {};
  const allKeys = new Set([...Object.keys(prevScopes), ...Object.keys(nextScopes)]);
  const changed: string[] = [];
  for (const key of allKeys) {
    const pVal = prevScopes[key]?.persona;
    const nVal = nextScopes[key]?.persona;
    if (pVal !== nVal) changed.push(key);
  }
  return changed;
}

function extractTransportScopeProjection(
  scopes: Record<string, PokeScopeOverride> | undefined,
): Record<string, Omit<PokeScopeOverride, "persona" | "model">> | null {
  if (!scopes) return null;
  const out: Record<string, Omit<PokeScopeOverride, "persona" | "model">> = {};
  for (const key of Object.keys(scopes).sort()) {
    const ov = scopes[key];
    if (!ov) continue;
    const proj: Omit<PokeScopeOverride, "persona" | "model"> = {};
    if (ov.enabled !== undefined) proj.enabled = ov.enabled;
    if (ov.bubbles !== undefined) proj.bubbles = ov.bubbles;
    if (ov.steer !== undefined) proj.steer = ov.steer;
    if (ov.slowAck !== undefined) proj.slowAck = ov.slowAck;
    if (ov.progressBubbles !== undefined) proj.progressBubbles = ov.progressBubbles;
    if (ov.normalizePunctuation !== undefined) proj.normalizePunctuation = ov.normalizePunctuation;
    if (Object.keys(proj).length > 0) out[key] = proj;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function hasRuntimeTransportConfigChanged(prev: PokeConfig, next: PokeConfig): boolean {
  return (
    prev.enabled !== next.enabled ||
    prev.terminalBubbles !== next.terminalBubbles ||
    JSON.stringify(prev.telegram) !== JSON.stringify(next.telegram) ||
    JSON.stringify(prev.onebot) !== JSON.stringify(next.onebot) ||
    JSON.stringify(prev.wechat) !== JSON.stringify(next.wechat) ||
    JSON.stringify(prev.web) !== JSON.stringify(next.web) ||
    JSON.stringify(extractTransportScopeProjection(prev.scopes)) !==
      JSON.stringify(extractTransportScopeProjection(next.scopes))
  );
}

export function mergePersonaModelsPatch(
  existing: Record<string, string> | undefined,
  rawPatch: unknown,
): Record<string, string> | undefined {
  if (rawPatch === null) return undefined;
  if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
    return existing ? { ...existing } : undefined;
  }
  const next: Record<string, string> = { ...(existing ?? {}) };
  for (const [rawId, val] of Object.entries(rawPatch as Record<string, unknown>)) {
    const id = rawId.trim().toLowerCase().replace(/\.md$/i, "");
    if (!id) continue;
    if (val === null || val === undefined || (typeof val === "string" && !val.trim())) {
      delete next[id];
    } else if (typeof val === "string") {
      next[id] = val.trim();
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function applyPokeConfigPatch(
  current: PokeConfig,
  patch: Record<string, unknown>,
  rawScope?: string,
  opts?: { clearEmptyScope?: boolean },
): PokeConfig {
  const targetScope = rawScope?.trim();
  const isScoped = Boolean(targetScope && targetScope.toLowerCase() !== "global");

  if (isScoped && targetScope) {
    const keys = Object.keys(patch);
    const nextScopes = { ...(current.scopes ?? {}) };
    if (keys.length === 0) {
      if (opts?.clearEmptyScope) {
        if (targetScope.toLowerCase() === "all" || targetScope === "*") {
          return normalizeLoadedConfig({
            ...current,
            scopes: undefined,
          });
        }
        delete nextScopes[targetScope];
      }
    } else {
      const merged: Record<string, unknown> = {
        ...(nextScopes[targetScope] ?? {}),
        ...patch,
      };
      for (const [k, v] of Object.entries(merged)) {
        if (v === undefined) delete merged[k];
      }
      if (Object.keys(merged).length === 0) delete nextScopes[targetScope];
      else nextScopes[targetScope] = merged as PokeScopeOverride;
    }
    return normalizeLoadedConfig({
      ...current,
      scopes: Object.keys(nextScopes).length > 0 ? nextScopes : undefined,
    });
  }

  const nextTg =
    patch.telegram && typeof patch.telegram === "object" && !Array.isArray(patch.telegram)
      ? { ...current.telegram, ...(patch.telegram as Partial<PlatformFeatureConfig>) }
      : current.telegram;
  const nextOb =
    patch.onebot && typeof patch.onebot === "object" && !Array.isArray(patch.onebot)
      ? { ...current.onebot, ...(patch.onebot as Partial<OneBotFeatureConfig>) }
      : current.onebot;
  const nextWx =
    patch.wechat && typeof patch.wechat === "object" && !Array.isArray(patch.wechat)
      ? { ...current.wechat, ...(patch.wechat as Partial<PlatformFeatureConfig>) }
      : current.wechat;
  const nextWeb =
    patch.web && typeof patch.web === "object" && !Array.isArray(patch.web)
      ? { ...current.web, ...(patch.web as Partial<PlatformFeatureConfig>) }
      : current.web;
  const nextPersonaModels =
    "personaModels" in patch && patch.personaModels !== undefined
      ? mergePersonaModelsPatch(current.personaModels, patch.personaModels)
      : current.personaModels;

  return normalizeLoadedConfig({
    ...current,
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(patch.persona !== undefined ? { persona: patch.persona } : {}),
    ...(patch.terminalBubbles !== undefined ? { terminalBubbles: patch.terminalBubbles } : {}),
    ...(patch.scopes !== undefined ? { scopes: patch.scopes } : {}),
    telegram: nextTg,
    onebot: nextOb,
    wechat: nextWx,
    web: nextWeb,
    personaModels: nextPersonaModels,
  });
}

export function loadConfigSync(
  agentDir?: string,
  lastSeenRevision?: number,
): {
  config: PokeConfig;
  changed: boolean;
  revision: number;
  parseError?: string;
} {
  const path = configPath(agentDir);
  const hit = configCache.get(path);

  let st: { ino: number; ctimeMs: number; mtimeMs: number; size: number };
  try {
    const rawStat = statSync(path);
    st = {
      ino: Number(rawStat.ino),
      ctimeMs: rawStat.ctimeMs,
      mtimeMs: rawStat.mtimeMs,
      size: rawStat.size,
    };
  } catch (err) {
    if (isEnoentError(err)) {
      if (hit && hit.mtimeMs === -1 && hit.size === -1) {
        const changed =
          lastSeenRevision !== undefined ? hit.revision !== lastSeenRevision : false;
        return { config: clonePokeConfig(hit.config), changed, revision: hit.revision };
      }
      const fallback = cloneDefaults();
      const revision = ++revisionSeq;
      configCache.set(path, { mtimeMs: -1, size: -1, revision, config: fallback });
      const changed =
        lastSeenRevision !== undefined ? revision !== lastSeenRevision : hit !== undefined;
      return { config: clonePokeConfig(fallback), changed, revision };
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    if (hit) {
      const changed =
        lastSeenRevision !== undefined ? hit.revision !== lastSeenRevision : false;
      return {
        config: clonePokeConfig(hit.config),
        changed,
        revision: hit.revision,
        parseError: errMsg,
      };
    }
    const safeClosed: PokeConfig = { ...cloneDefaults(), enabled: false };
    const revision = ++revisionSeq;
    configCache.set(path, {
      mtimeMs: -2,
      size: -2,
      revision,
      config: safeClosed,
      parseError: errMsg,
    });
    return { config: clonePokeConfig(safeClosed), changed: true, revision, parseError: errMsg };
  }

  if (
    hit &&
    hit.ino === st.ino &&
    hit.ctimeMs === st.ctimeMs &&
    hit.mtimeMs === st.mtimeMs &&
    hit.size === st.size
  ) {
    const changed =
      lastSeenRevision !== undefined ? hit.revision !== lastSeenRevision : false;
    return {
      config: clonePokeConfig(hit.config),
      changed,
      revision: hit.revision,
      ...(hit.parseError ? { parseError: hit.parseError } : {}),
    };
  }

  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SyntaxError("Config root must be a JSON object");
    }
    const config = normalizeLoadedConfig(parsed as Record<string, unknown>);
    const revision = ++revisionSeq;
    configCache.set(path, {
      ino: st.ino,
      ctimeMs: st.ctimeMs,
      mtimeMs: st.mtimeMs,
      size: st.size,
      revision,
      config,
    });
    return { config: clonePokeConfig(config), changed: true, revision };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (hit) {
      configCache.set(path, {
        ino: st.ino,
        ctimeMs: st.ctimeMs,
        mtimeMs: st.mtimeMs,
        size: st.size,
        revision: hit.revision,
        config: hit.config,
        parseError: errMsg,
      });
      const changed =
        lastSeenRevision !== undefined ? hit.revision !== lastSeenRevision : false;
      return {
        config: clonePokeConfig(hit.config),
        changed,
        revision: hit.revision,
        parseError: errMsg,
      };
    }
    const safeClosed: PokeConfig = { ...cloneDefaults(), enabled: false };
    const revision = ++revisionSeq;
    configCache.set(path, {
      ino: st.ino,
      ctimeMs: st.ctimeMs,
      mtimeMs: st.mtimeMs,
      size: st.size,
      revision,
      config: safeClosed,
      parseError: errMsg,
    });
    return { config: clonePokeConfig(safeClosed), changed: true, revision, parseError: errMsg };
  }
}

export async function loadConfig(
  agentDir?: string,
  opts?: { strict?: boolean },
): Promise<PokeConfig> {
  const path = configPath(agentDir);
  if (opts?.strict) {
    const parsed = await readStrictJsonObjectOrAbsent(path);
    if (parsed === undefined) {
      const hit = configCache.get(path);
      if (!hit || hit.mtimeMs !== -1 || hit.size !== -1) {
        const fallback = cloneDefaults();
        configCache.set(path, {
          mtimeMs: -1,
          size: -1,
          revision: ++revisionSeq,
          config: fallback,
        });
      }
      return cloneDefaults();
    }
    const config = normalizeLoadedConfig(parsed);
    try {
      const st = statSync(path);
      const hit = configCache.get(path);
      const same =
        hit &&
        !hit.parseError &&
        hit.ino === Number(st.ino) &&
        hit.ctimeMs === st.ctimeMs &&
        hit.mtimeMs === st.mtimeMs &&
        hit.size === st.size;
      configCache.set(path, {
        ino: Number(st.ino),
        ctimeMs: st.ctimeMs,
        mtimeMs: st.mtimeMs,
        size: st.size,
        revision: same ? hit.revision : ++revisionSeq,
        config,
      });
    } catch {}
    return clonePokeConfig(config);
  }
  return loadConfigSync(agentDir).config;
}

export async function saveConfigUnlocked(
  config: PokeConfig,
  agentDir?: string,
  opts?: { skipExistingDiskValidation?: boolean },
): Promise<number> {
  const path = configPath(agentDir);
  if (!opts?.skipExistingDiskValidation) {
    await readStrictJsonObjectOrAbsent(path);
  }
  await mkdir(dirname(path), { recursive: true });
  const normalized = normalizeLoadedConfig(config as unknown as Record<string, unknown>);
  const clean: PokeConfig = {
    enabled: normalized.enabled,
    persona: normalized.persona,
    terminalBubbles: normalized.terminalBubbles,
    telegram: { ...normalized.telegram },
    onebot: {
      bubbles: normalized.onebot.bubbles,
      steer: normalized.onebot.steer,
      slowAck: normalized.onebot.slowAck,
      progressBubbles: normalized.onebot.progressBubbles,
      normalizePunctuation: normalized.onebot.normalizePunctuation,
      groupRequireAt: normalized.onebot.groupRequireAt,
      allowedUsers: [...normalized.onebot.allowedUsers],
      allowedGroups: [...normalized.onebot.allowedGroups],
    },
    wechat: { ...normalized.wechat },
    web: { ...normalized.web },
    ...(normalized.personaModels && Object.keys(normalized.personaModels).length > 0
      ? { personaModels: normalized.personaModels }
      : {}),
    ...(normalized.scopes && Object.keys(normalized.scopes).length > 0
      ? { scopes: normalized.scopes }
      : {}),
  };
  await atomicWriteFile(path, JSON.stringify(clean, null, "\t") + "\n");
  const revision = ++revisionSeq;
  try {
    const st = statSync(path);
    configCache.set(path, {
      ino: Number(st.ino),
      ctimeMs: st.ctimeMs,
      mtimeMs: st.mtimeMs,
      size: st.size,
      revision,
      config: clean,
    });
  } catch {
    configCache.delete(path);
  }
  return revision;
}

export async function saveConfig(config: PokeConfig, agentDir?: string): Promise<number> {
  const path = configPath(agentDir);
  return withFileWriteLock(path, () => saveConfigUnlocked(config, agentDir));
}

export async function mutateConfigAtomically<T>(
  agentDir: string | undefined,
  mutator: (current: PokeConfig) => Promise<{ next: PokeConfig; result: T }> | { next: PokeConfig; result: T },
): Promise<{ config: PokeConfig; revision: number; result: T }> {
  const path = configPath(agentDir);
  return withFileWriteLock(path, async () => {
    const current = await loadConfig(agentDir, { strict: true });
    const { next, result } = await mutator(current);
    const revision = await saveConfigUnlocked(next, agentDir, {
      skipExistingDiskValidation: true,
    });
    const saved = configCache.get(path)?.config ?? next;
    return { config: clonePokeConfig(saved), revision, result };
  });
}

export {
  DEFAULTS as DEFAULT_POKE_CONFIG,
  DEFAULT_ONEBOT as DEFAULT_ONEBOT_CONFIG,
  DEFAULT_TELEGRAM as DEFAULT_TELEGRAM_CONFIG,
  DEFAULT_WECHAT as DEFAULT_WECHAT_CONFIG,
  DEFAULT_WEB as DEFAULT_WEB_CONFIG,
};
