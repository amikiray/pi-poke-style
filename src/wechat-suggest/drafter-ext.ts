import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { UserStyleFeatures } from "../analyze.ts";
import { cleanSanitizedOutboundText } from "../bubbles.ts";
import { parseWeChatEnvelopeRoute, stripChatEnvelope } from "../envelope.ts";
import {
  findRepeatedPhrases,
  lintReply,
  USER_EXPLICIT_LIST_INTENT_RE,
  type LintIssue,
} from "../lint.ts";
import { sliceUtf16Safe } from "../markdown-spans.ts";
import { normalizePersonaId } from "../personas.ts";
import { normalizeChinesePunctuation, stripTrailingChatPeriod } from "../punctuation.ts";
import { richMarkdownToPlainText } from "../telegram/rich-to-plain.ts";
import type { WeChatSuggestStyleConfig } from "./config.ts";
import type { WeChatMessageItem } from "./transport.ts";

export type CandidateAngle = "warm" | "wit" | "direct" | string;
export type TurnDynamicsKind =
  | "peer_meme_or_cipher"
  | "peer_visual_share"
  | "peer_reacting_to_self"
  | "peer_asking_or_planning"
  | "peer_sharing_or_bantering";

export interface ReplyCandidate {
  angle: CandidateAngle;
  text: string;
  issues: LintIssue[];
}

export interface IncomingImageAttachment {
  dataUrl: string;
  key?: string;
  mimeType?: string;
  byteLength?: number;
  variant?: string;
}

export interface SuggestTurnRuntimeHint {
  sourceTarget: string;
  sourceDisplayName: string;
  candidateCount: number;
  hasAttachedImages: boolean;
  needsImageSummary?: boolean;
  imageSummaryHint?: string | null;
  burstMessageCount?: number;
  turnDynamics: TurnDynamicsKind;
  turnDirective: string;
  recentSelfContextNote?: string | null;
  antiRepeatHooks: string[];
  anchorTimestampMs?: number;
}

const DEFAULT_ANGLES: CandidateAngle[] = ["warm", "wit", "direct"];
const LOOKUP_TOOLS_KEY = "lookup_tools";
const SCOPED_MEMORY_KEY = "scoped_memory";
const SUGGEST_CONTRACT_KEY = "wechat_suggest_contract";

const CANONICAL_SECTION_ORDER: readonly string[] = [
  "model",
  "cwd",
  LOOKUP_TOOLS_KEY,
  SCOPED_MEMORY_KEY,
  "moegirl_wiki",
  "meme_wiki",
  "poke_style",
  SUGGEST_CONTRACT_KEY,
];

const AMR_META_SUFFIX_RE = /\s*\[(?:source|added|updated|conf|id):[^\]]+\]\s*$/gi;

const LEADING_PREFIX_RE =
  /^\s*(?:(?:方案|候选|回复|建议|选项)\s*[一二三四五1-5]\s*[:：、.\-]\s*|(?:warm|wit|direct|顺接|冷面|干脆|稳妥|轻调侃|直球|平实|直觉|延伸|留白|追问)\s*[:：]\s*|[1-5]\s*(?:[)）]\s*|[.、:：\-](?!\d)\s*)|[①②③④⑤]\s*|[-*•]\s+)/i;

const WRAP_QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["“", "”"],
  ["「", "」"],
  ["『", "』"],
  ["'", "'"],
];

const QUOTE_PREFIX_STRIP_RE = /^\[引用:\s*[\s\S]*?\]\s*/u;
const QUESTION_TAIL_RE =
  /(?:吗|呢|么|(?<!没)啥|哪|谁|怎么|咋|几|多少|(?:了|完|好|到|吃|睡|走|来|醒|下班|出门|更新|看)没)[~～。.！!）)\s]*$/u;
const DECLARATIVE_CLAUSE_HEAD_RE =
  /^(?:不知道|不清楚|记不清|忘了|不管|无论|并不是|倒不是|也没说|没说)/u;
const SPOKEN_INTERROGATIVE_CLAUSE_RE =
  /(?:为啥|为什么|怎么回事|咋回事|怎么搞|咋搞|怎么办|咋办|怎么弄|咋弄|怎么说|几点|多少钱|多久|多远|哪(?:里|儿|家|个|把|款|条|张|只|件|套|种|边|区|位|块|天|顿)|(?<!不)(?:咋样|怎么样)|要不要|好不好|行不行|去不去|吃不吃|来不来|买不买|打不打|玩不玩|看不看|有没有|是不是|对不对|能不能|可不可以|方不方便)/u;
const PEER_SHORT_REACTION_RE =
  /^(?:卧槽|我去|我靠|我天|天哪|好家伙|妈呀|啊+|哦+|噢+|诶+|哈+|牛逼|牛啊|牛的|离谱|绝了|好吓人|太吓人|吓人|背后一凉|后背发凉|真的假的|真假|不是吧|不会吧|这么狠|这么夸张|这么猛|太狠了|太真实了|真实|太惨了|好惨|太秀了|秀啊|确实|那确实|是啊|对啊|对呀|是的|也是|有道理|没毛病|可以啊|可以的|回答不错|说得对|扎心了|有画面了|格局打开|服了|难绷|笑死|笑发财了|救命|666+|[?？!！。.~～，,\s])+$/u;

const KNOWN_ALNUM_MEME_CIPHER_RE =
  /^(?:u1s1|yyds|xswl|awsl|nsdd|srds|dbq|pyq|zqsg|blx|nbcs|yygq|gkd|bdjw|ssfd|bhs|kdl|szd|tql|wsl|[bcdfghjklmnpqrstwxyz]{4,10})$/i;
const MEME_OR_CIPHER_CUE_RE =
  /垂死|病中|惊[坐做作]起|少小离家|巴山楚水|苟利|风萧萧|春宵一刻|洛阳亲友|天生我材|两个黄鹂|两岸猿声|床前明月|清明时节|十年生死|问君能有|爷娘闻女|商女不知|山重水复|劝君更尽|葡萄美酒|借问酒家|远赴人间|臣本布衣|宫廷玉液|奇变偶不变|天王盖地|大威天龙|三年之期|人在家中|莫欺少年|优势在我|飞龙骑脸|书桓走|裂开|麻了|丸辣|红温|破防|汗流浃背|天塌了|人没了|小丑|神金|赤石|构史|硬控|吗喽/u;

const UNSOLICITED_PROMISE_RE =
  /回头我帮你|周末我陪你|改天我(?:请你|陪你|帮你)|我陪你(?:把|去|过一遍)|包在我身上/u;
const PEER_HELP_INVITE_RE = /帮|陪|教|修|看看|怎么弄|咋弄|请客/u;
const OILY_CLICHE_RE =
  /这波算我赚到|办个人画展|凑一套挂墙上|天然.{0,10}暖手宝/u;
const CJK_CHAR_GLOBAL_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g;
const CJK_HAN_SINGLE_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/u;
const CJK_OR_FULLWIDTH_RE =
  /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/u;
const TRAILING_PUNCT_RE = /[，,。！？!?；;：:~～…—)）\]】”’"']$/u;
const LEADING_PUNCT_RE = /^[，,。！？!?；;：:~～…—(（\[【“‘"']/u;
const TOPIC_COLON_LECTURE_RE = /[\u4e00-\u9fff]{2,18}：[^。！？!?\n]{8,}/u;

const IMAGE_SUMMARY_LINE_RE =
  /^\s*(?:\[\s*(?:画面|图片|图片摘要|image_summary)\s*[:：]\s*([^\]]+)\]|(?:画面|图片摘要|image_summary)\s*[:：]\s*(.+))\s*$/iu;

const STRUCTURED_REPORT_MARKER_RE =
  /(?:^|\s)(?:[一二三四五六七八九十]+、|\d+\.\s|[•●▪]\s|#{1,4}\s|--[a-z0-9-]+)/m;
const NATURAL_PROSE_OR_PUNCT_RE = /[\u4e00-\u9fff\s，,。：:；;！!？?\n]/u;
const WECHAT_ENVELOPE_SPLIT_RE =
  /^(\[wechat\|[^\]]+\]\s*)([\s\S]*?)(\n\n\[time\][^\n]*)$/i;
const REPAIR_PROMPT_HEAD_RE = /^刚才(?:的草稿|这句草稿)/u;

export const DEFAULT_STALE_HISTORY_MAX_AGE_MINUTES = 12 * 60;
export const DEFAULT_OVERNIGHT_RESET_GAP_MINUTES = 10 * 60;

function toSafeSlug(raw: string, fallback = "default"): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 80);
  if (!cleaned || !/^[a-z0-9]/.test(cleaned)) {
    return cleaned ? `s-${cleaned}`.slice(0, 80) : fallback;
  }
  return cleaned;
}

