import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeUserStyle, formatStyleHints, type UserStyleFeatures } from "./analyze.ts";
import {
  detectChatPlatform,
  detectEnvelopePlatform,
  extractConversationScopeKey,
  extractPromptTime,
  formatWebScopeKey,
  formatWeChatScopeKey,
  isOneBotPrompt,
  isTelegramPrompt,
  isWebPrompt,
  isWeChatPrompt,
  parseOneBotEnvelopeRoute,
  parseWebEnvelopeRoute,
  parseWeChatEnvelopeRoute,
  stripChatEnvelope,
  stripOneBotEnvelope,
  stripTelegramEnvelope,
  stripWebEnvelope,
  stripWeChatEnvelope,
  type EnvelopePlatformId,
  type OneBotEnvelopeRouteHint,
  type ParsedPromptTime,
  type WebEnvelopeRouteHint,
  type WeChatEnvelopeRouteHint,
} from "./envelope.ts";
import { extractRecentAssistantHooks, formatLintFeedback, type LintIssue } from "./lint.ts";
import { loadWorkspaceMemoryBlock } from "./memory.ts";
import {
  formatPersonaBlock,
  resolvePersona,
  type Persona,
  type PersonaLookupOptions,
} from "./personas.ts";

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
  detectEnvelopePlatform,
  extractConversationScopeKey,
  extractPromptTime,
  formatWebScopeKey,
  formatWeChatScopeKey,
  isOneBotPrompt,
  isTelegramPrompt,
  isWebPrompt,
  isWeChatPrompt,
  parseOneBotEnvelopeRoute,
  parseWebEnvelopeRoute,
  parseWeChatEnvelopeRoute,
  stripChatEnvelope,
  stripOneBotEnvelope,
  stripTelegramEnvelope,
  stripWebEnvelope,
  stripWeChatEnvelope,
  type EnvelopePlatformId,
  type OneBotEnvelopeRouteHint,
  type ParsedPromptTime,
  type WebEnvelopeRouteHint,
  type WeChatEnvelopeRouteHint,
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
} = {}): { line: string; bucketLine: string; timeZone: string } {
  const fromPrompt = extractPromptTime(opts.prompt);
  if (fromPrompt) {
    const hh = String(fromPrompt.hour).padStart(2, "0");
    const mm = String(fromPrompt.minute).padStart(2, "0");
    const weekday = weekdayForIsoDate(fromPrompt.date);
    const period = timeOfDayBucket(fromPrompt.hour, fromPrompt.minute);
    const dayPart = weekday ? `${weekday}, ${period}` : period;
    const coarsePeriod = timeOfDayBucket(fromPrompt.hour, 30);
    const coarseDayPart = weekday ? `${weekday}, ${coarsePeriod}` : coarsePeriod;
    return {
      line: `${fromPrompt.date} ${hh}:${mm} (${dayPart})`,
      bucketLine: `${fromPrompt.date} ${hh}:00–${hh}:59 (${coarseDayPart})`,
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
  const hourNum = Number(hh);
  const period = timeOfDayBucket(hourNum, Number(mm));
  const dayPart = weekday ? `${weekday}, ${period}` : period;
  const coarsePeriod = timeOfDayBucket(hourNum, 30);
  const coarseDayPart = weekday ? `${weekday}, ${coarsePeriod}` : coarsePeriod;
  return {
    line: `${year}-${month}-${day} ${hh}:${mm} (${dayPart})`,
    bucketLine: `${year}-${month}-${day} ${hh}:00–${hh}:59 (${coarseDayPart})`,
    timeZone: tz,
  };
}

function workProgressNotes(progressBubbles: boolean): string {
  if (progressBubbles) {
    return "- Live progress bubbles: Whenever a turn involves lookups, file checks, commands, or multi-step work, text brief, natural, in-character spoken updates before/between steps to narrate your live progress as message bubbles (e.g. '先翻下日志', '看到报错位置了，再去核对下端口配置') — 1 short casual line (~4–18 Chinese chars) per distinct step, staying completely in character without ever naming internal tools, parameters, or technical mechanics. Skip progress bubbles on instant chat replies that need no tools.";
  }
  return "- Quiet work mode: Keep your thinking and intermediate lookup steps hidden — do NOT emit pre-tool commentary or step-by-step progress narration before or between tool calls; run lookups silently and speak only once you have the actual reply.";
}

function platformDeliveryNotes(
  platform: EnvelopePlatformId,
  progressBubbles?: boolean,
  bubblesEnabled = true,
): string {
  const progressLine =
    progressBubbles !== undefined ? [workProgressNotes(progressBubbles)] : [];

  const defaultBubbleLine = bubblesEnabled
    ? "- Default to 1 crisp single-sentence bubble (~5–22 Chinese chars) when one understated line lands cleanly; use a blank line to split into 2 short bubbles only when there is a genuinely distinct second thought."
    : "- Multi-bubble splitting is disabled: keep your reply concise as a single natural message without splitting across extra blank lines.";

  if (platform === "telegram") {
    return [
      "",
      "Telegram delivery notes:",
      "- Plain assistant text is delivered straight to the active Telegram chat automatically; for normal conversation or Q&A, reply directly without reading `telegram-bridge` or other Telegram Skills first. Load a Telegram Skill only when the turn actually needs files/media (`telegram_attach`), inline buttons, threads, channels, or visual/control surfaces.",
      "- Headless lookup rule: never load `browser-skill` / `bsk` during Telegram turns (no desktop browser is attached unless the user explicitly asks to control their desktop browser). For live web or local-place lookups, call `web_search` / `fetch_content` / `fetch_acg_live` directly in 1–2 quick calls instead of multi-step `bash` scraper loops.",
      defaultBubbleLine,
      "- Keep fenced code blocks and tight lists in one block (no blank line inside them that would split the fence).",
      ...progressLine,
    ].join("\n");
  }

  if (platform === "web") {
    return [
      "",
      "Web chat delivery notes:",
      bubblesEnabled
        ? "- Plain assistant text streams directly into the active Web chat as progressive message bubbles; reply directly without invoking Telegram or OneBot bridge Skills."
        : "- Plain assistant text streams directly into the active Web chat; reply directly without invoking Telegram or OneBot bridge Skills.",
      "- Headless lookup rule: never load `browser-skill` / `bsk` during Web chat turns unless the user explicitly asks to drive their local desktop browser; prefer `web_search` / `fetch_content` / `fetch_acg_live` in 1–2 quick calls.",
      defaultBubbleLine,
      "- Keep fenced code blocks and tight lists in one block (no blank line inside them that would split the fence).",
      ...progressLine,
    ].join("\n");
  }

  if (platform === "wechat") {
    const bubbleLine = bubblesEnabled
      ? "- Default to 1 crisp single-sentence bubble (~5–22 Chinese chars) when one understated line lands cleanly; use a blank line to split into 2 short bubbles only when there is a genuinely distinct second thought."
      : "- Single-message UIA delivery is active: output strictly ONE single-line spoken message (~6–26 Chinese chars, hard ceiling ~32 Chinese chars; even when reacting to a forwarded long post or chart, pick ONE sharp detail in <= 36 Chinese chars). Never output multiple paragraphs, topic-header colons, 3+ item '、' enumerations, balanced two-sided lectures, or closing consultant-style intake questions (a brief natural friend detail follow-up is fine when genuinely natural).";
    return [
      "",
      "WeChat delivery notes:",
      "- Plain assistant text is delivered straight to the active WeChat chat automatically; do NOT call `wechat_send` just to reply to the current conversation. Call `wechat_send` only when sending a local file (`filePath`) or messaging a different target alias.",
      "- Headless lookup rule: never load `browser-skill` / `bsk` during WeChat turns; use `web_search` / `fetch_content` / `fetch_acg_live` directly in 1–2 quick calls.",
      bubbleLine,
      "- Plain-text chat formatting: never use Markdown headings (`#`), bold asterisks (`**...**`), or `[text](url)` link syntax in WeChat replies because WeChat desktop renders them literally.",
      ...progressLine,
    ].join("\n");
  }

  return [
    "",
    "OneBot delivery notes:",
    "- Plain assistant text is delivered straight to the active OneBot private or group chat automatically; for normal conversation or Q&A, reply directly without reading bridge Skills first. Load an OneBot Skill only when the turn actually needs images, files, voice, or group management actions.",
    "- Headless lookup rule: never load `browser-skill` / `bsk` during OneBot turns; use `web_search` / `fetch_content` / `fetch_acg_live` directly in 1–2 quick calls instead of multi-step `bash` scraper loops.",
    defaultBubbleLine,
    "- Keep fenced code blocks and tight lists in one block, and avoid raw Markdown headings or bold asterisks in casual chat since OneBot clients display them literally.",
    ...progressLine,
  ].join("\n");
}

export function buildStyleSection(opts: {
  persona?: string | Persona | null;
  personaLookup?: PersonaLookupOptions;
  features?: UserStyleFeatures;
  previousIssues?: LintIssue[];
  recentReplies?: string[];
  recentUserTexts?: string[];
  platform?: EnvelopePlatformId | null;
  platformBubbles?: boolean;
  progressBubbles?: boolean;
  telegram?: boolean;
  localTime?: string;
  includeMemory?: boolean;
  includeUserMemory?: boolean;
  memoryDir?: string;
}): string {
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

  const guide = loadStyleGuide();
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

  const hasPreviousIssues = Boolean(opts.previousIssues && opts.previousIssues.length > 0);
  if (
    hasPreviousIssues &&
    opts.recentReplies &&
    opts.recentReplies.length >= 2 &&
    opts.previousIssues!.some((i) => i.code === "self_repeat")
  ) {
    const hooks = extractRecentAssistantHooks(opts.recentReplies, opts.recentUserTexts);
    if (hooks.length > 0) {
      parts.push(
        `\nRecent phrasing you already used (pivot to a fresh angle; do not reuse these frames or punchlines): ${hooks.map((h) => `“${h}”`).join(", ")}`,
      );
    }
  }

  if (hasPreviousIssues) {
    parts.push("\n" + formatLintFeedback(opts.previousIssues!));
  }

  const effectivePlatform: EnvelopePlatformId | null =
    opts.platform !== undefined ? opts.platform : opts.telegram ? "telegram" : null;

  if (effectivePlatform) {
    parts.push(
      platformDeliveryNotes(
        effectivePlatform,
        opts.progressBubbles,
        opts.platformBubbles ?? true,
      ),
    );
  } else if (opts.progressBubbles !== undefined) {
    parts.push("\n" + workProgressNotes(opts.progressBubbles));
  }

  return parts.join("\n").trim();
}

export function featuresFromPrompt(prompt: string | undefined): UserStyleFeatures | undefined {
  if (!prompt) return undefined;
  const cleaned = stripChatEnvelope(prompt);
  if (!cleaned) return undefined;
  return analyzeUserStyle(cleaned);
}
