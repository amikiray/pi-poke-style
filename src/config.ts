import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { OneBotFeatureConfig, PlatformFeatureConfig } from "./platforms/types.ts";

export type TelegramFeatureConfig = PlatformFeatureConfig;
export type { OneBotFeatureConfig, PlatformFeatureConfig };

export interface PokeConfig {
  enabled: boolean;
  persona: string | null;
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

function cloneDefaults(): PokeConfig {
  return {
    ...DEFAULTS,
    telegram: { ...DEFAULT_TELEGRAM },
    onebot: { ...DEFAULT_ONEBOT, allowedUsers: [], allowedGroups: [] },
  };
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

export function configPath(agentDir?: string): string {
  const base = agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(base, "poke-style.json");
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

  return {
    enabled,
    persona,
    terminalBubbles,
    telegram,
    onebot,
  };
}

export async function loadConfig(agentDir?: string): Promise<PokeConfig> {
  try {
    const raw = await readFile(configPath(agentDir), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return normalizeLoadedConfig(parsed);
  } catch {
    return cloneDefaults();
  }
}

export async function saveConfig(config: PokeConfig, agentDir?: string): Promise<void> {
  const path = configPath(agentDir);
  await mkdir(dirname(path), { recursive: true });
  const clean: PokeConfig = {
    enabled: config.enabled,
    persona: config.persona,
    terminalBubbles: config.terminalBubbles,
    telegram: { ...config.telegram },
    onebot: {
      bubbles: config.onebot.bubbles,
      steer: config.onebot.steer,
      slowAck: config.onebot.slowAck,
      normalizePunctuation: config.onebot.normalizePunctuation,
      groupRequireAt: config.onebot.groupRequireAt,
      allowedUsers: [...config.onebot.allowedUsers],
      allowedGroups: [...config.onebot.allowedGroups],
    },
  };
  await writeFile(path, JSON.stringify(clean, null, "\t") + "\n", "utf8");
}

export {
  DEFAULTS as DEFAULT_POKE_CONFIG,
  DEFAULT_ONEBOT as DEFAULT_ONEBOT_CONFIG,
  DEFAULT_TELEGRAM as DEFAULT_TELEGRAM_CONFIG,
};
