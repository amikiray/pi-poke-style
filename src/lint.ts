import {
  extractEmojis,
  normalizeEmoji,
  scanCodeSpans,
  stripAllCodeAndUrls,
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
  recentUserTexts?: string[];
  recentReplies?: string[];
  singleBubbleSuggest?: boolean;
}

const HAN_RE = /\p{Script=Han}/u;
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g;
const WRITTEN_ZH_RE = /以上建议|上述建议|总而言之|综上所述|具体而言/;
const LIST_LINE_RE = /^\s*(?:[-*•]|\d+[.)])\s+/;
const FRAME_OR_PREDICATE_CHAR_RE =
  /[我你他她它咱别不没莫勿再先可要会能敢肯还就都真太更最总又也只才偏把被让叫给连替跟向往对想说讲问看瞧盯吃喝拿抓抱夹欠收算是有在来去]/u;

const USER_FOOD_TOPIC_RE =
  /吃|饭|饿|餐|粥|火锅|烧烤|奶茶|咖啡|宵夜|夜宵|外卖|食堂|下馆子|点啥|面条|泡面|方便面|牛肉面|拉面|拌面|汤面|炒面|热干面|刀削面|炸酱面|阳春面|云吞面|车仔面|意面|米粉|螺蛳粉|酸辣粉|河粉|米线|粉丝汤|买菜|做菜|点菜|炒菜|青菜|冒菜|卤菜|烤肉|吃肉|红烧肉|五花肉|牛肉|羊肉|猪肉|鸡肉|汉堡|披萨|零食|甜点/u;
const USER_REAL_AILMENT_OR_SLEEP_RE =
  /发烧|感冒|生病|头疼|胃疼|嗓子疼|不舒服|医院|吃药|好困|太困|犯困|熬夜|失眠|刚醒|刚睡醒|起不来/u;
const UNSOLICITED_MEAL_NAGGING_RE =
  /(?:午饭|晚饭|早饭)(?:还)?没(?:吃|解决)[^\n。！？!?]{0,12}(?:吃|垫)|(?:先|快|赶紧)去吃(?:点|口|午饭|晚饭|早饭|饭)|记得(?:按时)?吃饭|别饿着/u;
const UNSOLICITED_BEDSIDE_CARE_RE =
  /醒了就好|别急着起身|慢点起身|别起太猛|多喝(?:点)?热水|注意(?:身体|休息|保暖)/u;
const USER_ZUOQI_TYPO_RE = /惊[做作]起/u;
const FORCED_ZUOQI_PUN_RE = /[做作]起活|病中[^\n]{0,8}[做作]活/u;
const USER_BUYAO_SLANG_RE = /补药/u;
const USER_REAL_MEDICINE_RE = /中药|西药|吃药|喝药|药方|汤药|开药/u;
const FORCED_BUYAO_PUN_RE =
  /补药[^\n]{0,8}(?:吃|喝|苦|方|汤|补身体)|(?:喝|吃|熬|开)[^\n]{0,6}补药/u;
const STALE_RENYIXIA_RE = /你忍一下/u;
const STALE_ROLEPLAY_NAWOZOU_RE =
  /(?:^|[，,。！？!?\n\s])[\u4e00-\u9fffA-Za-z0-9]{1,10}[:：]\s*那我走[?？~～。.]*[ \t]*(?:$|\r?\n)/u;
const STALE_PRICE_MY_FAULT_RE =
  /不是(?:它|这.{0,4}|东西|价格)的缺点[，,\s]*是我的缺点/u;
const FORCED_SCENERY_PERSONIFICATION_RE =
  /(?:雪|雨|太阳|冷空气)(?:估计|大概|可能|八成|看来)?(?:堵在路上|跟.{1,8}比较熟|先把.{1,6}位置.{0,4}占了|路过.{1,8}(?:直接)?绕道|自己(?:在)?忙)|朋友圈的雪[^\n。！？!?]{0,6}敬业|树(?:是)?一点(?:也|都)?没打算配合/u;
