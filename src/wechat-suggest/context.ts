import type { StoredContextMessage } from "./state.ts";

export interface ContextBuildOptions {
  sourceDisplayName: string;
  recentMessages: readonly StoredContextMessage[];
  excludeKeys?: ReadonlySet<string>;
  anchorTsSec: number;
  timeZone?: string;
  sessionGapMinutes?: number;
  activeMaxMessages?: number;
  earlierMaxMessages?: number;
  earlierMaxAgeHours?: number;
  perMessageMaxChars?: number;
  contextMaxChars?: number;
}

export interface MergedContextTurn {
  role: "self" | "peer";
  startTs: number;
  endTs: number;
  text: string;
  messageCount: number;
}

export interface BuiltConversationContext {
  activeTurns: MergedContextTurn[];
  earlierTurns: MergedContextTurn[];
  gapSecondsBeforeActive: number | null;
  recentSelfReplies: string[];
  activePeerTexts: string[];
  renderedBlock: string;
}

const SAME_SPEAKER_MERGE_GAP_SEC = 120;

function formatDateParts(tsSec: number, timeZone?: string): {
  dateKey: string;
  mmdd: string;
  hhmm: string;
} {
  if (!Number.isFinite(tsSec) || tsSec <= 0) {
    return { dateKey: "", mmdd: "", hhmm: "" };
  }
  try {
    const d = new Date(tsSec * 1000);
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timeZone || undefined,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    const y = get("year");
    const m = get("month");
    const day = get("day");
    const rawH = get("hour");
    const h = rawH === "24" ? "00" : rawH.padStart(2, "0");
    const min = get("minute").padStart(2, "0");
    return {
      dateKey: y && m && day ? `${y}-${m}-${day}` : "",
      mmdd: m && day ? `${m}-${day}` : "",
      hhmm: h && min ? `${h}:${min}` : "",
    };
  } catch {
    return { dateKey: "", mmdd: "", hhmm: "" };
  }
}

export function formatContextTimestamp(
  tsSec: number,
  anchorTsSec: number,
  timeZone?: string,
): string {
  const cur = formatDateParts(tsSec, timeZone);
  if (!cur.hhmm) return "";
  const anchor = formatDateParts(anchorTsSec, timeZone);
  if (anchor.dateKey && cur.dateKey && cur.dateKey !== anchor.dateKey) {
    return `${cur.mmdd} ${cur.hhmm}`;
  }
  return cur.hhmm;
}

export function formatHumanDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.round(seconds / 3600);
  if (hours < 48) return `${hours} 小时`;
  const days = Math.round(seconds / 86400);
  return `${days} 天`;
}

function truncateClean(text: string, maxChars: number): string {
  const compact = text.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (compact.length <= maxChars) return compact;
  return compact.slice(0, Math.max(1, maxChars - 1)).trimEnd() + "…";
}

function mergeAdjacentSpeakerMessages(
  messages: readonly StoredContextMessage[],
  perMessageMaxChars: number,
): MergedContextTurn[] {
  const turns: MergedContextTurn[] = [];
  for (const msg of messages) {
    const cleaned = truncateClean(msg.text ?? "", perMessageMaxChars);
    if (!cleaned) continue;
    const prev = turns[turns.length - 1];
    const withinMergeWindow =
      prev &&
      prev.role === msg.role &&
      msg.ts > 0 &&
      prev.endTs > 0 &&
      msg.ts >= prev.endTs &&
      msg.ts - prev.endTs <= SAME_SPEAKER_MERGE_GAP_SEC &&
      prev.text.length + cleaned.length + 3 <= perMessageMaxChars;

    if (withinMergeWindow) {
      prev.text = `${prev.text} / ${cleaned}`;
      prev.endTs = msg.ts;
      prev.messageCount += 1;
    } else {
      turns.push({
        role: msg.role,
        startTs: msg.ts,
        endTs: msg.ts,
        text: cleaned,
        messageCount: 1,
      });
    }
  }
  return turns;
}

function trimTurnsToCharBudget(
  turns: MergedContextTurn[],
  budget: number,
): MergedContextTurn[] {
  if (budget <= 0 || turns.length === 0) return [];
  const kept: MergedContextTurn[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    const cost = turn.text.length + 24;
    if (kept.length > 0 && used + cost > budget) break;
    kept.push(turn);
    used += cost;
  }
  kept.reverse();
  return kept;
}

/**
 * Segment recent chat history into:
 *   1) Active ongoing thread (contiguous messages within `sessionGapMinutes` of the latest burst)
 *   2) Earlier ended session (compact background reference, capped by age and count)
 *
 * Also merges rapid consecutive same-speaker bubbles and enforces character budgets
 * so the newest turns always receive full attention.
 */
