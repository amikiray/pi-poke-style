/** Rule-based style lint for assistant replies. */

export interface LintIssue {
  code: string;
  message: string;
}

export interface LintOptions {
  userHadEmoji?: boolean;
  userLength?: number;
  userIsShort?: boolean;
}

const BANNED: Array<{ code: string; re: RegExp; message: string }> = [
  { code: "bot_help_today", re: /\bhow can i help you today\b/i, message: "客服开场白" },
  { code: "bot_let_me_know", re: /\blet me know if you (need|have)\b/i, message: "客服收尾" },
  { code: "bot_anything_else", re: /\b(is there )?anything else\b/i, message: "客服追问" },
  { code: "bot_hope_helps", re: /\bi hope this helps\b/i, message: "客服收尾" },
  { code: "bot_great_question", re: /\bgreat question\b/i, message: "拍马屁" },
  { code: "bot_certainly", re: /\bcertainly[!.,]?\b/i, message: "客服腔" },
  { code: "bot_happy_to", re: /\bi.?d be (?:happy|glad) to\b|\bi am (?:happy|glad) to\b|\bi.?m (?:happy|glad) to\b/i, message: "客服腔" },
  { code: "bot_apologize_confusion", re: /\bi apologize for the confusion\b/i, message: "客服腔" },
  { code: "bot_sure_thing", re: /\bsure thing\b/i, message: "客服腔" },
  { code: "bot_feel_free", re: /\bfeel free to\b/i, message: "客服腔" },
  { code: "bot_zh_help", re: /有什么(我可以|能)?帮|还需要我|如有其他问题|希望对你有帮助|很高兴为你/, message: "中文客服腔" },
  // Praise form only (requires ! / ！) — avoids flagging "这是个好问题" mid-sentence.
  { code: "bot_zh_great", re: /好问题[!！]/, message: "中文拍马屁" },
  { code: "contrastive", re: /\bnot just\b[\s\S]{0,40}\bbut\b/i, message: "禁用 not just X but Y" },
];

const EMOJI_RE =
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/u;
/** Em dash, en dash, or triple-hyphen used as a dash. */
const DASH_RE = /—|–|---/;
const MD_HEADING_RE = /^#{1,6}\s+/m;
const MD_BOLD_DECOR_RE = /\*\*[^*]{1,40}\*\*/;

function proseOnly(text: string): string {
  return text.replace(/```[\s\S]*?```/g, "");
}

export function lintReply(text: string, options: LintOptions = {}): LintIssue[] {
  const issues: LintIssue[] = [];
  const prose = proseOnly(text ?? "");

  for (const rule of BANNED) {
    if (rule.re.test(prose)) {
      issues.push({ code: rule.code, message: rule.message });
    }
  }

  if (DASH_RE.test(prose)) {
    issues.push({ code: "em_dash", message: "出现了破折号 — / – / ---" });
  }

  if (!options.userHadEmoji && EMOJI_RE.test(prose)) {
    issues.push({ code: "emoji_first", message: "用户没用 emoji，回复却先用了" });
  }

  if (MD_HEADING_RE.test(prose)) {
    issues.push({ code: "md_heading", message: "闲聊式回复里用了 markdown 标题" });
  }

  // Decorative bold in short chatty replies (heuristic)
  const userLen = options.userLength ?? 0;
  if (userLen > 0 && userLen <= 40 && MD_BOLD_DECOR_RE.test(prose) && !prose.includes("```")) {
    issues.push({ code: "md_bold", message: "短回复里堆了加粗" });
  }

  if (options.userIsShort) {
    const replyLen = prose.trim().length;
    if (replyLen > Math.max(120, userLen * 8)) {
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
