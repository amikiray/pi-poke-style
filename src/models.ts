import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  atomicWriteFile,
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

  const normalizedFallback =
    fallbackThinking && isThinkingLevel(fallbackThinking.toLowerCase())
      ? (fallbackThinking.toLowerCase() as ThinkingLevel)
      : undefined;
  const parsed = parseModelSpec(trimmed, fallbackThinking);
  const queryLower = parsed.modelQuery.toLowerCase();

  const uniqueOrAmbiguous = (
    matches: TModel[],
    thinking: ThinkingLevel | undefined,
  ): ModelMatchOutcome<TModel> | null => {
    if (matches.length === 1) {
      const hit = matches[0]!;
      return {
        status: "matched",
        model: hit,
        canonicalId: canonicalModelId(hit),
        ...(thinking ? { thinking } : {}),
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
  // Literal match against a model whose actual id ends in `:<level>` must not attach a bogus thinking suffix.
  const literalFullHit = uniqueOrAmbiguous(
    availableModels.filter(
      (m) =>
        canonicalModelId(m).toLowerCase() === fullLower ||
        m.id.toLowerCase() === fullLower,
    ),
    normalizedFallback,
  );
  if (literalFullHit) return literalFullHit;

  const exactCanonical = uniqueOrAmbiguous(
    availableModels.filter((m) => canonicalModelId(m).toLowerCase() === queryLower),
    parsed.thinking,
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
        parsed.thinking,
      );
      if (splitHit) return splitHit;
    }
  }

  const exactId = uniqueOrAmbiguous(
    availableModels.filter((m) => m.id.toLowerCase() === queryLower),
    parsed.thinking,
  );
  if (exactId) return exactId;

  const subMatches = availableModels.filter(
    (m) =>
      canonicalModelId(m).toLowerCase().includes(queryLower) ||
      m.id.toLowerCase().includes(queryLower) ||
      (typeof m.name === "string" && m.name.toLowerCase().includes(queryLower)),
  );
  const subHit = uniqueOrAmbiguous(subMatches, parsed.thinking);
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

  return [...byCanonical.values()];
}

export async function writeHostModelDefaults(
  target: { provider: string; id: string; thinking?: ThinkingLevel },
  agentDir?: string,
): Promise<HostModelDefaults> {
  const path = settingsJsonPath(agentDir);
  return withFileWriteLock(path, async () => {
    const existing = (await readStrictJsonObjectOrAbsent(path)) ?? {};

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

    await atomicWriteFile(path, JSON.stringify(next, null, "  ") + "\n");
    return readHostModelDefaults(agentDir);
  });
}

interface FileStatStamp {
  ino: number;
  ctimeMs: number;
  mtimeMs: number;
  size: number;
}

function readStatStamp(path: string): FileStatStamp {
  try {
    const st = statSync(path);
    return {
      ino: Number(st.ino),
      ctimeMs: st.ctimeMs,
      mtimeMs: st.mtimeMs,
      size: st.size,
    };
  } catch {
    return { ino: -1, ctimeMs: -1, mtimeMs: -1, size: -1 };
  }
}

function sameStamp(a: FileStatStamp | undefined, b: FileStatStamp): boolean {
  return (
    !!a &&
    a.ino === b.ino &&
    a.ctimeMs === b.ctimeMs &&
    a.mtimeMs === b.mtimeMs &&
    a.size === b.size
  );
}

