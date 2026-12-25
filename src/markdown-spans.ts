export interface TextSpan {
  start: number;
  end: number;
  kind: "fence" | "inline_code" | "html_code" | "html_tag" | "html_entity" | "url";
}

export interface FenceInfo {
  marker: "`" | "~";
  length: number;
  lang: string;
  openLine: string;
}

const FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const HTML_CODE_STICKY_RE = /<(pre|code)(?=\s|>)(?:[^>/]|\/(?!>))*>[\s\S]*?<\/\1\s*>/iy;
const HTML_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[^>\n\uE000\uE001]*)?\/?>/g;
const URL_HTTP_RE =
  /https?:\/\/[^\s\uE000\uE001)）\]】》〉，。！？；：“”‘’\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi;
const URL_WWW_RE =
  /\bwww\.[^\s\uE000\uE001)）\]】》〉，。！？；：“”‘’\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi;
const URL_TRAILING_PUNCT_RE = /[.,!?;:'"]+$/;
const EMOJI_SEQ_RE =
  /\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F|\u200D\p{Extended_Pictographic})*/gu;
const TEXT_SYMBOL_ALLOWLIST = new Set([
  "\u2713",
  "\u2714",
  "\u2715",
  "\u2716",
  "\u2717",
  "\u2718",
  "\u276F",
]);

export function sliceUtf16Safe(
  text: string,
  start: number,
  maxUnits: number,
): { chunk: string; nextIndex: number } {
  if (start >= text.length || maxUnits <= 0) {
    return { chunk: "", nextIndex: start };
  }
  let end = Math.min(start + maxUnits, text.length);
  if (end < text.length) {
    const prevCode = text.charCodeAt(end - 1);
    const nextCode = text.charCodeAt(end);
    const splitsPair =
      prevCode >= 0xd800 &&
      prevCode <= 0xdbff &&
      nextCode >= 0xdc00 &&
      nextCode <= 0xdfff;
    if (splitsPair) {
      if (end - 1 > start) {
        end -= 1;
      } else {
        end = Math.min(end + 1, text.length);
      }
    }
  }
  return { chunk: text.slice(start, end), nextIndex: end };
}

export function splitUtf16Safe(text: string, maxUnits: number): string[] {
  if (text.length <= maxUnits) return [text];
  const out: string[] = [];
  for (let i = 0; i < text.length; ) {
    const { chunk, nextIndex } = sliceUtf16Safe(text, i, maxUnits);
    if (!chunk) break;
    out.push(chunk);
    i = nextIndex;
  }
  return out;
}

export function parseFenceOpen(line: string): FenceInfo | null {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  const run = m[2]!;
  const marker = run[0] as "`" | "~";
  const rest = m[3] ?? "";
  if (marker === "`" && rest.includes("`")) {
    return null;
  }
  const lang = rest.trim().split(/\s+/)[0] ?? "";
  const prefix = marker.repeat(run.length);
  return {
    marker,
    length: run.length,
    lang,
    openLine: lang ? `${prefix}${lang}` : prefix,
  };
}

export function isFenceClose(line: string, active: FenceInfo): boolean {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return false;
  const run = m[2]!;
  const rest = m[3] ?? "";
  return run[0] === active.marker && run.length >= active.length && rest.trim() === "";
}

export function scanCodeSpans(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  let i = 0;
  let lineStart = true;

  while (i < text.length) {
    if (lineStart) {
      let lineEnd = text.indexOf("\n", i);
      if (lineEnd < 0) lineEnd = text.length;
      const rawLine = text.slice(i, lineEnd).replace(/\r$/, "");
      const open = parseFenceOpen(rawLine);
      if (open) {
        const fenceStart = i;
        let cursor = lineEnd < text.length ? lineEnd + 1 : text.length;
        let fenceEnd = text.length;
        while (cursor < text.length) {
          let nextEnd = text.indexOf("\n", cursor);
          if (nextEnd < 0) nextEnd = text.length;
          const candidate = text.slice(cursor, nextEnd).replace(/\r$/, "");
          if (isFenceClose(candidate, open)) {
            fenceEnd = nextEnd;
            break;
          }
          cursor = nextEnd < text.length ? nextEnd + 1 : text.length;
        }
        spans.push({ start: fenceStart, end: fenceEnd, kind: "fence" });
        i = fenceEnd < text.length && text[fenceEnd] === "\n" ? fenceEnd + 1 : fenceEnd;
        lineStart = true;
        continue;
      }
    }

    const ch = text[i]!;
    if (ch === "\n") {
      lineStart = true;
      i++;
      continue;
    }
    lineStart = false;

    if (ch === "<") {
      HTML_CODE_STICKY_RE.lastIndex = i;
      const htmlCode = HTML_CODE_STICKY_RE.exec(text);
      if (htmlCode) {
        spans.push({ start: i, end: i + htmlCode[0].length, kind: "html_code" });
        i += htmlCode[0].length;
        continue;
      }
    }

    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === "`") tickLen++;
      let search = i + tickLen;
      let closeAt = -1;
      while (search < text.length) {
        if (text[search] === "\n") {
          const nextNl = text.indexOf("\n", search + 1);
          const nextLine = text
            .slice(search + 1, nextNl < 0 ? text.length : nextNl)
            .replace(/\r$/, "");
          if (nextLine.trim() === "" || parseFenceOpen(nextLine)) break;
        }
        if (text[search] === "`") {
          let run = 1;
          while (search + run < text.length && text[search + run] === "`") run++;
          if (run === tickLen) {
            closeAt = search + run;
            break;
          }
          search += run;
          continue;
        }
        search++;
      }
      if (closeAt >= 0) {
        spans.push({ start: i, end: closeAt, kind: "inline_code" });
        i = closeAt;
        continue;
      }
      i += tickLen;
      continue;
    }

    i++;
  }

  return spans;
}

