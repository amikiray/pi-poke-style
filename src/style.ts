import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeUserStyle, formatStyleHints, type UserStyleFeatures } from "./analyze.ts";
import { formatLintFeedback, type LintIssue } from "./lint.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(HERE, "..");

function readNearby(name: string): string {
  const candidates = [
    join(PKG_ROOT, name),
    join(HERE, name),
    join(process.cwd(), name),
  ];
  for (const path of candidates) {
    if (existsSync(path)) return readFileSync(path, "utf8").trim();
  }
  return "";
}

export function loadStyleGuide(): string {
  return readNearby("poke-style.md");
}

export function loadFewShots(): string {
  return readNearby("examples/few-shots.md") || readNearby("few-shots.md");
}

export function buildStyleSection(opts: {
  features?: UserStyleFeatures;
  previousIssues?: LintIssue[];
  telegram?: boolean;
}): string {
  const guide = loadStyleGuide();
  const few = loadFewShots();
  const parts: string[] = [];

  if (guide) {
    parts.push(guide);
  } else {
    parts.push("Speak like a concise, witty friend texting. No customer-support phrasing.");
  }

  if (few) {
    parts.push("\n## Examples\n\n" + few);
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
        "- Prefer plain text over heavy markdown in casual chat.",
      ].join("\n"),
    );
  }

  return parts.join("\n").trim();
}

export function featuresFromPrompt(prompt: string | undefined): UserStyleFeatures | undefined {
  if (!prompt) return undefined;
  // Strip telegram bridge prefix if present
  const cleaned = prompt.replace(/^\[telegram\]\s*/i, "").trim();
  if (!cleaned) return undefined;
  return analyzeUserStyle(cleaned);
}

export function isTelegramPrompt(prompt: string | undefined): boolean {
  return !!prompt && prompt.trimStart().toLowerCase().startsWith("[telegram]");
}
