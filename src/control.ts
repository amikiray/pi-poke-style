import { readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  clonePokeConfig,
  loadConfigSync,
  mutateConfigAtomically,
  normalizeLoadedConfig,
  readStrictJsonObjectOrAbsent,
  resolveAgentDir,
  resolveEffectivePokeConfig,
  withFileWriteLock,
  type EffectivePokeConfig,
  type OneBotFeatureConfig,
  type PlatformFeatureConfig,
  type PokeConfig,
  type PokeScopeOverride,
} from "./config.ts";
import {
  canonicalModelId,
  formatModelSpec,
  listHostModels,
  parseModelSpec,
  readHostModelDefaults,
  resolveModelFromAvailable,
  writeHostModelDefaults,
  type HostModelDefaults,
  type HostModelInfo,
  type RuntimeModelLike,
  type ThinkingLevel,
} from "./models.ts";
import {
  deleteUserPersona,
  isPersonaDisabled,
  listPersonas,
  normalizePersonaId,
  resolvePersona,
  upsertUserPersona,
  type Persona,
  type UpsertPersonaInput,
} from "./personas.ts";
import {
  getStyleModuleRegistry,
  resetStyleScopesAcrossModules,
  scopedRegistryKey,
  type StyleRuntimeModule,
} from "./registry.ts";

export type ManagedModuleId = "poke" | "memewiki" | "moegirl";

export interface PokeConfigPatch {
  enabled?: boolean;
  persona?: string | null;
  terminalBubbles?: boolean;
  telegram?: Partial<PlatformFeatureConfig>;
  onebot?: Partial<OneBotFeatureConfig>;
  wechat?: Partial<PlatformFeatureConfig>;
  web?: Partial<PlatformFeatureConfig>;
  personaModels?: Record<string, string | null | undefined>;
}

export interface ControlModelState {
  active?: RuntimeModelLike;
  activeSpec?: string;
  thinking?: ThinkingLevel;
  baseline?: {
    model: RuntimeModelLike;
    thinking?: ThinkingLevel;
  };
  overrideActive: boolean;
  overrideSource?: "scope" | "persona";
  warning?: string;
  defaults: HostModelDefaults;
  available: HostModelInfo[];
}

export interface ControlSnapshot {
  agentDir: string;
  liveInProcess: boolean;
  lastScopeKey?: string;
  config: PokeConfig;
  effective: EffectivePokeConfig;
  activePersona: Persona | null;
  personas: Persona[];
  model: ControlModelState;
  modules: Record<string, Record<string, unknown>>;
}

function findLiveModuleForAgentDir(
  id: string,
  agentDir?: string,
): StyleRuntimeModule | undefined {
  const reg = getStyleModuleRegistry();
  const targetDir = resolveAgentDir(agentDir);
  const exactScoped = reg.get(scopedRegistryKey(id, targetDir));
  if (exactScoped) return exactScoped;

  const mod = reg.get(id);
  if (!mod) return undefined;
  if (!mod.agentDir) {
    return agentDir === undefined ? mod : undefined;
  }
  return resolveAgentDir(mod.agentDir) === targetDir ? mod : undefined;
}

async function atomicWriteJson(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tmpPath, JSON.stringify(data, null, "\t") + "\n", "utf8");
    await rename(tmpPath, path);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function readExternalModuleJsonSync(
  moduleId: "memewiki" | "moegirl",
  agentDir?: string,
): Record<string, unknown> {
  const path = join(resolveAgentDir(agentDir), `${moduleId}.json`);
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function coerceBooleanField(key: string, raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  if (raw === 1) return true;
  if (raw === 0) return false;
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    if (v === "true" || v === "on" || v === "1") return true;
    if (v === "false" || v === "off" || v === "0") return false;
  }
  throw new Error(`Expected boolean (on/off/true/false) for "${key}", got ${JSON.stringify(raw)}.`);
}

function coerceClampedIntField(
  key: string,
  raw: unknown,
  min: number,
  max: number,
): number {
  if (typeof raw === "boolean" || raw === null || raw === "") {
    throw new Error(`Expected integer (${min}..${max}) for "${key}", got ${JSON.stringify(raw)}.`);
  }
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n)) {
    throw new Error(`Expected integer (${min}..${max}) for "${key}", got ${JSON.stringify(raw)}.`);
  }
  return Math.max(min, Math.min(max, Math.round(n)));
}

