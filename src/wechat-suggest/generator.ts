import http from "node:http";
import https from "node:https";
import { analyzeUserStyle, formatStyleHints, type UserStyleFeatures } from "../analyze.ts";
import { cleanSanitizedOutboundText } from "../bubbles.ts";
import {
  extractRecentAssistantHooks,
  findRepeatedPhrases,
  lintReply,
  type LintIssue,
} from "../lint.ts";
import { formatPersonaBlock, resolvePersona } from "../personas.ts";
import { normalizeChinesePunctuation, stripTrailingChatPeriod } from "../punctuation.ts";
import { formatLocalTimeContext, loadStyleGuide } from "../style.ts";
import { richMarkdownToPlainText } from "../telegram/rich-to-plain.ts";
import type { WeChatSuggestLlmConfig, WeChatSuggestStyleConfig } from "./config.ts";
import { buildConversationContext, type BuiltConversationContext } from "./context.ts";
import type { StoredContextMessage } from "./state.ts";
import { redactSecret, type WeChatMessageItem } from "./wechat-client.ts";

export type CandidateAngle = "warm" | "wit" | "direct" | string;

export interface ReplyCandidate {
  angle: CandidateAngle;
  text: string;
  issues: LintIssue[];
}

export interface IncomingImageAttachment {
  dataUrl: string;
  key?: string;
  mimeType?: string;
  byteLength?: number;
  variant?: string;
}

export interface GenerateSuggestionsInput {
  sourceDisplayName: string;
  burstMessages: WeChatMessageItem[];
  recentMessages: StoredContextMessage[];
  recentCandidates: string[];
  images?: IncomingImageAttachment[];
  style: WeChatSuggestStyleConfig;
  llm: WeChatSuggestLlmConfig;
  sessionGapMinutes?: number;
  contextMaxChars?: number;
  now?: Date;
}

export interface GenerateSuggestionsResult {
  candidates: ReplyCandidate[];
  imageSummary: string | null;
  userFeatures: UserStyleFeatures;
  attempts: number;
  repaired: boolean;
}

export interface ChatCompletionMessage {
  role: "system" | "user" | "assistant";
  content:
    | string
    | Array<
        | { type: "text"; text: string }
        | { type: "image_url"; image_url: { url: string } }
      >;
}

export type ChatCompletionFn = (
  messages: ChatCompletionMessage[],
  llm: WeChatSuggestLlmConfig,
) => Promise<string>;

const DEFAULT_ANGLES: CandidateAngle[] = ["warm", "wit", "direct"];

const LEADING_PREFIX_RE =
  /^\s*(?:(?:方案|候选|回复|建议|选项)\s*[一二三四五1-5]\s*[:：、.\-]\s*|(?:warm|wit|direct|稳妥|轻调侃|直球)\s*[:：]\s*|[1-5]\s*[.、)）:：\-]\s*|[①②③④⑤]\s*|[-*•]\s+)/i;

const WRAP_QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["“", "”"],
  ["「", "」"],
  ["『", "』"],
  ["'", "'"],
];

export function formatClockHHMM(tsSeconds: number, timeZone?: string): string {
  if (!Number.isFinite(tsSeconds) || tsSeconds <= 0) return "";
  try {
    const d = new Date(tsSeconds * 1000);
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timeZone || undefined,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(d);
    const hh = parts.find((p) => p.type === "hour")?.value ?? "";
    const mm = parts.find((p) => p.type === "minute")?.value ?? "";
    return hh && mm ? `${hh}:${mm}` : "";
  } catch {
    return "";
  }
}