export function buildConversationContext(
  opts: ContextBuildOptions,
): BuiltConversationContext {
  const sessionGapSec = Math.max(60, (opts.sessionGapMinutes ?? 90) * 60);
  const activeMax = Math.max(0, opts.activeMaxMessages ?? 10);
  const earlierMax = Math.max(0, opts.earlierMaxMessages ?? 4);
  const earlierMaxAgeSec = Math.max(3600, (opts.earlierMaxAgeHours ?? 72) * 3600);
  const perMessageMaxChars = Math.max(40, opts.perMessageMaxChars ?? 280);
  const contextMaxChars = Math.max(200, opts.contextMaxChars ?? 2400);

  const filtered = opts.recentMessages
    .filter((m) => !opts.excludeKeys?.has(m.key) && Boolean((m.text ?? "").trim()))
    .sort((a, b) => a.ts - b.ts);

  if (filtered.length === 0) {
    return {
      activeTurns: [],
      earlierTurns: [],
      gapSecondsBeforeActive: null,
      recentSelfReplies: [],
      activePeerTexts: [],
      renderedBlock: "",
    };
  }

  const anchorTs =
    opts.anchorTsSec > 0
      ? opts.anchorTsSec
      : filtered[filtered.length - 1]!.ts;

  // Walk backwards from anchorTs to find where the active conversation session starts.
  const activeRaw: StoredContextMessage[] = [];
  let earlierEndIdx = filtered.length - 1;
  let nextTs = anchorTs;
  let gapSecondsBeforeActive: number | null = null;

  for (let i = filtered.length - 1; i >= 0; i--) {
    const msg = filtered[i]!;
    const gap = nextTs > 0 && msg.ts > 0 ? Math.max(0, nextTs - msg.ts) : 0;
    if (gap >= sessionGapSec) {
      gapSecondsBeforeActive = gap;
      earlierEndIdx = i;
      break;
    }
    activeRaw.push(msg);
    nextTs = msg.ts > 0 ? msg.ts : nextTs;
    earlierEndIdx = i - 1;
    if (activeRaw.length >= activeMax) {
      break;
    }
  }
  activeRaw.reverse();

  // Retain at most `earlierMax` messages from before an ACTUAL session gap (never
  // mislabel contiguous active messages trimmed by `activeMax` as an ended session).
  const earlierRaw: StoredContextMessage[] = [];
  if (gapSecondsBeforeActive !== null && earlierMax > 0 && earlierEndIdx >= 0) {
    for (let i = earlierEndIdx; i >= 0 && earlierRaw.length < earlierMax; i--) {
      const msg = filtered[i]!;
      if (anchorTs > 0 && msg.ts > 0 && anchorTs - msg.ts > earlierMaxAgeSec) {
        break;
      }
      earlierRaw.push(msg);
    }
    earlierRaw.reverse();
  }

  const activeMerged = mergeAdjacentSpeakerMessages(activeRaw, perMessageMaxChars);
  const earlierMerged = mergeAdjacentSpeakerMessages(earlierRaw, perMessageMaxChars);

  // Reserve at least 70% of character budget for the active ongoing thread.
  const activeBudget = Math.round(contextMaxChars * 0.75);
  const activeTurns = trimTurnsToCharBudget(activeMerged, activeBudget);
  const activeUsed = activeTurns.reduce((sum, t) => sum + t.text.length + 24, 0);
  const earlierBudget = Math.max(0, contextMaxChars - activeUsed);
  const earlierTurns = trimTurnsToCharBudget(earlierMerged, earlierBudget);

  const renderTurn = (turn: MergedContextTurn): string => {
    const stamp = formatContextTimestamp(turn.endTs || turn.startTs, anchorTs, opts.timeZone);
    const who = turn.role === "self" ? "我" : opts.sourceDisplayName;
    return `- ${stamp ? `[${stamp}] ` : ""}${who}: ${turn.text}`;
  };

  const lines: string[] = [];
  if (earlierTurns.length > 0) {
    lines.push(
      `Earlier conversation with ${opts.sourceDisplayName} (ended session — background reference only, do NOT revive ended topics):`,
    );
    for (const turn of earlierTurns) {
      lines.push(renderTurn(turn));
    }
    const gapLabel =
      gapSecondsBeforeActive !== null
        ? formatHumanDuration(gapSecondsBeforeActive)
        : "";
    lines.push(
      gapLabel
        ? `--- gap of ~${gapLabel} (new conversation) ---`
        : "--- earlier session ended ---",
    );
  }

  if (activeTurns.length > 0) {
    lines.push(
      `Active ongoing conversation with ${opts.sourceDisplayName} (oldest to newest — maintain topic continuity and match "我"'s real voice/vibe):`,
    );
    for (const turn of activeTurns) {
      lines.push(renderTurn(turn));
    }
  }

  const activeSelfReplies = activeTurns
    .filter((t) => t.role === "self")
    .map((t) => t.text)
    .slice(-5);
  const recentSelfReplies =
    activeSelfReplies.length > 0
      ? activeSelfReplies
      : earlierTurns
          .filter((t) => t.role === "self")
          .map((t) => t.text)
          .slice(-3);

  const activePeerTexts = activeTurns
    .filter((t) => t.role === "peer")
    .map((t) => t.text);

  return {
    activeTurns,
    earlierTurns,
    gapSecondsBeforeActive,
    recentSelfReplies,
    activePeerTexts,
    renderedBlock: lines.join("\n"),
  };
}