function isClearToken(raw: unknown): boolean {
  if (raw === undefined) return true;
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    return lower === "clear" || lower === "inherit";
  }
  return false;
}

export function normalizeExternalModulePatch(
  moduleId: "memewiki" | "moegirl",
  patch: Record<string, unknown>,
  isScoped: boolean,
): Record<string, unknown> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error(`Invalid ${moduleId} config patch: expected plain object.`);
  }
  const out: Record<string, unknown> = {};

  for (const [rawKey, val] of Object.entries(patch)) {
    const key = rawKey.trim();
    const lower = key.toLowerCase();

    if (lower === "enabled") {
      if (isScoped && isClearToken(val)) out.enabled = undefined;
      else if (val !== undefined) out.enabled = coerceBooleanField(key, val);
      continue;
    }

    if (lower === "autoprefetch" || lower === "auto") {
      if (isScoped && isClearToken(val)) out.autoPrefetch = undefined;
      else if (val !== undefined) out.autoPrefetch = coerceBooleanField(key, val);
      continue;
    }

    if (lower === "maxinject" || lower === "max") {
      if (isScoped && isClearToken(val)) out.maxInject = undefined;
      else if (val !== undefined) out.maxInject = coerceClampedIntField(key, val, 1, 5);
      continue;
    }

    if (moduleId === "memewiki") {
      if (lower === "spiceenabled") {
        if (isScoped && isClearToken(val)) out.spiceEnabled = undefined;
        else if (val !== undefined) out.spiceEnabled = coerceBooleanField(key, val);
        continue;
      }

      if (lower === "spicelevel") {
        if (isScoped && isClearToken(val)) out.spiceLevel = undefined;
        else if (val !== undefined) out.spiceLevel = coerceClampedIntField(key, val, 0, 100);
        continue;
      }

      if (lower === "spice") {
        if (isScoped && isClearToken(val)) {
          out.spiceEnabled = undefined;
          out.spiceLevel = undefined;
        } else if (
          val === false ||
          val === null ||
          (typeof val === "string" &&
            ["off", "false", "none"].includes(val.trim().toLowerCase()))
        ) {
          out.spiceEnabled = false;
        } else if (val !== undefined) {
          out.spiceEnabled = true;
          out.spiceLevel = coerceClampedIntField(key, val, 0, 100);
        }
        continue;
      }
    }

    const supported =
      moduleId === "memewiki"
        ? "enabled, autoPrefetch (auto), maxInject (max), spiceEnabled, spiceLevel, spice"
        : "enabled, autoPrefetch (auto), maxInject (max)";
    throw new Error(`Unknown ${moduleId} config field "${rawKey}". Supported: ${supported}.`);
  }

  return out;
}

function normalizeOfflineExternalModuleConfig(
  moduleId: "memewiki" | "moegirl",
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : true;
  const autoPrefetch = typeof raw.autoPrefetch === "boolean" ? raw.autoPrefetch : true;
  const maxRaw = Number(raw.maxInject);
  const maxInject = Number.isFinite(maxRaw)
    ? Math.max(1, Math.min(5, Math.round(maxRaw)))
    : 2;

  const out: Record<string, unknown> = {
    enabled,
    autoPrefetch,
    maxInject,
  };

  if (moduleId === "memewiki") {
    out.spiceEnabled = typeof raw.spiceEnabled === "boolean" ? raw.spiceEnabled : false;
    const spiceRaw = Number(raw.spiceLevel);
    out.spiceLevel = Number.isFinite(spiceRaw)
      ? Math.max(0, Math.min(100, Math.round(spiceRaw)))
      : 50;
  }

  if (raw.scopes && typeof raw.scopes === "object" && !Array.isArray(raw.scopes)) {
    const cleanScopes: Record<string, Record<string, unknown>> = {};
    for (const [k, v] of Object.entries(raw.scopes as Record<string, unknown>)) {
      const sk = k.trim();
      if (!sk || !v || typeof v !== "object" || Array.isArray(v)) continue;
      const sv = v as Record<string, unknown>;
      const entry: Record<string, unknown> = {};
      if (typeof sv.enabled === "boolean") entry.enabled = sv.enabled;
      if (typeof sv.autoPrefetch === "boolean") entry.autoPrefetch = sv.autoPrefetch;
      if (sv.maxInject !== undefined && Number.isFinite(Number(sv.maxInject))) {
        entry.maxInject = Math.max(1, Math.min(5, Math.round(Number(sv.maxInject))));
      }
      if (moduleId === "memewiki") {
        if (typeof sv.spiceEnabled === "boolean") entry.spiceEnabled = sv.spiceEnabled;
        if (sv.spiceLevel !== undefined && Number.isFinite(Number(sv.spiceLevel))) {
          entry.spiceLevel = Math.max(0, Math.min(100, Math.round(Number(sv.spiceLevel))));
        }
      }
      if (Object.keys(entry).length > 0) cleanScopes[sk] = entry;
    }
    if (Object.keys(cleanScopes).length > 0) {
      out.scopes = cleanScopes;
    }
  }

  return out;
}