export function renderWeChatMessageText(
  item: Pick<WeChatMessageItem, "kind" | "text" | "media">,
  opts?: {
    imageSummary?: string | null;
    imageIndex?: number;
    imageTotal?: number;
    imageUnloaded?: boolean;
  },
): string {
  const text = (item.text ?? "").trim();
  if (item.kind === "text" || item.kind === "quote") {
    return text || (item.kind === "quote" ? "[引用消息]" : "");
  }
  if (item.kind === "image") {
    if (opts?.imageUnloaded) {
      return text ? `[图片（未加载）] ${text}` : "[图片（未加载）]";
    }
    const summary = (opts?.imageSummary ?? "").trim();
    const numbered =
      opts?.imageTotal && opts.imageTotal > 1 && opts.imageIndex
        ? `#${opts.imageIndex}`
        : "";
    const tag = summary ? `[图片${numbered}：${summary}]` : `[图片${numbered}]`;
    return text ? `${tag} ${text}` : tag;
  }
  if (item.kind === "file") {
    const name = item.media?.name?.trim();
    const label = name ? `[文件: ${name}]` : "[文件]";
    return text && text !== name ? `${label} ${text}` : label;
  }
  if (item.kind === "voice") {
    return text ? `[语音] ${text}` : "[语音]";
  }
  if (item.kind === "video") {
    return text ? `[视频] ${text}` : "[视频]";
  }
  if (item.kind === "emoji") {
    return text ? `[表情: ${text}]` : "[表情]";
  }
  if (item.kind === "app") {
    return text ? `[卡片/链接] ${text}` : "[卡片/链接]";
  }
  return text || `[${item.kind || "消息"}]`;
}

export function cleanCandidateText(
  raw: string,
  opts: Pick<WeChatSuggestStyleConfig, "normalizePunctuation" | "stripTrailingPeriod">,
): string {
  let text = cleanSanitizedOutboundText(raw ?? "");
  text = richMarkdownToPlainText(text);
  text = text.replace(/\r\n?/g, "\n").trim();

  let prev = "";
  while (text !== prev) {
    prev = text;
    text = text.replace(LEADING_PREFIX_RE, "").trim();
    for (const [open, close] of WRAP_QUOTE_PAIRS) {
      if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
        const inner = text.slice(open.length, text.length - close.length).trim();
        if (inner && !inner.includes(close)) {
          text = inner;
        }
      }
    }
  }

  // Collapse multi-line breaks so each candidate lands cleanly as one message.
  text = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");

  if (opts.normalizePunctuation) {
    text = normalizeChinesePunctuation(text);
  }
  if (opts.stripTrailingPeriod) {
    text = stripTrailingChatPeriod(text);
  }
  return text.trim();
}

function normalizeForSimilarity(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s，,。！？!?~～、;；:："'“”‘’()（）\-—_.…]+/g, "");
}

function bigramSet(s: string): Set<string> {
  const chars = [...s];
  const out = new Set<string>();
  if (chars.length <= 1) {
    if (chars.length === 1) out.add(chars[0]!);
    return out;
  }
  for (let i = 0; i < chars.length - 1; i++) {
    out.add(chars[i]! + chars[i + 1]!);
  }
  return out;
}

export function candidateSimilarity(a: string, b: string): number {
  const na = normalizeForSimilarity(a);
  const nb = normalizeForSimilarity(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const setA = bigramSet(na);
  const setB = bigramSet(nb);
  let overlap = 0;
  for (const gram of setA) {
    if (setB.has(gram)) overlap++;
  }
  const union = setA.size + setB.size - overlap;
  return union === 0 ? 0 : overlap / union;
}

function stripThinkAndFence(raw: string): string {
  let cleaned = cleanSanitizedOutboundText(raw ?? "").trim();
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  }
  return cleaned;
}

function extractBalancedJson(text: string): string | null {
  const startObj = text.indexOf("{");
  const startArr = text.indexOf("[");
  let start = -1;
  let openCh = "{";
  let closeCh = "}";
  if (startObj >= 0 && (startArr < 0 || startObj < startArr)) {
    start = startObj;
    openCh = "{";
    closeCh = "}";
  } else if (startArr >= 0) {
    start = startArr;
    openCh = "[";
    closeCh = "]";
  }
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === openCh) {
      depth++;
    } else if (ch === closeCh) {
      depth--;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return null;
}

