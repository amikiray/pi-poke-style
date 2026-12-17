import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface StoredContextMessage {
  key: string;
  ts: number;
  role: "self" | "peer";
  kind: string;
  text: string;
}

export interface WeChatSuggestState {
  version: 1;
  sourceTarget: string;
  bootstrapped: boolean;
  afterSeq: number;
  seenKeys: string[];
  recentMessages: StoredContextMessage[];
  recentCandidates: string[];
  lastDeliveredAt: number | null;
  lastError: string | null;
}

export interface MultiSourceSuggestState {
  version: 2;
  sources: Record<string, WeChatSuggestState>;
}

const MAX_SEEN_KEYS = 256;
const SAFE_TARGET_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function createEmptyState(sourceTarget: string): WeChatSuggestState {
  return {
    version: 1,
    sourceTarget,
    bootstrapped: false,
    afterSeq: 0,
    seenKeys: [],
    recentMessages: [],
    recentCandidates: [],
    lastDeliveredAt: null,
    lastError: null,
  };
}

function sanitizeContextMessages(raw: unknown, maxItems: number): StoredContextMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: StoredContextMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const role = obj.role === "self" || obj.role === "peer" ? obj.role : null;
    const key = typeof obj.key === "string" ? obj.key : "";
    const text = typeof obj.text === "string" ? obj.text : "";
    const kind = typeof obj.kind === "string" ? obj.kind : "text";
    const ts = typeof obj.ts === "number" && Number.isFinite(obj.ts) ? obj.ts : 0;
    if (!role || !key) continue;
    out.push({ key, ts, role, kind, text });
  }
  return maxItems > 0 ? out.slice(-maxItems) : [];
}

function parseSingleSourceRecord(
  raw: Record<string, unknown>,
  sourceTarget: string,
  limits: { contextWindowMessages?: number; recentCandidatesLimit?: number } = {},
): WeChatSuggestState {
  const seenKeys = Array.isArray(raw.seenKeys)
    ? raw.seenKeys.filter((k): k is string => typeof k === "string" && k.length > 0).slice(-MAX_SEEN_KEYS)
    : [];
  const recentCandidates = Array.isArray(raw.recentCandidates)
    ? raw.recentCandidates
        .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
        .slice(-(limits.recentCandidatesLimit ?? 12))
    : [];
  return {
    version: 1,
    sourceTarget,
    bootstrapped: Boolean(raw.bootstrapped),
    afterSeq:
      typeof raw.afterSeq === "number" && Number.isFinite(raw.afterSeq) && raw.afterSeq >= 0
        ? Math.floor(raw.afterSeq)
        : 0,
    seenKeys,
    recentMessages: sanitizeContextMessages(raw.recentMessages, limits.contextWindowMessages ?? 14),
    recentCandidates,
    lastDeliveredAt:
      typeof raw.lastDeliveredAt === "number" && Number.isFinite(raw.lastDeliveredAt)
        ? raw.lastDeliveredAt
        : null,
    lastError: typeof raw.lastError === "string" ? raw.lastError : null,
  };
}

export function loadSuggestState(
  stateFile: string,
  sourceTarget: string,
  limits: { contextWindowMessages?: number; recentCandidatesLimit?: number } = {},
): WeChatSuggestState {
  if (!existsSync(stateFile)) {
    return createEmptyState(sourceTarget);
  }
  try {
    const raw = JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") {
      return createEmptyState(sourceTarget);
    }
    if (
      raw.version === 2 &&
      raw.sources &&
      typeof raw.sources === "object" &&
      !Array.isArray(raw.sources)
    ) {
      const entry = (raw.sources as Record<string, unknown>)[sourceTarget];
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        return parseSingleSourceRecord(entry as Record<string, unknown>, sourceTarget, limits);
      }
      return createEmptyState(sourceTarget);
    }
    if (raw.sourceTarget !== sourceTarget) {
      return createEmptyState(sourceTarget);
    }
    return parseSingleSourceRecord(raw, sourceTarget, limits);
  } catch {
    return createEmptyState(sourceTarget);
  }
}

