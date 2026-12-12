import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeUserStyle, formatStyleHints, type UserStyleFeatures } from "./analyze.ts";
import { formatLintFeedback, type LintIssue } from "./lint.ts";
import {
  formatPersonaBlock,
  resolvePersona,
  type Persona,
  type PersonaLookupOptions,
} from "./personas.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(HERE, "..");

let cachedGuide: { path: string; mtimeMs: number; size: number; content: string } | null = null;

function readPackageFileCached(name: string): string {
  const candidates = [join(PKG_ROOT, name), join(HERE, name)];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const st = statSync(path);
      if (
        cachedGuide &&
        cachedGuide.path === path &&
        cachedGuide.mtimeMs === st.mtimeMs &&
        cachedGuide.size === st.size
      ) {
        return cachedGuide.content;
      }
      const content = readFileSync(path, "utf8").trim();
      cachedGuide = { path, mtimeMs: st.mtimeMs, size: st.size, content };
      return content;
    } catch {
      continue;
    }
  }
  return "";
}

export function loadStyleGuide(): string {
  return readPackageFileCached("poke-style.md");
}

export function buildStyleSection(opts: {
  persona?: string | Persona | null;
  personaLookup?: PersonaLookupOptions;
  features?: UserStyleFeatures;
  previousIssues?: LintIssue[];
  telegram?: boolean;
}): string {
  const guide = loadStyleGuide();
  const parts: string[] = [];

  const resolvedPersona: Persona | null =
    opts.persona && typeof opts.persona === "object"
      ? opts.persona
      : typeof opts.persona === "string"
        ? resolvePersona(opts.persona, opts.personaLookup)
        : null;

  if (resolvedPersona) {
    parts.push(formatPersonaBlock(resolvedPersona));
    parts.push("");
  }

  if (guide) {
    parts.push(guide);
  } else {
    parts.push(
      "Sound like a witty, warm friend texting rather than a traditional chatbot. Never output preamble or postamble.",
    );
  }

  if (opts.features) {
    parts.push("\n" + formatStyleHints(opts.features));
  }

  if (opts.previousIssues && opts.previousIssues.length > 0) {
    parts.push("\n" + formatLintFeedback(opts.previousIssues));
  }

  if (opts.telegram) {
    parts.push(
      [
        "",
        "Telegram delivery notes:",
        "- Separate short conversational thoughts with a blank line; each blank-line block may become its own message bubble.",
        "- Keep fenced code blocks and tight lists in one block (no blank line inside them that would split the fence).",
      ].join("\n"),
    );
  }

  return parts.join("\n").trim();
}

export function featuresFromPrompt(prompt: string | undefined): UserStyleFeatures | undefined {
  if (!prompt) return undefined;
  const cleaned = prompt.replace(/^\[telegram\]\s*/i, "").trim();
  if (!cleaned) return undefined;
  return analyzeUserStyle(cleaned);
}

export function isTelegramPrompt(prompt: string | undefined): boolean {
  return !!prompt && prompt.trimStart().toLowerCase().startsWith("[telegram]");
}