export function cleanImageSummary(raw: string): string | null {
  let text = cleanSanitizedOutboundText(raw ?? "");
  text = richMarkdownToPlainText(text);
  text = text.replace(/\s+/g, " ").trim();
  text = text.replace(/^(?:\[?图片\]?|画面|截图|照片)\s*[:：\-—]?\s*/u, "").trim();
  text = text.replace(/^["'“”「」『』]+|["'“”「」『』]+$/gu, "").trim();
  if (!text) return null;
  if (text.length > 56) {
    text = text.slice(0, 55).trimEnd() + "…";
  }
  return text;
}

export function parseSuggestResponseFromRawOutput(
  raw: string,
  expectedCount: number,
): {
  candidates: Array<{ angle: CandidateAngle; text: string }>;
  imageSummary: string | null;
} {
  const cleaned = stripThinkAndFence(raw);
  const jsonSlice = extractBalancedJson(cleaned) ?? cleaned;
  let imageSummary: string | null = null;

  try {
    const parsed = JSON.parse(jsonSlice) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const rawSum =
        typeof obj.image_summary === "string"
          ? obj.image_summary
          : typeof obj.imageSummary === "string"
            ? obj.imageSummary
            : "";
      if (rawSum) {
        imageSummary = cleanImageSummary(rawSum);
      }
    }
    const rawList: unknown[] = Array.isArray(parsed)
      ? parsed
      : parsed &&
          typeof parsed === "object" &&
          Array.isArray((parsed as { candidates?: unknown }).candidates)
        ? ((parsed as { candidates: unknown[] }).candidates)
        : parsed &&
            typeof parsed === "object" &&
            Array.isArray((parsed as { replies?: unknown }).replies)
          ? ((parsed as { replies: unknown[] }).replies)
          : [];

    const out: Array<{ angle: CandidateAngle; text: string }> = [];
    for (let i = 0; i < rawList.length; i++) {
      const item = rawList[i];
      if (typeof item === "string" && item.trim()) {
        out.push({ angle: DEFAULT_ANGLES[i] ?? `opt${i + 1}`, text: item.trim() });
      } else if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        const text =
          typeof obj.text === "string"
            ? obj.text.trim()
            : typeof obj.reply === "string"
              ? obj.reply.trim()
              : typeof obj.content === "string"
                ? obj.content.trim()
                : typeof obj.message === "string"
                  ? obj.message.trim()
                  : "";
        if (!text) continue;
        const angle =
          typeof obj.angle === "string" && obj.angle.trim()
            ? obj.angle.trim()
            : DEFAULT_ANGLES[i] ?? `opt${i + 1}`;
        out.push({ angle, text });
      }
    }
    if (out.length > 0) {
      return { candidates: out, imageSummary };
    }
  } catch {
    // Fall through to truncated-JSON / line fallback.
  }

  const looksLikeJson =
    cleaned.startsWith("{") ||
    cleaned.startsWith("[") ||
    /"(?:candidates|replies|angle|text|reply|content|message|image_summary|imageSummary)"\s*:/.test(cleaned);
  if (looksLikeJson) {
    const sumMatch = /"(?:image_summary|imageSummary)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(cleaned);
    if (sumMatch?.[1]) {
      try {
        imageSummary = cleanImageSummary(JSON.parse(`"${sumMatch[1]}"`) as string);
      } catch {
        // Ignore malformed summary string.
      }
    }
    const extracted: Array<{ angle: CandidateAngle; text: string }> = [];
    const textFieldRe = /"(?:text|reply|content|message)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
    let m: RegExpExecArray | null;
    while ((m = textFieldRe.exec(cleaned)) !== null && extracted.length < expectedCount) {
      try {
        const decoded = JSON.parse(`"${m[1]}"`) as string;
        if (decoded.trim()) {
          extracted.push({
            angle: DEFAULT_ANGLES[extracted.length] ?? `opt${extracted.length + 1}`,
            text: decoded.trim(),
          });
        }
      } catch {
        continue;
      }
    }
    return { candidates: extracted, imageSummary };
  }

  const lines = cleaned
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("{") && !l.startsWith("}") && !l.startsWith("```"));
  return {
    candidates: lines.slice(0, expectedCount).map((line, i) => ({
      angle: DEFAULT_ANGLES[i] ?? `opt${i + 1}`,
      text: line,
    })),
    imageSummary: null,
  };
}