function expandHomeDir(rawPath: string): string {
  const home = process.env.PI_USER_HOME || homedir();
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/")) return join(home, rawPath.slice(2));
  return rawPath;
}

function resolveChatNamespaceAndAmrDir(agentDir: string): {
  namespace: string;
  amrRepoDir: string;
} {
  const absAgentDir = resolve(agentDir);
  const base = basename(absAgentDir).toLowerCase();
  const envNamespace = process.env.PI_MEMORY_NAMESPACE?.trim();
  let namespace = envNamespace
    ? toSafeSlug(envNamespace, "default")
    : toSafeSlug(base.replace(/^\.pi[-_]?/, "") || "default", "default");
  if (!envNamespace && namespace === "agent") namespace = "default";
  const envAmrRepoDir = process.env.PI_AMR_REPO_DIR?.trim();
  let amrRepoDir = resolve(
    envAmrRepoDir
      ? expandHomeDir(envAmrRepoDir)
      : join(process.env.PI_USER_HOME || homedir(), ".pi", "memory"),
  );

  const cfgPath = join(absAgentDir, "scoped-memory.json");
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
      if (typeof parsed.namespace === "string" && parsed.namespace.trim()) {
        namespace = toSafeSlug(parsed.namespace, namespace);
      }
      if (typeof parsed.amrRepoDir === "string" && parsed.amrRepoDir.trim()) {
        amrRepoDir = resolve(expandHomeDir(parsed.amrRepoDir.trim()));
      }
    } catch {}
  }

  return { namespace, amrRepoDir };
}

function readCleanMarkdownBullets(filePath: string, maxChars: number): string {
  if (!filePath || !existsSync(filePath)) return "";
  try {
    const raw = readFileSync(filePath, "utf8");
    const lines = raw
      .split(/\r?\n/)
      .map((line) => line.replace(AMR_META_SUFFIX_RE, "").trim())
      .filter((line) => line.length > 0 && !line.startsWith("#") && !/\bstale\s*:/i.test(line));
    const joined = lines.join("\n").trim();
    if (!joined) return "";
    return joined.length > maxChars
      ? joined.slice(0, Math.max(1, maxChars - 1)).trimEnd() + "…"
      : joined;
  } catch {
    return "";
  }
}

export function loadSafeReadOnlyMemorySlice(opts: {
  agentDir: string;
  targetAlias: string;
  userProfilePath?: string | null;
  personaId?: string | null;
}): string {
  const { namespace, amrRepoDir } = resolveChatNamespaceAndAmrDir(opts.agentDir);
  const targetSlug = toSafeSlug(`wechat-private-${opts.targetAlias}`, "wechat-private-default");
  const scopeKey = `wechat:private:${opts.targetAlias.toLowerCase()}`;

  let userNotes = "";
  if (opts.userProfilePath !== null) {
    if (typeof opts.userProfilePath === "string" && opts.userProfilePath.trim()) {
      userNotes = readCleanMarkdownBullets(opts.userProfilePath.trim(), 750);
    } else {
      const amrScopedUser = join(amrRepoDir, "scopes", namespace, "USER.md");
      const localWorkspaceUser = join(resolve(opts.agentDir), "USER.md");
      const parts = [
        readCleanMarkdownBullets(amrScopedUser, 650),
        readCleanMarkdownBullets(localWorkspaceUser, 450),
      ].filter(Boolean);
      const dedupedLines = [
        ...new Set(parts.join("\n").split("\n").map((l) => l.trim()).filter(Boolean)),
      ];
      userNotes = dedupedLines.join("\n").slice(0, 800);
    }
  }

  const contactMemPath = join(amrRepoDir, "scopes", namespace, targetSlug, "MEMORY.md");
  const contactNotes = readCleanMarkdownBullets(contactMemPath, 900);

  const personaSlug = opts.personaId ? normalizePersonaId(opts.personaId) : "";
  const personaMemPath = personaSlug
    ? join(amrRepoDir, "scopes", namespace, targetSlug, "personas", `${personaSlug}.md`)
    : "";
  const personaNotes = personaMemPath ? readCleanMarkdownBullets(personaMemPath, 600) : "";

  if (!userNotes && !contactNotes && !personaNotes) return "";

  const out: string[] = [
    "Active L0 context for this conversation (authoritative over older contradicted logs; use silently like a friend who remembers, never recite as a list):",
  ];
  if (userNotes) {
    out.push("User profile & reply-style preferences:");
    out.push(userNotes);
  }
  if (contactNotes) {
    out.push(`Conversation memories (${scopeKey}):`);
    out.push(contactNotes);
  }
  if (personaNotes && personaSlug) {
    out.push(`Persona relationship memories (persona=${personaSlug} in ${scopeKey}):`);
    out.push(personaNotes);
  }
  return out.join("\n").replace(/<\s*(\/?)\s*scoped_memory\s*>/gi, "＜$1scoped_memory＞");
}

export function loadUserVoiceProfile(
  style: Pick<WeChatSuggestStyleConfig, "agentDir" | "userProfilePath">,
): string {
  if (!style.agentDir && !style.userProfilePath) return "";
  return loadSafeReadOnlyMemorySlice({
    agentDir: style.agentDir || process.cwd(),
    targetAlias: "default",
    userProfilePath: style.userProfilePath,
  });
}

export function extractImmediatePeerUtterance(
  item: Pick<WeChatMessageItem, "kind" | "text">,
): string {
  const raw = (item.text ?? "").trim();
  if (item.kind === "quote") {
    return raw.replace(QUOTE_PREFIX_STRIP_RE, "").trim();
  }
  return raw;
}

export function hasSubstantivePeerQuestion(rawText: string): boolean {
  const text = rawText.replace(QUOTE_PREFIX_STRIP_RE, "").trim();
  if (!text || /^[?？¿\s]+$/u.test(text)) return false;
  if (/[?？¿]/u.test(text)) return true;
  if (QUESTION_TAIL_RE.test(text)) return true;
  const clauses = text
    .split(/[，,。！!；;\n]+/u)
    .map((c) => c.trim())
    .filter(Boolean);
  for (const clause of clauses) {
    if (DECLARATIVE_CLAUSE_HEAD_RE.test(clause)) continue;
    if (QUESTION_TAIL_RE.test(clause) || SPOKEN_INTERROGATIVE_CLAUSE_RE.test(clause)) {
      return true;
    }
  }
  return false;
}

