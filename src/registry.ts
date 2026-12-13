export interface StyleRuntimeModule {
  id: string;
  agentDir?: string;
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

export function registerStyleModule(entry: StyleRuntimeModule): () => void {
  const reg = getStyleModuleRegistry();
  reg.set(entry.id, entry);
  return () => {
    if (reg.get(entry.id) === entry) {
      reg.delete(entry.id);
    }
  };
}

export function resetStyleScopesAcrossModules(scopes: string | readonly string[] | undefined): void {
  const reg = getStyleModuleRegistry();
  const list =
    scopes === undefined
      ? ["*"]
      : typeof scopes === "string"
        ? [scopes]
        : [...scopes];
  if (list.length === 0) return;
  for (const mod of reg.values()) {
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