export function parseCandidatesFromRawOutput(
  raw: string,
  expectedCount: number,
): Array<{ angle: CandidateAngle; text: string }> {
  return parseSuggestResponseFromRawOutput(raw, expectedCount).candidates;
}

export function buildSuggestSystemPrompt(
  sourceDisplayName: string,
  style: WeChatSuggestStyleConfig,
  now?: Date,
  opts?: { hasAttachedImages?: boolean },
): string {
  const guide = loadStyleGuide();
  const timeCtx = formatLocalTimeContext({ now, timeZone: style.timeZone });
  const hasImages = Boolean(opts?.hasAttachedImages);
  const parts: string[] = [];

  parts.push(
    [
      `You are drafting ${style.candidateCount} WeChat private-chat reply candidates for the user to copy and send directly to their friend "${sourceDisplayName}".`,
      "Write strictly in the user's own first-person texting voice (like a real human friend on WeChat), NOT as an AI assistant, customer service bot, or third-person advisor.",
    ].join("\n"),
  );

  if (style.persona) {
    const persona = resolvePersona(style.persona, { agentDir: style.agentDir });
    if (persona) {
      parts.push(formatPersonaBlock(persona));
    }
  }

  if (guide) {
    parts.push(guide);
  }

  const jsonSchemaLine = hasImages
    ? '  {"image_summary":"一句话客观概括图片核心内容与关键文字(10-36字)","candidates":[{"angle":"warm","text":"..."},{"angle":"wit","text":"..."},{"angle":"direct","text":"..."}]}'
    : '  {"candidates":[{"angle":"warm","text":"..."},{"angle":"wit","text":"..."},{"angle":"direct","text":"..."}]}';

  const visualRules = hasImages
    ? [
        "- Visual understanding & Poke image-reaction rules:",
        "  - Read all visual details and any text/numbers inside the attached image(s) carefully, and summarize the factual visual gist + key OCR text concisely in `image_summary` (Chinese, 10–36 chars, objective, no brackets).",
        "  - NEVER reply like an AI image captioner (never mechanically restate what is shown, e.g. avoid \"看到你发的这张猫咪趴在键盘上的照片了\"). React straight to the point, detail, mood, or punchline like a real friend who glanced at the image.",
        "  - Match the image genre naturally:",
        "    - Everyday photo (food, pet, street, scenery, selfie): pick one concrete detail or vibe to react to or lightly tease.",
        "    - Chat / post / social screenshot: catch the focal point, gossip, or absurd line in the screenshot text; take a side or riff on it rather than summarizing.",
        "    - Practical screenshot (queue ticket, error, bill, schedule, menu, product comparison): respond directly to the key number, blocker, or choice.",
        "    - Meme / reaction image: catch the mood or joke briefly with breathing room; never explain the meme.",
        "  - When text accompanies the image(s), connect their text and the visual content seamlessly.",
      ]
    : [];

  parts.push(
    [
      `Current local time: ${timeCtx.line}`,
      "",
      "Candidate generation contract (strict):",
      `- Produce exactly ${style.candidateCount} distinct, genuinely usable Poke-style reply candidates as a single JSON object:`,
      jsonSchemaLine,
      "- Angle breakdown (all 3 must stay 100% authentic Poke texting voice):",
      '  1. "warm": grounded, relaxed, warm everyday friend reply.',
      '  2. "wit": understated deadpan wit or light playful banter with breathing room (留白); never try-hard or explaining the joke.',
      '  3. "direct": crisp, straightforward, or lightly advancing the topic/plan without waiter-style interrogation.',
      ...visualRules,
      "- Context continuity rules:",
      '  - Follow pronouns, plans, and facts already established in the active ongoing conversation; never re-ask something already answered above.',
      '  - Match the established warmth, phrasing rhythm, and closeness shown by "我" in the active conversation.',
      "  - Treat earlier messages before a long time gap as background memory only; never revive an ended topic unless the latest message brings it back.",
      "- Copy-ready formatting rules:",
      "  - Every `text` MUST be ready to paste straight into WeChat as a single message.",
      "  - NEVER include numbering (`1.`, `①`), labels (`方案一：`), outer quotation marks, Markdown (`**`, `#`, `` ` ``, `[text](url)`), or meta-commentary.",
      "  - Make sure all 3 candidates differ clearly in wording and angle (never repeat the same opening or sentence frame across the 3 options).",
      "  - Output ONLY the JSON object with no surrounding explanation.",
    ].join("\n"),
  );

  return parts.join("\n\n");
}