export function isLongStructuredPasteText(rawBody: string): boolean {
  const trimmed = rawBody.trim();
  if (!trimmed || /^\[(?:图片|我刚发了一段长|对方(?:转发了|发来)一段长)/u.test(trimmed)) {
    return false;
  }
  if (!NATURAL_PROSE_OR_PUNCT_RE.test(trimmed)) {
    return false;
  }
  if (trimmed.length > 220) return true;
  return trimmed.length > 120 && STRUCTURED_REPORT_MARKER_RE.test(trimmed);
}

export function summarizeLongStructuredPaste(
  rawBody: string,
  role: "self" | "peer",
): string {
  const trimmed = rawBody.trim();
  const isStructured = STRUCTURED_REPORT_MARKER_RE.test(trimmed);
  const compact = trimmed
    .replace(/\r?\n+/g, " ")
    .replace(/[•●▪#*`]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const snippet = compact.length > 68 ? `${compact.slice(0, 68).trimEnd()}…` : compact;
  const actor =
    role === "self"
      ? isStructured
        ? "我刚发了一段长文内容"
        : "我刚发了一段长消息"
      : isStructured
        ? "对方发来一段长文内容"
        : "对方发来一段长消息";
  return `[${actor}（${trimmed.length}字）：${snippet}]`;
}

export function foldHistoricalLongPasteMessage<
  T extends { role?: string; content?: unknown; timestamp?: number },
>(msg: T): T {
  if (msg.role !== "assistant" && msg.role !== "user") return msg;
  const roleLabel: "self" | "peer" = msg.role === "assistant" ? "self" : "peer";

  const transformText = (raw: string): string => {
    if (msg.role === "user") {
      const envMatch = WECHAT_ENVELOPE_SPLIT_RE.exec(raw.trim());
      if (envMatch) {
        const [, head, body, tail] = envMatch;
        if (!body || !isLongStructuredPasteText(body)) return raw;
        return `${head}${summarizeLongStructuredPaste(body, "peer")}${tail}`;
      }
    }
    if (!isLongStructuredPasteText(raw)) return raw;
    return summarizeLongStructuredPaste(raw, roleLabel);
  };

  if (typeof msg.content === "string") {
    const next = transformText(msg.content);
    return next === msg.content ? msg : { ...msg, content: next };
  }
  if (Array.isArray(msg.content)) {
    let changed = false;
    const nextContent = msg.content.map((part) => {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        const prevText = (part as { text: string }).text;
        const nextText = transformText(prevText);
        if (nextText !== prevText) {
          changed = true;
          return { ...(part as Record<string, unknown>), text: nextText };
        }
      }
      return part;
    });
    return changed ? { ...msg, content: nextContent } : msg;
  }
  return msg;
}

function looksLikeMemeOrVerseOpening(peerJoined: string): boolean {
  const clean = peerJoined
    .replace(/^\[引用:\s*[\s\S]*?\]\s*/u, "")
    .replace(/[，,。.！!~～\s]+/gu, "")
    .trim();
  if (!clean) return false;
  return KNOWN_ALNUM_MEME_CIPHER_RE.test(clean) || MEME_OR_CIPHER_CUE_RE.test(clean);
}

function buildMemeOrCipherDirective(sourceDisplayName: string): string {
  return `当前态势：${sourceDisplayName} 刚抛来玩梗暗号、半句诗词/台词或夸张修辞。零铺垫直球接出最经典的下半句暗号（如“垂死病中惊坐起”直接回“笑问客从何处来”），穿透拼音同音错字，不抠错字造谐音梗，不护工式安抚。`;
}

export function classifyTurnDynamicsFromLastTurn(opts: {
  sourceDisplayName: string;
  burstMessages: readonly WeChatMessageItem[];
  lastTurnRole: "self" | "peer" | null;
  lastSelfText: string | null;
  lastSelfLagSec: number | null;
  hasAttachedImages: boolean;
  hasMatchedMeme?: boolean;
}): {
  kind: TurnDynamicsKind;
  directive: string;
  recentSelfContextNote: string | null;
} {
  const peerUtterances = opts.burstMessages
    .map((m) => extractImmediatePeerUtterance(m))
    .filter(Boolean);
  const peerJoined = peerUtterances.join(" ").trim();
  const onlyTextOrEmoji =
    !opts.hasAttachedImages &&
    opts.burstMessages.every(
      (m) => m.kind === "text" || m.kind === "quote" || m.kind === "emoji",
    );
  const pureQuestionMarks = /^[?？¿\s]+$/u.test(peerJoined);
  const isShortReaction = Boolean(peerJoined) && PEER_SHORT_REACTION_RE.test(peerJoined);
  const hasSubstantiveQuestion =
    !pureQuestionMarks && !isShortReaction && hasSubstantivePeerQuestion(peerJoined);

  const selfIsLongPaste = Boolean(
    opts.lastSelfText && isLongStructuredPasteText(opts.lastSelfText),
  );
  const selfDisplay =
    opts.lastSelfText && selfIsLongPaste
      ? summarizeLongStructuredPaste(opts.lastSelfText, "self")
      : opts.lastSelfText;

  const isMemeOrVerse =
    Boolean(opts.hasMatchedMeme) ||
    (!hasSubstantiveQuestion && looksLikeMemeOrVerseOpening(peerJoined));

  const recentLongPasteReaction =
    opts.lastTurnRole === "self" &&
    selfIsLongPaste &&
    Boolean(selfDisplay) &&
    (opts.lastSelfLagSec === null || opts.lastSelfLagSec <= 1800) &&
    (isMemeOrVerse || pureQuestionMarks || isShortReaction);

  const recentSelfContextNote = recentLongPasteReaction
    ? `前文背景：上一条是我刚发的${selfDisplay}。`
    : null;

  const selfJustSpoke =
    opts.lastTurnRole === "self" &&
    Boolean(opts.lastSelfText) &&
    (opts.lastSelfLagSec === null || opts.lastSelfLagSec <= 900);

  if (
    onlyTextOrEmoji &&
    selfJustSpoke &&
    !isMemeOrVerse &&
    isShortReaction &&
    !pureQuestionMarks
  ) {
    return {
      kind: "peer_reacting_to_self",
      directive: `当前态势：上一句是我主动输出（「${selfDisplay}」），${opts.sourceDisplayName} 刚发的短句是对我那句话的即时感叹或附和。顺着我刚才的判断自然收稳或补半句实况。`,
      recentSelfContextNote: null,
    };
  }

  if (hasSubstantiveQuestion) {
    const imgClause = opts.hasAttachedImages
      ? "若附带图片含文字、报错、聊天记录或数值，先逐字读清图内具体文字再回答。"
      : "";
    return {
      kind: "peer_asking_or_planning",
      directive: `当前态势：${opts.sourceDisplayName} 正在直接发问或抛反问吐槽。${imgClause}用一句十来二十字的干脆口语直接给第一直觉态度或具体判断，别写两头端水综述，别顿号罗列清单，结尾别反问需求。`,
      recentSelfContextNote: null,
    };
  }

  if (isMemeOrVerse) {
    return {
      kind: "peer_meme_or_cipher",
      directive: buildMemeOrCipherDirective(opts.sourceDisplayName),
      recentSelfContextNote,
    };
  }

  if (opts.hasAttachedImages) {
    return {
      kind: "peer_visual_share",
      directive: `当前态势：${opts.sourceDisplayName} 发来图片分享。若图内包含文字（聊天记录、帖子长图、文档列表、报错终端、公告、带字梗图、图表标的与数值），必须先逐字读清图内核心文字与关键数字，直接针对文字所讲的具体内容单句十来二十字回应（绝不忽略图内文字只评外观版式，也绝不复述整张图）；若为无核心文字的生活实景、萌物周边或实物照，直接给真诚平实的观感反应（如“可爱”或聊画面实物细节）。`,
      recentSelfContextNote: null,
    };
  }

  return {
    kind: "peer_sharing_or_bantering",
    directive: `当前态势：${opts.sourceDisplayName} 发来日常分享、闲聊吐槽或转发内容。像熟人私聊一样挑一个最核心的切口单句十来二十字接话就停，严禁写分段评审报告或列清单。`,
    recentSelfContextNote,
  };
}

function buildImageAttachmentContractNote(opts: {
  needsImageSummary: boolean;
  imageSummaryHint?: string | null;
}): string {
  if (opts.needsImageSummary) {
    return "Incoming image attachment note: First inspect every attached image closely and read ALL visible text, chat lines, captions, titles, UI/terminal messages, tickers, and numbers word-for-word (never ignore embedded text or guess from layout; if the image is genuinely a blurry low-res thumbnail whose words are unreadable, do not fabricate text). Output a single metadata line `[画面: 15-96字客观概括画面主体并原样摘录图内核心文字与关键数字]` first, then on the next line write your single-line chat reply anchored directly on what the image and its text actually say.";
  }
  const anchor = opts.imageSummaryHint
    ? ` (visual/text anchor: ${opts.imageSummaryHint})`
    : "";
  return `Incoming image attachment note: Inspect every attached image closely and read ALL visible text, chat lines, captions, titles, UI/terminal messages, tickers, and numbers word-for-word${anchor}. Anchor your single-line chat reply directly on what the image and its embedded text actually say—never ignore the words in the image, and output only the chat reply line itself (do not output a \`[画面: ...]\` line).`;
}

export function buildSuggestContractSection(hint: SuggestTurnRuntimeHint): string {
  const lines: string[] = [hint.turnDirective];
  if ((hint.burstMessageCount ?? 1) >= 2) {
    lines.push(
      `对方连续发了 ${hint.burstMessageCount} 条分段气泡，合并成一个完整意思直接回一条自然短话。`,
    );
  }
  if (hint.recentSelfContextNote) {
    lines.push(hint.recentSelfContextNote);
  }
  if (hint.hasAttachedImages) {
    lines.push(
      buildImageAttachmentContractNote({
        needsImageSummary: hint.needsImageSummary !== false,
        imageSummaryHint: hint.imageSummaryHint,
      }),
    );
  }
  return lines.join("\n");
}

function mergeSectionIntoPrompt(base: string, tag: string, body: string): string {
  const open = `<${tag}>`;
  const re = new RegExp(
    `(?:^|\\r?\\n+)<${tag}>\\r?\\n[\\s\\S]*?\\r?\\n<\\/${tag}>(?:\\r?\\n+|$)`,
    "g",
  );
  const stripped = base.includes(open) ? base.replace(re, "\n\n").trim() : base.trim();
  const block = `${open}\n${body.trim()}\n</${tag}>`;
  return stripped ? `${stripped}\n\n${block}` : block;
}

function buildLookupToolsSection(options: {
  selectedTools?: string[];
  hiddenTools?: string[];
  toolSnippets?: Record<string, string>;
}): string {
  const hidden = new Set(options.hiddenTools ?? []);
  const declared = (options.selectedTools ?? []).filter((name) => !hidden.has(name));
  const snippets = options.toolSnippets ?? {};
  const visible = declared.filter((name) => Boolean(snippets[name]));
  if (visible.length === 0) return "";
  const lines = [
    "Silent read-only lookup tools (call ONLY when an unfamiliar meme, ACG entity, or live fact is NOT already covered in <meme_wiki> / <moegirl_wiki>):",
  ];
  for (const name of visible) {
    lines.push(`- ${name}: ${snippets[name]}`);
  }
  return lines.join("\n");
}

export function reorderSuggestSystemPrompt(rawSystemPrompt: string): string {
  if (!rawSystemPrompt || !rawSystemPrompt.includes("<poke_style>")) {
    return rawSystemPrompt;
  }
  let remaining = rawSystemPrompt.replace(/\r\n/g, "\n");
  const extracted = new Map<string, string>();

  for (const tag of CANONICAL_SECTION_ORDER) {
    const blockRe = new RegExp(`<${tag}>\\n[\\s\\S]*?\\n<\\/${tag}>`, "g");
    let lastMatch: string | null = null;
    remaining = remaining.replace(blockRe, (m) => {
      lastMatch = m.trim();
      return "";
    });
    if (lastMatch) {
      extracted.set(tag, lastMatch);
    }
  }

  const orderedParts: string[] = [];
  const preamble = remaining.replace(/\n{3,}/g, "\n\n").trim();
  if (preamble) orderedParts.push(preamble);
  for (const tag of CANONICAL_SECTION_ORDER) {
    const block = extracted.get(tag);
    if (block) orderedParts.push(block);
  }
  return orderedParts.join("\n\n");
}

function reorderSectionsRecord(sections: Record<string, string>): void {
  const snapshot = { ...sections };
  for (const k of Object.keys(sections)) {
    delete sections[k];
  }
  for (const [k, v] of Object.entries(snapshot)) {
    if (!CANONICAL_SECTION_ORDER.includes(k) && v) {
      sections[k] = v;
    }
  }
  for (const k of CANONICAL_SECTION_ORDER) {
    if (snapshot[k]) {
      sections[k] = snapshot[k]!;
    }
  }
}

function extractFirstTextSegment(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  for (const part of content) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
      const t = (part as { text?: unknown }).text;
      if (typeof t === "string") return t;
    }
  }
  return "";
}

