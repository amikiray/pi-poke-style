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
}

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
  const conversationalProse = stripAllCodeAndUrls(text ?? "");

  for (const rule of BANNED) {
    if (rule.re.test(conversationalProse)) {
      issues.push({ code: rule.code, message: rule.message });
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
  if (options.userIsShort) {
    const replyLen = conversationalProse.replace(/\s+/g, " ").trim().length;
    const hasCodeBlock = withoutFences !== (text ?? "");
    if (!hasCodeBlock && replyLen > Math.max(120, userLen * 8)) {
      issues.push({
        code: "length_mismatch",
        message: `用户很短（${userLen}），回复却很长（${replyLen}）`,
      });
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