export function buildSuggestUserPrompt(input: {
  sourceDisplayName: string;
  burstMessages: WeChatMessageItem[];
  recentMessages: StoredContextMessage[];
  recentCandidates: string[];
  userFeatures: UserStyleFeatures;
  timeZone?: string;
  hasAttachedImages: boolean;
  attachedImageKeys?: ReadonlySet<string>;
  attachedImageCount?: number;
  builtContext?: BuiltConversationContext;
  sessionGapMinutes?: number;
  contextMaxChars?: number;
}): string {
  const lines: string[] = [];
  lines.push(formatStyleHints(input.userFeatures));

  const burstKeys = new Set(input.burstMessages.map((m) => m.key));
  const anchorTsSec =
    input.burstMessages[0]?.ts ||
    input.burstMessages[input.burstMessages.length - 1]?.ts ||
    Math.floor(Date.now() / 1000);
  const ctx =
    input.builtContext ??
    buildConversationContext({
      sourceDisplayName: input.sourceDisplayName,
      recentMessages: input.recentMessages,
      excludeKeys: burstKeys,
      anchorTsSec,
      timeZone: input.timeZone,
      sessionGapMinutes: input.sessionGapMinutes,
      contextMaxChars: input.contextMaxChars,
    });

  if (ctx.renderedBlock) {
    lines.push("", ctx.renderedBlock);
  }

  const recentVoiceForAntiRepeat = [
    ...ctx.recentSelfReplies,
    ...input.recentCandidates,
  ].slice(-8);
  const hooks = extractRecentAssistantHooks(
    recentVoiceForAntiRepeat,
    ctx.activePeerTexts,
  );
  if (hooks.length > 0) {
    lines.push(
      "",
      `Recently used phrasing to avoid repeating: ${hooks.join(" / ")}`,
    );
  }

  lines.push("", `Latest incoming message(s) from ${input.sourceDisplayName} (reply to this):`);
  const imageTotal =
    input.attachedImageCount ??
    input.burstMessages.filter((m) => m.kind === "image").length;
  let seenImgIdx = 0;
  for (const msg of input.burstMessages) {
    const clock = formatClockHHMM(msg.ts, input.timeZone);
    let imgIdx: number | undefined;
    let imageUnloaded = false;
    if (msg.kind === "image" && input.hasAttachedImages) {
      const isAttached =
        !input.attachedImageKeys ||
        input.attachedImageKeys.size === 0 ||
        input.attachedImageKeys.has(msg.key);
      if (isAttached) {
        seenImgIdx += 1;
        imgIdx = seenImgIdx;
      } else {
        imageUnloaded = true;
      }
    }
    const rendered = renderWeChatMessageText(msg, {
      imageIndex: imgIdx,
      imageTotal: input.hasAttachedImages ? imageTotal : undefined,
      imageUnloaded,
    });
    lines.push(`- ${clock ? `[${clock}] ` : ""}${rendered}`);
  }
  if (input.hasAttachedImages) {
    const countLabel = imageTotal > 1 ? `${imageTotal} decrypted image attachments` : "1 decrypted image attachment";
    lines.push(`(${countLabel} from the latest message attached below — inspect carefully before drafting.)`);
  }

  return lines.join("\n");
}

