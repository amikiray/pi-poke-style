import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export interface PokeConfig {
  enabled: boolean;
  /** Visual bubble separators in the Pi TUI. */
  terminalBubbles: boolean;
  /** Soft rewrite is not implemented by default; reserved flag. */
  rewriteOnSevere: boolean;
}

const DEFAULTS: PokeConfig = {
  enabled: true,
  terminalBubbles: true,
  rewriteOnSevere: false,
};

export function configPath(agentDir?: string): string {
  const base = agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(base, "poke-style.json");
}

export async function loadConfig(agentDir?: string): Promise<PokeConfig> {
  try {
    const raw = await readFile(configPath(agentDir), "utf8");
    const parsed = JSON.parse(raw) as Partial<PokeConfig>;
    return { ...DEFAULTS, ...parsed };
  } catch {
    return { ...DEFAULTS };
  }
}

export async function saveConfig(config: PokeConfig, agentDir?: string): Promise<void> {
  const path = configPath(agentDir);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(config, null, "\t") + "\n", "utf8");
}

export { DEFAULTS as DEFAULT_POKE_CONFIG };
