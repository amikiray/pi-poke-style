import { readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  clonePokeConfig,
  loadConfig,
  loadConfigSync,
  normalizeLoadedConfig,
  resolveAgentDir,
  resolveEffectivePokeConfig,
  saveConfig,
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
  type StyleRuntimeModule,
} from "./registry.ts";

export type ManagedModuleId = "poke" | "memewiki" | "moegirl";

export interface PokeConfigPatch {
  enabled?: boolean;
  persona?: string | null;
  terminalBubbles?: boolean;
  telegram?: Partial<PlatformFeatureConfig>;
  onebot?: Partial<OneBotFeatureConfig>;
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
  defaults: HostModelDefaults;
  available: HostModelInfo[];
}

export interface ControlSnapshot {
  agentDir: string;
  liveInProcess: boolean;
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
  const mod = reg.get(id);
  if (!mod) return undefined;
  if (!mod.agentDir) return mod;
  return resolveAgentDir(mod.agentDir) === resolveAgentDir(agentDir) ? mod : undefined;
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

function readExternalModuleJson(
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
  const personas = listPersonas({ agentDir: resolvedDir });
  const activePersona =
    effective.persona && !isPersonaDisabled(effective.persona)
      ? resolvePersona(effective.persona, { agentDir: resolvedDir })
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
      const disk = readExternalModuleJson(id, resolvedDir);
      if (Object.keys(disk).length > 0) modules[id] = { config: disk };
    }
  }

  return {
    agentDir: resolvedDir,
    liveInProcess: Boolean(livePoke),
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
    const config = await loadConfig(resolvedDir);
    let changed = false;
    if (isScoped && targetScope) {
      const nextScopes = { ...(config.scopes ?? {}) };
      const prev = nextScopes[targetScope]?.persona;
      changed = prev !== normalizedTarget;
      nextScopes[targetScope] = { ...(nextScopes[targetScope] ?? {}), persona: normalizedTarget };
      config.scopes = nextScopes;
    } else {
      changed = config.persona !== normalizedTarget;
      config.persona = normalizedTarget;
    }
    await saveConfig(config, resolvedDir);
    if (changed) {
      resetStyleScopesAcrossModules(isScoped && targetScope ? targetScope : "*");
    }
  }

  return getControlSnapshot({ scope: targetScope, agentDir: resolvedDir });
}

export async function patchPokeConfig(
  patch: PokeConfigPatch | PokeScopeOverride,
  opts?: { scope?: string; agentDir?: string },
): Promise<ControlSnapshot> {
  const resolvedDir = resolveAgentDir(opts?.agentDir);
  const targetScope = opts?.scope?.trim();
  const isScoped = Boolean(targetScope && targetScope.toLowerCase() !== "global");

  if (patch.persona !== undefined && !isPersonaDisabled(patch.persona)) {
    const found = resolvePersona(patch.persona, { agentDir: resolvedDir });
    if (!found) {
      throw new Error(`Persona not found: "${patch.persona}".`);
    }
    patch = { ...patch, persona: found.id };
  }

  const livePoke = findLiveModuleForAgentDir("poke", resolvedDir);
  if (livePoke) {
    await livePoke.patchConfig(
      patch as Record<string, unknown>,
      isScoped ? { scope: targetScope } : undefined,
    );
    return getControlSnapshot({ scope: targetScope, agentDir: resolvedDir });
  }

  const current = await loadConfig(resolvedDir);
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
    await saveConfig(next, resolvedDir);
    if (prevPersona !== next.scopes?.[targetScope]?.persona) {
      resetStyleScopesAcrossModules(targetScope);
    }
  } else {
    const gPatch = patch as PokeConfigPatch;
    const prevPersona = current.persona;
    const next = normalizeLoadedConfig({
      ...current,
      ...(gPatch.enabled !== undefined ? { enabled: gPatch.enabled } : {}),
      ...(gPatch.persona !== undefined ? { persona: gPatch.persona } : {}),
      ...(gPatch.terminalBubbles !== undefined
        ? { terminalBubbles: gPatch.terminalBubbles }
        : {}),
      telegram: gPatch.telegram ? { ...current.telegram, ...gPatch.telegram } : current.telegram,
      onebot: gPatch.onebot ? { ...current.onebot, ...gPatch.onebot } : current.onebot,
    });
    await saveConfig(next, resolvedDir);
    if (prevPersona !== next.persona) {
      resetStyleScopesAcrossModules("*");
    }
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

  const current = await loadConfig(resolvedDir);
  if (!target || target.toLowerCase() === "all" || target === "*") {
    delete current.scopes;
    await saveConfig(current, resolvedDir);
    resetStyleScopesAcrossModules("*");
  } else if (current.scopes && target in current.scopes) {
    const nextScopes = { ...current.scopes };
    delete nextScopes[target];
    current.scopes = Object.keys(nextScopes).length > 0 ? nextScopes : undefined;
    await saveConfig(current, resolvedDir);
    resetStyleScopesAcrossModules(target);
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
  return { persona: saved, snapshot };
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
      const config = await loadConfig(resolvedDir);
      let mutated = false;
      if (config.persona === normId) {
        config.persona = null;
        mutated = true;
      }
      if (config.scopes) {
        for (const [k, ov] of Object.entries(config.scopes)) {
          if (ov.persona === normId) {
            delete ov.persona;
            if (Object.keys(ov).length === 0) delete config.scopes[k];
            mutated = true;
          }
        }
      }
      if (mutated) {
        await patchPokeConfig(
          { persona: config.persona },
          { agentDir: resolvedDir },
        );
        await saveConfig(config, resolvedDir);
      }
      resetStyleScopesAcrossModules("*");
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
    if (!trimmedSpec || trimmedSpec.toLowerCase() === "clear" || trimmedSpec.toLowerCase() === "none") {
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
    } else {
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
    }
    return getControlSnapshot({ scope: targetScope, agentDir: resolvedDir });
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

  const liveMod = findLiveModuleForAgentDir(moduleId, resolvedDir);
  if (liveMod) {
    return liveMod.patchConfig(patch, { scope: opts?.scope });
  }

  const path = join(resolvedDir, `${moduleId}.json`);
  const current = readExternalModuleJson(moduleId, resolvedDir);
  const targetScope = opts?.scope?.trim();
  let next: Record<string, unknown>;

  if (targetScope && targetScope.toLowerCase() !== "global") {
    const prevScopes =
      current.scopes && typeof current.scopes === "object" && !Array.isArray(current.scopes)
        ? { ...(current.scopes as Record<string, Record<string, unknown>>) }
        : {};
    if (Object.keys(patch).length === 0) {
      delete prevScopes[targetScope];
    } else {
      const merged = { ...(prevScopes[targetScope] ?? {}), ...patch };
      for (const [k, v] of Object.entries(merged)) {
        if (v === undefined) delete merged[k];
      }
      if (Object.keys(merged).length === 0) delete prevScopes[targetScope];
      else prevScopes[targetScope] = merged;
    }
    next = { ...current };
    if (Object.keys(prevScopes).length > 0) next.scopes = prevScopes;
    else delete next.scopes;
  } else {
    next = { ...current, ...patch };
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined) delete next[k];
    }
  }

  await atomicWriteJson(path, next);
  return { config: next };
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