export function evaluateCandidates(
  rawParsed: Array<{ angle: CandidateAngle; text: string }>,
  opts: {
    style: WeChatSuggestStyleConfig;
    userFeatures: UserStyleFeatures;
    combinedPeerText: string;
    recentPeerTexts: string[];
    recentCandidates: string[];
  },
): {
  evaluated: ReplyCandidate[];
  accepted: ReplyCandidate[];
  problems: string[];
} {
  const evaluated: ReplyCandidate[] = [];
  const accepted: ReplyCandidate[] = [];
  const problems: string[] = [];

  for (let i = 0; i < rawParsed.length; i++) {
    const rawItem = rawParsed[i]!;
    const cleaned = cleanCandidateText(rawItem.text, opts.style);
    if (!cleaned) {
      problems.push(`candidate #${i + 1}: empty after cleanup`);
      continue;
    }

    const issues = lintReply(cleaned, {
      userHadEmoji: opts.userFeatures.hasEmoji,
      userEmojis: opts.userFeatures.emojis,
      userLength: opts.userFeatures.length,
      userIsShort: opts.userFeatures.isShort,
      userText: opts.combinedPeerText,
      recentUserTexts: opts.recentPeerTexts,
      recentReplies: opts.recentCandidates,
    });

    // Enforce diversity against all prior non-empty candidates in this batch (not only
    // zero-issue ones) so near-clones are surfaced cleanly during auto-repair.
    for (let j = 0; j < evaluated.length; j++) {
      const other = evaluated[j]!;
      const sim = candidateSimilarity(cleaned, other.text);
      const repeated = findRepeatedPhrases(cleaned, [other.text], opts.combinedPeerText);
      if (sim >= 0.72 || repeated.length > 0) {
        issues.push({
          code: "duplicate_candidate",
          message: `与候选 #${j + 1} 表达过于雷同${repeated.length > 0 ? `（复用「${repeated.join("、")}」）` : ""}`,
        });
        break;
      }
    }

    const entry: ReplyCandidate = {
      angle: rawItem.angle,
      text: cleaned,
      issues,
    };
    evaluated.push(entry);

    if (issues.length === 0) {
      accepted.push(entry);
    } else {
      problems.push(
        `candidate #${i + 1} ("${cleaned}"): ${issues.map((x) => `${x.code}: ${x.message}`).join("; ")}`,
      );
    }
  }

  return { evaluated, accepted, problems };
}

function extractAssistantText(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const first = choices[0] as { message?: { content?: unknown }; text?: unknown };
  const content = first?.message?.content ?? first?.text;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

export async function callOpenAiChatCompletion(
  messages: ChatCompletionMessage[],
  llm: WeChatSuggestLlmConfig,
): Promise<string> {
  const endpoint = new URL(
    "chat/completions",
    llm.baseUrl.replace(/\/+$/, "") + "/",
  );
  const transport = endpoint.protocol === "https:" ? https : http;
  const payload = Buffer.from(
    JSON.stringify({
      model: llm.model,
      messages,
      temperature: llm.temperature,
      max_tokens: llm.maxTokens,
    }),
    "utf8",
  );

  const headers: Record<string, string | number> = {
    "Content-Type": "application/json; charset=utf-8",
    Accept: "application/json",
    "Content-Length": payload.length,
    Connection: "close",
    ...(llm.extraHeaders ?? {}),
  };
  if (llm.apiKey) {
    headers.Authorization = `Bearer ${llm.apiKey}`;
  }

  const rawBody = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const done = (err: Error | null, text?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        err.message = redactSecret(err.message, llm.apiKey);
        reject(err);
      } else {
        resolve(text ?? "");
      }
    };

    const req = transport.request(endpoint, { method: "POST", headers }, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      const limit = 4 * 1024 * 1024;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > limit) {
          done(new Error("LLM response exceeded 4 MiB limit"));
          res.destroy();
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        const body = Buffer.concat(chunks, total).toString("utf8");
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          done(new Error(`LLM HTTP ${status}: ${body.slice(0, 240)}`));
          return;
        }
        done(null, body);
      });
      res.on("error", (err) => done(err));
    });

    const timer = setTimeout(() => {
      req.destroy(new Error(`LLM request timeout after ${llm.timeoutMs}ms`));
    }, llm.timeoutMs);
    timer.unref?.();

    req.on("error", (err) => done(err));
    req.write(payload);
    req.end();
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new Error("LLM returned non-JSON response");
  }
  const content = extractAssistantText(parsed).trim();
  if (!content) {
    const choices = (parsed as { choices?: Array<{ finish_reason?: unknown }> })?.choices;
    const finishReason =
      Array.isArray(choices) && typeof choices[0]?.finish_reason === "string"
        ? choices[0].finish_reason
        : "";
    throw new Error(
      `LLM returned empty completion content${finishReason ? ` (finish_reason=${finishReason})` : ""}`,
    );
  }
  return content;
}

