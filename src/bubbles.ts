/**
 * Fence-aware bubble segmentation inspired by poke-in-discord delivery:
 * code fences stay whole (or re-wrap when hard-split); prose splits on blank
 * lines; list items stay in one bubble even across blank lines.
 *
 * Telegram's 4096 limit is in UTF-16 code units — the same as JS string.length.
 */

const TELEGRAM_LIMIT = 4096;

export interface BubbleOptions {
  /** @deprecated Ignored. Kept so older callers still type-check; segments are no longer merged. */
  maxBubbles?: number;
  /** Hard per-message UTF-16 length limit (Telegram = 4096). */
  limit?: number;
  /**
   * When true, also split on single newlines for short non-code prose
   * (closer to Poke rapid-fire texts). Default false: blank lines only.
   */
  splitSingleNewlines?: boolean;
}

/** UTF-16 code-unit length (Telegram Bot API message limit units). */
export function utf16Length(text: string): number {
  return text.length;
}

function isListLine(line: string): boolean {
  return /^\s*([-*+]|\d+\.)\s+/.test(line);
}

/** True when a line (possibly still being typed) is or may become a list item. */
function couldStartListLine(line: string): boolean {
  const t = line.trimStart();
  if (t === "") return true;
  if (isListLine(line)) return true;
  return /^([-*+]|\d+\.?)$/.test(t);
}

function fenceOpen(line: string): { open: string; lang: string } | null {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("```")) return null;
  const rest = trimmed.slice(3);
  // Closing fence is ``` with optional trailing spaces only
  if (/^`*$/.test(rest.trim()) && rest.trim() === "") {
    return { open: "```", lang: "" };
  }
  // Opening fence may carry a language tag
  const lang = rest.trim().split(/\s+/)[0] ?? "";
  return { open: lang ? `\`\`\`${lang}` : "```", lang };
}

function isFenceLine(line: string): boolean {
  return line.trimStart().startsWith("```");
}

function segments(text: string, splitSingleNewlines: boolean): string[] {
  const out: string[] = [];
  let buffer: string[] = [];
  let inFence = false;
  let pendingListGap = false;

  const flush = () => {
    if (buffer.length > 0) out.push(buffer.join("\n"));
    buffer = [];
    pendingListGap = false;
  };

  for (const line of text.split("\n")) {
    if (isFenceLine(line)) {
      if (pendingListGap) flush();
      if (!inFence) {
        flush();
        buffer = [line];
        inFence = true;
      } else {
        buffer.push(line);
        flush();
        inFence = false;
      }
      continue;
    }

    if (inFence) {
      buffer.push(line);
      continue;
    }

    if (line.trim() === "") {
      if (buffer.length === 0) continue;
      // Defer flush when the current block ends on a list item so a following
      // list item (even after a blank line) stays in the same bubble.
      if (isListLine(buffer[buffer.length - 1]!)) {
        pendingListGap = true;
        continue;
      }
      flush();
      continue;
    }

    if (pendingListGap) {
      if (isListLine(line)) {
        // Same list continues across a blank line — keep in one bubble.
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

/**
 * Hard-split a single segment that exceeds `limit`.
 * Fenced blocks are re-closed and re-opened with the same language tag so
 * every piece remains a valid fence.
 */
function hardSplit(block: string, limit: number): string[] {
  if (utf16Length(block) <= limit) return [block];

  const lines = block.split("\n");
  const first = lines[0] ?? "";
  const last = lines[lines.length - 1] ?? "";
  const openInfo = fenceOpen(first);
  const isFenced =
    !!openInfo &&
    lines.length >= 2 &&
    isFenceLine(last) &&
    last.trimStart().startsWith("```") &&
    last.trim().replace(/`/g, "").trim() === "";

  if (isFenced && openInfo) {
    const open = openInfo.open;
    const close = "```";
    const bodyLines = lines.slice(1, -1);
    const overhead = utf16Length(open) + utf16Length(close) + 2; // two newlines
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
        for (let i = 0; i < line.length; ) {
          // Slice by UTF-16 units so we never exceed Telegram's counter.
          const end = Math.min(i + bodyLimit, line.length);
          pushBody(line.slice(i, end));
          i = end;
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

  // Non-fenced: split on lines, then by UTF-16 units for overlong lines.
  const out: string[] = [];
  let current = "";
  for (const line of lines) {
    if (utf16Length(line) > limit) {
      if (current) {
        out.push(current);
        current = "";
      }
      for (let i = 0; i < line.length; ) {
        const end = Math.min(i + limit, line.length);
        out.push(line.slice(i, end));
        i = end;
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

/**
 * Split an assistant reply into delivery bubbles.
 * Each paragraph (blank-line separated) becomes its own bubble, however many
 * there are. Segments longer than the limit are split without breaking fences.
 */
export function toBubbles(text: string, options: BubbleOptions = {}): string[] {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return [];
  const limit = options.limit ?? TELEGRAM_LIMIT;
  // One bubble per paragraph/segment. Never merge segments back together just
  // because there are many of them: a long multi-paragraph reply under the
  // Telegram limit must still arrive as separate bubbles. Only segments over
  // `limit` are split further.
  const atoms = segments(trimmed, options.splitSingleNewlines ?? false).flatMap((s) =>
    hardSplit(s, limit),
  );
  return atoms;
}

/** Typing delay between bubbles, scaled by next bubble length. */
export function typingDelayMs(nextBubble: string): number {
  return Math.min(1200, 350 + nextBubble.length * 6);
}

/** Terminal display: render bubbles as separated chat-like blocks. */
export function formatTerminalBubbles(text: string): string {
  const bubbles = toBubbles(text, { maxBubbles: 8, splitSingleNewlines: false });
  if (bubbles.length <= 1) return text;
  return bubbles.map((b) => b.trim()).join("\n\n····\n\n");
}

export { TELEGRAM_LIMIT };

/**
 * Streaming view of a reply that is still being generated.
 *
 * `complete` holds the bubbles that can no longer change (their following
 * boundary has already been generated); `tail` is the bubble still being
 * written. Concatenating both and finishing the stream yields exactly
 * toBubbles(finalText), so bubbles committed while streaming line up with the
 * final split.
 */
export function streamingBubbles(partial: string): { complete: string[]; tail: string } {
  const text = (partial ?? "").replace(/\r\n/g, "\n");
  const segs = segments(text.trim(), false);
  if (segs.length === 0) return { complete: [], tail: "" };

  const lines = text.split("\n");
  // Drop trailing blank lines and remember whether any existed.
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === "") end--;
  // A paragraph is closed only once a newline after the blank line exists or the
  // text ends with the blank line itself; "para\n" alone may still be mid-line.
  const trailingBlank = end < lines.length;
  const body = lines.slice(0, end);

  // Inside an open code fence nothing is settled yet for the last segment.
  let fences = 0;
  for (const line of body) if (isFenceLine(line)) fences++;
  const inOpenFence = fences % 2 === 1;

  const lastLine = body[body.length - 1] ?? "";
  const lastIsList = isListLine(lastLine);
  // A blank line ends the current paragraph, unless it may continue a list.
  const lastClosedByBlank = trailingBlank && !lastIsList;

  let settledCount: number;
  if (inOpenFence) settledCount = segs.length - 1;
  else if (lastClosedByBlank) settledCount = segs.length;
  else settledCount = segs.length - 1;
  settledCount = Math.max(0, settledCount);

  // A list item stays in its list even across a blank line, but the next line is
  // only recognizable as a list item once its marker is complete ("2" may become
  // "2."). While the line after a settled list could still become a list item,
  // keep that list unsettled so committed bubbles never have to be merged back.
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
