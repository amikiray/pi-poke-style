import { extractEmojis, stripFencedCode } from "./markdown-spans.ts";

export interface UserStyleFeatures {
  text: string;
  length: number;
  wordCount: number;
  mostlyLowercase: boolean;
  hasEmoji: boolean;
  emojis: string[];
  hasCjk: boolean;
  hasLatin: boolean;
  languageHint: "zh" | "en" | "mixed" | "other";
  isShort: boolean;
  isGreeting: boolean;
}

const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/;
const LATIN_RE = /[A-Za-z]/;
const GREETING_RE =
  /^(hi|hey|yo|hello|sup|morning|evening|hi there|hey there|嗨|你好[啊呀哇]?|早|早安|早上好|中午好|下午好|晚上好|哈喽|在吗|在不在)[\s!！.。?？~～]*$/i;
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g;
const LATIN_WORD_RE = /[A-Za-z0-9]+(?:'[A-Za-z0-9]+)*/g;

export { extractEmojis };

export function countWords(prose: string): number {
  const latin = prose.match(LATIN_WORD_RE)?.length ?? 0;
  const cjk = prose.match(CJK_CHAR_RE)?.length ?? 0;
  if (latin === 0 && cjk === 0) {
    return prose.split(/\s+/).map((w) => w.trim()).filter(Boolean).length;
  }
  return latin + cjk;
}

export function analyzeUserStyle(raw: string): UserStyleFeatures {
  const text = (raw ?? "").trim();
  const prose = stripFencedCode(text).trim();
  const letters = prose.replace(/[^A-Za-z]/g, "");
  const lower = letters.replace(/[^a-z]/g, "").length;
  const mostlyLowercase =
    letters.length >= 3 ? lower / letters.length >= 0.85 : false;
  const emojis = extractEmojis(prose);
  const hasEmoji = emojis.length > 0;
  const hasCjk = CJK_RE.test(prose);
  const hasLatin = LATIN_RE.test(prose);
  let languageHint: UserStyleFeatures["languageHint"] = "other";
  if (hasCjk && hasLatin) languageHint = "mixed";
  else if (hasCjk) languageHint = "zh";
  else if (hasLatin) languageHint = "en";

  const cjkCount = prose.match(CJK_CHAR_RE)?.length ?? 0;
  const wordCount = countWords(prose);
  const isShort =
    prose.length > 0 &&
    (hasCjk && !hasLatin
      ? cjkCount <= 10 && prose.length <= 14
      : prose.length <= 28 && wordCount <= 7);

  return {
    text,
    length: prose.length,
    wordCount,
    mostlyLowercase,
    hasEmoji,
    emojis,
    hasCjk,
    hasLatin,
    languageHint,
    isShort,
    isGreeting: GREETING_RE.test(prose),
  };
}

export function formatStyleHints(features: UserStyleFeatures): string {
  const emojiHint = features.hasEmoji
    ? features.emojis.length > 0
      ? `present — you may use at most one common emoji, never reusing ${features.emojis.join(" ")}`
      : "present — you may use at most one common emoji, different from theirs"
    : "none — do not use emoji";
  const lengthTier = features.isGreeting
    ? "short greeting (send 1 single brief bubble of ~2–10 Chinese chars or a few English words, do not split into multiple bubbles unless referencing active context)"
    : features.isShort
      ? "short (prefer 1 crisp understated bubble of ~5–22 Chinese chars when one line lands cleanly, or at most 2 short bubbles under ~45 Chinese chars total; never pad a second punchline bubble)"
      : "conversational / multi-clause (match substance concisely; for funny screenshots or everyday anecdotes, reply with 1–2 understated spoken lines without restating the post or explaining the joke)";
  const lines: string[] = [
    "Current user message style (computed, follow it):",
    `- length tier: ${lengthTier}`,
    `- casing: ${features.mostlyLowercase ? "mostly lowercase" : "mixed/normal"}`,
    `- emoji: ${emojiHint}`,
    `- language hint: ${features.languageHint}`,
  ];
  if (features.hasCjk) {
    lines.push(
      "- 中文硬约束（最高优先级）：全程直接用自然中文口语思考和拟稿。日常闲聊与生活实拍优先说平实大白话、给真诚直觉反馈或具体事实/经验判断（严禁强行抖机灵当段子手，严禁把雨雪花草树木拟人化编童话，严禁硬套“你忍一下”“XX：那我走？”“贵不是它的缺点是我的缺点”等陈年烂梗）。遇到半句古诗串烧/接头暗号/定型梗直接零铺垫对出经典恶搞或原版下半句（穿透拼音输入法同音错字，严禁抠错字硬拗谐音烂梗，严禁把夸张梗当真病号安抚，对方没提吃喝严禁看表催饭）。平视用“你”（禁用“您”和英文 Administrator），一句话说清就只发单条气泡（别硬凑“第一句复述+第二句升华”的双段式段子），看到搞笑截图/梗图顺杆冷面点半句即可（生活实拍图按真朋友直觉自然回应，绝不没话找话泼冷水，绝不点破作品名解释笑点），不带“要吃的话：”等冒号起手、不用分号“；”、不用直角引号「」、不用“——”、不用“以上建议/多数地方是”等书面公文词，结尾不追问需求",
    );
  }
  if (features.isGreeting) {
    lines.push(
      "- this looks like a greeting — reply with one short casual greeting back, do not report status or pitch help",
    );
  }
  return lines.join("\n");
}
