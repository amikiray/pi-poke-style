import { readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ChatPlatformId,
  OneBotFeatureConfig,
  PlatformFeatureConfig,
} from "./platforms/types.ts";

export type TelegramFeatureConfig = PlatformFeatureConfig;
export type { OneBotFeatureConfig, PlatformFeatureConfig };

export interface PokeScopeOverride {
  enabled?: boolean;
  persona?: string | null;
  model?: string | null;
  bubbles?: boolean;
  steer?: boolean;
  slowAck?: boolean;
  normalizePunctuation?: boolean;
}

export interface PokeConfig {
  enabled: boolean;
  persona: string | null;
  terminalBubbles: boolean;
  telegram: TelegramFeatureConfig;
  onebot: OneBotFeatureConfig;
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
}

const DEFAULT_TELEGRAM: TelegramFeatureConfig = {
  bubbles: true,
  steer: true,
  slowAck: true,
  normalizePunctuation: true,
};

const DEFAULT_ONEBOT: OneBotFeatureConfig = {
  bubbles: true,
  steer: true,
  slowAck: true,
  normalizePunctuation: true,
  groupRequireAt: true,
  allowedUsers: [],
  allowedGroups: [],
};

const DEFAULTS: PokeConfig = {
  enabled: true,
  persona: "perlica",
  terminalBubbles: true,
  telegram: { ...DEFAULT_TELEGRAM },
  onebot: { ...DEFAULT_ONEBOT, allowedUsers: [], allowedGroups: [] },
};

interface CachedPokeConfigFile {
  mtimeMs: number;
  size: number;
  config: PokeConfig;
}

const configCache = new Map<string, CachedPokeConfigFile>();

function cloneDefaults(): PokeConfig {
  return {
    ...DEFAULTS,
    telegram: { ...DEFAULT_TELEGRAM },
    onebot: { ...DEFAULT_ONEBOT, allowedUsers: [], allowedGroups: [] },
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
  };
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
  fallbackFlag: boolean,
): PlatformFeatureConfig {
  return {
    bubbles: typeof rawSection?.bubbles === "boolean" ? rawSection.bubbles : fallbackFlag,
    steer: typeof rawSection?.steer === "boolean" ? rawSection.steer : fallbackFlag,
    slowAck: typeof rawSection?.slowAck === "boolean" ? rawSection.slowAck : fallbackFlag,
    normalizePunctuation:
      typeof rawSection?.normalizePunctuation === "boolean"
        ? rawSection.normalizePunctuation
        : fallbackFlag,
  };
}

function normalizeScopeOverride(raw: unknown): PokeScopeOverride | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: PokeScopeOverride = {};
  if (typeof obj.enabled === "boolean") out.enabled = obj.enabled;
  if (obj.persona === null) out.persona = null;
  else if (typeof obj.persona === "string") {
    const trimmed = obj.persona.trim();
    out.persona = trimmed ? trimmed : null;
  }
  if (obj.model === null) out.model = null;
  else if (typeof obj.model === "string") {
    const trimmed = obj.model.trim();
    out.model = trimmed ? trimmed : null;
  }
  if (typeof obj.bubbles === "boolean") out.bubbles = obj.bubbles;
  if (typeof obj.steer === "boolean") out.steer = obj.steer;
  if (typeof obj.slowAck === "boolean") out.slowAck = obj.slowAck;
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
  return agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function configPath(agentDir?: string): string {
  return join(resolveAgentDir(agentDir), "poke-style.json");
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
        ? raw.persona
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

  const legacyAllFollowTerminal =
    rawTg === undefined && rawOb === undefined && raw.terminalBubbles === false;
  const fallbackFlag = legacyAllFollowTerminal ? false : true;

  const telegram = normalizePlatformFlags(rawTg, fallbackFlag);
  const obBase = normalizePlatformFlags(rawOb, fallbackFlag);
  const onebot: OneBotFeatureConfig = {
    ...obBase,
    groupRequireAt:
      typeof rawOb?.groupRequireAt === "boolean"
        ? rawOb.groupRequireAt
        : DEFAULT_ONEBOT.groupRequireAt,
    allowedUsers: normalizeIdList(rawOb?.allowedUsers),
    allowedGroups: normalizeIdList(rawOb?.allowedGroups),
  };
  const scopes = normalizeScopesMap(raw.scopes);

  return {
    enabled,
    persona,
    terminalBubbles,
    telegram,
    onebot,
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
      }
      if (ov.steer !== undefined) {
        telegram.steer = ov.steer;
        onebot.steer = ov.steer;
      }
      if (ov.slowAck !== undefined) {
        telegram.slowAck = ov.slowAck;
        onebot.slowAck = ov.slowAck;
      }
      if (ov.normalizePunctuation !== undefined) {
        telegram.normalizePunctuation = ov.normalizePunctuation;
        onebot.normalizePunctuation = ov.normalizePunctuation;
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
  };
}

