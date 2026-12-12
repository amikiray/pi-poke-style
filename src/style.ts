import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeUserStyle, formatStyleHints, type UserStyleFeatures } from "./analyze.ts";
import { formatLintFeedback, type LintIssue } from "./lint.ts";
import {
  formatPersonaBlock,
  resolvePersona,
  type Persona,
  type PersonaLookupOptions,
} from "./personas.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(HERE, "..");

const TELEGRAM_HEADER_RE = /^\[telegram(?:\|[^\]]*)?\]/i;
const TELEGRAM_FOLDED_CURRENT_MARKER = "\n\nCurrent Telegram message:";
const TELEGRAM_TRAILER_BLOCK_RE =
  /(?:^|\n\n)\[(?:attachments|outputs|reply|forward|voice|time|guest)(?:\|[^\]]*)?\](?=[\s\n]|$)/i;
const TELEGRAM_REPLY_TRAILER_RE = /^(?:\n\n)?\[reply(?:\]|\|)/i;
const TELEGRAM_TIME_BLOCK_RE =
  /(?:^|\n\n)\[time\]\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d{2})(?::\d{2})?\s+([A-Za-z0-9_./+-]+)[ \t]*(?=\n\n|$)/i;

let cachedGuide: { path: string; mtimeMs: number; size: number; content: string } | null = null;

function readPackageFileCached(name: string): string {
  const candidates = [join(PKG_ROOT, name), join(HERE, name)];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const st = statSync(path);
      if (
        cachedGuide &&
        cachedGuide.path === path &&
        cachedGuide.mtimeMs === st.mtimeMs &&
        cachedGuide.size === st.size
      ) {
        return cachedGuide.content;
      }
      const content = readFileSync(path, "utf8").trim();
      cachedGuide = { path, mtimeMs: st.mtimeMs, size: st.size, content };
      return content;
    } catch {
      continue;
    }
  }
  return "";
}

export function loadStyleGuide(): string {
  return readPackageFileCached("poke-style.md");
}

export interface ParsedTelegramTime {
  date: string;
  hour: number;
  minute: number;
  timeZone: string;
}

export function isTelegramPrompt(prompt: string | undefined): boolean {
  return !!prompt && TELEGRAM_HEADER_RE.test(prompt.trimStart());
}

export function stripTelegramEnvelope(prompt: string | undefined): string {
  if (!prompt) return "";
  const normalized = prompt.replace(/\r\n/g, "\n");
  const trimmedStart = normalized.trimStart();
  if (!TELEGRAM_HEADER_RE.test(trimmedStart)) {
    return normalized.trim();
  }
  let body = trimmedStart.replace(/^\[telegram(?:\|[^\]]*)?\][ \t]*/i, "");
  const foldedIdx = body.lastIndexOf(TELEGRAM_FOLDED_CURRENT_MARKER);
  if (foldedIdx !== -1) {
    body = body.slice(foldedIdx + TELEGRAM_FOLDED_CURRENT_MARKER.length);
    if (body.startsWith("\n")) body = body.slice(1);
  }
  const trailerMatch = TELEGRAM_TRAILER_BLOCK_RE.exec(body);
  if (trailerMatch) {
    const head = body.slice(0, trailerMatch.index).trim();
    const tail = body.slice(trailerMatch.index);
    if (head === "_" && TELEGRAM_REPLY_TRAILER_RE.test(tail)) {
      return "";
    }
    return head;
  }
  return body.trim();
}

export function extractTelegramTime(prompt: string | undefined): ParsedTelegramTime | undefined {
  if (!prompt || !isTelegramPrompt(prompt)) return undefined;
  const normalized = prompt.replace(/\r\n/g, "\n");
  const m = TELEGRAM_TIME_BLOCK_RE.exec(normalized);
  if (!m) return undefined;
  const hour = Number(m[2]);
  const minute = Number(m[3]);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return undefined;
  return {
    date: m[1]!,
    hour,
    minute,
    timeZone: m[4]!,
  };
}