export function loadMultiSuggestState(
  stateFile: string,
  sourceTargets: readonly string[],
  limits: { contextWindowMessages?: number; recentCandidatesLimit?: number } = {},
): MultiSourceSuggestState {
  const sources: Record<string, WeChatSuggestState> = {};
  for (const target of sourceTargets) {
    sources[target] = createEmptyState(target);
  }
  if (!existsSync(stateFile)) {
    return { version: 2, sources };
  }
  try {
    const raw = JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") {
      return { version: 2, sources };
    }
    if (
      raw.version === 2 &&
      raw.sources &&
      typeof raw.sources === "object" &&
      !Array.isArray(raw.sources)
    ) {
      for (const [k, entry] of Object.entries(raw.sources as Record<string, unknown>)) {
        if (!SAFE_TARGET_KEY_RE.test(k)) continue;
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        sources[k] = parseSingleSourceRecord(entry as Record<string, unknown>, k, limits);
      }
      return { version: 2, sources };
    }
    // Seamless v1 -> v2 migration: preserve legacy single-source state without losing cursor/context.
    if (typeof raw.sourceTarget === "string" && raw.sourceTarget.trim()) {
      const legacyTarget = raw.sourceTarget.trim();
      sources[legacyTarget] = parseSingleSourceRecord(raw, legacyTarget, limits);
    }
    return { version: 2, sources };
  } catch {
    return { version: 2, sources };
  }
}

async function atomicWriteJson0600(stateFile: string, payload: unknown): Promise<void> {
  const dir = dirname(stateFile);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${stateFile}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const body = JSON.stringify(payload, null, 2) + "\n";
  try {
    await writeFile(tmpPath, body, { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, stateFile);
  } catch (err) {
    try {
      await unlink(tmpPath);
    } catch {
      // Ignore cleanup errors on write failure.
    }
    throw err;
  }
}

export async function saveSuggestState(
  stateFile: string,
  state: WeChatSuggestState,
): Promise<void> {
  await atomicWriteJson0600(stateFile, state);
}

export async function saveMultiSuggestState(
  stateFile: string,
  store: MultiSourceSuggestState,
): Promise<void> {
  await atomicWriteJson0600(stateFile, store);
}

export function rememberSeenKey(state: WeChatSuggestState, key: string): boolean {
  if (!key) return false;
  if (state.seenKeys.includes(key)) return false;
  state.seenKeys.push(key);
  if (state.seenKeys.length > MAX_SEEN_KEYS) {
    state.seenKeys.splice(0, state.seenKeys.length - MAX_SEEN_KEYS);
  }
  return true;
}

export function appendContextMessage(
  state: WeChatSuggestState,
  msg: StoredContextMessage,
  maxItems: number,
): void {
  if (maxItems <= 0) {
    state.recentMessages = [];
    return;
  }
  const existingIdx = state.recentMessages.findIndex((m) => m.key === msg.key);
  if (existingIdx >= 0) {
    if (msg.text && msg.text.length > state.recentMessages[existingIdx]!.text.length) {
      state.recentMessages[existingIdx] = msg;
    }
    return;
  }
  state.recentMessages.push(msg);
  if (state.recentMessages.length > maxItems) {
    state.recentMessages.splice(0, state.recentMessages.length - maxItems);
  }
}

export function appendRecentCandidates(
  state: WeChatSuggestState,
  candidates: readonly string[],
  maxItems: number,
): void {
  if (maxItems <= 0) {
    state.recentCandidates = [];
    return;
  }
  for (const text of candidates) {
    const clean = text.trim();
    if (!clean) continue;
    state.recentCandidates.push(clean);
  }
  if (state.recentCandidates.length > maxItems) {
    state.recentCandidates.splice(0, state.recentCandidates.length - maxItems);
  }
}
