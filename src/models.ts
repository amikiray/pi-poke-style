import { readFileSync, statSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  readStrictJsonObjectOrAbsent,
  resolveAgentDir,
  withFileWriteLock,
} from "./config.ts";

export type ThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export interface RuntimeModelLike {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
}

export interface HostModelInfo extends RuntimeModelLike {
  canonicalId: string;
  configuredThinking?: ThinkingLevel;
  isDefault: boolean;
}

export interface HostModelDefaults {
  provider?: string;
  id?: string;
  canonicalId?: string;
  thinking?: ThinkingLevel;
  modelThinkingLevels: Record<string, ThinkingLevel>;
}

export interface ParsedModelSpec {
  modelQuery: string;
  thinking?: ThinkingLevel;
}

export type ModelMatchOutcome<TModel extends RuntimeModelLike = RuntimeModelLike> =
  | {
      status: "matched";
      model: TModel;
      canonicalId: string;
      thinking?: ThinkingLevel;
    }
  | {
      status: "ambiguous";
      query: string;
      candidates: string[];
    }
  | {
      status: "not_found";
      query: string;
      available: string[];
    };

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && THINKING_LEVELS.includes(value as ThinkingLevel);
}

export function canonicalModelId(model: Pick<RuntimeModelLike, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

export function modelsMatch(
  a: Pick<RuntimeModelLike, "provider" | "id"> | null | undefined,
  b: Pick<RuntimeModelLike, "provider" | "id"> | null | undefined,
): boolean {
  return (
    !!a &&
    !!b &&
    a.provider.toLowerCase() === b.provider.toLowerCase() &&
    a.id.toLowerCase() === b.id.toLowerCase()
  );
}

export function modelsJsonPath(agentDir?: string): string {
  return join(resolveAgentDir(agentDir), "models.json");
}

export function settingsJsonPath(agentDir?: string): string {
  return join(resolveAgentDir(agentDir), "settings.json");
}

export function parseModelSpec(
  rawSpec: string,
  fallbackThinking?: string,
): ParsedModelSpec {
  const trimmed = rawSpec.trim();
  const normalizedFallback =
    fallbackThinking && isThinkingLevel(fallbackThinking.toLowerCase())
      ? (fallbackThinking.toLowerCase() as ThinkingLevel)
      : undefined;
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon > 0) {
    const suffix = trimmed.slice(lastColon + 1).trim().toLowerCase();
    if (isThinkingLevel(suffix)) {
      return {
        modelQuery: trimmed.slice(0, lastColon).trim(),
        thinking: suffix,
      };
    }
  }
  return {
    modelQuery: trimmed,
    ...(normalizedFallback ? { thinking: normalizedFallback } : {}),
  };
}

export function formatModelSpec(
  model: Pick<RuntimeModelLike, "provider" | "id">,
  thinking?: ThinkingLevel,
): string {
  const base = canonicalModelId(model);
  return thinking ? `${base}:${thinking}` : base;
}

