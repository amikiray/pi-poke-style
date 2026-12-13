import { cleanSanitizedOutboundText } from "./bubbles.ts";
import {
  isCodeUnitInsideCode,
  protectCodeAndUrls,
  restoreProtectedSpans,
} from "./markdown-spans.ts";

const HAN = /\p{Script=Han}/u;

function isHan(ch: string | undefined): boolean {
  return !!ch && HAN.test(ch);
}

function isDigit(ch: string | undefined): boolean {
  return !!ch && ch >= "0" && ch <= "9";
}

function isAsciiWord(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z0-9_]/.test(ch);
}

function convertQuotes(text: string): string {
  let out = "";
  let doubleOpen = true;
  let singleOpen = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      out += doubleOpen ? "“" : "”";
      doubleOpen = !doubleOpen;
      continue;
    }
    if (ch === "'") {
      const prev = text[i - 1];
      const next = text[i + 1];
      if (isAsciiWord(prev) && isAsciiWord(next)) {
        out += ch;
        continue;
      }
      out += singleOpen ? "‘" : "’";
      singleOpen = !singleOpen;
      continue;
    }
    out += ch;
  }
  return out;
}

function convertMarks(text: string): string {
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const prev = chars[i - 1];
    const next = chars[i + 1];
    if (ch === ",") {
      if (isDigit(prev) && isDigit(next)) continue;
      chars[i] = "，";
    } else if (ch === ".") {
      if (next === "." || prev === ".") continue;
      if (isDigit(prev) && isDigit(next)) continue;
      if (isAsciiWord(prev) && isAsciiWord(next) && !isHan(prev) && !isHan(next)) continue;
      chars[i] = "。";
    } else if (ch === "?") {
      chars[i] = "？";
    } else if (ch === "!") {
      chars[i] = "！";
    } else if (ch === ":") {
      if (isDigit(prev) && isDigit(next)) continue;
      chars[i] = "：";
    } else if (ch === ";") {
      chars[i] = "；";
    } else if (ch === "(") {
      chars[i] = "（";
    } else if (ch === ")") {
      chars[i] = "）";
    }
  }
  return chars.join("");
}

export function normalizeChinesePunctuation(text: string): string {
  if (!text || !HAN.test(text)) return text;
  const protectedText = protectCodeAndUrls(text);
  const converted = convertMarks(convertQuotes(protectedText.text));
  return restoreProtectedSpans({ ...protectedText, text: converted });
}

const TRAILING_CLOSERS = new Set(["”", "’", "」", "』", "）", ")", "]", "】", "》", "〉", '"', "'"]);

function isTrailingDecor(ch: string): boolean {
  return /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\uFE0F|\u200D/u.test(ch);
}

function skipTrailingClosingTags(chars: string[], index: number): number {
  let i = index;
  while (i >= 0 && chars[i] === ">") {
    let j = i - 1;
    while (j >= 0 && chars[j] !== "<" && chars[j] !== ">") j--;
    if (j < 0 || chars[j] !== "<" || chars[j + 1] !== "/") return i;
    i = j - 1;
    while (i >= 0 && (isTrailingDecor(chars[i]!) || TRAILING_CLOSERS.has(chars[i]!))) i--;
  }
  return i;
}

export function stripTrailingChatPeriod(text: string): string {
  if (!text || !HAN.test(text)) return text;
  const trimmed = text.trimEnd();
  const trailingWs = text.slice(trimmed.length);

  const chars = Array.from(trimmed);
  const codeUnitOffsets: number[] = [];
  let offset = 0;
  for (const ch of chars) {
    codeUnitOffsets.push(offset);
    offset += ch.length;
  }

  let i = chars.length - 1;
  while (i >= 0 && isTrailingDecor(chars[i]!)) i--;
  while (i >= 0 && TRAILING_CLOSERS.has(chars[i]!)) i--;
  i = skipTrailingClosingTags(chars, i);
  while (i >= 0 && (isTrailingDecor(chars[i]!) || TRAILING_CLOSERS.has(chars[i]!))) i--;
  if (i < 0) return text;

  const ch = chars[i]!;
  if (ch !== "。" && ch !== ".") return text;
  const prev = chars[i - 1];
  if (prev === "." || prev === "。") return text;
  if (isCodeUnitInsideCode(trimmed, codeUnitOffsets[i]!)) return text;

  chars.splice(i, 1);
  return chars.join("") + trailingWs;
}

export function stripTrailingPeriodFromBody(method: string, body: string): string {
  if (method !== "sendMessage" && method !== "editMessageText") return body;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (typeof parsed.text !== "string") return body;
    const next = stripTrailingChatPeriod(parsed.text);
    if (next === parsed.text) return body;
    parsed.text = next;
    return JSON.stringify(parsed);
  } catch {
    return body;
  }
}

const TEXT_METHODS = new Set(["sendMessage", "sendMessageDraft", "editMessageText"]);

export function sanitizeTelegramBody(
  method: string,
  body: string,
): { body: string; emptyDraft: boolean } {
  if (!TEXT_METHODS.has(method) || !body.includes("<")) {
    return { body, emptyDraft: false };
  }
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (typeof parsed.text !== "string") return { body, emptyDraft: false };
    const next = cleanSanitizedOutboundText(parsed.text);
    if (method === "sendMessageDraft" && !next.trim()) {
      return { body, emptyDraft: true };
    }
    if (next === parsed.text) return { body, emptyDraft: false };
    parsed.text = next;
    return { body: JSON.stringify(parsed), emptyDraft: false };
  } catch {
    return { body, emptyDraft: false };
  }
}

export function normalizeTelegramBody(method: string, body: string): string {
  if (!TEXT_METHODS.has(method)) return body;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (typeof parsed.text !== "string") return body;
    const next = normalizeChinesePunctuation(parsed.text);
    if (next === parsed.text) return body;
    parsed.text = next;
    return JSON.stringify(parsed);
  } catch {
    return body;
  }
}

export function telegramMethodFromUrl(url: string): string {
  const match = /\/bot[^/]+\/([A-Za-z]+)/.exec(url);
  return match?.[1] ?? "";
}
