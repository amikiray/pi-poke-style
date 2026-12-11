/** Analyze a user message for style features we can mirror. */

export interface UserStyleFeatures {
  text: string;
  length: number;
  wordCount: number;
  mostlyLowercase: boolean;
  hasEmoji: boolean;
  hasCjk: boolean;
  hasLatin: boolean;
  languageHint: "zh" | "en" | "mixed" | "other";
  isShort: boolean;
  isGreeting: boolean;
}

const EMOJI_RE =
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/u;
const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/;
const LATIN_RE = /[A-Za-z]/;
const GREETING_RE =
  /^(hi|hey|yo|hello|sup|嗨|你好|早|晚上好|哈喽|在吗)[\s!！.。?？~～]*$/i;
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g;
const LATIN_WORD_RE = /[A-Za-z0-9]+(?:'[A-Za-z0-9]+)*/g;

function stripCodeFences(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ").trim();
}

/** Latin whitespace-words + each CJK ideograph as one unit (so 中文 isn't always "1 word"). */
export function countWords(prose: string): number {
  const latin = prose.match(LATIN_WORD_RE)?.length ?? 0;
  const cjk = prose.match(CJK_CHAR_RE)?.length ?? 0;
  if (latin === 0 && cjk === 0) {
    // Fallback: any non-space token (emoji-only, etc.)
    return prose.split(/\s+/).map((w) => w.trim()).filter(Boolean).length;
  }
  return latin + cjk;
}

export function analyzeUserStyle(raw: string): UserStyleFeatures {
  const text = (raw ?? "").trim();
  const prose = stripCodeFences(text);
  const letters = prose.replace(/[^A-Za-z]/g, "");
  const lower = letters.replace(/[^a-z]/g, "").length;
  const mostlyLowercase =
    letters.length >= 3 ? lower / letters.length >= 0.85 : false;
  const hasEmoji = EMOJI_RE.test(prose);
  const hasCjk = CJK_RE.test(prose);
  const hasLatin = LATIN_RE.test(prose);
  let languageHint: UserStyleFeatures["languageHint"] = "other";
  if (hasCjk && hasLatin) languageHint = "mixed";
  else if (hasCjk) languageHint = "zh";
  else if (hasLatin) languageHint = "en";

  const wordCount = countWords(prose);

  return {
    text,
    length: prose.length,
    wordCount,
    mostlyLowercase,
    hasEmoji,
    hasCjk,
    hasLatin,
    languageHint,
    isShort: prose.length > 0 && prose.length <= 24 && wordCount <= 6,
    isGreeting: GREETING_RE.test(prose),
  };
}

/** Human-readable block injected into the style section each turn. */
export function formatStyleHints(features: UserStyleFeatures): string {
  const lines: string[] = [
    "Current user message style (computed, follow it):",
    `- length: ${features.length} chars, ~${features.wordCount} words` +
      (features.isShort ? " (short — keep your reply short)" : ""),
    `- casing: ${features.mostlyLowercase ? "mostly lowercase" : "mixed/normal"}`,
    `- emoji: ${features.hasEmoji ? "present — you may use at most one, different from theirs" : "none — do not lead with emoji"}`,
    `- language hint: ${features.languageHint}`,
  ];
  if (features.isGreeting) {
    lines.push("- this looks like a greeting — reply briefly, do not pitch help");
  }
  return lines.join("\n");
}