export async function generatePokeSuggestions(
  input: GenerateSuggestionsInput,
  completeFn: ChatCompletionFn = callOpenAiChatCompletion,
): Promise<GenerateSuggestionsResult> {
  const burstKeys = new Set(input.burstMessages.map((m) => m.key));
  const anchorTsSec =
    input.burstMessages[0]?.ts ||
    input.burstMessages[input.burstMessages.length - 1]?.ts ||
    Math.floor((input.now ?? new Date()).getTime() / 1000);
  const builtContext = buildConversationContext({
    sourceDisplayName: input.sourceDisplayName,
    recentMessages: input.recentMessages,
    excludeKeys: burstKeys,
    anchorTsSec,
    timeZone: input.style.timeZone,
    sessionGapMinutes: input.sessionGapMinutes,
    contextMaxChars: input.contextMaxChars,
  });

  // Compute style features on genuine user prose (excluding synthetic media tags like
  // "[图片]" so image/voice-only bursts aren't misclassified as 4-char Chinese texts).
  const rawUserProse = input.burstMessages
    .map((m) => (m.text ?? "").trim())
    .filter(Boolean)
    .join("\n");
  const combinedPeerText = input.burstMessages
    .map((m) => renderWeChatMessageText(m))
    .filter(Boolean)
    .join("\n");
  const peerSampleTexts =
    builtContext.activePeerTexts.length > 0
      ? builtContext.activePeerTexts.slice(-3)
      : builtContext.earlierTurns
          .filter((t) => t.role === "peer")
          .map((t) => t.text)
          .slice(-3);
  const images = input.images ?? [];
  const hasImages = images.length > 0;
  const rawFeatures = rawUserProse ? analyzeUserStyle(rawUserProse) : null;
  const fallbackFeatures = analyzeUserStyle(peerSampleTexts.join("\n"));
  const userFeatures: UserStyleFeatures = rawFeatures
    ? {
        ...rawFeatures,
        isShort: hasImages ? false : rawFeatures.isShort,
        languageHint:
          rawFeatures.languageHint === "other" && fallbackFeatures.languageHint !== "other"
            ? fallbackFeatures.languageHint
            : rawFeatures.languageHint,
        hasCjk: rawFeatures.hasCjk || (rawFeatures.languageHint === "other" && fallbackFeatures.hasCjk),
        hasLatin: rawFeatures.hasLatin || (rawFeatures.languageHint === "other" && fallbackFeatures.hasLatin),
      }
    : {
        ...fallbackFeatures,
        text: combinedPeerText,
        hasEmoji: false,
        emojis: [],
        isShort: false,
        isGreeting: false,
      };

  const systemPrompt = buildSuggestSystemPrompt(
    input.sourceDisplayName,
    input.style,
    input.now,
    { hasAttachedImages: hasImages },
  );
  const attachedImageKeys = new Set(
    images.map((img) => img.key).filter((k): k is string => Boolean(k)),
  );
  const userText = buildSuggestUserPrompt({
    sourceDisplayName: input.sourceDisplayName,
    burstMessages: input.burstMessages,
    recentMessages: input.recentMessages,
    recentCandidates: input.recentCandidates,
    userFeatures,
    timeZone: input.style.timeZone,
    hasAttachedImages: hasImages,
    attachedImageKeys,
    attachedImageCount: images.length,
    builtContext,
  });

  const userContent: ChatCompletionMessage["content"] =
    hasImages
      ? [
          { type: "text", text: userText },
          ...images.map((img) => ({
            type: "image_url" as const,
            image_url: { url: img.dataUrl },
          })),
        ]
      : userText;

  const messages: ChatCompletionMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userContent },
  ];

  const effectiveLlm: WeChatSuggestLlmConfig = hasImages
    ? {
        ...input.llm,
        model: input.llm.visionModel || input.llm.model,
        maxTokens: Math.max(
          input.llm.maxTokens,
          input.llm.visionMaxTokens ?? 3200,
        ),
      }
    : input.llm;

  const recentRepliesForLint = [
    ...builtContext.recentSelfReplies,
    ...input.recentCandidates,
  ].slice(-8);
  const recentPeerTexts = builtContext.activePeerTexts;

  const targetCount = input.style.candidateCount;
  const maxAttempts = 1 + input.style.maxRepairAttempts;
  let bestPool: ReplyCandidate[] = [];
  let bestImageSummary: string | null = null;
  let repaired = false;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const rawOutput = await completeFn(messages, effectiveLlm);
    const parsedResp = parseSuggestResponseFromRawOutput(rawOutput, targetCount);
    if (hasImages && parsedResp.imageSummary && !bestImageSummary) {
      bestImageSummary = parsedResp.imageSummary;
    }
    const effectivePeerText = bestImageSummary
      ? `${combinedPeerText}\n${bestImageSummary}`
      : combinedPeerText;
    const evalResult = evaluateCandidates(parsedResp.candidates, {
      style: input.style,
      userFeatures,
      combinedPeerText: effectivePeerText,
      recentPeerTexts,
      recentCandidates: recentRepliesForLint,
    });

    if (evalResult.accepted.length >= targetCount) {
      return {
        candidates: evalResult.accepted.slice(0, targetCount),
        imageSummary: bestImageSummary,
        userFeatures,
        attempts: attempt,
        repaired: attempt > 1,
      };
    }

    bestPool = mergeCandidatePools(bestPool, evalResult.evaluated);

    if (attempt < maxAttempts) {
      repaired = true;
      messages.push({ role: "assistant", content: rawOutput });
      const missingNote =
        parsedResp.candidates.length < targetCount
          ? `Expected ${targetCount} candidates, got ${parsedResp.candidates.length}.`
          : "";
      const repairSchema = hasImages
        ? '{"image_summary":"...","candidates":[{"angle":"warm","text":"..."},{"angle":"wit","text":"..."},{"angle":"direct","text":"..."}]}'
        : '{"candidates":[{"angle":"warm","text":"..."},{"angle":"wit","text":"..."},{"angle":"direct","text":"..."}]}';
      const feedback = [
        "Please rewrite all candidates as a single clean JSON object to fix these Poke-style / diversity issues:",
        missingNote,
        ...evalResult.problems.map((p) => `- ${p}`),
        `Return ONLY ${repairSchema} with ${targetCount} distinct, plain copy-ready replies.`,
      ]
        .filter(Boolean)
        .join("\n");
      messages.push({ role: "user", content: feedback });
    }
  }

  const effectivePeerText = bestImageSummary
    ? `${combinedPeerText}\n${bestImageSummary}`
    : combinedPeerText;
  const ranked = [...bestPool].sort((a, b) => a.issues.length - b.issues.length);
  const finalSelection: ReplyCandidate[] = [];
  for (const cand of ranked) {
    if (finalSelection.length >= targetCount) break;
    if (
      finalSelection.some(
        (x) =>
          candidateSimilarity(x.text, cand.text) >= 0.72 ||
          findRepeatedPhrases(cand.text, [x.text], effectivePeerText).length > 0,
      )
    ) {
      continue;
    }
    finalSelection.push(cand);
  }
  if (finalSelection.length === 0) {
    throw new Error("Failed to produce any valid Poke-style reply candidates");
  }
  return {
    candidates: finalSelection,
    imageSummary: bestImageSummary,
    userFeatures,
    attempts: maxAttempts,
    repaired,
  };
}

function mergeCandidatePools(
  existing: ReplyCandidate[],
  incoming: ReplyCandidate[],
): ReplyCandidate[] {
  const map = new Map<string, ReplyCandidate>();
  for (const item of [...existing, ...incoming]) {
    const key = normalizeForSimilarity(item.text);
    if (!key) continue;
    const prev = map.get(key);
    if (!prev || item.issues.length < prev.issues.length) {
      map.set(key, item);
    }
  }
  return [...map.values()];
}