function resolveOfflineExternalEffectiveConfig(
  moduleId: "memewiki" | "moegirl",
  normalizedConfig: Record<string, unknown>,
  rawScopeKey?: string,
): Record<string, unknown> {
  const scopeKey = (rawScopeKey ?? "").trim() || "local:default";
  const lowerTarget = scopeKey.toLowerCase();
  const matchedScopes: string[] = [];

  let enabled = Boolean(normalizedConfig.enabled);
  let autoPrefetch = Boolean(normalizedConfig.autoPrefetch);
  let maxInject = Number(normalizedConfig.maxInject ?? 2);
  let spiceEnabled =
    moduleId === "memewiki" ? Boolean(normalizedConfig.spiceEnabled) : undefined;
  let spiceLevel =
    moduleId === "memewiki" ? Number(normalizedConfig.spiceLevel ?? 50) : undefined;

  const rawScopes = normalizedConfig.scopes as
    | Record<string, Record<string, unknown>>
    | undefined;
  if (rawScopes && typeof rawScopes === "object") {
    const wildcards: Array<{ key: string; prefixLen: number; ov: Record<string, unknown> }> = [];
    let exact: { key: string; ov: Record<string, unknown> } | undefined;

    for (const [key, ov] of Object.entries(rawScopes)) {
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
    const ordered = [
      ...wildcards.map((w) => ({ key: w.key, ov: w.ov })),
      ...(exact ? [exact] : []),
    ];
    for (const item of ordered) {
      matchedScopes.push(item.key);
      const ov = item.ov;
      if (typeof ov.enabled === "boolean") enabled = ov.enabled;
      if (typeof ov.autoPrefetch === "boolean") autoPrefetch = ov.autoPrefetch;
      if (typeof ov.maxInject === "number") maxInject = ov.maxInject;
      if (moduleId === "memewiki") {
        if (typeof ov.spiceEnabled === "boolean") spiceEnabled = ov.spiceEnabled;
        if (typeof ov.spiceLevel === "number") spiceLevel = ov.spiceLevel;
      }
    }
  }

  return {
    scopeKey,
    matchedScopes,
    enabled,
    autoPrefetch,
    maxInject,
    ...(moduleId === "memewiki" ? { spiceEnabled, spiceLevel } : {}),
  };
}

export function enrichPersonaWithConfigModel(
  persona: Persona,
  config: Pick<PokeConfig, "personaModels">,
): Persona {
  const spec = config.personaModels?.[persona.id];
  if (!spec) return persona;
  const parsed = parseModelSpec(spec);
  return {
    ...persona,
    model: parsed.modelQuery,
    ...(parsed.thinking || persona.thinking
      ? { thinking: parsed.thinking ?? persona.thinking }
      : {}),
  };
}

export function getControlSnapshot(opts?: {
  scope?: string;
  agentDir?: string;
}): ControlSnapshot {
  const resolvedDir = resolveAgentDir(opts?.agentDir);
  const scopeKey = opts?.scope?.trim() || "local:default";
  const livePoke = findLiveModuleForAgentDir("poke", resolvedDir);
  const pokeState = livePoke?.getState(scopeKey);

  const config =
    pokeState && pokeState.config
      ? clonePokeConfig(pokeState.config as PokeConfig)
      : loadConfigSync(resolvedDir).config;
  const effective = resolveEffectivePokeConfig(config, scopeKey);
  const personas = listPersonas({ agentDir: resolvedDir }).map((p) =>
    enrichPersonaWithConfigModel(p, config),
  );
  const rawActivePersona =
    effective.persona && !isPersonaDisabled(effective.persona)
      ? resolvePersona(effective.persona, { agentDir: resolvedDir })
      : null;
  const activePersona = rawActivePersona
    ? enrichPersonaWithConfigModel(rawActivePersona, config)
    : null;

  const defaults = readHostModelDefaults(resolvedDir);
  const available = listHostModels(resolvedDir);
  const liveModel = (pokeState?.model ?? undefined) as
    | {
        activeModel?: RuntimeModelLike;
        activeThinking?: ThinkingLevel;
        baseline?: { model: RuntimeModelLike; thinking?: ThinkingLevel };
        overrideActive?: boolean;
        overrideSource?: "scope" | "persona";
        warning?: string;
      }
    | undefined;

  let activeModel = liveModel?.activeModel;
  let activeThinking = liveModel?.activeThinking ?? defaults.thinking;
  if (!activeModel && defaults.provider && defaults.id) {
    activeModel = { provider: defaults.provider, id: defaults.id };
  }

  const modules: Record<string, Record<string, unknown>> = {};
  for (const id of ["memewiki", "moegirl"] as const) {
    const liveMod = findLiveModuleForAgentDir(id, resolvedDir);
    if (liveMod) {
      modules[id] = liveMod.getState(scopeKey);
    } else {
      const disk = readExternalModuleJsonSync(id, resolvedDir);
      const normalized = normalizeOfflineExternalModuleConfig(id, disk);
      modules[id] = {
        config: normalized,
        effective: resolveOfflineExternalEffectiveConfig(id, normalized, scopeKey),
      };
    }
  }

  const lastScopeKey =
    typeof pokeState?.lastScopeKey === "string" ? pokeState.lastScopeKey : undefined;

  return {
    agentDir: resolvedDir,
    liveInProcess: Boolean(livePoke),
    ...(lastScopeKey ? { lastScopeKey } : {}),
    config,
    effective,
    activePersona,
    personas,
    model: {
      ...(activeModel ? { active: activeModel } : {}),
      ...(activeModel ? { activeSpec: formatModelSpec(activeModel, activeThinking) } : {}),
      ...(activeThinking ? { thinking: activeThinking } : {}),
      ...(liveModel?.baseline ? { baseline: liveModel.baseline } : {}),
      overrideActive: liveModel?.overrideActive ?? false,
      ...(liveModel?.overrideSource ? { overrideSource: liveModel.overrideSource } : {}),
      ...(liveModel?.warning ? { warning: liveModel.warning } : {}),
      defaults,
      available,
    },
    modules,
  };
}

export function listModels(opts?: { agentDir?: string }): HostModelInfo[] {
  return listHostModels(opts?.agentDir);
}

export async function switchPersona(
  personaId: string | null,
  opts?: { scope?: string; agentDir?: string },
): Promise<ControlSnapshot> {
  const resolvedDir = resolveAgentDir(opts?.agentDir);
  const targetScope = opts?.scope?.trim();
  const isScoped = Boolean(targetScope && targetScope.toLowerCase() !== "global");

  let normalizedTarget: string | null = null;
  if (!isPersonaDisabled(personaId)) {
    const found = resolvePersona(personaId, { agentDir: resolvedDir });
    if (!found) {
      const available = listPersonas({ agentDir: resolvedDir }).map((p) => p.id);
      const hint = available.length > 0 ? ` Available: ${available.join(", ")}, none` : "";
      throw new Error(`Persona not found: "${personaId}".${hint}`);
    }
    normalizedTarget = found.id;
  }

  const livePoke = findLiveModuleForAgentDir("poke", resolvedDir);
  if (livePoke) {
    await livePoke.patchConfig(
      { persona: normalizedTarget },
      isScoped ? { scope: targetScope } : undefined,
    );
  } else {
    const { result: changed } = await mutateConfigAtomically(resolvedDir, (config) => {
      let didChange = false;
      if (isScoped && targetScope) {
        const nextScopes = { ...(config.scopes ?? {}) };
        const prev = nextScopes[targetScope]?.persona;
        didChange = prev !== normalizedTarget;
        nextScopes[targetScope] = { ...(nextScopes[targetScope] ?? {}), persona: normalizedTarget };
        config.scopes = nextScopes;
      } else {
        didChange = config.persona !== normalizedTarget;
        config.persona = normalizedTarget;
      }
      return { next: config, result: didChange };
    });
    if (changed) {
      resetStyleScopesAcrossModules(
        isScoped && targetScope ? targetScope : "*",
        resolvedDir,
      );
    }
  }

  return getControlSnapshot({ scope: targetScope, agentDir: resolvedDir });
}

function mergePersonaModelsPatch(
  existing: Record<string, string> | undefined,
  patch: Record<string, string | null | undefined> | undefined,
): Record<string, string> | undefined {
  if (!patch) return existing ? { ...existing } : undefined;
  const next: Record<string, string> = { ...(existing ?? {}) };
  for (const [rawId, val] of Object.entries(patch)) {
    const id = normalizePersonaId(rawId);
    if (!id) continue;
    if (val === null || val === undefined || !val.trim()) {
      delete next[id];
    } else {
      next[id] = val.trim();
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export async function patchPokeConfig(
  patch: PokeConfigPatch | PokeScopeOverride,
  opts?: { scope?: string; agentDir?: string },
): Promise<ControlSnapshot> {
  const resolvedDir = resolveAgentDir(opts?.agentDir);
  const targetScope = opts?.scope?.trim();
  const isScoped = Boolean(targetScope && targetScope.toLowerCase() !== "global");

  if (patch.persona !== undefined) {
    if (
      isScoped &&
      typeof patch.persona === "string" &&
      ["clear", "inherit"].includes(patch.persona.trim().toLowerCase())
    ) {
      patch = { ...patch, persona: undefined };
    } else if (!isPersonaDisabled(patch.persona)) {
      const found = resolvePersona(patch.persona, { agentDir: resolvedDir });
      if (!found) {
        throw new Error(`Persona not found: "${patch.persona}".`);
      }
      patch = { ...patch, persona: found.id };
    } else {
      patch = { ...patch, persona: null };
    }
  }

  if (isScoped && "model" in patch && typeof (patch as PokeScopeOverride).model === "string") {
    const mRaw = ((patch as PokeScopeOverride).model ?? "").trim();
    const mLower = mRaw.toLowerCase();
    if (!mRaw || mLower === "clear" || mLower === "inherit") {
      patch = { ...patch, model: undefined };
    } else if (mLower === "baseline" || mLower === "default" || mLower === "none") {
      patch = { ...patch, model: null };
    }
  }

  const livePoke = findLiveModuleForAgentDir("poke", resolvedDir);
  if (livePoke) {
    await livePoke.patchConfig(
      patch as Record<string, unknown>,
      isScoped ? { scope: targetScope } : undefined,
    );
    return getControlSnapshot({ scope: targetScope, agentDir: resolvedDir });
  }

  const { result: resetScopeTarget } = await mutateConfigAtomically(resolvedDir, (current) => {
    if (isScoped && targetScope) {
      const scPatch = patch as PokeScopeOverride;
      const nextScopes = { ...(current.scopes ?? {}) };
      const prevPersona = nextScopes[targetScope]?.persona;
      const merged: Record<string, unknown> = {
        ...(nextScopes[targetScope] ?? {}),
        ...scPatch,
      };
      for (const [k, v] of Object.entries(merged)) {
        if (v === undefined) delete merged[k];
      }
      if (Object.keys(merged).length === 0) delete nextScopes[targetScope];
      else nextScopes[targetScope] = merged as PokeScopeOverride;
      const next = normalizeLoadedConfig({
        ...current,
        scopes: Object.keys(nextScopes).length > 0 ? nextScopes : undefined,
      });
      return {
        next,
        result: prevPersona !== next.scopes?.[targetScope]?.persona ? targetScope : undefined,
      };
    }

    const gPatch = patch as PokeConfigPatch;
    const prevPersona = current.persona;
    const nextPersonaModels = mergePersonaModelsPatch(
      current.personaModels,
      gPatch.personaModels,
    );
    const next = normalizeLoadedConfig({
      ...current,
      ...(gPatch.enabled !== undefined ? { enabled: gPatch.enabled } : {}),
      ...(gPatch.persona !== undefined ? { persona: gPatch.persona } : {}),
      ...(gPatch.terminalBubbles !== undefined
        ? { terminalBubbles: gPatch.terminalBubbles }
        : {}),
      telegram: gPatch.telegram ? { ...current.telegram, ...gPatch.telegram } : current.telegram,
      onebot: gPatch.onebot ? { ...current.onebot, ...gPatch.onebot } : current.onebot,
      wechat: gPatch.wechat ? { ...current.wechat, ...gPatch.wechat } : current.wechat,
      web: gPatch.web ? { ...current.web, ...gPatch.web } : current.web,
      personaModels: nextPersonaModels,
    });
    return {
      next,
      result: prevPersona !== next.persona ? "*" : undefined,
    };
  });

  if (resetScopeTarget) {
    resetStyleScopesAcrossModules(resetScopeTarget, resolvedDir);
  }

  return getControlSnapshot({ scope: targetScope, agentDir: resolvedDir });
}

export async function clearPokeScope(
  scope: string,
  opts?: { agentDir?: string },
): Promise<ControlSnapshot> {
  const resolvedDir = resolveAgentDir(opts?.agentDir);
  const target = scope.trim();
  const livePoke = findLiveModuleForAgentDir("poke", resolvedDir);
  if (livePoke) {
    await livePoke.patchConfig({}, { scope: target || "all" });
    return getControlSnapshot({ agentDir: resolvedDir });
  }

  const { result: resetTarget } = await mutateConfigAtomically(resolvedDir, (current) => {
    if (!target || target.toLowerCase() === "all" || target === "*") {
      delete current.scopes;
      return { next: current, result: "*" as string | undefined };
    }
    if (current.scopes && target in current.scopes) {
      const nextScopes = { ...current.scopes };
      delete nextScopes[target];
      current.scopes = Object.keys(nextScopes).length > 0 ? nextScopes : undefined;
      return { next: current, result: target as string | undefined };
    }
    return { next: current, result: undefined };
  });

  if (resetTarget) {
    resetStyleScopesAcrossModules(resetTarget, resolvedDir);
  }
  return getControlSnapshot({ agentDir: resolvedDir });
}

export async function upsertPersona(
  input: UpsertPersonaInput,
  opts?: { activate?: boolean; scope?: string; agentDir?: string },
): Promise<{ persona: Persona; snapshot: ControlSnapshot }> {
  const resolvedDir = resolveAgentDir(opts?.agentDir);
  const saved = await upsertUserPersona(input, { agentDir: resolvedDir });
  let snapshot: ControlSnapshot;
  if (opts?.activate) {
    snapshot = await switchPersona(saved.id, {
      scope: opts.scope,
      agentDir: resolvedDir,
    });
  } else {
    snapshot = getControlSnapshot({ scope: opts?.scope, agentDir: resolvedDir });
  }
  return { persona: enrichPersonaWithConfigModel(saved, snapshot.config), snapshot };
}

export async function deletePersona(
  id: string,
  opts?: { agentDir?: string },
): Promise<{ deleted: boolean; reason?: "not_found" | "builtin_protected"; snapshot: ControlSnapshot }> {
  const resolvedDir = resolveAgentDir(opts?.agentDir);
  const normId = normalizePersonaId(id);
  const res = await deleteUserPersona(normId, { agentDir: resolvedDir });
  if (res.deleted) {
    const stillExists = resolvePersona(normId, { agentDir: resolvedDir });
    if (!stillExists) {
      await mutateConfigAtomically(resolvedDir, (config) => {
        if (config.persona === normId) {
          config.persona = null;
        }
        if (config.personaModels && normId in config.personaModels) {
          delete config.personaModels[normId];
          if (Object.keys(config.personaModels).length === 0) {
            delete config.personaModels;
          }
        }
        if (config.scopes) {
          for (const [k, ov] of Object.entries(config.scopes)) {
            if (ov.persona === normId) {
              delete ov.persona;
              if (Object.keys(ov).length === 0) delete config.scopes[k];
            }
          }
          if (Object.keys(config.scopes).length === 0) {
            delete config.scopes;
          }
        }
        return { next: config, result: true };
      });
      resetStyleScopesAcrossModules("*", resolvedDir);
    }
  }
  return {
    ...res,
    snapshot: getControlSnapshot({ agentDir: resolvedDir }),
  };
}

function resolveValidatedCanonicalSpec(
  rawSpec: string,
  available: readonly RuntimeModelLike[],
  allowUnlisted?: boolean,
): { provider: string; id: string; canonicalSpec: string; thinking?: ThinkingLevel } {
  const outcome = resolveModelFromAvailable(rawSpec, available);
  if (outcome.status === "matched") {
    return {
      provider: outcome.model.provider,
      id: outcome.model.id,
      canonicalSpec: formatModelSpec(outcome.model, outcome.thinking),
      ...(outcome.thinking ? { thinking: outcome.thinking } : {}),
    };
  }
  if (outcome.status === "ambiguous") {
    throw new Error(
      `Ambiguous model "${outcome.query}". Candidates: ${outcome.candidates.join(", ")}`,
    );
  }
  if (allowUnlisted) {
    const parsed = parseModelSpec(rawSpec);
    const slash = parsed.modelQuery.indexOf("/");
    if (slash > 0 && slash < parsed.modelQuery.length - 1) {
      const provider = parsed.modelQuery.slice(0, slash).trim();
      const id = parsed.modelQuery.slice(slash + 1).trim();
      return {
        provider,
        id,
        canonicalSpec: formatModelSpec({ provider, id }, parsed.thinking),
        ...(parsed.thinking ? { thinking: parsed.thinking } : {}),
      };
    }
    throw new Error(`Unlisted model "${rawSpec}" must use "provider/modelId[:thinking]".`);
  }
  const hint =
    outcome.available.length > 0 ? ` Available: ${outcome.available.join(", ")}` : "";
  throw new Error(`Model not found: "${outcome.query}".${hint}`);
}

export async function switchModel(
  spec: string | null,
  opts?: {
    scope?: string;
    persona?: string;
    persistDefault?: boolean;
    allowUnlisted?: boolean;
    agentDir?: string;
  },
): Promise<ControlSnapshot> {
  const resolvedDir = resolveAgentDir(opts?.agentDir);
  const targetScope = opts?.scope?.trim();
  const targetPersona = opts?.persona?.trim();
  const trimmedSpec = typeof spec === "string" ? spec.trim() : null;
  const available = listHostModels(resolvedDir);

  if (targetPersona) {
    const existing = resolvePersona(targetPersona, { agentDir: resolvedDir });
    if (!existing) {
      throw new Error(`Persona not found: "${targetPersona}".`);
    }
    const isClear =
      !trimmedSpec ||
      trimmedSpec.toLowerCase() === "clear" ||
      trimmedSpec.toLowerCase() === "none";

    if (existing.source === "builtin") {
      if (isClear) {
        return patchPokeConfig(
          { personaModels: { [existing.id]: null } },
          { scope: targetScope, agentDir: resolvedDir },
        );
      }
      const validated = resolveValidatedCanonicalSpec(
        trimmedSpec,
        available,
        opts?.allowUnlisted,
      );
      return patchPokeConfig(
        { personaModels: { [existing.id]: validated.canonicalSpec } },
        { scope: targetScope, agentDir: resolvedDir },
      );
    }

    if (isClear) {
      await upsertUserPersona(
        {
          id: existing.id,
          displayName: existing.displayName,
          description: existing.description,
          pronouns: existing.pronouns,
          model: null,
          thinking: null,
          body: existing.body,
        },
        { agentDir: resolvedDir },
      );
      return patchPokeConfig(
        { personaModels: { [existing.id]: null } },
        { scope: targetScope, agentDir: resolvedDir },
      );
    }

    const validated = resolveValidatedCanonicalSpec(
      trimmedSpec,
      available,
      opts?.allowUnlisted,
    );
    await upsertUserPersona(
      {
        id: existing.id,
        displayName: existing.displayName,
        description: existing.description,
        pronouns: existing.pronouns,
        model: canonicalModelId({ provider: validated.provider, id: validated.id }),
        thinking: validated.thinking ?? null,
        body: existing.body,
      },
      { agentDir: resolvedDir },
    );
    return patchPokeConfig(
      { personaModels: { [existing.id]: null } },
      { scope: targetScope, agentDir: resolvedDir },
    );
  }

  if (targetScope && targetScope.toLowerCase() !== "global") {
    const lower = trimmedSpec?.toLowerCase() ?? "";
    if (!trimmedSpec || lower === "clear" || lower === "inherit") {
      return patchPokeConfig(
        { model: undefined } as PokeScopeOverride,
        { scope: targetScope, agentDir: resolvedDir },
      );
    }
    if (lower === "baseline" || lower === "default" || lower === "none") {
      return patchPokeConfig(
        { model: null },
        { scope: targetScope, agentDir: resolvedDir },
      );
    }
    const validated = resolveValidatedCanonicalSpec(
      trimmedSpec,
      available,
      opts?.allowUnlisted,
    );
    return patchPokeConfig(
      { model: validated.canonicalSpec },
      { scope: targetScope, agentDir: resolvedDir },
    );
  }

  if (!trimmedSpec) {
    throw new Error("Global model switch requires a model spec (e.g. \"provider/model[:thinking]\").");
  }

  const livePoke = findLiveModuleForAgentDir("poke", resolvedDir);
  if (livePoke?.switchHostModel) {
    const res = await livePoke.switchHostModel(trimmedSpec, {
      persistDefault: opts?.persistDefault,
      allowUnlisted: opts?.allowUnlisted,
    });
    if (res.ok === false) {
      throw new Error(typeof res.error === "string" ? res.error : "Failed to switch host model.");
    }
    return getControlSnapshot({ agentDir: resolvedDir });
  }

  const validated = resolveValidatedCanonicalSpec(
    trimmedSpec,
    available,
    opts?.allowUnlisted || available.length === 0,
  );
  if (opts?.persistDefault !== false) {
    await writeHostModelDefaults(
      {
        provider: validated.provider,
        id: validated.id,
        thinking: validated.thinking,
      },
      resolvedDir,
    );
  }
  return getControlSnapshot({ agentDir: resolvedDir });
}

export async function patchModuleConfig(
  moduleId: ManagedModuleId,
  patch: Record<string, unknown>,
  opts?: { scope?: string; agentDir?: string },
): Promise<Record<string, unknown>> {
  const resolvedDir = resolveAgentDir(opts?.agentDir);
  if (moduleId === "poke") {
    const snap = await patchPokeConfig(patch as PokeConfigPatch, {
      scope: opts?.scope,
      agentDir: resolvedDir,
    });
    return { config: snap.config, effective: snap.effective };
  }

  const targetScope = opts?.scope?.trim();
  const isScoped = Boolean(targetScope && targetScope.toLowerCase() !== "global");
  const isScopeClear = isScoped && Object.keys(patch).length === 0;
  const normalizedPatch = isScopeClear
    ? {}
    : normalizeExternalModulePatch(moduleId, patch, isScoped);

  const liveMod = findLiveModuleForAgentDir(moduleId, resolvedDir);
  if (liveMod) {
    return liveMod.patchConfig(normalizedPatch, { scope: opts?.scope });
  }

  const path = join(resolvedDir, `${moduleId}.json`);
  return withFileWriteLock(path, async () => {
    const current = (await readStrictJsonObjectOrAbsent(path)) ?? {};
    let rawNext: Record<string, unknown>;

    if (isScoped && targetScope) {
      const prevScopes =
        current.scopes && typeof current.scopes === "object" && !Array.isArray(current.scopes)
          ? { ...(current.scopes as Record<string, Record<string, unknown>>) }
          : {};
      if (isScopeClear) {
        if (targetScope.toLowerCase() === "all" || targetScope === "*") {
          for (const k of Object.keys(prevScopes)) delete prevScopes[k];
        } else {
          delete prevScopes[targetScope];
        }
      } else {
        const merged = { ...(prevScopes[targetScope] ?? {}), ...normalizedPatch };
        for (const [k, v] of Object.entries(merged)) {
          if (v === undefined) delete merged[k];
        }
        if (Object.keys(merged).length === 0) delete prevScopes[targetScope];
        else prevScopes[targetScope] = merged;
      }
      rawNext = { ...current };
      if (Object.keys(prevScopes).length > 0) rawNext.scopes = prevScopes;
      else delete rawNext.scopes;
    } else {
      rawNext = { ...current, ...normalizedPatch };
      for (const [k, v] of Object.entries(rawNext)) {
        if (v === undefined) delete rawNext[k];
      }
    }

    const cleanNext = normalizeOfflineExternalModuleConfig(moduleId, rawNext);
    await atomicWriteJson(path, cleanNext);
    return { config: cleanNext };
  });
}

export {
  canonicalModelId,
  formatModelSpec,
  parseModelSpec,
  resolveEffectivePokeConfig,
  type EffectivePokeConfig,
  type HostModelDefaults,
  type HostModelInfo,
  type Persona,
  type PokeConfig,
  type PokeScopeOverride,
  type ThinkingLevel,
  type UpsertPersonaInput,
};