function findActiveTurnStartIndex<
  T extends { role?: string; content?: unknown; timestamp?: number },
>(convMessages: readonly T[]): number {
  let idx = convMessages.length - 1;
  for (let i = convMessages.length - 1; i >= 0; i--) {
    if (convMessages[i]?.role === "user") {
      idx = i;
      break;
    }
  }
  while (
    idx > 0 &&
    REPAIR_PROMPT_HEAD_RE.test(
      stripChatEnvelope(extractFirstTextSegment(convMessages[idx]?.content)).trim(),
    )
  ) {
    let prevUser = -1;
    for (let j = idx - 1; j >= 0; j--) {
      if (convMessages[j]?.role === "user") {
        prevUser = j;
        break;
      }
    }
    if (prevUser < 0) break;
    idx = prevUser;
  }
  return idx;
}

function estimateMessageChars(msg: { content?: unknown }): number {
  if (typeof msg.content === "string") return msg.content.length;
  if (!Array.isArray(msg.content)) return 0;
  let sum = 0;
  for (const part of msg.content) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
      const t = (part as { text?: unknown }).text;
      if (typeof t === "string") sum += t.length;
    }
  }
  return sum;
}

function annotateGapOnUserMessage<
  T extends { role?: string; content?: unknown; timestamp?: number },
>(msg: T, gapMinutes: number): T {
  const hours =
    gapMinutes >= 120 ? `${Math.round(gapMinutes / 60)}小时` : `${Math.round(gapMinutes)}分钟`;
  const prefix = `[间隔${hours}后，新一段对话] `;
  if (typeof msg.content === "string") {
    return msg.content.startsWith("[间隔")
      ? msg
      : { ...msg, content: `${prefix}${msg.content}` };
  }
  if (Array.isArray(msg.content)) {
    let injected = false;
    const nextContent = msg.content.map((part) => {
      if (
        !injected &&
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        injected = true;
        const prevText = (part as { text: string }).text;
        return prevText.startsWith("[间隔")
          ? part
          : {
              ...(part as Record<string, unknown>),
              text: `${prefix}${prevText}`,
            };
      }
      return part;
    });
    return { ...msg, content: nextContent };
  }
  return msg;
}

export function sliceFreshHistoryWindow<T extends { timestamp?: number }>(
  history: readonly T[],
  opts: {
    anchorTimestampMs?: number;
    maxItems?: number;
    staleMaxAgeMinutes?: number;
    overnightResetGapMinutes?: number;
  } = {},
): T[] {
  const anchorTs =
    typeof opts.anchorTimestampMs === "number" && opts.anchorTimestampMs > 0
      ? opts.anchorTimestampMs
      : 0;
  const maxItems =
    typeof opts.maxItems === "number" && opts.maxItems >= 0
      ? opts.maxItems
      : Number.POSITIVE_INFINITY;
  const staleMaxAgeMs =
    (typeof opts.staleMaxAgeMinutes === "number" && opts.staleMaxAgeMinutes > 0
      ? opts.staleMaxAgeMinutes
      : DEFAULT_STALE_HISTORY_MAX_AGE_MINUTES) * 60_000;
  const overnightResetGapMs =
    (typeof opts.overnightResetGapMinutes === "number" && opts.overnightResetGapMinutes > 0
      ? opts.overnightResetGapMinutes
      : DEFAULT_OVERNIGHT_RESET_GAP_MINUTES) * 60_000;

  const kept: T[] = [];
  let nextNewerTs = anchorTs;

  for (let i = history.length - 1; i >= 0; i--) {
    if (kept.length >= maxItems) break;
    const item = history[i]!;
    const itemTs =
      typeof item.timestamp === "number" && item.timestamp > 0 ? item.timestamp : 0;
    if (anchorTs > 0 && itemTs > 0 && anchorTs - itemTs >= staleMaxAgeMs) {
      break;
    }
    if (nextNewerTs > 0 && itemTs > 0 && nextNewerTs - itemTs >= overnightResetGapMs) {
      break;
    }
    kept.push(item);
    if (itemTs > 0) {
      nextNewerTs = itemTs;
    }
  }

  kept.reverse();
  return kept;
}

export function applyHistoryBudgetAndSessionGaps<
  T extends { role?: string; content?: unknown; timestamp?: number },