function anyFeatureOn(cfg: PlatformFeatureConfig): boolean {
  return cfg.bubbles || cfg.steer || cfg.slowAck || cfg.normalizePunctuation;
}

export function canPlatformBeActiveInAnyScope(
  config: PokeConfig,
  platform: ChatPlatformId,
): boolean {
  const baseFeatures = config[platform];
  if (config.enabled && anyFeatureOn(baseFeatures)) return true;
  if (!config.scopes) return false;
  for (const [key, ov] of Object.entries(config.scopes)) {
    const lower = key.toLowerCase();
    if (
      !lower.startsWith("*") &&
      !lower.startsWith(`${platform}:`) &&
      !`${platform}:`.startsWith(lower.replace(/\*$/, ""))
    ) {
      continue;
    }
    const scopeEnabled = ov.enabled ?? config.enabled;
    if (!scopeEnabled) continue;
    const merged: PlatformFeatureConfig = {
      bubbles: ov.bubbles ?? baseFeatures.bubbles,
      steer: ov.steer ?? baseFeatures.steer,
      slowAck: ov.slowAck ?? baseFeatures.slowAck,
      normalizePunctuation: ov.normalizePunctuation ?? baseFeatures.normalizePunctuation,
    };
    if (anyFeatureOn(merged)) return true;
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

export function hasRuntimeTransportConfigChanged(prev: PokeConfig, next: PokeConfig): boolean {
  return (
    prev.enabled !== next.enabled ||
    prev.terminalBubbles !== next.terminalBubbles ||
    JSON.stringify(prev.telegram) !== JSON.stringify(next.telegram) ||
    JSON.stringify(prev.onebot) !== JSON.stringify(next.onebot) ||
    JSON.stringify(prev.scopes ?? null) !== JSON.stringify(next.scopes ?? null)
  );
}

export function loadConfigSync(agentDir?: string): { config: PokeConfig; changed: boolean } {
  const path = configPath(agentDir);
  const hit = configCache.get(path);
  try {
    const st = statSync(path);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      return { config: clonePokeConfig(hit.config), changed: false };
    }
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const config = normalizeLoadedConfig(parsed);
    configCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, config });
    return { config: clonePokeConfig(config), changed: true };
  } catch {
    if (hit && hit.mtimeMs === -1 && hit.size === -1) {
      return { config: clonePokeConfig(hit.config), changed: false };
    }
    const fallback = cloneDefaults();
    configCache.set(path, { mtimeMs: -1, size: -1, config: fallback });
    return { config: clonePokeConfig(fallback), changed: hit !== undefined };
  }
}

export async function loadConfig(agentDir?: string): Promise<PokeConfig> {
  try {
    const path = configPath(agentDir);
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const config = normalizeLoadedConfig(parsed);
    try {
      const st = statSync(path);
      configCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, config });
    } catch {}
    return clonePokeConfig(config);
  } catch {
    return cloneDefaults();
  }
}

export async function saveConfig(config: PokeConfig, agentDir?: string): Promise<void> {
  const path = configPath(agentDir);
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
      normalizePunctuation: normalized.onebot.normalizePunctuation,
      groupRequireAt: normalized.onebot.groupRequireAt,
      allowedUsers: [...normalized.onebot.allowedUsers],
      allowedGroups: [...normalized.onebot.allowedGroups],
    },
    ...(normalized.scopes && Object.keys(normalized.scopes).length > 0
      ? { scopes: normalized.scopes }
      : {}),
  };
  const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tmpPath, JSON.stringify(clean, null, "\t") + "\n", "utf8");
    await rename(tmpPath, path);
    try {
      const st = statSync(path);
      configCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, config: clean });
    } catch {
      configCache.delete(path);
    }
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export {
  DEFAULTS as DEFAULT_POKE_CONFIG,
  DEFAULT_ONEBOT as DEFAULT_ONEBOT_CONFIG,
  DEFAULT_TELEGRAM as DEFAULT_TELEGRAM_CONFIG,
};