export function stripFencedCode(text: string): string {
  const spans = scanCodeSpans(text).filter((s) => s.kind === "fence");
  if (spans.length === 0) return text;
  let out = "";
  let pos = 0;
  for (const s of spans) {
    out += text.slice(pos, s.start) + " ";
    pos = s.end;
  }
  out += text.slice(pos);
  return out;
}

export interface ProtectedText {
  text: string;
  spans: string[];
  tokenPrefix: string;
  tokenSuffix: string;
}

function chooseSentinel(text: string): { prefix: string; suffix: string } {
  let n = 0;
  while (text.includes(`\uE000${n}_`) || text.includes(`_${n}\uE001`)) {
    n++;
  }
  return { prefix: `\uE000${n}_`, suffix: `_${n}\uE001` };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function protectUrlMatch(raw: string, hold: (v: string) => string): string {
  const trimmed = raw.replace(URL_TRAILING_PUNCT_RE, "");
  if (!trimmed) return raw;
  const tail = raw.slice(trimmed.length);
  return hold(trimmed) + tail;
}

export function protectCodeAndUrls(text: string, precomputedCodeSpans?: TextSpan[]): ProtectedText {
  const { prefix, suffix } = chooseSentinel(text);
  const held: string[] = [];
  const hold = (value: string): string => {
    held.push(value);
    return `${prefix}${held.length - 1}${suffix}`;
  };

  const codeSpans = precomputedCodeSpans ?? scanCodeSpans(text);
  let t = "";
  let pos = 0;
  for (const s of codeSpans) {
    t += text.slice(pos, s.start) + hold(text.slice(s.start, s.end));
    pos = s.end;
  }
  t += text.slice(pos);

  t = t.replace(HTML_TAG_RE, (m) => hold(m));
  t = t.replace(/&(?:[a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);/g, (m) => hold(m));
  t = t.replace(URL_HTTP_RE, (m) => protectUrlMatch(m, hold));
  t = t.replace(URL_WWW_RE, (m) => protectUrlMatch(m, hold));

  return { text: t, spans: held, tokenPrefix: prefix, tokenSuffix: suffix };
}

export function restoreProtectedSpans(protectedText: ProtectedText): string {
  const { spans, tokenPrefix, tokenSuffix } = protectedText;
  if (spans.length === 0) return protectedText.text;
  const re = new RegExp(`${escapeRegExp(tokenPrefix)}(\\d+)${escapeRegExp(tokenSuffix)}`, "g");
  let out = protectedText.text;
  for (let pass = 0; pass <= spans.length; pass++) {
    const next = out.replace(re, (_m, i: string) => spans[Number(i)] ?? "");
    if (next === out) break;
    out = next;
  }
  return out;
}

export function stripAllCodeAndUrls(text: string, precomputedCodeSpans?: TextSpan[]): string {
  const p = protectCodeAndUrls(text, precomputedCodeSpans);
  const re = new RegExp(
    `${escapeRegExp(p.tokenPrefix)}\\d+${escapeRegExp(p.tokenSuffix)}`,
    "g",
  );
  return p.text.replace(re, " ");
}

export function isCodeUnitInsideCode(text: string, utf16Index: number): boolean {
  const spans = scanCodeSpans(text);
  return spans.some((s) => utf16Index >= s.start && utf16Index < s.end);
}

export function normalizeEmoji(emoji: string): string {
  return emoji.replace(/\uFE0F/g, "");
}

export function extractEmojis(text: string): string[] {
  const matches = text.match(EMOJI_SEQ_RE) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of matches) {
    if (TEXT_SYMBOL_ALLOWLIST.has(m)) continue;
    const key = normalizeEmoji(m);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}