>(
  messages: readonly T[],
  limits: {
    contextWindowMessages?: number;
    contextMaxChars?: number;
    sessionGapMinutes?: number;
    staleMaxAgeMinutes?: number;
    overnightResetGapMinutes?: number;
  },
): T[] {
  if (messages.length <= 1) return [...messages];

  const hasLeadingSystem = messages[0]?.role === "system";
  const systemHead = hasLeadingSystem ? [messages[0]!] : [];
  const convMessages = hasLeadingSystem ? messages.slice(1) : [...messages];
  if (convMessages.length <= 1) return [...messages];

  const activeStartIdx = findActiveTurnStartIndex(convMessages);

  const history = convMessages.slice(0, activeStartIdx);
  const activeTail = convMessages.slice(activeStartIdx);
  const activeTs =
    typeof activeTail[0]?.timestamp === "number" && activeTail[0].timestamp > 0
      ? activeTail[0].timestamp
      : 0;

  const maxMsgs =
    typeof limits.contextWindowMessages === "number" && limits.contextWindowMessages >= 0
      ? limits.contextWindowMessages
      : 16;
  const maxChars =
    typeof limits.contextMaxChars === "number" && limits.contextMaxChars > 0
      ? limits.contextMaxChars
      : 2400;

  const freshHistory = sliceFreshHistoryWindow(history, {
    anchorTimestampMs: activeTs,
    maxItems: maxMsgs,
    staleMaxAgeMinutes: limits.staleMaxAgeMinutes,
    overnightResetGapMinutes: limits.overnightResetGapMinutes,
  });

  const keptHistory: T[] = [];
  let usedChars = 0;
  for (let i = freshHistory.length - 1; i >= 0; i--) {
    const foldedItem = foldHistoricalLongPasteMessage(freshHistory[i]!);
    const itemChars = estimateMessageChars(foldedItem);
    if (keptHistory.length > 0 && usedChars + itemChars > maxChars) {
      break;
    }
    keptHistory.push(foldedItem);
    usedChars += itemChars;
  }
  keptHistory.reverse();

  const combined = [...keptHistory, ...activeTail];
  const gapThresholdMs =
    typeof limits.sessionGapMinutes === "number" && limits.sessionGapMinutes > 0
      ? limits.sessionGapMinutes * 60_000
      : 0;
  if (gapThresholdMs <= 0) return [...systemHead, ...combined];

  let prevTs = 0;
  let pendingGapMs = 0;
  const annotated = combined.map((msg) => {
    const ts = typeof msg.timestamp === "number" && msg.timestamp > 0 ? msg.timestamp : 0;
    if (prevTs > 0 && ts > prevTs && ts - prevTs >= gapThresholdMs) {
      pendingGapMs = Math.max(pendingGapMs, ts - prevTs);
    }
    if (ts > 0) prevTs = ts;

    if (pendingGapMs > 0 && msg.role === "user") {
      const gapMins = pendingGapMs / 60_000;
      pendingGapMs = 0;
      return annotateGapOnUserMessage(msg, gapMins);
    }
    return msg;
  });

  return [...systemHead, ...annotated];
}

function formatAntiRepeatSuffix(priorHooks: readonly string[]): string {
  const cleaned = priorHooks.map((s) => s.trim()).filter(Boolean);
  if (cleaned.length === 0) return "";
  return `\n\n[Alternative angle] Offer a genuinely different natural friend angle (do not repeat or paraphrase earlier candidates: ${cleaned
    .map((h) => `“${h.replace(/[\r\n]+/g, " ").replace(/[“”]/g, "'")}”`)
    .join(" / ")}).`;
}

function appendUserMessageSuffix<
  T extends { role?: string; content?: unknown; timestamp?: number },
>(msg: T, suffix: string): T {
  if (!suffix || msg.role !== "user") return msg;
  const trimmedSuffix = suffix.trimStart();
  if (typeof msg.content === "string") {
    if (msg.content.endsWith(suffix) || msg.content.endsWith(trimmedSuffix)) return msg;
    return { ...msg, content: `${msg.content}${suffix}` };
  }
  if (Array.isArray(msg.content)) {
    const last = msg.content[msg.content.length - 1];
    if (
      last &&
      typeof last === "object" &&
      (last as { type?: unknown }).type === "text" &&
      typeof (last as { text?: unknown }).text === "string"
    ) {
      const lastText = (last as { text: string }).text;
      if (lastText.endsWith(suffix) || lastText.endsWith(trimmedSuffix)) {
        return msg;
      }
      const nextContent = [...msg.content];
      nextContent[nextContent.length - 1] = {
        ...(last as Record<string, unknown>),
        text: `${lastText}${suffix}`,
      };
      return { ...msg, content: nextContent };
    }
    return {
      ...msg,
      content: [...msg.content, { type: "text", text: trimmedSuffix }],
    };
  }
  return msg;
}