export const USER_EXPLICIT_LIST_INTENT_RE =
  /有哪些|哪几[个种家类款条项]|列一下|列举|清单|列表|推荐几[个家款种部首本条]|盘点/u;
const USER_WORK_OR_TECH_TASK_RE =
  /\b(?:review|bug|pr|ci)\b|报错|日志|代码|修复|排查|定位|区别|对比|步骤|教程|怎么(?:配|写|修|改|搭|用)/iu;
const BALANCED_HEDGE_LECTURE_RE =
  /(?:^|[，,。！？!?\n\s])(?:大方向(?:上)?(?:是|看)|总体(?:来看|来说|而言)|整体(?:来看|来说|而言)|客观(?:来看|来说|而言)|一分为二(?:地)?看)/u;
const CONSULTANT_ENUMERATION_RE =
  /[\u4e00-\u9fffA-Za-z0-9]{2,14}、[\u4e00-\u9fffA-Za-z0-9]{2,14}(?:、|(?:和|与|及|以及|或者|或)[\u4e00-\u9fffA-Za-z0-9]{2,14})/u;
const CONSULTANT_INTAKE_QUESTION_RE =
  /(?:^|[。！？!?\n])\s*你(?:现在|目前|这边|最近)?(?:是(?:在|想|准备|打算)|更(?:看重|倾向|关心))[^。！？!?\n]{1,22}[，,\s]*还是[^。！？!?\n]{1,24}[?？~～\s]*$/u;

const COMMON_3CHAR_GLUE = new Set([
  "是不是",
  "不知道",
  "没关系",
  "怎么了",
  "可以吗",
  "那倒是",
  "说不定",
  "差不多",
  "没什么",
  "为什么",
  "怎么办",
  "来不及",
  "睡不着",
]);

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