export function resolveModelFromAvailable<TModel extends RuntimeModelLike>(
  rawSpec: string,
  availableModels: readonly TModel[],
  fallbackThinking?: string,
): ModelMatchOutcome<TModel> {
  const trimmed = rawSpec.trim();
  if (!trimmed) {
    return {
      status: "not_found",
      query: "",
      available: availableModels.map((m) => canonicalModelId(m)),
    };
  }

  const parsed = parseModelSpec(trimmed, fallbackThinking);
  const queryLower = parsed.modelQuery.toLowerCase();

  const uniqueOrAmbiguous = (
    matches: TModel[],
  ): ModelMatchOutcome<TModel> | null => {
    if (matches.length === 1) {
      const hit = matches[0]!;
      return {
        status: "matched",
        model: hit,
        canonicalId: canonicalModelId(hit),
        ...(parsed.thinking ? { thinking: parsed.thinking } : {}),
      };
    }
    if (matches.length > 1) {
      return {
        status: "ambiguous",
        query: parsed.modelQuery,
        candidates: matches.map((m) => canonicalModelId(m)),
      };
    }
    return null;
  };

  const fullLower = trimmed.toLowerCase();
  const literalFullHit = uniqueOrAmbiguous(
    availableModels.filter(
      (m) =>
        canonicalModelId(m).toLowerCase() === fullLower ||
        m.id.toLowerCase() === fullLower,
    ),
  );
  if (literalFullHit) return literalFullHit;

  const exactCanonical = uniqueOrAmbiguous(
    availableModels.filter((m) => canonicalModelId(m).toLowerCase() === queryLower),
  );
  if (exactCanonical) return exactCanonical;

  const slashIdx = parsed.modelQuery.indexOf("/");
  if (slashIdx > 0) {
    const prov = parsed.modelQuery.slice(0, slashIdx).trim().toLowerCase();
    const restId = parsed.modelQuery.slice(slashIdx + 1).trim().toLowerCase();
    if (prov && restId) {
      const splitHit = uniqueOrAmbiguous(
        availableModels.filter(
          (m) => m.provider.toLowerCase() === prov && m.id.toLowerCase() === restId,
        ),
      );
      if (splitHit) return splitHit;
    }
  }

  const exactId = uniqueOrAmbiguous(
    availableModels.filter((m) => m.id.toLowerCase() === queryLower),
  );
  if (exactId) return exactId;

  const subMatches = availableModels.filter(
    (m) =>
      canonicalModelId(m).toLowerCase().includes(queryLower) ||
      m.id.toLowerCase().includes(queryLower) ||
      (typeof m.name === "string" && m.name.toLowerCase().includes(queryLower)),
  );
  const subHit = uniqueOrAmbiguous(subMatches);
  if (subHit) return subHit;

  return {
    status: "not_found",
    query: parsed.modelQuery,
    available: availableModels.map((m) => canonicalModelId(m)),
  };
}

export function readHostModelDefaults(agentDir?: string): HostModelDefaults {
  const modelThinkingLevels: Record<string, ThinkingLevel> = {};
  try {
    const raw = JSON.parse(readFileSync(settingsJsonPath(agentDir), "utf8")) as Record<
      string,
      unknown
    >;
    const provider =
      typeof raw.defaultProvider === "string" && raw.defaultProvider.trim()
        ? raw.defaultProvider.trim()
        : undefined;
    const id =
      typeof raw.defaultModel === "string" && raw.defaultModel.trim()
        ? raw.defaultModel.trim()
        : undefined;
    const defaultThinking =
      typeof raw.defaultThinkingLevel === "string" &&
      isThinkingLevel(raw.defaultThinkingLevel.toLowerCase())
        ? (raw.defaultThinkingLevel.toLowerCase() as ThinkingLevel)
        : undefined;
    if (raw.modelThinkingLevels && typeof raw.modelThinkingLevels === "object") {
      for (const [k, v] of Object.entries(raw.modelThinkingLevels as Record<string, unknown>)) {
        if (typeof v === "string" && isThinkingLevel(v.toLowerCase())) {
          modelThinkingLevels[k] = v.toLowerCase() as ThinkingLevel;
        }
      }
    }
    const canonicalId = provider && id ? `${provider}/${id}` : undefined;
    const perModelThinking = canonicalId ? modelThinkingLevels[canonicalId] : undefined;
    return {
      ...(provider ? { provider } : {}),
      ...(id ? { id } : {}),
      ...(canonicalId ? { canonicalId } : {}),
      ...(perModelThinking ?? defaultThinking
        ? { thinking: perModelThinking ?? defaultThinking }
        : {}),
      modelThinkingLevels,
    };
  } catch {
    return { modelThinkingLevels };
  }
}