export function createSuggestDrafterExtension(opts: {
  agentDir: string;
  sourceTarget?: string;
  userProfilePath?: string | null;
  temperature?: number;
  contextWindowMessages?: number;
  contextMaxChars?: number;
  sessionGapMinutes?: number;
  resolveActivePersona?: (targetAlias: string) => string | null;
  getTurnHint: (targetAlias: string) => SuggestTurnRuntimeHint | undefined;
}) {
  return function suggestDrafterExtension(pi: ExtensionAPI): void {
    const finalizeSystemPromptString = (rawSys: string): string => {
      if (!rawSys || !rawSys.includes("<poke_style>")) return rawSys;
      return reorderSuggestSystemPrompt(rawSys);
    };

    pi.on("before_provider_request", (event) => {
      const payload = (event as { payload?: unknown }).payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return undefined;
      }
      const rec = payload as Record<string, unknown>;
      let mutated = false;
      const nextPayload: Record<string, unknown> = { ...rec };

      if (opts.temperature !== undefined && nextPayload.temperature !== opts.temperature) {
        nextPayload.temperature = opts.temperature;
        mutated = true;
      }

      if (typeof nextPayload.system === "string") {
        const nextSys = finalizeSystemPromptString(nextPayload.system);
        if (nextSys !== nextPayload.system) {
          nextPayload.system = nextSys;
          mutated = true;
        }
      }

      if (Array.isArray(nextPayload.messages)) {
        let msgChanged = false;
        const nextMessages = nextPayload.messages.map((item) => {
          if (!item || typeof item !== "object") return item;
          const msg = item as { role?: unknown; content?: unknown };
          if (msg.role !== "system" && msg.role !== "developer") return item;
          if (typeof msg.content === "string") {
            const nextSys = finalizeSystemPromptString(msg.content);
            if (nextSys !== msg.content) {
              msgChanged = true;
              return { ...(item as Record<string, unknown>), content: nextSys };
            }
          } else if (Array.isArray(msg.content)) {
            let blockChanged = false;
            const nextBlocks = msg.content.map((b) => {
              if (
                b &&
                typeof b === "object" &&
                (b as { type?: unknown }).type === "text" &&
                typeof (b as { text?: unknown }).text === "string"
              ) {
                const prev = (b as { text: string }).text;
                const next = finalizeSystemPromptString(prev);
                if (next !== prev) {
                  blockChanged = true;
                  return { ...(b as Record<string, unknown>), text: next };
                }
              }
              return b;
            });
            if (blockChanged) {
              msgChanged = true;
              return { ...(item as Record<string, unknown>), content: nextBlocks };
            }
          }
          return item;
        });
        if (msgChanged) {
          nextPayload.messages = nextMessages;
          mutated = true;
        }
      }

      return mutated ? nextPayload : undefined;
    });

    pi.on("context", (event) => {
      const msgs = (
        event as {
          messages?: Array<{ role?: string; content?: unknown; timestamp?: number }>;
        }
      ).messages;
      if (!Array.isArray(msgs) || msgs.length === 0) return undefined;

      let nextMsgs = [...msgs];
      if (nextMsgs[0]?.role === "system" && typeof nextMsgs[0].content === "string") {
        const reorderedSys = reorderSuggestSystemPrompt(nextMsgs[0].content);
        if (reorderedSys !== nextMsgs[0].content) {
          nextMsgs[0] = { ...nextMsgs[0], content: reorderedSys };
        }
      }

      const sysOffset = nextMsgs[0]?.role === "system" ? 1 : 0;
      const convSlice = nextMsgs.slice(sysOffset);
      let activeHint: SuggestTurnRuntimeHint | undefined;
      if (convSlice.length > 0) {
        const activeConvIdx = findActiveTurnStartIndex(convSlice);
        const activeGlobalIdx = sysOffset + activeConvIdx;
        const activeMsg = nextMsgs[activeGlobalIdx];
        const activeText = extractFirstTextSegment(activeMsg?.content);
        const route = parseWeChatEnvelopeRoute(activeText);
        activeHint = opts.getTurnHint(route?.alias || opts.sourceTarget || "default");
        if (
          activeMsg &&
          typeof activeHint?.anchorTimestampMs === "number" &&
          activeHint.anchorTimestampMs > 0 &&
          activeMsg.timestamp !== activeHint.anchorTimestampMs
        ) {
          nextMsgs[activeGlobalIdx] = {
            ...activeMsg,
            timestamp: activeHint.anchorTimestampMs,
          };
        }
      }

      if (nextMsgs.length > 1) {
        nextMsgs = applyHistoryBudgetAndSessionGaps(nextMsgs, {
          contextWindowMessages: opts.contextWindowMessages,
          contextMaxChars: opts.contextMaxChars,
          sessionGapMinutes: opts.sessionGapMinutes,
        });
      }

      // Inject anti-repeat hooks at the tail of the active user message rather than
      // mutating the system prompt, so system + full conversation history stay 100%
      // byte-identical for KV prefix cache reuse across serial candidate slots.
      const antiRepeatSuffix = formatAntiRepeatSuffix(activeHint?.antiRepeatHooks ?? []);
      if (antiRepeatSuffix) {
        const postSysOffset = nextMsgs[0]?.role === "system" ? 1 : 0;
        const postConv = nextMsgs.slice(postSysOffset);
        if (postConv.length > 0) {
          const activeIdx = postSysOffset + findActiveTurnStartIndex(postConv);
          const targetMsg = nextMsgs[activeIdx];
          if (targetMsg) {
            nextMsgs[activeIdx] = appendUserMessageSuffix(targetMsg, antiRepeatSuffix);
          }
        }
      }

      return { messages: nextMsgs as never };
    });

    pi.on("before_agent_start", async (event) => {
      const prompt =
        "prompt" in event && typeof (event as { prompt?: unknown }).prompt === "string"
          ? (event as { prompt: string }).prompt
          : undefined;
      const options = event.systemPromptOptions;
      if (!options) return;

      const route = parseWeChatEnvelopeRoute(prompt);
      const targetAlias = route?.alias || opts.sourceTarget || "default";
      const lookupToolsBody = buildLookupToolsSection(options);
      const activePersonaId = opts.resolveActivePersona?.(targetAlias) ?? null;
      const memSlice = loadSafeReadOnlyMemorySlice({
        agentDir: opts.agentDir,
        targetAlias,
        userProfilePath: opts.userProfilePath,
        personaId: activePersonaId,
      });

      const rawHint = opts.getTurnHint(targetAlias);
      const contractParts: string[] = [];
      if (rawHint?.hasAttachedImages) {
        contractParts.push(
          buildImageAttachmentContractNote({
            needsImageSummary: rawHint.needsImageSummary !== false,
            imageSummaryHint: rawHint.imageSummaryHint,
          }),
        );
      }
      const contractNoteBody = contractParts.join("\n");

      if (options.forceSystemPrompt !== undefined) {
        let next =
          typeof event.systemPrompt === "string" && event.systemPrompt.length > 0
            ? event.systemPrompt
            : options.forceSystemPrompt;
        if (lookupToolsBody) next = mergeSectionIntoPrompt(next, LOOKUP_TOOLS_KEY, lookupToolsBody);
        if (memSlice) next = mergeSectionIntoPrompt(next, SCOPED_MEMORY_KEY, memSlice);
        if (contractNoteBody) next = mergeSectionIntoPrompt(next, SUGGEST_CONTRACT_KEY, contractNoteBody);
        return { systemPrompt: reorderSuggestSystemPrompt(next) };
      }

      if (!options.sections) options.sections = {};
      if (lookupToolsBody) {
        options.sections[LOOKUP_TOOLS_KEY] = lookupToolsBody;
      } else {
        delete options.sections[LOOKUP_TOOLS_KEY];
      }
      if (memSlice) {
        options.sections[SCOPED_MEMORY_KEY] = memSlice;
      } else {
        delete options.sections[SCOPED_MEMORY_KEY];
      }
      if (contractNoteBody) {
        options.sections[SUGGEST_CONTRACT_KEY] = contractNoteBody;
      } else {
        delete options.sections[SUGGEST_CONTRACT_KEY];
      }
      reorderSectionsRecord(options.sections);
    });
  };
}

export function formatClockHHMM(tsSeconds: number, timeZone?: string): string {
  if (!Number.isFinite(tsSeconds) || tsSeconds <= 0) return "";
  try {
    const d = new Date(tsSeconds * 1000);
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timeZone || undefined,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(d);
    const hh = parts.find((p) => p.type === "hour")?.value ?? "";
    const mm = parts.find((p) => p.type === "minute")?.value ?? "";
    return hh && mm ? `${hh}:${mm}` : "";
  } catch {
    return "";
  }
}

export function renderWeChatMessageText(
  item: Pick<WeChatMessageItem, "kind" | "text" | "media">,
  opts?: {
    imageSummary?: string | null;
    imageIndex?: number;
    imageTotal?: number;
    imageUnloaded?: boolean;
  },
): string {
  const text = (item.text ?? "").trim();
  if (item.kind === "text" || item.kind === "quote") {
    return text || (item.kind === "quote" ? "[引用消息]" : "");
  }
  if (item.kind === "image") {
    if (opts?.imageUnloaded) {
      return text ? `[图片（未加载）] ${text}` : "[图片（未加载）]";
    }
    const summary = (opts?.imageSummary ?? "").trim();
    const numbered =
      opts?.imageTotal && opts.imageTotal > 1 && opts.imageIndex
        ? `#${opts.imageIndex}`
        : "";
    const tag = summary ? `[图片${numbered}：${summary}]` : `[图片${numbered}]`;
    return text ? `${tag} ${text}` : tag;
  }
  if (item.kind === "file") {
    const name = item.media?.name?.trim();
    const label = name ? `[文件: ${name}]` : "[文件]";
    return text && text !== name ? `${label} ${text}` : label;
  }
  if (item.kind === "voice") {
    return text ? `[语音] ${text}` : "[语音]";
  }
  if (item.kind === "video") {
    return text ? `[视频] ${text}` : "[视频]";
  }
  if (item.kind === "emoji") {
    return text ? `[表情: ${text}]` : "[表情]";
  }
  if (item.kind === "app") {
    return text ? `[卡片/链接] ${text}` : "[卡片/链接]";
  }
  return text || `[${item.kind || "消息"}]`;
}

export function cleanCandidateText(
  raw: string,
  opts: Pick<WeChatSuggestStyleConfig, "normalizePunctuation" | "stripTrailingPeriod">,
): string {
  let text = cleanSanitizedOutboundText(raw ?? "");
  text = richMarkdownToPlainText(text);
  text = text.replace(/\r\n?/g, "\n").trim();

  let prev = "";
  while (text !== prev) {
    prev = text;
    text = text.replace(LEADING_PREFIX_RE, "").trim();
    for (const [open, close] of WRAP_QUOTE_PAIRS) {
      if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
        const inner = text.slice(open.length, text.length - close.length).trim();
        if (inner && !inner.includes(close)) {
          text = inner;
        }
      }
    }
  }

  const nonEmptyLines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^={3,}$/.test(line));
  text = joinCandidateLines(nonEmptyLines);

  if (opts.normalizePunctuation) {
    text = normalizeChinesePunctuation(text);
  }
  if (opts.stripTrailingPeriod) {
    text = stripTrailingChatPeriod(text);
  }
  return text.trim();
}

export function normalizeForCandidateKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s，,。！？!?~～、;；:："'“”‘’()（）\-—_.…]+/g, "");
}

function bigramSet(s: string): Set<string> {
  const chars = [...s];
  const out = new Set<string>();
  if (chars.length <= 1) {
    if (chars.length === 1) out.add(chars[0]!);
    return out;
  }
  for (let i = 0; i < chars.length - 1; i++) {
    out.add(chars[i]! + chars[i + 1]!);
  }
  return out;
}