function timeOfDayBucket(hour: number, minute: number): string {
  if (hour >= 22 || hour < 4) return "late night / 深夜熬夜时段（宵夜点）";
  if (hour < 6) return "pre-dawn / 凌晨";
  if (hour < 9) return "early morning / 早上";
  if (hour < 11 || (hour === 11 && minute < 30)) return "morning / 上午";
  if (hour < 14) return "midday / 中午";
  if (hour < 18) return "afternoon / 下午";
  return "evening / 晚上";
}

function weekdayForIsoDate(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return "";
  const utcMidday = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0));
  return new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" }).format(utcMidday);
}

export function formatLocalTimeContext(opts: {
  prompt?: string;
  now?: Date;
  timeZone?: string;
} = {}): { line: string; timeZone: string } {
  const fromPrompt = extractTelegramTime(opts.prompt);
  if (fromPrompt) {
    const hh = String(fromPrompt.hour).padStart(2, "0");
    const mm = String(fromPrompt.minute).padStart(2, "0");
    const weekday = weekdayForIsoDate(fromPrompt.date);
    const period = timeOfDayBucket(fromPrompt.hour, fromPrompt.minute);
    const dayPart = weekday ? `${weekday}, ${period}` : period;
    return {
      line: `${fromPrompt.date} ${hh}:${mm} (${dayPart})`,
      timeZone: fromPrompt.timeZone,
    };
  }

  const now = opts.now ?? new Date();
  const fallbackTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  let tz = opts.timeZone || fallbackTz;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      weekday: "long",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
  } catch {
    tz = fallbackTz;
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      weekday: "long",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const year = get("year");
  const month = get("month");
  const day = get("day");
  const rawHour = get("hour");
  const hh = rawHour === "24" ? "00" : rawHour.padStart(2, "0");
  const mm = get("minute").padStart(2, "0");
  const weekday = get("weekday");
  const period = timeOfDayBucket(Number(hh), Number(mm));
  const dayPart = weekday ? `${weekday}, ${period}` : period;
  return {
    line: `${year}-${month}-${day} ${hh}:${mm} (${dayPart})`,
    timeZone: tz,
  };
}

export function buildStyleSection(opts: {
  persona?: string | Persona | null;
  personaLookup?: PersonaLookupOptions;
  features?: UserStyleFeatures;
  previousIssues?: LintIssue[];
  telegram?: boolean;
  localTime?: string;
}): string {
  const guide = loadStyleGuide();
  const parts: string[] = [];

  const resolvedPersona: Persona | null =
    opts.persona && typeof opts.persona === "object"
      ? opts.persona
      : typeof opts.persona === "string"
        ? resolvePersona(opts.persona, opts.personaLookup)
        : null;

  if (resolvedPersona) {
    parts.push(formatPersonaBlock(resolvedPersona));
    parts.push("");
  }

  if (guide) {
    parts.push(guide);
  } else {
    parts.push(
      "Sound like a witty, warm friend texting rather than a traditional chatbot. Never output preamble or postamble.",
    );
  }

  if (opts.localTime) {
    parts.push(`\nCurrent local time: ${opts.localTime}`);
  }

  if (opts.features) {
    parts.push("\n" + formatStyleHints(opts.features));
  }

  if (opts.previousIssues && opts.previousIssues.length > 0) {
    parts.push("\n" + formatLintFeedback(opts.previousIssues));
  }

  if (opts.telegram) {
    parts.push(
      [
        "",
        "Telegram delivery notes:",
        "- Plain assistant text is delivered straight to the active Telegram chat automatically; for normal conversation or Q&A, reply directly without reading `telegram-bridge` or other Telegram Skills first. Load a Telegram Skill only when the turn actually needs files/media (`telegram_attach`), inline buttons, threads, channels, or visual/control surfaces.",
        "- Separate short conversational thoughts with a blank line; each blank-line block becomes its own message bubble (1 brief bubble for a greeting, or 2–3 crisp one-sentence bubbles of ~5–25 Chinese chars for casual banter).",
        "- Keep fenced code blocks and tight lists in one block (no blank line inside them that would split the fence).",
      ].join("\n"),
    );
  }

  return parts.join("\n").trim();
}

export function featuresFromPrompt(prompt: string | undefined): UserStyleFeatures | undefined {
  if (!prompt) return undefined;
  const cleaned = stripTelegramEnvelope(prompt);
  if (!cleaned) return undefined;
  return analyzeUserStyle(cleaned);
}
