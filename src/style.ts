import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeUserStyle, formatStyleHints, type UserStyleFeatures } from "./analyze.ts";
import {
  detectChatPlatform,
  extractConversationScopeKey,
  extractPromptTime,
  isOneBotPrompt,
  isTelegramPrompt,
  parseOneBotEnvelopeRoute,
  stripChatEnvelope,
  stripOneBotEnvelope,
  stripTelegramEnvelope,
  type OneBotEnvelopeRouteHint,
  type ParsedPromptTime,
} from "./envelope.ts";
import { extractRecentAssistantHooks, formatLintFeedback, type LintIssue } from "./lint.ts";
import { loadWorkspaceMemoryBlock } from "./memory.ts";
import {
  formatPersonaBlock,
  resolvePersona,
  type Persona,
  type PersonaLookupOptions,
} from "./personas.ts";
import type { ChatPlatformId } from "./platforms/types.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(HERE, "..");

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

export type ParsedTelegramTime = ParsedPromptTime;

export function extractTelegramTime(prompt: string | undefined): ParsedTelegramTime | undefined {
  if (!isTelegramPrompt(prompt)) return undefined;
  return extractPromptTime(prompt);
}

export {
  detectChatPlatform,
  extractConversationScopeKey,
  extractPromptTime,
  isOneBotPrompt,
  isTelegramPrompt,
  parseOneBotEnvelopeRoute,
  stripChatEnvelope,
  stripOneBotEnvelope,
  stripTelegramEnvelope,
  type OneBotEnvelopeRouteHint,
  type ParsedPromptTime,
};

function timeOfDayBucket(hour: number, minute: number): string {
  if (hour >= 22 || hour < 4) return "late night / 深夜";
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
  const fromPrompt = extractPromptTime(opts.prompt);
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

function platformDeliveryNotes(platform: ChatPlatformId): string {
  if (platform === "telegram") {
    return [
      "",
      "Telegram delivery notes:",
      "- Plain assistant text is delivered straight to the active Telegram chat automatically; for normal conversation or Q&A, reply directly without reading `telegram-bridge` or other Telegram Skills first. Load a Telegram Skill only when the turn actually needs files/media (`telegram_attach`), inline buttons, threads, channels, or visual/control surfaces.",
      "- Separate short conversational thoughts with a blank line; each blank-line block becomes its own message bubble (1 brief bubble for a greeting, or 2–3 crisp one-sentence bubbles of ~5–25 Chinese chars for casual banter).",
      "- Keep fenced code blocks and tight lists in one block (no blank line inside them that would split the fence).",
    ].join("\n");
  }

  return [
    "",
    "OneBot delivery notes:",
    "- Plain assistant text is delivered straight to the active OneBot private or group chat automatically; for normal conversation or Q&A, reply directly without reading bridge Skills first. Load an OneBot Skill only when the turn actually needs images, files, voice, or group management actions.",
    "- Separate short conversational thoughts with a blank line; each blank-line block becomes its own message bubble (1 brief bubble for a greeting, or 2–3 crisp one-sentence bubbles of ~5–25 Chinese chars for casual banter).",
    "- Keep fenced code blocks and tight lists in one block, and avoid raw Markdown headings or bold asterisks in casual chat since OneBot clients display them literally.",
  ].join("\n");
}

export function buildStyleSection(opts: {
  persona?: string | Persona | null;
  personaLookup?: PersonaLookupOptions;
  features?: UserStyleFeatures;
  previousIssues?: LintIssue[];
  recentReplies?: string[];
  platform?: ChatPlatformId | null;
  telegram?: boolean;
  localTime?: string;
  includeMemory?: boolean;
  includeUserMemory?: boolean;
  memoryDir?: string;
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

  if (opts.includeMemory || opts.memoryDir) {
    const memoryBlock = loadWorkspaceMemoryBlock({
      agentDir: opts.memoryDir,
      includeUser: opts.includeUserMemory !== false,
    });
    if (memoryBlock) {
      parts.push("\n" + memoryBlock);
    }
  }

  if (opts.localTime) {
    parts.push(`\nCurrent local time: ${opts.localTime}`);
  }

  if (opts.features) {
    parts.push("\n" + formatStyleHints(opts.features));
  }

  if (opts.recentReplies && opts.recentReplies.length >= 2) {
    const hooks = extractRecentAssistantHooks(opts.recentReplies);
    if (hooks.length > 0) {
      parts.push(
        `\nRecent phrasing you already used (pivot to a fresh angle; do not reuse these frames or punchlines): ${hooks.map((h) => `“${h}”`).join(", ")}`,
      );
    }
  }

  if (opts.previousIssues && opts.previousIssues.length > 0) {
    parts.push("\n" + formatLintFeedback(opts.previousIssues));
  }

  const effectivePlatform: ChatPlatformId | null =
    opts.platform !== undefined ? opts.platform : opts.telegram ? "telegram" : null;

  if (effectivePlatform) {
    parts.push(platformDeliveryNotes(effectivePlatform));
  }

  return parts.join("\n").trim();
}

export function featuresFromPrompt(prompt: string | undefined): UserStyleFeatures | undefined {
  if (!prompt) return undefined;
  const cleaned = stripChatEnvelope(prompt);
  if (!cleaned) return undefined;
  return analyzeUserStyle(cleaned);
}
