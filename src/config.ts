import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export interface TelegramFeatureConfig {
  bubbles: boolean;
  steer: boolean;
  slowAck: boolean;
  normalizePunctuation: boolean;
}

export interface PokeConfig {
  enabled: boolean;
  persona: string | null;
  terminalBubbles: boolean;
  telegram: TelegramFeatureConfig;
}

const DEFAULT_TELEGRAM: TelegramFeatureConfig = {
  bubbles: true,
  steer: true,
  slowAck: true,
  normalizePunctuation: true,
};

const DEFAULTS: PokeConfig = {
  enabled: true,
  persona: "perlica",
  terminalBubbles: true,
  telegram: { ...DEFAULT_TELEGRAM },
};

export function configPath(agentDir?: string): string {
  const base = agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(base, "poke-style.json");
}

export function normalizeLoadedConfig(raw: Record<string, unknown> | null | undefined): PokeConfig {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULTS, telegram: { ...DEFAULT_TELEGRAM } };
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

  const legacyAllFollowTerminal = rawTg === undefined && raw.terminalBubbles === false;
  const fallbackFlag = legacyAllFollowTerminal ? false : true;

  const telegram: TelegramFeatureConfig = {
    bubbles: typeof rawTg?.bubbles === "boolean" ? rawTg.bubbles : fallbackFlag,
    steer: typeof rawTg?.steer === "boolean" ? rawTg.steer : fallbackFlag,
    slowAck: typeof rawTg?.slowAck === "boolean" ? rawTg.slowAck : fallbackFlag,
    normalizePunctuation:
      typeof rawTg?.normalizePunctuation === "boolean"
        ? rawTg.normalizePunctuation
        : fallbackFlag,
  };

  return {
    enabled,
    persona,
    terminalBubbles,
    telegram,
  };
}

export async function loadConfig(agentDir?: string): Promise<PokeConfig> {
  try {
    const raw = await readFile(configPath(agentDir), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return normalizeLoadedConfig(parsed);
  } catch {
    return { ...DEFAULTS, telegram: { ...DEFAULT_TELEGRAM } };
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
  };
  await writeFile(path, JSON.stringify(clean, null, "\t") + "\n", "utf8");
}

export { DEFAULTS as DEFAULT_POKE_CONFIG, DEFAULT_TELEGRAM as DEFAULT_TELEGRAM_CONFIG };
