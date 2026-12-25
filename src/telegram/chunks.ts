import { TELEGRAM_LIMIT } from "../bubbles.ts";
import { sliceUtf16Safe, splitUtf16Safe } from "../markdown-spans.ts";

export function norm(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

export function asChatId(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

export function previewMatchesFinal(previewText: string, finalText: string): boolean {
  const p = norm(previewText);
  const f = norm(finalText);
  if (!p || !f) return false;
  if (p === f) return true;
  if (f.length > TELEGRAM_LIMIT) {
    if (p === f.slice(0, TELEGRAM_LIMIT)) return true;
    if (p === sliceUtf16Safe(f, 0, TELEGRAM_LIMIT).chunk) return true;
  }
  return false;
}

export function telegramChunks(text: string): string[] {
  if (text.length <= TELEGRAM_LIMIT) return [text];

  const normalized = text.replace(/\r\n/g, "\n");
  const paragraphs = normalized.split(/\n\n+/);
  const chunks: string[] = [];
  let current = "";

  const flushCurrent = (): void => {
    if (current.trim().length > 0) chunks.push(current);
    current = "";
  };

  const splitLongBlock = (block: string): string[] => {
    if (block.length <= TELEGRAM_LIMIT) return [block];
    const lines = block.split("\n");
    const lineChunks: string[] = [];
    let lineCurrent = "";
    for (const line of lines) {
      const candidate = lineCurrent.length === 0 ? line : `${lineCurrent}\n${line}`;
      if (candidate.length <= TELEGRAM_LIMIT) {
        lineCurrent = candidate;
        continue;
      }
      if (lineCurrent.length > 0) {
        lineChunks.push(lineCurrent);
        lineCurrent = "";
      }
      if (line.length <= TELEGRAM_LIMIT) {
        lineCurrent = line;
        continue;
      }
      for (const piece of splitUtf16Safe(line, TELEGRAM_LIMIT)) {
        lineChunks.push(piece);
      }
    }
    if (lineCurrent.length > 0) lineChunks.push(lineCurrent);
    return lineChunks;
  };

  for (const paragraph of paragraphs) {
    if (paragraph.length === 0) continue;
    for (const part of splitLongBlock(paragraph)) {
      const candidate = current.length === 0 ? part : `${current}\n\n${part}`;
      if (candidate.length <= TELEGRAM_LIMIT) {
        current = candidate;
      } else {
        flushCurrent();
        current = part;
      }
    }
  }
  flushCurrent();
  return chunks;
}

export function sameChunk(a: string, b: string): boolean {
  return a.replace(/\r\n/g, "\n") === b.replace(/\r\n/g, "\n");
}
