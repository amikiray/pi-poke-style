import { cleanSanitizedOutboundText } from "../bubbles.ts";
import { norm } from "./chunks.ts";

export const TELEGRAM_RICH_LIMIT = 32768;

export function extractRichMessageText(rich: unknown): string | undefined {
  if (!rich || typeof rich !== "object") return undefined;
  const r = rich as Record<string, unknown>;
  if (typeof r.markdown === "string") return r.markdown;
  if (typeof r.html === "string") return r.html;
  if (Array.isArray(r.blocks)) {
    const parts: string[] = [];
    const walk = (node: unknown): void => {
      if (node == null) return;
      if (typeof node === "string") {
        parts.push(node);
        return;
      }
      if (Array.isArray(node)) {
        for (const x of node) walk(x);
        return;
      }
      if (typeof node !== "object") return;
      const o = node as Record<string, unknown>;
      if ("text" in o) walk(o.text);
      if ("summary" in o) walk(o.summary);
      if (Array.isArray(o.blocks)) walk(o.blocks);
    };
    walk(r.blocks);
    const joined = parts.join("").trim();
    return joined || undefined;
  }
  return undefined;
}

export function richMarkdownToPlainText(markdown: string): string {
  const lines = (markdown ?? "").replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let fence: { marker: string; length: number } | undefined;
  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (
        fenceMatch &&
        fenceMatch[1]![0] === fence.marker &&
        fenceMatch[1]!.length >= fence.length &&
        fenceMatch[2]!.trim() === ""
      ) {
        fence = undefined;
        continue;
      }
      out.push(line);
      continue;
    }
    if (fenceMatch && !(fenceMatch[1]![0] === "`" && fenceMatch[2]!.includes("`"))) {
      fence = { marker: fenceMatch[1]![0]!, length: fenceMatch[1]!.length };
      continue;
    }
    out.push(plainMarkdownLine(line));
  }
  return out.join("\n");
}

function plainInline(text: string): string {
  const spans: string[] = [];
  let t = text.replace(/(`+)([^`]*?)\1/g, (_m, _ticks, code: string) => {
    spans.push(code);
    return `\u0000${spans.length - 1}\u0000`;
  });
  t = t.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, alt: string) => alt);
  t = t.replace(
    /\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
    (_m, label: string, url: string) => {
      const clean = url.replace(/^<|>$/g, "");
      return label.trim() === clean ? label : `${label} (${clean})`;
    },
  );
  t = t.replace(/\*\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*\*/g, "$1");
  t = t.replace(/\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*/g, "$1");
  t = t.replace(/__(?=\S)([\s\S]+?)(?<=\S)__/g, "$1");
  t = t.replace(/~~(?=\S)([\s\S]+?)(?<=\S)~~/g, "$1");
  t = t.replace(/(^|[^\p{L}\p{N}*\\])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\p{L}\p{N}*])/gu, "$1$2");
  t = t.replace(/(^|[^\p{L}\p{N}_\\])_(?=\S)([^_\n]+?)(?<=\S)_(?![\p{L}\p{N}_])/gu, "$1$2");
  t = t.replace(/\\([\\`*_{}\[\]()#+\-.!>~|])/g, "$1");
  return t.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => spans[Number(i)] ?? "");
}

function plainMarkdownLine(line: string): string {
  if (/^ {0,3}(?:(-\s*){3,}|(_\s*){3,}|(\*\s*){3,})$/.test(line)) {
    return "";
  }
  let l = line;
  l = l.replace(/^(\s{0,3})(?:> ?)+/, "$1");
  const h = /^(\s{0,3})#{1,6}(?:\s+(.*?))?\s*#*\s*$/.exec(l);
  if (h) l = h[1]! + (h[2] ?? "");
  return plainInline(l);
}

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  apos: "'",
  nbsp: " ",
};

const HTML_ENTITY_RE = /&(#39|amp|lt|gt|quot|apos|nbsp|#(\d+)|#x([0-9a-fA-F]+));/g;

function decodeSafeCodePoint(cp: number, raw: string): string {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return raw;
  }
  return String.fromCodePoint(cp);
}

export function richHtmlToPlainText(html: string): string {
  return (html ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(HTML_ENTITY_RE, (raw, name: string, dec?: string, hex?: string) => {
      if (dec !== undefined) return decodeSafeCodePoint(Number(dec), raw);
      if (hex !== undefined) return decodeSafeCodePoint(parseInt(hex, 16), raw);
      return HTML_ENTITIES[name] ?? raw;
    });
}

export interface RichPlain {
  text: string;
  parseMode?: "HTML";
}

export function richMessageToPlain(rich: unknown): RichPlain | undefined {
  if (!rich || typeof rich !== "object" || Array.isArray(rich)) return undefined;
  const r = rich as Record<string, unknown>;
  if (typeof r.markdown === "string") {
    return { text: richMarkdownToPlainText(cleanSanitizedOutboundText(r.markdown)) };
  }
  if (typeof r.html === "string") {
    return { text: richHtmlToPlainText(cleanSanitizedOutboundText(r.html)) };
  }
  return undefined;
}

export function richMatchesArmed(rich: unknown, richRaw: string, expectedRaw: string): boolean {
  const expected = norm(expectedRaw);
  if (!expected) return false;
  if (norm(richRaw) === expected) return true;
  const plainRich = richMessageToPlain(rich);
  if (!plainRich) return false;
  return norm(plainRich.text) === norm(richMarkdownToPlainText(expected));
}

export function telegramOutboundText(
  method: string,
  body: Record<string, unknown> | null,
): string | undefined {
  if (!body) return undefined;
  if (
    method === "sendMessage" ||
    method === "sendMessageDraft" ||
    method === "editMessageText"
  ) {
    if (typeof body.text === "string") return body.text;
    if (method === "editMessageText" && body.rich_message) {
      return extractRichMessageText(body.rich_message);
    }
    return undefined;
  }
  if (method === "sendRichMessage" || method === "sendRichMessageDraft") {
    return extractRichMessageText(body.rich_message);
  }
  return undefined;
}
