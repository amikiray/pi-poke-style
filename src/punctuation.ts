/**
 * Chinese replies should use Chinese punctuation. Models still emit ASCII
 * commas, periods, and quotes, so outgoing chat text is normalized here.
 *
 * Only text that contains Han characters is changed. Code fences, inline code,
 * URLs, and dots/commas/colons between digits stay as written.
 */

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

/** Protect spans that must keep ASCII punctuation. */
function protect(text: string): { text: string; spans: string[] } {
  const spans: string[] = [];
  const hold = (value: string): string => {
    spans.push(value);
    return `\u0000${spans.length - 1}\u0000`;
  };
  let t = text.replace(/```[\s\S]*?```/g, (m) => hold(m));
  // Telegram HTML mode: keep tags, entities, and the contents of code/pre unchanged.
  // Do this before URL protection, otherwise a URL regex can swallow the closing quote of href.
  t = t.replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, (m) => hold(m));
  t = t.replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, (m) => hold(m));
  t = t.replace(/<\/?[a-zA-Z][^>]*>/g, (m) => hold(m));
  t = t.replace(/&(?:[a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);/g, (m) => hold(m));
  t = t.replace(/`[^`\n]+`/g, (m) => hold(m));
  t = t.replace(/https?:\/\/[^\s\u0000)）]+/gi, (m) => hold(m));
  t = t.replace(/\bwww\.[^\s\u0000]+/gi, (m) => hold(m));
  return { text: t, spans };
}

function restore(text: string, spans: string[]): string {
  return text.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => spans[Number(i)] ?? "");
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
      // Apostrophes inside English words stay.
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
    if (ch === "," ) {
      if (isDigit(prev) && isDigit(next)) continue;
      chars[i] = "，";
    } else if (ch === ".") {
      // "..." is an ellipsis in both Chinese and English, so a run of dots stays as written.
      if (next === "." || prev === ".") continue;
      if (isDigit(prev) && isDigit(next)) continue;
      // Filename or domain-like dot between ASCII word characters.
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
  const protectedText = protect(text);
  const converted = convertMarks(convertQuotes(protectedText.text));
  return restore(converted, protectedText.spans);
}


/**
 * Casual chat usually drops the sentence period at the end of a message.
 * Question marks, exclamation marks, and ellipses stay. Only the final
 * period of this text is removed, so periods that separate sentences stay.
 * A period inside inline code or a fenced block stays.
 */
export function stripTrailingChatPeriod(text: string): string {
  if (!text || !HAN.test(text)) return text;
  const trimmed = text.trimEnd();
  const trailingWs = text.slice(trimmed.length);
  if (/^```[\s\S]*```$/.test(trimmed)) return text;

  const chars = Array.from(trimmed);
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
  if (insideCode(chars, i)) return text;
  chars.splice(i, 1);
  return chars.join("") + trailingWs;
}

const TRAILING_CLOSERS = new Set(["”", "’", "」", "』", "）", ")", "]", "】", "》", "〉", '"', "'", "`"]);

function isTrailingDecor(ch: string): boolean {
  return /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\uFE0F|\u200D/u.test(ch);
}


/** Move left across trailing closing HTML tags such as </b>, without removing them. */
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

function insideCode(chars: string[], index: number): boolean {
  let ticks = 0;
  let fences = 0;
  for (let i = 0; i < index; i++) {
    if (chars[i] !== "`") continue;
    if (chars[i + 1] === "`" && chars[i + 2] === "`") {
      fences++;
      i += 2;
      continue;
    }
    ticks++;
  }
  return fences % 2 === 1 || ticks % 2 === 1;
}

/** Drop the final chat period from a completed outgoing message, not from a draft prefix. */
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

/** Rewrite the text field of an outgoing Telegram JSON body, when it is chat text. */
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
