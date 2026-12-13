import {
  isFenceClose,
  parseFenceOpen,
  scanCodeSpans,
  splitUtf16Safe,
  type FenceInfo,
} from "./markdown-spans.ts";

const TELEGRAM_LIMIT = 4096;
const CLOSED_THINK_RE = /<\s*(think|thinking)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>[ \t]*\n?/gi;
const UNCLOSED_THINK_RE = /<\s*(?:think|thinking)\b[^>]*>[\s\S]*$/i;
const CLOSED_MEMORY_DUMP_RE = new RegExp(
  "<\\s*(scoped_memory|chat_memory)\\b[^>]*>\\s*(?:Persistent|Active L0) context[\\s\\S]*?<\\s*\\/\\s*\\1\\s*>[ \\t]*\\n?",
  "gi",
);
const LEAKED_SECTION_TAG_RE = new RegExp(
  "<\\s*\\/?\\s*(?:poke_" +
    "style|meme_wiki|moegirl_wiki|chat_memory|scoped_memory|historical_evidence|transcript_data)\\b[^>]*>[ \\t]*\\n?",
  "gi",
);

export interface BubbleOptions {
  limit?: number;
  splitSingleNewlines?: boolean;
}

export function utf16Length(text: string): number {
  return text.length;
}

function scrubUnfencedChunk(chunk: string): string {
  if (!chunk.includes("<")) return chunk;
  return chunk
    .replace(CLOSED_THINK_RE, "")
    .replace(UNCLOSED_THINK_RE, "")
    .replace(CLOSED_MEMORY_DUMP_RE, "")
    .replace(LEAKED_SECTION_TAG_RE, "");
}