export function candidateSimilarity(a: string, b: string): number {
  const na = normalizeForCandidateKey(a);
  const nb = normalizeForCandidateKey(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const setA = bigramSet(na);
  const setB = bigramSet(nb);
  let overlap = 0;
  for (const gram of setA) {
    if (setB.has(gram)) overlap++;
  }
  const union = setA.size + setB.size - overlap;
  return union === 0 ? 0 : overlap / union;
}

export function cleanImageSummary(raw: string): string | null {
  let text = cleanSanitizedOutboundText(raw ?? "");
  text = richMarkdownToPlainText(text);
  text = text.replace(/\s+/g, " ").trim();
  text = text.replace(/^(?:\[?图片\]?|画面|截图|照片)\s*[:：\-—]?\s*/u, "").trim();
  text = text.replace(/^["'“”「」『』]+|["'“”「」『』]+$/gu, "").trim();
  if (!text) return null;
  if (text.length > 120) {
    text = sliceUtf16Safe(text, 0, 119).chunk.trimEnd() + "…";
  }
  return text;
}

function stripThinkAndFence(raw: string): string {
  let cleaned = cleanSanitizedOutboundText(raw ?? "").trim();
  const fenceMatch = /^```(?:json|text|markdown)?\s*([\s\S]*?)```$/i.exec(cleaned);
  if (fenceMatch?.[1]) {
    cleaned = fenceMatch[1].trim();
  }
  return cleaned;
}

function extractBalancedJson(text: string): string | null {
  const startObj = text.indexOf("{");
  const startArr = text.indexOf("[");
  let start = -1;
  let openCh = "{";
  let closeCh = "}";
  if (startObj >= 0 && (startArr < 0 || startObj < startArr)) {
    start = startObj;
    openCh = "{";
    closeCh = "}";
  } else if (startArr >= 0) {
    start = startArr;
    openCh = "[";
    closeCh = "]";
  }
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

export function parseSingleReplyFromRawOutput(
  raw: string,
  slotIndex = 0,
): {
  text: string;
  imageSummary: string | null;
} {
  let cleaned = stripThinkAndFence(raw).replace(/\r\n?/g, "\n").trim();
  if (!cleaned) {
    return { text: "", imageSummary: null };
  }

  let imageSummary: string | null = null;
  const rawLines = cleaned.split("\n");
  const keptLines: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (imageSummary === null && i <= 2) {
      const m = IMAGE_SUMMARY_LINE_RE.exec(line);
      if (m) {
        imageSummary = cleanImageSummary(m[1] ?? m[2] ?? "");
        continue;
      }
    }
    keptLines.push(line);
  }
  cleaned = keptLines.join("\n").trim();
  if (!cleaned) {
    return { text: "", imageSummary };
  }

  if (/^\s*={3,}\s*$/m.test(cleaned)) {
    const segments = cleaned
      .split(/^\s*={3,}\s*$/m)
      .map((seg) => seg.trim())
      .filter((seg) => seg.length > 0 && !seg.startsWith("```"));
    const picked = segments[slotIndex] ?? segments[0] ?? "";
    return { text: picked, imageSummary };
  }

  const startsJson = cleaned.startsWith("{") || cleaned.startsWith("[");
  const balanced = startsJson ? extractBalancedJson(cleaned) : null;
  if (startsJson && balanced && balanced.trim() === cleaned) {
    const parsedMulti = parseSuggestResponseFromRawOutput(raw, Math.max(3, slotIndex + 1));
    const picked =
      parsedMulti.candidates[slotIndex]?.text ?? parsedMulti.candidates[0]?.text ?? "";
    if (picked) {
      return {
        text: picked,
        imageSummary: imageSummary ?? parsedMulti.imageSummary,
      };
    }
  }

  return { text: cleaned, imageSummary };
}

export function parseSuggestResponseFromRawOutput(
  raw: string,
  expectedCount: number,
): {
  candidates: Array<{ angle: CandidateAngle; text: string }>;
  imageSummary: string | null;
} {
  let cleaned = stripThinkAndFence(raw).replace(/\r\n?/g, "\n").trim();
  if (!cleaned) {
    return { candidates: [], imageSummary: null };
  }

  let imageSummary: string | null = null;
  const rawLines = cleaned.split("\n");
  const keptLines: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (imageSummary === null && i <= 2) {
      const m = IMAGE_SUMMARY_LINE_RE.exec(line);
      if (m) {
        imageSummary = cleanImageSummary(m[1] ?? m[2] ?? "");
        continue;
      }
    }
    keptLines.push(line);
  }
  cleaned = keptLines.join("\n").trim();

  if (/^\s*={3,}\s*$/m.test(cleaned)) {
    const segments = cleaned
      .split(/^\s*={3,}\s*$/m)
      .map((seg) => seg.trim())
      .filter((seg) => seg.length > 0 && !seg.startsWith("```"));
    return {
      candidates: segments.slice(0, expectedCount).map((text, idx) => ({
        angle: DEFAULT_ANGLES[idx] ?? `opt${idx + 1}`,
        text,
      })),
      imageSummary,
    };
  }

  const looksLikeJson =
    cleaned.startsWith("{") ||
    cleaned.startsWith("[") ||
    /"(?:candidates|replies|angle|text|reply|content|message|image_summary|imageSummary)"\s*:/.test(
      cleaned,
    );

  if (looksLikeJson) {
    const jsonSlice = extractBalancedJson(cleaned) ?? cleaned;
    try {
      const parsed = JSON.parse(jsonSlice) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const rawSum =
          typeof obj.image_summary === "string"
            ? obj.image_summary
            : typeof obj.imageSummary === "string"
              ? obj.imageSummary
              : "";
        if (rawSum && !imageSummary) {
          imageSummary = cleanImageSummary(rawSum);
        }
      }
      const rawList: unknown[] = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === "object" &&
            Array.isArray((parsed as { candidates?: unknown }).candidates)
          ? (parsed as { candidates: unknown[] }).candidates
          : parsed &&
              typeof parsed === "object" &&
              Array.isArray((parsed as { replies?: unknown }).replies)
            ? (parsed as { replies: unknown[] }).replies
            : [];

      const out: Array<{ angle: CandidateAngle; text: string }> = [];
      for (let i = 0; i < rawList.length; i++) {
        const item = rawList[i];
        if (typeof item === "string" && item.trim()) {
          out.push({ angle: DEFAULT_ANGLES[i] ?? `opt${i + 1}`, text: item.trim() });
        } else if (item && typeof item === "object") {
          const obj = item as Record<string, unknown>;
          const text =
            typeof obj.text === "string"
              ? obj.text.trim()
              : typeof obj.reply === "string"
                ? obj.reply.trim()
                : typeof obj.content === "string"
                  ? obj.content.trim()
                  : typeof obj.message === "string"
                    ? obj.message.trim()
                    : "";
          if (!text) continue;
          const angle =
            typeof obj.angle === "string" && obj.angle.trim()
              ? obj.angle.trim()
              : DEFAULT_ANGLES[i] ?? `opt${i + 1}`;
          out.push({ angle, text });
        }
      }
      if (out.length > 0) {
        return { candidates: out, imageSummary };
      }
    } catch {}

    const sumMatch = /"(?:image_summary|imageSummary)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(cleaned);
    if (sumMatch?.[1] && !imageSummary) {
      try {
        imageSummary = cleanImageSummary(JSON.parse(`"${sumMatch[1]}"`) as string);
      } catch {}
    }
    const extracted: Array<{ angle: CandidateAngle; text: string }> = [];
    const textFieldRe = /"(?:text|reply|content|message)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
    let m: RegExpExecArray | null;
    while ((m = textFieldRe.exec(cleaned)) !== null && extracted.length < expectedCount) {
      try {
        const decoded = JSON.parse(`"${m[1]}"`) as string;
        if (decoded.trim()) {
          extracted.push({
            angle: DEFAULT_ANGLES[extracted.length] ?? `opt${extracted.length + 1}`,
            text: decoded.trim(),
          });
        }
      } catch {}
    }
    return { candidates: extracted, imageSummary };
  }

  if (expectedCount <= 1) {
    return {
      candidates: cleaned ? [{ angle: DEFAULT_ANGLES[0]!, text: cleaned }] : [],
      imageSummary,
    };
  }

  const blankParagraphs = cleaned
    .split(/\n\s*\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (blankParagraphs.length >= expectedCount) {
    return {
      candidates: blankParagraphs.slice(0, expectedCount).map((text, idx) => ({
        angle: DEFAULT_ANGLES[idx] ?? `opt${idx + 1}`,
        text,
      })),
      imageSummary,
    };
  }

  const lines = cleaned
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("{") && !l.startsWith("}") && !l.startsWith("```"));
  return {
    candidates: lines.slice(0, expectedCount).map((line, i) => ({
      angle: DEFAULT_ANGLES[i] ?? `opt${i + 1}`,
      text: line,
    })),
    imageSummary,
  };
}

export function parseCandidatesFromRawOutput(
  raw: string,
  expectedCount: number,
): Array<{ angle: CandidateAngle; text: string }> {
  return parseSuggestResponseFromRawOutput(raw, expectedCount).candidates;
}

function joinCandidateLines(lines: readonly string[]): string {
  if (lines.length <= 1) return lines[0] ?? "";
  let acc = lines[0]!;
  for (let i = 1; i < lines.length; i++) {
    const next = lines[i]!;
    const prevTail = acc.slice(-1);
    const nextHead = next.slice(0, 1);
    if (CJK_OR_FULLWIDTH_RE.test(prevTail) || CJK_OR_FULLWIDTH_RE.test(nextHead)) {
      if (TRAILING_PUNCT_RE.test(acc) || LEADING_PUNCT_RE.test(next)) {
        acc += next;
      } else if (CJK_HAN_SINGLE_RE.test(prevTail) && CJK_HAN_SINGLE_RE.test(nextHead)) {
        acc += `，${next}`;
      } else {
        acc += ` ${next}`;
      }
    } else {
      acc += ` ${next}`;
    }
  }
  return acc;
}

export function evaluateSingleCandidate(
  rawText: string,
  opts: {
    angle?: CandidateAngle;
    style: Pick<WeChatSuggestStyleConfig, "normalizePunctuation" | "stripTrailingPeriod">;
    userFeatures: UserStyleFeatures;
    combinedPeerText: string;
    recentPeerTexts: string[];
    recentSelfReplies: string[];
  },
): ReplyCandidate | null {
  const rawBodyLines = cleanSanitizedOutboundText(rawText ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line, idx) =>
        line.length > 0 &&
        !/^={3,}$/.test(line) &&
        !(idx <= 2 && IMAGE_SUMMARY_LINE_RE.test(line)),
    );

  const cleaned = cleanCandidateText(rawText, opts.style);
  if (!cleaned) return null;

  const peerPlain = stripChatEnvelope(opts.combinedPeerText);
  const peerInvitedHelp = PEER_HELP_INVITE_RE.test(peerPlain);
  const hasExplicitListIntent = USER_EXPLICIT_LIST_INTENT_RE.test(peerPlain);
  const issues = lintReply(cleaned, {
    userHadEmoji: opts.userFeatures.hasEmoji,
    userEmojis: opts.userFeatures.emojis,
    userLength: opts.userFeatures.length,
    userIsShort: opts.userFeatures.isShort,
    userText: peerPlain,
    recentUserTexts: opts.recentPeerTexts,
    recentReplies: opts.recentSelfReplies,
    singleBubbleSuggest: true,
  });

  if (rawBodyLines.length >= 2 && !hasExplicitListIntent) {
    issues.push({
      code: "multi_paragraph",
      message: "微信单条回复分成了多段或多行，删掉铺垫和补充，只留一句最核心的口语短话",
    });
  }

  const replyCjkCount = cleaned.match(CJK_CHAR_GLOBAL_RE)?.length ?? 0;
  const peerCjkCount = peerPlain.match(CJK_CHAR_GLOBAL_RE)?.length ?? 0;
  const isLongPeerPaste = isLongStructuredPasteText(peerPlain) || peerCjkCount > 60;
  const maxSuggestCjk = hasExplicitListIntent ? 54 : isLongPeerPaste ? 36 : 32;
  if (replyCjkCount > maxSuggestCjk) {
    issues.push({
      code: "suggest_too_long",
      message: `微信单条建议过长（${replyCjkCount}个汉字，上限${maxSuggestCjk}字），砍掉解释和铺垫，浓缩成一句6-24字的干脆口语`,
    });
  } else if (replyCjkCount === 0 && cleaned.length > 160) {
    issues.push({
      code: "suggest_too_long",
      message: "Single-message reply is too long; trim to one brief casual sentence",
    });
  }

  if (!hasExplicitListIntent && TOPIC_COLON_LECTURE_RE.test(cleaned)) {
    issues.push({
      code: "topic_colon_lecture",
      message: "用了“XX：…”冒号引导的讲义式句型，改成平实连贯的一句短口语",
    });
  }

  if (!peerInvitedHelp && UNSOLICITED_PROMISE_RE.test(cleaned)) {
    issues.push({
      code: "unsolicited_promise",
      message: "凭空替我许诺线下帮忙或陪伴，改成不揽活的自然口语",
    });
  }
  if (OILY_CLICHE_RE.test(cleaned)) {
    issues.push({
      code: "oily_cliche",
      message: "出现油腻捧场或硬造小品比喻，改成平实冷面短句",
    });
  }

  return {
    angle: opts.angle ?? DEFAULT_ANGLES[0]!,
    text: cleaned,
    issues,
  };
}

