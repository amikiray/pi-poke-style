/**
 * Fence-aware bubble segmentation inspired by poke-in-discord delivery:
 * code fences stay whole; prose splits on blank lines (and optionally
 * single newlines for chatty short replies).
 */

const TELEGRAM_LIMIT = 4096;

export interface BubbleOptions {
  /** Soft target for how many bubbles to keep separate before packing. */
  maxBubbles?: number;
  /** Hard per-message character limit (Telegram = 4096). */
  limit?: number;
  /**
   * When true, also split on single newlines for short non-code prose
   * (closer to Poke rapid-fire texts). Default false: blank lines only.
   */
  splitSingleNewlines?: boolean;
}

function segments(text: string, splitSingleNewlines: boolean): string[] {
  const out: string[] = [];
  let buffer: string[] = [];
  let inFence = false;

  for (const line of text.split("\n")) {
    const isFence = line.trimStart().startsWith("```");
    if (isFence) {
      if (!inFence) {
        if (buffer.length > 0) out.push(buffer.join("\n"));
        buffer = [line];
        inFence = true;
      } else {
        buffer.push(line);
        out.push(buffer.join("\n"));
        buffer = [];
        inFence = false;
      }
      continue;
    }

    if (inFence) {
      buffer.push(line);
      continue;
    }

    if (line.trim() === "") {
      if (buffer.length > 0) out.push(buffer.join("\n"));
      buffer = [];
      continue;
    }

    // Keep markdown list blocks together
    const isList = /^\s*([-*+]|\d+\.)\s+/.test(line);
    if (splitSingleNewlines && !isList && buffer.length > 0) {
      const prev = buffer[buffer.length - 1]!;
      const prevIsList = /^\s*([-*+]|\d+\.)\s+/.test(prev);
      if (!prevIsList) {
        out.push(buffer.join("\n"));
        buffer = [line];
        continue;
      }
    }

    buffer.push(line);
  }

  if (buffer.length > 0) out.push(buffer.join("\n"));
  return out.map((s) => s.trim()).filter((s) => s.length > 0);
}

function hardSplit(block: string, limit: number): string[] {
  if (block.length <= limit) return [block];
  const out: string[] = [];
  let current = "";
  for (const line of block.split("\n")) {
    if (line.length > limit) {
      if (current) {
        out.push(current);
        current = "";
      }
      for (let i = 0; i < line.length; i += limit) out.push(line.slice(i, i + limit));
      continue;
    }
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length > limit) {
      if (current) out.push(current);
      current = line;
    } else {
      current = candidate;
    }
  }
  if (current) out.push(current);
  return out;
}

function pack(atoms: string[], limit: number): string[] {
  const out: string[] = [];
  let current = "";
  for (const atom of atoms) {
    const candidate = current ? `${current}\n\n${atom}` : atom;
    if (candidate.length > limit) {
      if (current) out.push(current);
      current = atom.length <= limit ? atom : hardSplit(atom, limit)[0]!;
      if (atom.length > limit) {
        const parts = hardSplit(atom, limit);
        out.push(...parts.slice(0, -1));
        current = parts[parts.length - 1]!;
      }
    } else {
      current = candidate;
    }
  }
  if (current) out.push(current);
  return out;
}

/**
 * Split an assistant reply into delivery bubbles.
 * Short replies with few segments stay as separate bubbles;
 * long replies pack into limit-sized messages without breaking fences.
 */
export function toBubbles(text: string, options: BubbleOptions = {}): string[] {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return [];
  const limit = options.limit ?? TELEGRAM_LIMIT;
  const maxBubbles = options.maxBubbles ?? 6;
  const atoms = segments(trimmed, options.splitSingleNewlines ?? false).flatMap((s) =>
    hardSplit(s, limit),
  );
  if (atoms.length === 0) return [];
  return atoms.length <= maxBubbles ? atoms : pack(atoms, limit);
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
