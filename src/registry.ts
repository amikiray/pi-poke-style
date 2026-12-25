import { resolve } from "node:path";

export interface ExternalMemoryInspectResult {
  dir: string;
  scopeKey?: string;
  activePersonaId?: string | null;
  personaRelPath?: string;
  userItems: string[];
  memoryItems: string[];
  personaItems?: string[];
  episodeCount?: number;
}

export interface ExternalMemoryProvider {
  inspectMemory: (opts?: {
    prompt?: string;
    cwd?: string;
    personaId?: string | null;
  }) => ExternalMemoryInspectResult;
  rememberFact: (input: {
    target?: "user" | "memory" | "persona" | "topic";
    topic?: string;
    personaId?: string;
    action?: "save" | "supersede" | "remove" | "stale";
    fact: string;
    supersedes?: string;
    prompt?: string;
    cwd?: string;
    refreshSnapshot?: boolean;
  }) => Promise<{
    ok: boolean;
    total?: number;
    appliedCount?: number;
    blocked?: string;
    message: string;
  }>;
  clearMemory: (opts?: {
    target?: "user" | "memory" | "persona" | "all";
    personaId?: string;
    prompt?: string;
    cwd?: string;
  }) => Promise<{ removed: number }>;
  reloadSnapshots?: () => void;
}

export interface StyleRuntimeModule {
  id: string;
  agentDir?: string;
  externalMemory?: ExternalMemoryProvider;
  getState: (scope?: string) => Record<string, unknown>;
  patchConfig: (
    patch: Record<string, unknown>,
    opts?: { scope?: string },
  ) => Promise<Record<string, unknown>>;
  resetScope: (scope?: string) => void;
  switchHostModel?: (
    spec: string | null,
    opts?: { persistDefault?: boolean; allowUnlisted?: boolean },
  ) => Promise<Record<string, unknown>>;
}

export function getStyleModuleRegistry(): Map<string, StyleRuntimeModule> {
  const g = globalThis as { __piStyleModules__?: Map<string, StyleRuntimeModule> };
  if (!g.__piStyleModules__) {
    g.__piStyleModules__ = new Map<string, StyleRuntimeModule>();
  }
  return g.__piStyleModules__;
}

function canonicalDir(agentDir?: string): string | undefined {
  return agentDir ? resolve(agentDir) : undefined;
}

export function scopedRegistryKey(id: string, agentDir: string): string {
  return `${id}@${resolve(agentDir)}`;
}

export function getExternalMemoryProvider(agentDir?: string): ExternalMemoryProvider | undefined {
  const reg = getStyleModuleRegistry();
  const dir = canonicalDir(agentDir);
  if (dir) {
    const exact = reg.get(scopedRegistryKey("scoped-memory", dir));
    if (exact?.externalMemory) return exact.externalMemory;
    const unScoped = reg.get("scoped-memory");
    if (
      unScoped?.externalMemory &&
      (!unScoped.agentDir || canonicalDir(unScoped.agentDir) === dir)
    ) {
      return unScoped.externalMemory;
    }
    return undefined;
  }
  return reg.get("scoped-memory")?.externalMemory;
}

export function registerStyleModule(entry: StyleRuntimeModule): () => void {
  const reg = getStyleModuleRegistry();
  const dir = canonicalDir(entry.agentDir);
  const scopedKey = dir ? scopedRegistryKey(entry.id, dir) : undefined;
  reg.set(entry.id, entry);
  if (scopedKey) {
    reg.set(scopedKey, entry);
  }
  return () => {
    if (scopedKey && reg.get(scopedKey) === entry) {
      reg.delete(scopedKey);
    }
    if (reg.get(entry.id) === entry) {
      reg.delete(entry.id);
      const prefix = `${entry.id}@`;
      for (const [k, mod] of reg.entries()) {
        if (k.startsWith(prefix) && mod !== entry) {
          reg.set(entry.id, mod);
          break;
        }
      }
    }
  };
}

export function resetStyleScopesAcrossModules(
  scopes: string | readonly string[] | undefined,
  agentDir?: string,
): void {
  const reg = getStyleModuleRegistry();
  const targetDir = canonicalDir(agentDir);
  const list =
    scopes === undefined
      ? ["*"]
      : typeof scopes === "string"
        ? [scopes]
        : [...scopes];
  if (list.length === 0) return;
  const uniqueModules = new Set<StyleRuntimeModule>(reg.values());
  for (const mod of uniqueModules) {
    if (targetDir && mod.agentDir && canonicalDir(mod.agentDir) !== targetDir) continue;
    for (const sc of list) {
      try {
        mod.resetScope(sc);
      } catch {}
    }
  }
}

export function deleteMatchingScopeEntries<T>(map: Map<string, T>, rawScope?: string): void {
  const target = (rawScope ?? "").trim();
  if (!target || target === "*" || target.toLowerCase() === "global") {
    map.clear();
    return;
  }
  const lower = target.toLowerCase();
  if (lower.endsWith("*")) {
    const prefix = lower.slice(0, -1);
    for (const k of [...map.keys()]) {
      if (k.toLowerCase().startsWith(prefix)) map.delete(k);
    }
    return;
  }
  for (const k of [...map.keys()]) {
    if (k.toLowerCase() === lower) map.delete(k);
  }
}