export function evaluateCandidates(
  rawParsed: Array<{ angle: CandidateAngle; text: string }>,
  opts: {
    style: Pick<
      WeChatSuggestStyleConfig,
      "normalizePunctuation" | "stripTrailingPeriod"
    >;
    expectedCount?: number;
    lockedCandidates?: readonly ReplyCandidate[];
    dedupeCandidates?: boolean;
    userFeatures: UserStyleFeatures;
    combinedPeerText: string;
    recentPeerTexts: string[];
    recentCandidates: string[];
  },
): {
  evaluated: ReplyCandidate[];
  accepted: ReplyCandidate[];
  problems: string[];
} {
  const evaluated: ReplyCandidate[] = [];
  const accepted: ReplyCandidate[] = [];
  const problems: string[] = [];
  const locked = opts.lockedCandidates ?? [];
  const peerPlain = stripChatEnvelope(opts.combinedPeerText);

  for (let i = 0; i < rawParsed.length; i++) {
    const rawItem = rawParsed[i]!;
    const single = evaluateSingleCandidate(rawItem.text, {
      angle: rawItem.angle,
      style: opts.style,
      userFeatures: opts.userFeatures,
      combinedPeerText: opts.combinedPeerText,
      recentPeerTexts: opts.recentPeerTexts,
      recentSelfReplies: opts.recentCandidates,
    });
    if (!single) {
      problems.push(`第 ${i + 1} 条清洗后为空`);
      continue;
    }

    if (opts.dedupeCandidates) {
      const priorPeers = [...locked, ...evaluated];
      for (let j = 0; j < priorPeers.length; j++) {
        const other = priorPeers[j]!;
        const sim = candidateSimilarity(single.text, other.text);
        const repeated = findRepeatedPhrases(single.text, [other.text], peerPlain);
        if (sim >= 0.72 || repeated.length > 0) {
          single.issues.push({
            code: "duplicate_candidate",
            message: `与已保留候选「${other.text}」表达过于雷同${
              repeated.length > 0 ? `（复用「${repeated.join("、")}」）` : ""
            }`,
          });
          break;
        }
      }
    }

    evaluated.push(single);

    if (single.issues.length === 0) {
      accepted.push(single);
    } else {
      problems.push(
        `第 ${i + 1} 条（「${single.text}」）：${single.issues.map((x) => `${x.code}: ${x.message}`).join("；")}`,
      );
    }
  }

  if (opts.expectedCount && locked.length + evaluated.length < opts.expectedCount) {
    problems.push(
      `候选条数不足（仅解析出 ${locked.length + evaluated.length} 条，共需要 ${opts.expectedCount} 条）`,
    );
  }

  return { evaluated, accepted, problems };
}

export function mergeCandidatePools(
  existing: ReplyCandidate[],
  incoming: ReplyCandidate[],
): ReplyCandidate[] {
  const map = new Map<string, ReplyCandidate>();
  for (const item of [...existing, ...incoming]) {
    const key = normalizeForCandidateKey(item.text);
    if (!key) continue;
    const prev = map.get(key);
    if (!prev || item.issues.length < prev.issues.length) {
      map.set(key, item);
    }
  }
  return [...map.values()];
}