export function listHostModels(agentDir?: string): HostModelInfo[] {
  const defaults = readHostModelDefaults(agentDir);
  const byCanonical = new Map<string, HostModelInfo>();

  try {
    const raw = JSON.parse(readFileSync(modelsJsonPath(agentDir), "utf8")) as {
      providers?: Record<string, { models?: unknown[] }>;
    };
    const providers = raw.providers && typeof raw.providers === "object" ? raw.providers : {};
    for (const [providerName, provObj] of Object.entries(providers)) {
      const provider = providerName.trim();
      if (!provider || !provObj || !Array.isArray(provObj.models)) continue;
      for (const item of provObj.models) {
        if (!item || typeof item !== "object") continue;
        const m = item as Record<string, unknown>;
        const id = typeof m.id === "string" ? m.id.trim() : "";
        if (!id) continue;
        const canonical = `${provider}/${id}`;
        const isDefault =
          !!defaults.provider &&
          !!defaults.id &&
          defaults.provider.toLowerCase() === provider.toLowerCase() &&
          defaults.id.toLowerCase() === id.toLowerCase();
        const configuredThinking =
          defaults.modelThinkingLevels[canonical] ?? (isDefault ? defaults.thinking : undefined);
        byCanonical.set(canonical.toLowerCase(), {
          provider,
          id,
          canonicalId: canonical,
          ...(typeof m.name === "string" ? { name: m.name } : {}),
          ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
          ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}),
          ...(configuredThinking ? { configuredThinking } : {}),
          isDefault,
        });
      }
    }
  } catch {}

  if (defaults.provider && defaults.id && defaults.canonicalId) {
    const key = defaults.canonicalId.toLowerCase();
    if (!byCanonical.has(key)) {
      byCanonical.set(key, {
        provider: defaults.provider,
        id: defaults.id,
        canonicalId: defaults.canonicalId,
        ...(defaults.thinking ? { configuredThinking: defaults.thinking } : {}),
        isDefault: true,
      });
    }
  }

  return [...byCanonical.values()];
}

