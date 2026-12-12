import {
  extractEmojis,
  normalizeEmoji,
  stripAllCodeAndUrls,
  stripFencedCode,
} from "./markdown-spans.ts";

export interface LintIssue {
  code: string;
  message: string;
}

export interface LintOptions {
  userHadEmoji?: boolean;
  userEmojis?: string[];
  userLength?: number;
  userIsShort?: boolean;
  userText?: string;
}

const HAN_RE = /\p{Script=Han}/u;
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g;
const WRITTEN_ZH_RE = /以上建议|上述建议|总而言之|综上所述|具体而言/;
const LIST_LINE_RE = /^\s*(?:[-*•]|\d+[.)])\s+/;

const BANNED: Array<{ code: string; re: RegExp; message: string }> = [
  { code: "bot_help_today", re: /\bhow can i help you(?: today)?\b/i, message: "客服开场白" },
  { code: "bot_let_me_know", re: /\blet me know if you (?:need|have)\b/i, message: "客服收尾" },
  { code: "bot_need_assistance", re: /\bneed (?:any )?assistance\b/i, message: "客服腔" },
  { code: "bot_anything_else", re: /\b(is there )?anything else\b/i, message: "客服追问" },
  { code: "bot_anything_specific", re: /\banything specific you want to know\b/i, message: "客服追问" },
  { code: "bot_no_problem_at_all", re: /\bno problem at all\b/i, message: "客服腔" },
  { code: "bot_carry_out", re: /\bi.?ll carry that out right away\b/i, message: "客服腔" },
  { code: "bot_apologize_confusion", re: /\bi apologize for the confusion\b/i, message: "客服腔" },
  {
    code: "bot_zh_help",
    re: /有什么(我可以|能)?帮|还需要我|有什么想了解的|完全没问题|我马上(为您|帮你)?处理|抱歉造成(了)?困扰/,
    message: "中文客服腔",
  },
];

export function lintReply(text: string, options: LintOptions = {}): LintIssue[] {
  const issues: LintIssue[] = [];
  const withoutFences = stripFencedCode(text ?? "");
  const hasCodeBlock = withoutFences !== (text ?? "");
  const conversationalProse = stripAllCodeAndUrls(text ?? "");

  for (const rule of BANNED) {
    if (rule.re.test(conversationalProse)) {
      issues.push({ code: rule.code, message: rule.message });
    }
  }

  const userRaw = options.userText ?? "";
  if (HAN_RE.test(conversationalProse)) {
    const unquotedNin = conversationalProse.replace(/["'“‘]您["'”’]/g, "");
    if (!userRaw.includes("您") && unquotedNin.includes("您")) {
      issues.push({
        code: "formal_nin",
        message: "使用了疏远拘谨的敬语“您”，日常聊天平视用“你”",
      });
    }
    if (
      !userRaw.includes("——") &&
      (conversationalProse.includes("——") ||
        /[\u4e00-\u9fff]\s*—\s*[\u4e00-\u9fff]/.test(conversationalProse))
    ) {
      issues.push({
        code: "literary_dash",
        message: "聊天里用了书面语破折号“——”，改成自然短句直接说",
      });
    }
    if (
      !/[「」『』]/.test(userRaw) &&
      /[「」『』]/.test(conversationalProse)
    ) {
      issues.push({
        code: "corner_quotes",
        message: "日常简体聊天少用直角引号「」，普通名词直接写",
      });
    }
    if (WRITTEN_ZH_RE.test(conversationalProse)) {
      issues.push({
        code: "written_prose",
        message: "聊天里用了“以上建议/综上所述”等书面公文词，改成自然口语",
      });
    }
    if (/\b(?:Administrator|Endministrator)\b/.test(conversationalProse) && !/[A-Za-z]/.test(userRaw)) {
      issues.push({
        code: "mixed_en_title",
        message: "纯中文对话里夹杂了英文称呼 Administrator，中文里用“你”或自然称“管理员”",
      });
    }
  }

  const replyEmojis = extractEmojis(conversationalProse);
  if (!options.userHadEmoji && replyEmojis.length > 0) {
    issues.push({ code: "emoji_first", message: "用户没用 emoji，回复却先用了" });
  } else if (options.userHadEmoji && options.userEmojis && replyEmojis.length > 0) {
    const userSet = new Set(options.userEmojis.map(normalizeEmoji).filter(Boolean));
    if (replyEmojis.some((e) => userSet.has(normalizeEmoji(e)))) {
      issues.push({ code: "emoji_repeat", message: "复用了用户刚用过的同一个 emoji" });
    }
  }

  const userLen = options.userLength ?? 0;
  if (options.userIsShort && !hasCodeBlock) {
    const compact = conversationalProse.replace(/\s+/g, " ").trim();
    const replyLen = compact.length;
    const cjkChars = compact.match(CJK_CHAR_RE)?.length ?? 0;
    const isCjkReply = cjkChars > 0 && cjkChars >= replyLen * 0.3;
    const maxLen = isCjkReply ? Math.max(75, userLen * 9) : Math.max(120, userLen * 8);
    if (replyLen > maxLen) {
      issues.push({
        code: "length_mismatch",
        message: `用户很短（${userLen}），回复却很长（${replyLen}）`,
      });
    }
    if (isCjkReply) {
      if (!userRaw.includes("；") && !userRaw.includes(";") && conversationalProse.includes("；")) {
        issues.push({
          code: "casual_semicolon",
          message: "短句闲聊用了分号“；”排比长句，改成简短大白话",
        });
      }
      const bubbles = conversationalProse
        .split(/\n\s*\n+/)
        .map((b) => b.trim())
        .filter((b) => b && !b.split("\n").some((line) => LIST_LINE_RE.test(line)));
      if (bubbles.some((b) => (b.match(CJK_CHAR_RE)?.length ?? 0) > 40)) {
        issues.push({
          code: "bubble_too_long",
          message: "单条闲聊气泡过长（超过40个汉字），每条气泡只留一句二十来字的短口语",
        });
      }
    }
  }

  return issues;
}

export function formatLintFeedback(issues: LintIssue[]): string {
  if (issues.length === 0) return "";
  const lines = issues.map((i) => `- ${i.code}: ${i.message}`);
  return [
    "Style feedback from your previous reply (fix next time; do not apologize about this):",
    ...lines,
  ].join("\n");
}