function extractNormalizedCjkClauses(rawText: string, alreadyStripped = false): string[] {
  const prose = alreadyStripped ? rawText ?? "" : stripAllCodeAndUrls(rawText ?? "");
  const rawClauses = prose
    .split(/[，,。！？!?\n；;：:~～、()（）“”"'‘’《》〈〉【】\[\]A-Za-z0-9]+/)
    .map((s) => s.trim());
  const out: string[] = [];
  for (const raw of rawClauses) {
    let cjk = (raw.match(CJK_CHAR_RE) ?? []).join("");
    cjk = cjk
      .replace(/^(?:哈哈+|嘿嘿+|呵呵+|不过|而且|但是|可是|所以|其实|只是|行吧|好吧|喂|的+)/u, "")
      .replace(/[的了呢啊呀吧嘛哦喔哈]+$/u, "");
    if (cjk.length >= 3) out.push(cjk);
  }
  return out;
}

function extractDelimitedCjk(rawText: string): string {
  const runs = rawText.match(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]+/g);
  return runs ? runs.join("|") : "";
}

export function findRepeatedPhrases(
  currentText: string,
  recentReplies: string[],
  userText = "",
  recentUserTexts?: string[],
  alreadyStripped = false,
): string[] {
  if (!currentText || !recentReplies || recentReplies.length === 0) return [];
  const currentClauses = extractNormalizedCjkClauses(currentText, alreadyStripped);
  if (currentClauses.length === 0) return [];

  const userContextRaw = [userText, ...(recentUserTexts ?? [])].filter(Boolean).join("\n");
  const userCjk = extractDelimitedCjk(userContextRaw);
  const historyFourGrams = new Set<string>();
  const historyThreeStems = new Set<string>();

  for (const prev of recentReplies.slice(-5)) {
    for (const clause of extractNormalizedCjkClauses(prev)) {
      if (clause.length === 3 && !COMMON_3CHAR_GLUE.has(clause)) {
        historyThreeStems.add(clause);
      }
      if (clause.length >= 4) {
        historyThreeStems.add(clause.slice(0, 3));
        historyThreeStems.add(clause.slice(-3));
        for (let i = 0; i <= clause.length - 4; i++) {
          historyFourGrams.add(clause.slice(i, i + 4));
        }
      }
    }
  }

  const fourHits: string[] = [];
  const threeHits: string[] = [];

  for (const clause of currentClauses) {
    if (clause.length >= 4) {
      let matchedInClause = "";
      for (let len = Math.min(8, clause.length); len >= 4; len--) {
        for (let i = 0; i <= clause.length - len; i++) {
          const sub = clause.slice(i, i + len);
          if (userCjk.includes(sub)) continue;
          let allFourInHistory = true;
          for (let k = 0; k <= sub.length - 4; k++) {
            if (!historyFourGrams.has(sub.slice(k, k + 4))) {
              allFourInHistory = false;
              break;
            }
          }
          if (allFourInHistory) {
            matchedInClause = sub;
            break;
          }
        }
        if (matchedInClause) break;
      }
      if (matchedInClause && !fourHits.includes(matchedInClause)) {
        fourHits.push(matchedInClause);
        continue;
      }
    }

    if (
      clause.length === 3 &&
      !COMMON_3CHAR_GLUE.has(clause) &&
      !userCjk.includes(clause) &&
      historyThreeStems.has(clause) &&
      !threeHits.includes(clause)
    ) {
      threeHits.push(clause);
    }
  }

  if (
    fourHits.length === 1 &&
    threeHits.length === 0 &&
    fourHits[0]!.length === 4 &&
    !FRAME_OR_PREDICATE_CHAR_RE.test(fourHits[0]!)
  ) {
    return [];
  }

  if (fourHits.length > 0) {
    return [...fourHits, ...threeHits].slice(0, 3);
  }
  if (threeHits.length >= 2) {
    return threeHits.slice(0, 3);
  }
  return [];
}

export function extractRecentAssistantHooks(
  recentReplies: string[],
  recentUserTexts?: string[],
): string[] {
  if (!recentReplies || recentReplies.length === 0) return [];
  const userCjk = extractDelimitedCjk((recentUserTexts ?? []).join("\n"));
  const seen = new Set<string>();
  const hooks: string[] = [];
  const recent = recentReplies.slice(-3).reverse();
  for (const reply of recent) {
    for (const clause of extractNormalizedCjkClauses(reply)) {
      if (clause.length < 3 || COMMON_3CHAR_GLUE.has(clause)) continue;
      const hook = clause.length > 9 ? clause.slice(0, 9) : clause;
      if (userCjk && userCjk.includes(hook)) continue;
      if (seen.has(hook)) continue;
      seen.add(hook);
      hooks.push(hook);
      if (hooks.length >= 6) return hooks;
    }
  }
  return hooks;
}

export function lintReply(text: string, options: LintOptions = {}): LintIssue[] {
  const issues: LintIssue[] = [];
  const raw = text ?? "";
  const codeSpans = scanCodeSpans(raw);
  const hasCodeBlock = codeSpans.some((s) => s.kind === "fence");
  const conversationalProse = stripAllCodeAndUrls(raw, codeSpans);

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

    if (
      !userRaw.includes("忍一下") &&
      STALE_RENYIXIA_RE.test(conversationalProse)
    ) {
      issues.push({
        code: "stale_meme_cliche",
        message: "硬套不合时宜的擦边老梗“你忍一下”，改成平实自然口语",
      });
    } else if (
      !userRaw.includes("那我走") &&
      STALE_ROLEPLAY_NAWOZOU_RE.test(conversationalProse)
    ) {
      issues.push({
        code: "stale_meme_cliche",
        message: "硬套“XX：那我走？”过时小品剧本格式，改成第一人称自然短句",
      });
    } else if (
      !userRaw.includes("我的缺点") &&
      STALE_PRICE_MY_FAULT_RE.test(conversationalProse)
    ) {
      issues.push({
        code: "stale_meme_cliche",
        message: "套用陈年营销号文案“贵不是它的缺点是我的缺点”，改成具体实在的经验判断或顺手接话",
      });
    }

    if (FORCED_SCENERY_PERSONIFICATION_RE.test(conversationalProse)) {
      issues.push({
        code: "forced_personification",
        message: "把雨雪树木硬拗成童话拟人段子，改成平实具体的事实或日常大白话",
      });
    }

    if (
      !hasCodeBlock &&
      !BALANCED_HEDGE_LECTURE_RE.test(userRaw) &&
      BALANCED_HEDGE_LECTURE_RE.test(conversationalProse)
    ) {
      issues.push({
        code: "balanced_hedge_lecture",
        message: "用了“大方向是/总体来说”端水综述腔，删掉正反两头平衡分析，只留一句第一直觉判断",
      });
    }
    const allowEnumeration =
      USER_EXPLICIT_LIST_INTENT_RE.test(userRaw) ||
      (!options.singleBubbleSuggest && USER_WORK_OR_TECH_TASK_RE.test(userRaw));
    if (
      !hasCodeBlock &&
      !allowEnumeration &&
      CONSULTANT_ENUMERATION_RE.test(conversationalProse)
    ) {
      issues.push({
        code: "consultant_enumeration",
        message: "闲聊里用顿号排比罗列了三项及以上岗位或术语清单，删掉枚举，只抓一个最核心的点直说",
      });
    }
    if (
      !hasCodeBlock &&
      !userRaw.includes("还是") &&
      CONSULTANT_INTAKE_QUESTION_RE.test(conversationalProse)
    ) {
      issues.push({
        code: "consultant_intake_question",
        message: "结尾像顾问或猎头一样二选一盘问对方处境（“你是在…还是…？”），直接删掉结尾追问",
      });
    }

    if (userRaw.trim()) {
      if (!USER_FOOD_TOPIC_RE.test(userRaw) && UNSOLICITED_MEAL_NAGGING_RE.test(conversationalProse)) {
        issues.push({
          code: "nagging_caretaker",
          message: "对方没聊吃饭却主动催饭叮嘱，去掉家长式催饭，直接接对方的话题或梗",
        });
      } else if (
        !USER_REAL_AILMENT_OR_SLEEP_RE.test(userRaw) &&
        UNSOLICITED_BEDSIDE_CARE_RE.test(conversationalProse)
      ) {
        issues.push({
          code: "nagging_caretaker",
          message: "把夸张玩梗当成真病号或刚睡醒去护工式安抚，改成顺梗接下句或冷面吐槽",
        });
      }
      if (USER_ZUOQI_TYPO_RE.test(userRaw) && FORCED_ZUOQI_PUN_RE.test(conversationalProse)) {
        issues.push({
          code: "forced_typo_pun",
          message: "抠输入法同音错字硬造谐音烂梗，直接按原梗“垂死病中惊坐起”对暗号接下句",
        });
      } else if (
        USER_BUYAO_SLANG_RE.test(userRaw) &&
        !USER_REAL_MEDICINE_RE.test(userRaw) &&
        FORCED_BUYAO_PUN_RE.test(conversationalProse)
      ) {
        issues.push({
          code: "forced_typo_pun",
          message: "把“补药（不要）”输入法谐音当真补药硬造烂梗，直接按“不要”原意自然接话",
        });
      }
    }

    if (!hasCodeBlock && options.recentReplies && options.recentReplies.length > 0) {
      const repeated = findRepeatedPhrases(
        conversationalProse,
        options.recentReplies,
        userRaw,
        options.recentUserTexts,
        true,
      );
      if (repeated.length > 0) {
        issues.push({
          code: "self_repeat",
          message: `复用了前几轮刚说过的句式或口头禅（${repeated.map((s) => `“${s}”`).join("、")}），下一轮务必换全新角度，别来回念同一句台词`,
        });
      }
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
      if (
        !userRaw.includes("；") &&
        !userRaw.includes(";") &&
        (conversationalProse.includes("；") || conversationalProse.includes(";"))
      ) {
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