export interface ModelRuntimeContextLike {
  model?: RuntimeModelLike;
  modelRegistry?: {
    refresh?: (options?: { allowNetwork?: boolean }) => void | Promise<unknown>;
    getAvailable?: () => RuntimeModelLike[];
    find?: (provider: string, modelId: string) => RuntimeModelLike | undefined;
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
  syncOnSessionStart(ctx?: ModelRuntimeContextLike): Promise<{ warning?: string }>;
  onExternalModelSelect(model: RuntimeModelLike | undefined, ctx?: ModelRuntimeContextLike): void;
  getAvailableModels(ctx?: ModelRuntimeContextLike): RuntimeModelLike[];
  refreshAvailableModels(ctx?: ModelRuntimeContextLike): Promise<RuntimeModelLike[]>;
  getActiveState(ctx?: ModelRuntimeContextLike): {
    activeModel?: RuntimeModelLike;
    activeThinking?: ThinkingLevel;
    baseline?: BaselineModelSnapshot;
    overrideActive: boolean;
    overrideSource?: "scope" | "persona";
    warning?: string;
  };
  switchGlobalModel(
    spec: string,
    ctx?: ModelRuntimeContextLike,
    opts?: { persistDefault?: boolean; allowUnlisted?: boolean; deferApply?: boolean },
  ): Promise<{
    ok: boolean;
    error?: string;
    model?: RuntimeModelLike;
    thinking?: ThinkingLevel;
    persisted: boolean;
    stagedForNextTurn?: boolean;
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

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return !!value && typeof (value as { then?: unknown }).then === "function";
}

export function createSessionModelRouter(deps: {
  pi: ModelRuntimeApiLike;
  getAgentDir: () => string | undefined;
}): SessionModelRouter {
  let baseline: BaselineModelSnapshot | undefined;
  let stagedBaseline: BaselineModelSnapshot | undefined;
  let baselinePendingApply = false;
  let activeModelMirror: RuntimeModelLike | undefined;
  let overrideActive = false;
  let overrideSource: "scope" | "persona" | undefined;
  let internalSwitchDepth = 0;
  let routerQueue: Promise<unknown> = Promise.resolve();
  let modelsStamp: FileStatStamp | undefined = readStatStamp(
    modelsJsonPath(deps.getAgentDir()),
  );
  let settingsStamp: FileStatStamp | undefined;
  let diskDefaultWarning: string | undefined;
  let turnModelWarning: string | undefined;
  let pendingDiskDefault = false;
  let modelsRefreshPromise: Promise<void> | undefined;

  const serializeSwitch = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = routerQueue.then(fn, fn);
    routerQueue = next.catch(() => {});
    return next;
  };

  const composeWarning = (): string | undefined => {
    if (diskDefaultWarning && turnModelWarning) {
      return `${diskDefaultWarning}; ${turnModelWarning}`;
    }
    return diskDefaultWarning ?? turnModelWarning;
  };

  const getCurrentThinking = (): ThinkingLevel | undefined => {
    try {
      const raw = deps.pi.getThinkingLevel?.();
      if (raw && isThinkingLevel(raw.toLowerCase())) {
        return raw.toLowerCase() as ThinkingLevel;
      }
    } catch {}
    return undefined;
  };

  const refreshModelsIfChanged = (ctx?: ModelRuntimeContextLike): Promise<void> => {
    const registry = ctx?.modelRegistry;
    const refreshFn = registry?.refresh;
    if (typeof refreshFn !== "function") {
      return modelsRefreshPromise ?? Promise.resolve();
    }

    const mPath = modelsJsonPath(deps.getAgentDir());
    if (modelsRefreshPromise) {
      const chained = modelsRefreshPromise.then(async () => {
        for (let pass = 0; pass < 2; pass++) {
          const latestStamp = readStatStamp(mPath);
          if (sameStamp(modelsStamp, latestStamp)) return;
          try {
            await refreshFn.call(registry, { allowNetwork: false });
            modelsStamp = latestStamp;
          } catch {
            return;
          }
        }
      });
      modelsRefreshPromise = chained;
      void chained.then(() => {
        if (modelsRefreshPromise === chained) modelsRefreshPromise = undefined;
      });
      return chained;
    }

    const targetStamp = readStatStamp(mPath);
    if (sameStamp(modelsStamp, targetStamp)) {
      return Promise.resolve();
    }

    let pending: unknown;
    try {
      pending = refreshFn.call(registry, { allowNetwork: false });
    } catch {
      return Promise.resolve();
    }

    if (!isPromiseLike(pending)) {
      modelsStamp = targetStamp;
      return Promise.resolve();
    }

    const run = Promise.resolve(pending).then(
      async () => {
        modelsStamp = targetStamp;
        for (let pass = 0; pass < 2; pass++) {
          const latestStamp = readStatStamp(mPath);
          if (sameStamp(modelsStamp, latestStamp)) return;
          try {
            await refreshFn.call(registry, { allowNetwork: false });
            modelsStamp = latestStamp;
          } catch {
            return;
          }
        }
      },
      () => undefined,
    );
    modelsRefreshPromise = run;
    void run.then(() => {
      if (modelsRefreshPromise === run) modelsRefreshPromise = undefined;
    });
    return run;
  };

  const readAvailableModels = (ctx?: ModelRuntimeContextLike): RuntimeModelLike[] => {
    try {
      const fromCtx = ctx?.modelRegistry?.getAvailable?.();
      if (Array.isArray(fromCtx)) return fromCtx;
    } catch {}
    return listHostModels(deps.getAgentDir());
  };

  const getAvailableModels = (ctx?: ModelRuntimeContextLike): RuntimeModelLike[] => {
    void refreshModelsIfChanged(ctx);
    return readAvailableModels(ctx);
  };

  const refreshAvailableModels = async (
    ctx?: ModelRuntimeContextLike,
  ): Promise<RuntimeModelLike[]> => {
    await refreshModelsIfChanged(ctx);
    return readAvailableModels(ctx);
  };

  const getCurrentModel = (ctx?: ModelRuntimeContextLike): RuntimeModelLike | undefined =>
    activeModelMirror ?? ctx?.model;

  const resolveFromDiskDefaults = (
    available: readonly RuntimeModelLike[],
  ): { baseline?: BaselineModelSnapshot; warning?: string } => {
    const defaults = readHostModelDefaults(deps.getAgentDir());
    if (!defaults.canonicalId) return {};
    const hit = resolveModelFromAvailable(defaults.canonicalId, available, defaults.thinking);
    if (hit.status === "matched") {
      return {
        baseline: {
          model: hit.model,
          ...(hit.thinking ? { thinking: hit.thinking } : {}),
        },
      };
    }
    return {
      warning: `Default model "${defaults.canonicalId}" is not available in the host registry; check models.json and provider auth. Keeping the current model.`,
    };
  };

  const applyRuntimeTarget = async (
    target: BaselineModelSnapshot,
    ctx?: ModelRuntimeContextLike,
    opts?: { restoreUndefinedThinkingToOff?: boolean },
  ): Promise<{ ok: boolean; changed: boolean; error?: string }> => {
    let changed = false;
    const current = getCurrentModel(ctx);
    if (typeof deps.pi.setModel === "function" && !modelsMatch(current, target.model)) {
      internalSwitchDepth++;
      try {
        const ok = await deps.pi.setModel(target.model as never);
        if (ok === false) {
          return {
            ok: false,
            changed: false,
            error: `Host Pi rejected model "${canonicalModelId(target.model)}".`,
          };
        }
        activeModelMirror = target.model;
        changed = true;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          changed: false,
          error: `Host Pi rejected model "${canonicalModelId(target.model)}": ${reason}`,
        };
      } finally {
        internalSwitchDepth = Math.max(0, internalSwitchDepth - 1);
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
    return { ok: true, changed };
  };

  return {
    async syncOnSessionStart(ctx?: ModelRuntimeContextLike) {
      return serializeSwitch(async () => {
        overrideActive = false;
        overrideSource = undefined;
        internalSwitchDepth = 0;
        stagedBaseline = undefined;
        baselinePendingApply = false;
        turnModelWarning = undefined;
        const available = await refreshAvailableModels(ctx);
        settingsStamp = readStatStamp(settingsJsonPath(deps.getAgentDir()));
        activeModelMirror = ctx?.model;
        const diskResult = resolveFromDiskDefaults(available);
        diskDefaultWarning = diskResult.warning;
        pendingDiskDefault = Boolean(diskResult.warning);
        if (ctx?.model) {
          baseline = {
            model: ctx.model,
            thinking: getCurrentThinking() ?? diskResult.baseline?.thinking,
          };
        } else {
          baseline = diskResult.baseline;
        }
        const warning = composeWarning();
        return warning ? { warning } : {};
      });
    },

    onExternalModelSelect(model: RuntimeModelLike | undefined, _ctx?: ModelRuntimeContextLike) {
      if (!model) return;
      activeModelMirror = model;
      if (internalSwitchDepth > 0) return;
      baseline = {
        model,
        thinking: getCurrentThinking() ?? baseline?.thinking,
      };
      overrideActive = false;
      overrideSource = undefined;
      stagedBaseline = undefined;
      baselinePendingApply = false;
      diskDefaultWarning = undefined;
      turnModelWarning = undefined;
      pendingDiskDefault = false;
    },

    getAvailableModels,

    refreshAvailableModels,

    getActiveState(ctx?: ModelRuntimeContextLike) {
      const warning = composeWarning();
      return {
        activeModel: getCurrentModel(ctx) ?? baseline?.model,
        activeThinking: getCurrentThinking() ?? baseline?.thinking,
        baseline: baseline ? { ...baseline } : undefined,
        overrideActive,
        ...(overrideActive && overrideSource ? { overrideSource } : {}),
        ...(warning ? { warning } : {}),
      };
    },

    switchGlobalModel(spec, ctx, opts) {
      return serializeSwitch(async () => {
        const available = await refreshAvailableModels(ctx);
        const hasAuthoritativeRegistry =
          typeof ctx?.modelRegistry?.getAvailable === "function";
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
          const provider = parsed.modelQuery.slice(0, slash).trim();
          const id = parsed.modelQuery.slice(slash + 1).trim();
          const registered = ctx?.modelRegistry?.find?.(provider, id);
          if (registered) {
            targetModel = registered;
          } else if (
            hasAuthoritativeRegistry &&
            typeof deps.pi.setModel === "function"
          ) {
            return {
              ok: false,
              error: `Model "${provider}/${id}" is not available in the host registry; check models.json and provider auth.`,
              persisted: false,
            };
          } else {
            targetModel = { provider, id };
          }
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

        if (opts?.deferApply) {
          const resolvedThinking =
            targetThinking ?? baseline?.thinking ?? (overrideActive ? undefined : getCurrentThinking());
          stagedBaseline = {
            model: targetModel,
            ...(resolvedThinking ? { thinking: resolvedThinking } : {}),
          };
          baselinePendingApply = true;
          diskDefaultWarning = undefined;
          pendingDiskDefault = false;

          let persisted = false;
          if (opts.persistDefault !== false) {
            await writeHostModelDefaults(
              {
                provider: targetModel.provider,
                id: targetModel.id,
                thinking: targetThinking,
              },
              deps.getAgentDir(),
            );
            settingsStamp = readStatStamp(settingsJsonPath(deps.getAgentDir()));
            persisted = true;
          }

          return {
            ok: true,
            stagedForNextTurn: true,
            model: targetModel,
            thinking: targetThinking ?? resolvedThinking,
            persisted,
          };
        }

        const nextThinking =
          targetThinking ?? (overrideActive ? baseline?.thinking : getCurrentThinking() ?? baseline?.thinking);

        if (typeof deps.pi.setModel === "function") {
          internalSwitchDepth++;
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
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            return {
              ok: false,
              error: `Host Pi rejected model "${canonicalModelId(targetModel)}": ${reason}`,
              persisted: false,
            };
          } finally {
            internalSwitchDepth = Math.max(0, internalSwitchDepth - 1);
          }
        } else {
          activeModelMirror = targetModel;
        }

        if (typeof deps.pi.setThinkingLevel === "function") {
          if (nextThinking) {
            deps.pi.setThinkingLevel(nextThinking as never);
          } else if (overrideActive) {
            deps.pi.setThinkingLevel("off" as never);
          }
        }

        baseline = {
          model: targetModel,
          ...(nextThinking ? { thinking: nextThinking } : {}),
        };
        stagedBaseline = undefined;
        baselinePendingApply = false;
        overrideActive = false;
        overrideSource = undefined;
        diskDefaultWarning = undefined;
        turnModelWarning = undefined;
        pendingDiskDefault = false;

        let persisted = false;
        if (opts?.persistDefault !== false) {
          await writeHostModelDefaults(
            {
              provider: targetModel.provider,
              id: targetModel.id,
              thinking: targetThinking ?? baseline.thinking,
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
      });
    },

    ensureTurnModel({ scopeModel, personaModel, personaThinking, ctx }) {
      return serializeSwitch(async () => {
        const available = await refreshAvailableModels(ctx);

        const sPath = settingsJsonPath(deps.getAgentDir());
        const nextSettingsStamp = readStatStamp(sPath);
        const settingsChanged = !sameStamp(settingsStamp, nextSettingsStamp);
        let diskBaselineChanged = baselinePendingApply;

        if (settingsChanged) {
          stagedBaseline = undefined;
          const hadPriorStamp = settingsStamp !== undefined;
          settingsStamp = nextSettingsStamp;
          const fromDisk = resolveFromDiskDefaults(available);
          diskDefaultWarning = fromDisk.warning;
          pendingDiskDefault = Boolean(fromDisk.warning);
          if (fromDisk.baseline && (hadPriorStamp || !baseline)) {
            baseline = fromDisk.baseline;
            if (hadPriorStamp) {
              diskBaselineChanged = true;
              baselinePendingApply = true;
            }
          }
        } else if (stagedBaseline) {
          baseline = stagedBaseline;
          stagedBaseline = undefined;
          diskBaselineChanged = true;
          baselinePendingApply = true;
        } else if (pendingDiskDefault) {
          const fromDisk = resolveFromDiskDefaults(available);
          diskDefaultWarning = fromDisk.warning;
          pendingDiskDefault = Boolean(fromDisk.warning);
          if (fromDisk.baseline) {
            baseline = fromDisk.baseline;
            diskBaselineChanged = true;
            baselinePendingApply = true;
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
            turnModelWarning =
              outcome.status === "ambiguous"
                ? `Ambiguous ${desiredSource} model "${desiredSpec}" (${outcome.candidates.join(", ")})`
                : `Unknown ${desiredSource} model "${desiredSpec}"`;
            const warning = composeWarning();
            return {
              switched: false,
              source: "none",
              ...(warning ? { warning } : {}),
            };
          }
          const applied = await applyRuntimeTarget(
            {
              model: outcome.model,
              thinking: outcome.thinking ?? baseline?.thinking,
            },
            ctx,
          );
          if (!applied.ok) {
            turnModelWarning = applied.error;
            const warning = composeWarning();
            return {
              switched: false,
              source: "none",
              ...(warning ? { warning } : {}),
            };
          }
          turnModelWarning = undefined;
          overrideActive = true;
          overrideSource = desiredSource === "baseline" ? undefined : desiredSource;
          const warning = composeWarning();
          return {
            switched: applied.changed,
            source: desiredSource,
            ...(warning ? { warning } : {}),
          };
        }

        if ((overrideActive || diskBaselineChanged) && baseline) {
          const applied = await applyRuntimeTarget(baseline, ctx, {
            restoreUndefinedThinkingToOff: true,
          });
          if (!applied.ok) {
            turnModelWarning = applied.error;
            if (diskBaselineChanged && !overrideActive) {
              baselinePendingApply = false;
              const curr = ctx?.model ?? activeModelMirror;
              if (curr) {
                baseline = {
                  model: curr,
                  thinking: getCurrentThinking() ?? baseline.thinking,
                };
              }
            }
            const warning = composeWarning();
            return {
              switched: false,
              source: "none",
              ...(warning ? { warning } : {}),
            };
          }
          turnModelWarning = undefined;
          overrideActive = false;
          overrideSource = undefined;
          baselinePendingApply = false;
          const warning = composeWarning();
          return {
            switched: applied.changed,
            source: "baseline",
            ...(warning ? { warning } : {}),
          };
        }

        turnModelWarning = undefined;
        overrideActive = false;
        overrideSource = undefined;
        const warning = composeWarning();
        return {
          switched: false,
          source: "none",
          ...(warning ? { warning } : {}),
        };
      });
    },
  };
}
