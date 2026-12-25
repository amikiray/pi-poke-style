import { extractEmojis, stripAllCodeAndUrls, stripFencedCode } from "./markdown-spans.ts";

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
  const stripped = stripAllCodeAndUrls(text).trim();
  const prose = stripped || stripFencedCode(text).trim();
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
  const latinWords = prose.match(LATIN_WORD_RE)?.length ?? 0;
  const wordCount =
    latinWords === 0 && cjkCount === 0
      ? prose.split(/\s+/).map((w) => w.trim()).filter(Boolean).length
      : latinWords + cjkCount;
  const isShort =
    prose.length > 0 &&
    (hasCjk && !hasLatin
      ? cjkCount <= 10 && prose.length <= 14
      : hasCjk && cjkCount >= latinWords
        ? wordCount <= 10 && prose.length <= 16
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
      : "conversational / multi-clause (match substance concisely; for casual rhetorical questions, industry gripes, forwarded long posts, or funny screenshots without an explicit analysis request, reply with 1 blunt first-instinct spoken line of ~6–26 Chinese chars — never give a balanced two-sided lecture, enumerate 3+ categories with '、', or close with an intake question)";
  const lines: string[] = [
    "Current user message style (computed, follow it):",
    `- length tier: ${lengthTier}`,
    `- casing: ${features.mostlyLowercase ? "mostly lowercase" : "mixed/normal"}`,
    `- emoji: ${emojiHint}`,
    `- language hint: ${features.languageHint}`,
  ];
  if (features.hasCjk) {
    lines.push(
      "- 中文硬约束（最高优先级）：全程直接用自然中文口语思考和拟稿。日常闲聊与生活实拍优先说平实大白话、给真诚直觉反馈或具体事实/经验判断（严禁强行抖机灵当段子手，严禁把雨雪花草树木拟人化编童话，严禁硬套陈年烂梗模板）。遇到随口反问吐槽、行业感慨或转发长文笔记但没让你写评审时，只给一句十来二十字的第一直觉干脆判断，严禁写两头端水综述，严禁顿号罗列三个及以上岗位/指标清单，结尾严禁像顾问猎头一样盘问反问。遇到半句古诗串烧/接头暗号/定型梗直接零铺垫对出经典恶搞或原版下半句（穿透拼音输入法同音错字，严禁抠错字硬拗谐音烂梗，严禁把夸张梗当真病号安抚，对方没提吃喝严禁看表催饭）。平视用“你”（禁用“您”和英文头衔），一句话说清就只发单条气泡（别硬凑双段式段子），看到带字图片（聊天/帖子截图、文档、终端报错、公告、带字梗图、图表数值）必须先逐字读清图内核心文字与数字并针对文字具体内容一句话点到位（严禁不读图里文字瞎评外观，同时绝不把截图复述一遍或点破作品名解释笑点；无字生活实拍图按真朋友直觉自然回应），不带冒号起手、不用分号、不用直角引号、不用破折号、不用书面公文词，结尾不追问需求",
    );
  }
  if (features.isGreeting) {
    lines.push(
      "- this looks like a greeting — reply with one short casual greeting back, do not report status or pitch help",
    );
  }
  return lines.join("\n");
}
