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