export function sanitizeOutboundReply(text: string): string {
  if (!text || !text.includes("<")) return text ?? "";

  const normalized = text.replace(/\r\n/g, "\n");
  const codeSpans = scanCodeSpans(normalized);
  if (codeSpans.length === 0) {
    return scrubUnfencedChunk(normalized);
  }

  let n = 0;
  while (normalized.includes(`\uE002${n}:`) || normalized.includes(`:${n}\uE003`)) {
    n++;
  }
  const pre = `\uE002${n}:`;
  const suf = `:${n}\uE003`;
  const held: string[] = [];

  let masked = "";
  let pos = 0;
  for (const s of codeSpans) {
    masked += normalized.slice(pos, s.start);
    held.push(normalized.slice(s.start, s.end));
    masked += `${pre}${held.length - 1}${suf}`;
    pos = s.end;
  }
  masked += normalized.slice(pos);

  const scrubbed = scrubUnfencedChunk(masked);
  const tokenRe = new RegExp(
    `${pre.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\d+)${suf.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
    "g",
  );
  return scrubbed.replace(tokenRe, (_m, idx: string) => held[Number(idx)] ?? "");
}

export function cleanSanitizedOutboundText(text: string): string {
  if (!text || !text.includes("<")) return text ?? "";
  return sanitizeOutboundReply(text).replace(/^(?:[ \t]*\n)+/, "");
}

function isListLine(line: string): boolean {
  return /^\s*([-*+]|\d+\.)\s+/.test(line);
}

function couldStartListLine(line: string): boolean {
  const t = line.trimStart();
  if (t === "") return true;
  if (isListLine(line)) return true;
  return /^([-*+]|\d+\.?)$/.test(t);
}

function segments(text: string, splitSingleNewlines: boolean): string[] {
  const out: string[] = [];
  let buffer: string[] = [];
  let activeFence: FenceInfo | null = null;
  let pendingListGap = false;

  const flush = () => {
    if (buffer.length > 0) out.push(buffer.join("\n"));
    buffer = [];
    pendingListGap = false;
  };

  for (const line of text.split("\n")) {
    if (activeFence) {
      buffer.push(line);
      if (isFenceClose(line, activeFence)) {
        flush();
        activeFence = null;
      }
      continue;
    }

    const open = parseFenceOpen(line);
    if (open) {
      flush();
      buffer = [line];
      activeFence = open;
      continue;
    }

    if (line.trim() === "") {
      if (buffer.length === 0) continue;
      if (isListLine(buffer[buffer.length - 1]!)) {
        pendingListGap = true;
        continue;
      }
      flush();
      continue;
    }

    if (pendingListGap) {
      if (isListLine(line)) {
        buffer.push(line);
        pendingListGap = false;
        continue;
      }
      flush();
    }

    if (splitSingleNewlines && !isListLine(line) && buffer.length > 0) {
      const prev = buffer[buffer.length - 1]!;
      if (!isListLine(prev)) {
        flush();
        buffer = [line];
        continue;
      }
    }

    buffer.push(line);
  }

  flush();
  return out.map((s) => s.trim()).filter((s) => s.length > 0);
}

function hardSplit(block: string, limit: number): string[] {
  if (utf16Length(block) <= limit) return [block];

  const lines = block.split("\n");
  const first = lines[0] ?? "";
  const last = lines[lines.length - 1] ?? "";
  const openInfo = parseFenceOpen(first);
  const isFenced = !!openInfo && lines.length >= 2 && isFenceClose(last, openInfo);

  if (isFenced && openInfo) {
    const open = openInfo.openLine;
    const close = openInfo.marker.repeat(openInfo.length);
    const bodyLines = lines.slice(1, -1);
    const overhead = utf16Length(open) + utf16Length(close) + 2;
    const bodyLimit = Math.max(1, limit - overhead);
    const parts: string[] = [];
    let body = "";

    const pushBody = (chunk: string) => {
      if (!chunk) return;
      parts.push(`${open}\n${chunk}\n${close}`);
    };

    for (const line of bodyLines) {
      if (utf16Length(line) > bodyLimit) {
        if (body) {
          pushBody(body);
          body = "";
        }
        for (const piece of splitUtf16Safe(line, bodyLimit)) {
          pushBody(piece);
        }
        continue;
      }
      const candidate = body ? `${body}\n${line}` : line;
      if (utf16Length(candidate) > bodyLimit) {
        pushBody(body);
        body = line;
      } else {
        body = candidate;
      }
    }
    if (body) pushBody(body);
    return parts.length > 0 ? parts : [`${open}\n${close}`];
  }

  const out: string[] = [];
  let current = "";
  for (const line of lines) {
    if (utf16Length(line) > limit) {
      if (current) {
        out.push(current);
        current = "";
      }
      for (const piece of splitUtf16Safe(line, limit)) {
        out.push(piece);
      }
      continue;
    }
    const candidate = current ? `${current}\n${line}` : line;
    if (utf16Length(candidate) > limit) {
      if (current) out.push(current);
      current = line;
    } else {
      current = candidate;
    }
  }
  if (current) out.push(current);
  return out;
}

export function toBubbles(text: string, options: BubbleOptions = {}): string[] {
  const sanitized = sanitizeOutboundReply(text ?? "").trim();
  if (!sanitized) return [];
  const limit = options.limit ?? TELEGRAM_LIMIT;
  return segments(sanitized, options.splitSingleNewlines ?? false).flatMap((s) =>
    hardSplit(s, limit),
  );
}

export function formatTerminalBubbles(text: string): string {
  const bubbles = toBubbles(text, { splitSingleNewlines: false });
  if (bubbles.length === 0) return "";
  if (bubbles.length === 1) return bubbles[0]!;
  return bubbles.map((b) => b.trim()).join("\n\n····\n\n");
}

export { TELEGRAM_LIMIT };

export function streamingBubbles(partial: string): { complete: string[]; tail: string } {
  const text = sanitizeOutboundReply((partial ?? "").replace(/\r\n/g, "\n"));
  const segs = segments(text.trim(), false);
  if (segs.length === 0) return { complete: [], tail: "" };

  const lines = text.split("\n");
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === "") end--;
  const trailingBlank = end < lines.length;
  const body = lines.slice(0, end);

  let activeFence: FenceInfo | null = null;
  for (const line of body) {
    if (activeFence) {
      if (isFenceClose(line, activeFence)) activeFence = null;
    } else {
      activeFence = parseFenceOpen(line);
    }
  }
  const inOpenFence = activeFence !== null;

  const lastLine = body[body.length - 1] ?? "";
  const lastIsList = isListLine(lastLine);
  const lastClosedByBlank = trailingBlank && !lastIsList;

  let settledCount: number;
  if (inOpenFence) settledCount = segs.length - 1;
  else if (lastClosedByBlank) settledCount = segs.length;
  else settledCount = segs.length - 1;
  settledCount = Math.max(0, settledCount);

  if (settledCount > 0) {
    const settledLast = segs[settledCount - 1]!;
    const settledLastLine = settledLast.split("\n").filter((l) => l.trim() !== "").pop() ?? "";
    if (isListLine(settledLastLine)) {
      const following = segs[settledCount];
      const nextLine = following?.split("\n")[0] ?? "";
      if (following === undefined || couldStartListLine(nextLine)) settledCount--;
    }
  }

  const complete = segs.slice(0, settledCount).flatMap((s) => hardSplit(s, TELEGRAM_LIMIT));
  const tail = segs.slice(settledCount).join("\n\n");
  return { complete, tail };
}
