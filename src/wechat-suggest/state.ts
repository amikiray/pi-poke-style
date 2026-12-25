import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { loadPiWeChatModules } from "./runtime-loader.ts";

export interface StoredContextMessage {
  key: string;
  ts: number;
  role: "self" | "peer";
  kind: string;
  text: string;
}

export interface StoredCandidateEntry {
  text: string;
  ts: number;
}

export interface WeChatSuggestState {
  version: 1;
  sourceTarget: string;
  bootstrapped: boolean;
  afterSeq: number;
  seenKeys: string[];
  trunkLeafId: string | null;
  recentMessages: StoredContextMessage[];
  recentCandidates: string[];
  recentCandidateEntries?: StoredCandidateEntry[];
  lastDeliveredAt: number | null;
  lastError: string | null;
}

export interface MultiSourceSuggestState {
  version: 2;
  sources: Record<string, WeChatSuggestState>;
}

export const DEFAULT_RECENT_CANDIDATE_MAX_AGE_SEC = 2 * 3600;

const MAX_SEEN_KEYS = 256;
const SAFE_TARGET_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function createEmptyState(sourceTarget: string): WeChatSuggestState {
  return {
    version: 1,
    sourceTarget,
    bootstrapped: false,
    afterSeq: 0,
    seenKeys: [],
    trunkLeafId: null,
    recentMessages: [],
    recentCandidates: [],
    recentCandidateEntries: [],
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

function sanitizeCandidateEntries(
  rawEntries: unknown,
  rawStrings: unknown,
  fallbackTsSec: number,
  maxItems: number,
): StoredCandidateEntry[] {
  if (Array.isArray(rawEntries) && rawEntries.length > 0) {
    const parsed: StoredCandidateEntry[] = [];
    for (const item of rawEntries) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const text = typeof obj.text === "string" ? obj.text.trim() : "";
      if (!text) continue;
      const ts =
        typeof obj.ts === "number" && Number.isFinite(obj.ts) && obj.ts > 0
          ? Math.floor(obj.ts)
          : 0;
      parsed.push({ text, ts });
    }
    if (parsed.length > 0) {
      return maxItems > 0 ? parsed.slice(-maxItems) : parsed;
    }
  }
  if (!Array.isArray(rawStrings)) return [];
  const migrated = rawStrings
    .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
    .map((c) => ({ text: c.trim(), ts: fallbackTsSec > 0 ? Math.floor(fallbackTsSec) : 0 }));
  return maxItems > 0 ? migrated.slice(-maxItems) : migrated;
}

function parseSingleSourceRecord(
  raw: Record<string, unknown>,
  sourceTarget: string,
  limits: { contextWindowMessages?: number; recentCandidatesLimit?: number } = {},
): WeChatSuggestState {
  const seenKeys = Array.isArray(raw.seenKeys)
    ? raw.seenKeys
        .filter((k): k is string => typeof k === "string" && k.length > 0)
        .slice(-MAX_SEEN_KEYS)
    : [];
  const recentMessages = sanitizeContextMessages(
    raw.recentMessages,
    limits.contextWindowMessages ?? 16,
  );
  const lastDeliveredAt =
    typeof raw.lastDeliveredAt === "number" && Number.isFinite(raw.lastDeliveredAt)
      ? raw.lastDeliveredAt
      : null;
  const fallbackTsSec =
    lastDeliveredAt && lastDeliveredAt > 0
      ? Math.floor(lastDeliveredAt / 1000)
      : recentMessages[recentMessages.length - 1]?.ts ?? 0;
  const recentCandidateEntries = sanitizeCandidateEntries(
    raw.recentCandidateEntries,
    raw.recentCandidates,
    fallbackTsSec,
    limits.recentCandidatesLimit ?? 12,
  );
  const recentCandidates = recentCandidateEntries.map((e) => e.text);
  const trunkLeafId =
    typeof raw.trunkLeafId === "string" && raw.trunkLeafId.trim()
      ? raw.trunkLeafId.trim()
      : null;
  return {
    version: 1,
    sourceTarget,
    bootstrapped: Boolean(raw.bootstrapped),
    afterSeq:
      typeof raw.afterSeq === "number" && Number.isFinite(raw.afterSeq) && raw.afterSeq >= 0
        ? Math.floor(raw.afterSeq)
        : 0,
    seenKeys,
    trunkLeafId,
    recentMessages,
    recentCandidates,
    recentCandidateEntries,
    lastDeliveredAt,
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
  const tmpPath = `${stateFile}.tmp-${process.pid}-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2, 8)}`;
  const body = JSON.stringify(payload, null, 2) + "\n";
  try {
    await writeFile(tmpPath, body, { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, stateFile);
  } catch (err) {
    try {
      await unlink(tmpPath);
    } catch {}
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

export async function openSyncedCursorStore(opts: {
  cursorFile: string;
  agentDir?: string;
  states: Record<string, WeChatSuggestState>;
}) {
  const mods = await loadPiWeChatModules(opts.agentDir);
  const store = new mods.cursors.WeChatCursorStore({
    filePath: opts.cursorFile,
    agentDir: opts.agentDir,
  });

  for (const [target, st] of Object.entries(opts.states)) {
    const cur = store.get(target);
    if (!cur && (st.afterSeq > 0 || st.seenKeys.length > 0)) {
      const migrated = await store.advance(target, st.afterSeq, st.seenKeys);
      st.afterSeq = migrated.afterSeq;
      st.seenKeys = [...migrated.recentKeys];
    } else if (cur) {
      if (cur.afterSeq > st.afterSeq) {
        st.afterSeq = cur.afterSeq;
      }
      if (cur.afterSeq > 0) {
        st.bootstrapped = true;
      }
      for (const key of cur.recentKeys) {
        rememberSeenKey(st, key);
      }
    }
  }

  return store;
}

export function mergeReadOnlyCursorSnapshot(
  cursorFile: string,
  states: Record<string, WeChatSuggestState>,
): void {
  if (!cursorFile || !existsSync(cursorFile)) return;
  try {
    const raw = JSON.parse(readFileSync(cursorFile, "utf8")) as {
      targets?: Record<string, { afterSeq?: unknown; recentKeys?: unknown }>;
      chats?: Record<string, { afterSeq?: unknown; recentKeys?: unknown }>;
    };
    const chats = raw?.targets ?? raw?.chats;
    if (!chats || typeof chats !== "object") return;
    for (const [target, st] of Object.entries(states)) {
      const cur = chats[target] ?? chats[target.toLowerCase()];
      if (!cur || typeof cur !== "object") continue;
      if (typeof cur.afterSeq === "number" && Number.isFinite(cur.afterSeq) && cur.afterSeq > st.afterSeq) {
        st.afterSeq = Math.floor(cur.afterSeq);
      }
      if (st.afterSeq > 0) st.bootstrapped = true;
      if (Array.isArray(cur.recentKeys)) {
        for (const key of cur.recentKeys) {
          if (typeof key === "string") rememberSeenKey(st, key);
        }
      }
    }
  } catch {}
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
  tsSec = 0,
): void {
  if (maxItems <= 0) {
    state.recentCandidates = [];
    state.recentCandidateEntries = [];
    return;
  }
  const stamp = Number.isFinite(tsSec) && tsSec > 0 ? Math.floor(tsSec) : 0;
  if (
    !Array.isArray(state.recentCandidateEntries) ||
    state.recentCandidateEntries.length !== state.recentCandidates.length
  ) {
    state.recentCandidateEntries = state.recentCandidates
      .map((t) => t.trim())
      .filter(Boolean)
      .map((text) => ({ text, ts: 0 }));
    state.recentCandidates = state.recentCandidateEntries.map((e) => e.text);
  }
  for (const text of candidates) {
    const clean = text.trim();
    if (!clean) continue;
    state.recentCandidates.push(clean);
    state.recentCandidateEntries.push({ text: clean, ts: stamp });
  }
  if (state.recentCandidates.length > maxItems) {
    state.recentCandidates.splice(0, state.recentCandidates.length - maxItems);
  }
  if (state.recentCandidateEntries.length > maxItems) {
    state.recentCandidateEntries.splice(
      0,
      state.recentCandidateEntries.length - maxItems,
    );
  }
}

export function selectFreshRecentCandidates(opts: {
  recentCandidates?: readonly string[];
  recentCandidateEntries?: readonly StoredCandidateEntry[];
  anchorTsSec?: number;
  maxAgeSec?: number;
  sessionFloorTsSec?: number;
  dropUntimestamped?: boolean;
}): string[] {
  const anchorTsSec =
    typeof opts.anchorTsSec === "number" && Number.isFinite(opts.anchorTsSec) && opts.anchorTsSec > 0
      ? Math.floor(opts.anchorTsSec)
      : 0;
  const maxAgeSec =
    typeof opts.maxAgeSec === "number" && Number.isFinite(opts.maxAgeSec) && opts.maxAgeSec > 0
      ? Math.floor(opts.maxAgeSec)
      : DEFAULT_RECENT_CANDIDATE_MAX_AGE_SEC;
  const floorTsSec =
    typeof opts.sessionFloorTsSec === "number" &&
    Number.isFinite(opts.sessionFloorTsSec) &&
    opts.sessionFloorTsSec > 0
      ? Math.floor(opts.sessionFloorTsSec)
      : 0;

  if (Array.isArray(opts.recentCandidateEntries) && opts.recentCandidateEntries.length > 0) {
    const kept: string[] = [];
    for (const entry of opts.recentCandidateEntries) {
      const clean = (entry?.text ?? "").trim();
      if (!clean) continue;
      const entryTs =
        typeof entry.ts === "number" && Number.isFinite(entry.ts) && entry.ts > 0
          ? Math.floor(entry.ts)
          : 0;
      if (entryTs <= 0) {
        if (!opts.dropUntimestamped) kept.push(clean);
        continue;
      }
      if (anchorTsSec > 0 && anchorTsSec - entryTs > maxAgeSec) {
        continue;
      }
      if (floorTsSec > 0 && entryTs < floorTsSec - 5) {
        continue;
      }
      kept.push(clean);
    }
    return kept;
  }

  if (opts.dropUntimestamped) {
    return [];
  }
  return (opts.recentCandidates ?? []).map((c) => c.trim()).filter(Boolean);
}