export async function writeHostModelDefaults(
  target: { provider: string; id: string; thinking?: ThinkingLevel },
  agentDir?: string,
): Promise<HostModelDefaults> {
  const path = settingsJsonPath(agentDir);
  return withFileWriteLock(path, async () => {
    const existing = (await readStrictJsonObjectOrAbsent(path)) ?? {};
    await mkdir(dirname(path), { recursive: true });

    const canonical = `${target.provider}/${target.id}`;
    const next: Record<string, unknown> = {
      ...existing,
      defaultProvider: target.provider,
      defaultModel: target.id,
    };
    if (target.thinking) {
      next.defaultThinkingLevel = target.thinking;
      const prevMap =
        existing.modelThinkingLevels &&
        typeof existing.modelThinkingLevels === "object" &&
        !Array.isArray(existing.modelThinkingLevels)
          ? { ...(existing.modelThinkingLevels as Record<string, unknown>) }
          : {};
      prevMap[canonical] = target.thinking;
      next.modelThinkingLevels = prevMap;
    }

    const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    try {
      await writeFile(tmpPath, JSON.stringify(next, null, "  ") + "\n", "utf8");
      await rename(tmpPath, path);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
    return readHostModelDefaults(agentDir);
  });
}

interface FileStatStamp {
  mtimeMs: number;
  size: number;
}

function readStatStamp(path: string): FileStatStamp {
  try {
    const st = statSync(path);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return { mtimeMs: -1, size: -1 };
  }
}

function sameStamp(a: FileStatStamp | undefined, b: FileStatStamp): boolean {
  return !!a && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

export interface ModelRuntimeContextLike {
  model?: RuntimeModelLike;
  modelRegistry?: {
    refresh?: () => void;
    getAvailable?: () => RuntimeModelLike[];
  };
}

export interface ModelRuntimeApiLike {
  setModel?: (model: never) => Promise<boolean>;
  getThinkingLevel?: () => string;
  setThinkingLevel?: (level: never) => void;
}

export interface BaselineModelSnapshot {
  model: RuntimeModelLike;
  thinking?: ThinkingLevel;
}

export interface SessionModelRouter {
  syncOnSessionStart(ctx?: ModelRuntimeContextLike): void;
  onExternalModelSelect(model: RuntimeModelLike | undefined, ctx?: ModelRuntimeContextLike): void;
  getAvailableModels(ctx?: ModelRuntimeContextLike): RuntimeModelLike[];
  getActiveState(ctx?: ModelRuntimeContextLike): {
    activeModel?: RuntimeModelLike;
    activeThinking?: ThinkingLevel;
    baseline?: BaselineModelSnapshot;
    overrideActive: boolean;
    overrideSource?: "scope" | "persona";
  };
  switchGlobalModel(
    spec: string,
    ctx?: ModelRuntimeContextLike,
    opts?: { persistDefault?: boolean; allowUnlisted?: boolean },
  ): Promise<{
    ok: boolean;
    error?: string;
    model?: RuntimeModelLike;
    thinking?: ThinkingLevel;
    persisted: boolean;
  }>;
  ensureTurnModel(params: {
    scopeModel?: string | null;
    personaModel?: string;
    personaThinking?: string;
    ctx?: ModelRuntimeContextLike;
  }): Promise<{
    switched: boolean;
    source: "scope" | "persona" | "baseline" | "none";
    warning?: string;
  }>;
}

export function createSessionModelRouter(deps: {
  pi: ModelRuntimeApiLike;
  getAgentDir: () => string | undefined;
}): SessionModelRouter {
  let baseline: BaselineModelSnapshot | undefined;
  let activeModelMirror: RuntimeModelLike | undefined;
  let overrideActive = false;
  let overrideSource: "scope" | "persona" | undefined;
  let applyingInternalSwitch = false;
  let modelsStamp: FileStatStamp | undefined;
  let settingsStamp: FileStatStamp | undefined;

  const getCurrentThinking = (): ThinkingLevel | undefined => {
    try {
      const raw = deps.pi.getThinkingLevel?.();
      if (raw && isThinkingLevel(raw.toLowerCase())) {
        return raw.toLowerCase() as ThinkingLevel;
      }
    } catch {}
    return undefined;
  };

  const getAvailableModels = (ctx?: ModelRuntimeContextLike): RuntimeModelLike[] => {
    const mPath = modelsJsonPath(deps.getAgentDir());
    const nextStamp = readStatStamp(mPath);
    if (!sameStamp(modelsStamp, nextStamp)) {
      modelsStamp = nextStamp;
      try {
        ctx?.modelRegistry?.refresh?.();
      } catch {}
    }
    try {
      const fromCtx = ctx?.modelRegistry?.getAvailable?.();
      if (Array.isArray(fromCtx) && fromCtx.length > 0) {
        return fromCtx;
      }
    } catch {}
    return listHostModels(deps.getAgentDir());
  };

  const getCurrentModel = (ctx?: ModelRuntimeContextLike): RuntimeModelLike | undefined =>
    activeModelMirror ?? ctx?.model;

  const resolveFromDiskDefaults = (
    ctx?: ModelRuntimeContextLike,
  ): BaselineModelSnapshot | undefined => {
    const defaults = readHostModelDefaults(deps.getAgentDir());
    if (!defaults.canonicalId) return undefined;
    const available = getAvailableModels(ctx);
    const hit = resolveModelFromAvailable(defaults.canonicalId, available, defaults.thinking);
    if (hit.status === "matched") {
      return {
        model: hit.model,
        ...(hit.thinking ? { thinking: hit.thinking } : {}),
      };
    }
    if (defaults.provider && defaults.id) {
      return {
        model: { provider: defaults.provider, id: defaults.id },
        ...(defaults.thinking ? { thinking: defaults.thinking } : {}),
      };
    }
    return undefined;
  };

  const applyRuntimeTarget = async (
    target: BaselineModelSnapshot,
    ctx?: ModelRuntimeContextLike,
    opts?: { restoreUndefinedThinkingToOff?: boolean },
  ): Promise<boolean> => {
    let changed = false;
    const current = getCurrentModel(ctx);
    if (typeof deps.pi.setModel === "function" && !modelsMatch(current, target.model)) {
      applyingInternalSwitch = true;
      try {
        const ok = await deps.pi.setModel(target.model as never);
        if (ok === false) return false;
        activeModelMirror = target.model;
        changed = true;
      } finally {
        applyingInternalSwitch = false;
      }
    } else if (!current) {
      activeModelMirror = target.model;
    }

    if (typeof deps.pi.setThinkingLevel === "function") {
      const currThinking = getCurrentThinking();
      if (target.thinking) {
        if (currThinking !== target.thinking) {
          deps.pi.setThinkingLevel(target.thinking as never);
          changed = true;
        }
      } else if (
        opts?.restoreUndefinedThinkingToOff &&
        currThinking !== undefined &&
        currThinking !== "off"
      ) {
        deps.pi.setThinkingLevel("off" as never);
        changed = true;
      }
    }
    return changed;
  };

  return {
    syncOnSessionStart(ctx?: ModelRuntimeContextLike) {
      overrideActive = false;
      overrideSource = undefined;
      applyingInternalSwitch = false;
      modelsStamp = readStatStamp(modelsJsonPath(deps.getAgentDir()));
      settingsStamp = readStatStamp(settingsJsonPath(deps.getAgentDir()));
      activeModelMirror = ctx?.model;
      const diskBaseline = resolveFromDiskDefaults(ctx);
      if (ctx?.model) {
        baseline = {
          model: ctx.model,
          thinking: getCurrentThinking() ?? diskBaseline?.thinking,
        };
      } else {
        baseline = diskBaseline;
      }
    },

    onExternalModelSelect(model: RuntimeModelLike | undefined, _ctx?: ModelRuntimeContextLike) {
      if (!model) return;
      activeModelMirror = model;
      if (applyingInternalSwitch) return;
      baseline = {
        model,
        thinking: getCurrentThinking() ?? baseline?.thinking,
      };
      overrideActive = false;
      overrideSource = undefined;
    },

    getAvailableModels,

    getActiveState(ctx?: ModelRuntimeContextLike) {
      return {
        activeModel: getCurrentModel(ctx) ?? baseline?.model,
        activeThinking: getCurrentThinking() ?? baseline?.thinking,
        baseline: baseline ? { ...baseline } : undefined,
        overrideActive,
        ...(overrideActive && overrideSource ? { overrideSource } : {}),
      };
    },

    async switchGlobalModel(spec, ctx, opts) {
      const available = getAvailableModels(ctx);
      const outcome = resolveModelFromAvailable(spec, available);
      let targetModel: RuntimeModelLike | undefined;
      let targetThinking: ThinkingLevel | undefined;

      if (outcome.status === "matched") {
        targetModel = outcome.model;
        targetThinking = outcome.thinking;
      } else if (outcome.status === "ambiguous") {
        return {
          ok: false,
          error: `Ambiguous model "${outcome.query}". Candidates: ${outcome.candidates.join(", ")}`,
          persisted: false,
        };
      } else if (opts?.allowUnlisted) {
        const parsed = parseModelSpec(spec);
        const slash = parsed.modelQuery.indexOf("/");
        if (slash <= 0 || slash === parsed.modelQuery.length - 1) {
          return {
            ok: false,
            error: `Unlisted model "${parsed.modelQuery}" must specify "provider/modelId".`,
            persisted: false,
          };
        }
        targetModel = {
          provider: parsed.modelQuery.slice(0, slash).trim(),
          id: parsed.modelQuery.slice(slash + 1).trim(),
        };
        targetThinking = parsed.thinking;
      } else {
        const hint =
          outcome.available.length > 0 ? ` Available: ${outcome.available.join(", ")}` : "";
        return {
          ok: false,
          error: `Model not found: "${outcome.query}".${hint}`,
          persisted: false,
        };
      }

      if (typeof deps.pi.setModel === "function") {
        applyingInternalSwitch = true;
        try {
          const ok = await deps.pi.setModel(targetModel as never);
          if (ok === false) {
            return {
              ok: false,
              error: `Host Pi rejected model "${canonicalModelId(targetModel)}".`,
              persisted: false,
            };
          }
          activeModelMirror = targetModel;
        } finally {
          applyingInternalSwitch = false;
        }
      } else {
        activeModelMirror = targetModel;
      }

      if (targetThinking && typeof deps.pi.setThinkingLevel === "function") {
        deps.pi.setThinkingLevel(targetThinking as never);
      }

      baseline = {
        model: targetModel,
        thinking: targetThinking ?? getCurrentThinking() ?? baseline?.thinking,
      };
      overrideActive = false;
      overrideSource = undefined;

      let persisted = false;
      if (opts?.persistDefault !== false) {
        await writeHostModelDefaults(
          {
            provider: targetModel.provider,
            id: targetModel.id,
            thinking: baseline.thinking,
          },
          deps.getAgentDir(),
        );
        settingsStamp = readStatStamp(settingsJsonPath(deps.getAgentDir()));
        persisted = true;
      }

      return {
        ok: true,
        model: targetModel,
        thinking: baseline.thinking,
        persisted,
      };
    },

    async ensureTurnModel({ scopeModel, personaModel, personaThinking, ctx }) {
      const available = getAvailableModels(ctx);

      const sPath = settingsJsonPath(deps.getAgentDir());
      const nextSettingsStamp = readStatStamp(sPath);
      let diskBaselineChanged = false;
      if (!sameStamp(settingsStamp, nextSettingsStamp)) {
        const hadPriorStamp = settingsStamp !== undefined;
        settingsStamp = nextSettingsStamp;
        const fromDisk = resolveFromDiskDefaults(ctx);
        if (fromDisk && (hadPriorStamp || !baseline)) {
          baseline = fromDisk;
          diskBaselineChanged = hadPriorStamp;
        }
      }

      if (!overrideActive && !diskBaselineChanged) {
        const curr = ctx?.model ?? activeModelMirror;
        const currThink = getCurrentThinking();
        if (curr) {
          baseline = {
            model: curr,
            thinking: currThink ?? baseline?.thinking,
          };
          activeModelMirror = curr;
        }
      }

      let desiredSpec: string | undefined;
      let desiredFallbackThinking: string | undefined;
      let desiredSource: "scope" | "persona" | "baseline" = "baseline";

      if (scopeModel !== undefined) {
        if (scopeModel !== null && scopeModel.trim()) {
          desiredSpec = scopeModel.trim();
          desiredSource = "scope";
        } else {
          desiredSource = "baseline";
        }
      } else if (personaModel?.trim()) {
        desiredSpec = personaModel.trim();
        desiredFallbackThinking = personaThinking;
        desiredSource = "persona";
      }

      if (desiredSpec) {
        const outcome = resolveModelFromAvailable(
          desiredSpec,
          available,
          desiredFallbackThinking,
        );
        if (outcome.status !== "matched") {
          const reason =
            outcome.status === "ambiguous"
              ? `Ambiguous ${desiredSource} model "${desiredSpec}" (${outcome.candidates.join(", ")})`
              : `Unknown ${desiredSource} model "${desiredSpec}"`;
          return { switched: false, source: "none", warning: reason };
        }
        const switched = await applyRuntimeTarget(
          {
            model: outcome.model,
            thinking: outcome.thinking ?? baseline?.thinking,
          },
          ctx,
        );
        overrideActive = true;
        overrideSource = desiredSource;
        return { switched, source: desiredSource };
      }

      if ((overrideActive || diskBaselineChanged) && baseline) {
        const switched = await applyRuntimeTarget(baseline, ctx, {
          restoreUndefinedThinkingToOff: true,
        });
        overrideActive = false;
        overrideSource = undefined;
        return { switched, source: "baseline" };
      }

      overrideActive = false;
      overrideSource = undefined;
      return { switched: false, source: "none" };
    },
  };
}
