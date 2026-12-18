import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { UserStyleFeatures } from "../analyze.ts";
import { cleanSanitizedOutboundText } from "../bubbles.ts";
import { parseWeChatEnvelopeRoute } from "../envelope.ts";
import { findRepeatedPhrases, lintReply, type LintIssue } from "../lint.ts";
import { normalizeChinesePunctuation, stripTrailingChatPeriod } from "../punctuation.ts";
import { richMarkdownToPlainText } from "../telegram/rich-to-plain.ts";
import type { WeChatSuggestStyleConfig } from "./config.ts";
import type { WeChatMessageItem } from "./transport.ts";

export type CandidateAngle = "warm" | "wit" | "direct" | string;
export type TurnDynamicsKind =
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
  turnDynamics: TurnDynamicsKind;
  turnDirective: string;
  antiRepeatHooks: string[];
}

const DEFAULT_ANGLES: CandidateAngle[] = ["warm", "wit", "direct"];
const LOOKUP_TOOLS_KEY = "lookup_tools";
const SCOPED_MEMORY_KEY = "scoped_memory";
const SUGGEST_CONTRACT_KEY = "wechat_suggest_contract";
const AMR_META_SUFFIX_RE = /\s*\[(?:source|added|updated|conf|id):[^\]]+\]\s*$/gi;

const LEADING_PREFIX_RE =
  /^\s*(?:(?:方案|候选|回复|建议|选项)\s*[一二三四五1-5]\s*[:：、.\-]\s*|(?:warm|wit|direct|顺接|冷面|干脆|稳妥|轻调侃|直球)\s*[:：]\s*|[1-5]\s*[.、)）:：\-]\s*|[①②③④⑤]\s*|[-*•]\s+)/i;

const WRAP_QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["“", "”"],
  ["「", "」"],
  ["『", "』"],
  ["'", "'"],
];

const QUOTE_PREFIX_STRIP_RE = /^\[引用:\s*[\s\S]*?\]\s*/u;
const PEER_QUESTION_RE =
  /[?？¿]|(?:吗|呢|啥|哪|谁|怎么|咋|几|多少|要不要|好不好|行不行|去不去|吃不吃|来不来|有没有)[~～。.！!）)\s]*$/u;
const PEER_SHORT_REACTION_RE =
  /^(?:卧槽|我去|我靠|天哪|妈呀|啊+|哦+|噢+|诶+|哈+|牛逼|牛啊|离谱|绝了|好吓人|太吓人|吓人|背后一凉|后背发凉|真的假的|真假|不是吧|这么狠|这么夸张|确实|是啊|对啊|对呀|是的|也是|有道理|服了|难绷|笑死|救命|666+|[?？!！。.~～，,\s])+$/u;

const UNSOLICITED_PROMISE_RE =
  /回头我帮你|周末我陪你|改天我(?:请你|陪你|帮你)|我陪你(?:把|去|过一遍)|包在我身上/u;
const PEER_HELP_INVITE_RE = /帮|陪|教|修|看看|怎么弄|咋弄|请客/u;
const OILY_CLICHE_RE =
  /这波算我赚到|办个人画展|凑一套挂墙上|天然.{0,10}暖手宝/u;

const IMAGE_SUMMARY_LINE_RE =
  /^\s*(?:\[\s*(?:画面|图片|图片摘要|image_summary)\s*[:：]\s*([^\]]+)\]|(?:画面|图片摘要|image_summary)\s*[:：]\s*(.+))\s*$/iu;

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

function resolveChatNamespaceAndAmrDir(agentDir: string): {
  namespace: string;
  amrRepoDir: string;
} {
  const absAgentDir = resolve(agentDir);
  const base = basename(absAgentDir).toLowerCase();
  let namespace = toSafeSlug(base.replace(/^\.pi[-_]?/, "") || "default", "default");
  if (namespace === "agent") namespace = "default";
  let amrRepoDir = resolve(
    process.env.PI_AMR_REPO_DIR || join(process.env.PI_USER_HOME || homedir(), ".pi", "memory"),
  );

  const cfgPath = join(absAgentDir, "scoped-memory.json");
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
      if (typeof parsed.namespace === "string" && parsed.namespace.trim()) {
        namespace = toSafeSlug(parsed.namespace, namespace);
      }
      if (typeof parsed.amrRepoDir === "string" && parsed.amrRepoDir.trim()) {
        amrRepoDir = resolve(parsed.amrRepoDir.trim());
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
      .filter((line) => line.length > 0 && !line.startsWith("#"));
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
}): string {
  const { namespace, amrRepoDir } = resolveChatNamespaceAndAmrDir(opts.agentDir);
  const targetSlug = toSafeSlug(`wechat-private-${opts.targetAlias}`, "wechat-private-default");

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
      const dedupedLines = [...new Set(parts.join("\n").split("\n").map((l) => l.trim()).filter(Boolean))];
      userNotes = dedupedLines.join("\n").slice(0, 800);
    }
  }

  const contactMemPath = join(amrRepoDir, "scopes", namespace, targetSlug, "MEMORY.md");
  const contactNotes = readCleanMarkdownBullets(contactMemPath, 900);

  if (!userNotes && !contactNotes) return "";

  const out: string[] = [
    "Active L0 context for this conversation (use silently like a real friend who remembers; never recite as a list):",
  ];
  if (userNotes) {
    out.push("My reply-style & humour preferences:");
    out.push(userNotes);
  }
  if (contactNotes) {
    out.push(`Shared relationship notes (wechat:private:${opts.targetAlias.toLowerCase()}):`);
    out.push(contactNotes);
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

export function classifyTurnDynamicsFromLastTurn(opts: {
  sourceDisplayName: string;
  burstMessages: readonly WeChatMessageItem[];
  lastTurnRole: "self" | "peer" | null;
  lastSelfText: string | null;
  lastSelfLagSec: number | null;
  hasAttachedImages: boolean;
}): { kind: TurnDynamicsKind; directive: string } {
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
  const hasSubstantiveQuestion =
    !pureQuestionMarks && PEER_QUESTION_RE.test(peerJoined);

  const selfJustSpoke =
    opts.lastTurnRole === "self" &&
    Boolean(opts.lastSelfText) &&
    (opts.lastSelfLagSec === null || opts.lastSelfLagSec <= 900);

  if (
    onlyTextOrEmoji &&
    selfJustSpoke &&
    !hasSubstantiveQuestion &&
    (peerJoined.length <= 10 || PEER_SHORT_REACTION_RE.test(peerJoined))
  ) {
    return {
      kind: "peer_reacting_to_self",
      directive: `当前态势：上一句是我主动输出（「${opts.lastSelfText}」），${opts.sourceDisplayName} 刚发的短句是对我那句话的即时反应或捧场。3 条候选必须站稳我刚才的立场顺势补完结论或淡定补半句刀，绝不失忆自我打脸，也不替我揽活。`,
    };
  }

  if (hasSubstantiveQuestion) {
    return {
      kind: "peer_asking_or_planning",
      directive: `当前态势：${opts.sourceDisplayName} 正在直接发问或确认安排。直接给干脆明确的态度、偏好或具体落点，不打太极，不连环反问。`,
    };
  }

  return {
    kind: "peer_sharing_or_bantering",
    directive: `当前态势：${opts.sourceDisplayName} 刚抛来新话题、吐槽或画面。抓最具体的一个细节、数字或反差用一句短大白话切入，点到即止留白，不复述原话、不解释笑点。`,
  };
}

export function buildSuggestContractSection(hint: SuggestTurnRuntimeHint): string {
  const count = hint.candidateCount;
  const lines: string[] = [
    `正在替「我」拟 ${count} 条发给微信熟人「${hint.sourceDisplayName}」的候选回复。前文 assistant 消息都是「我」在微信里真实发出的原话，保持完全一致的口吻、句长与立场。`,
    hint.turnDirective,
  ];

  if (hint.antiRepeatHooks.length > 0) {
    lines.push(`近期已用过的词块/句式（换新切入点，严禁复读）：${hint.antiRepeatHooks.join(" / ")}`);
  }

  if (hint.hasAttachedImages) {
    lines.push(
      "本轮附有解密图片：先在第一行单独输出 `[画面: 10-36字客观概括图片核心画面与关键文字]`，紧接着换行输出候选回复；看图接话直接抓槽点、关键数字或反差，严禁写“看到你发的图了”式看图说话，严禁点破作品书名解释笑点。",
    );
  }

  lines.push(
    `输出协议（硬性覆盖上文空行分气泡规则——严禁使用空行分隔候选，每条候选内部必须为单行短句且严禁换行，严禁输出 JSON、代码块、序号、前缀、外层引号、Markdown 或解释文字）：`,
    `直接输出完整的 ${count} 条不同切入点的微信短句，条与条之间必须且只能用单独一行 \`===\` 分隔：`,
    "- 第 1 条：顺着话头自然接一句平实大白话或把结论收稳（松弛默契，零油腻、绝不凭空替我揽活许诺）；",
    "- 第 2 条：冷面留白的一句话顺杆调侃、反讽或淡定补半句刀（点到即止，没真梗就说干脆人话，绝不硬造比喻）；",
    "- 第 3 条：一句话干脆表态、给判断或把具体安排往前推半步。",
    "格式骨架：",
    ...(hint.hasAttachedImages ? ["[画面: 客观概括画面事实与关键文字]"] : []),
    "第1条单行短句",
    "===",
    "第2条单行短句",
    ...(count >= 3 ? ["===", "第3条单行短句"] : []),
  );

  return lines.join("\n");
}

function mergeSectionIntoPrompt(base: string, tag: string, body: string): string {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const re = new RegExp(`(?:^|\\r?\\n+)<${tag}>\\r?\\n[\\s\\S]*?\\r?\\n<\\/${tag}>(?:\\r?\\n+|$)`, "g");
  const stripped = base.includes(open) ? base.replace(re, "\n\n").trim() : base.trim();
  const block = `${open}\n${body.trim()}\n${close}`;
  return stripped ? `${stripped}\n\n${block}` : block;
}

function buildLookupToolsSection(options: {
  selectedTools?: string[];
  hiddenTools?: string[];
  toolSnippets?: Record<string, string>;
  toolGuidelines?: Record<string, string[]>;
  promptGuidelines?: string[];
}): string {
  const hidden = new Set(options.hiddenTools ?? []);
  const declared = (options.selectedTools ?? []).filter((name) => !hidden.has(name));
  const snippets = options.toolSnippets ?? {};
  const visible = declared.filter((name) => Boolean(snippets[name]));
  const rules: string[] = [];
  const seen = new Set<string>();
  const pushRule = (raw: string) => {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    rules.push(clean);
  };
  for (const name of declared) {
    for (const r of options.toolGuidelines?.[name] ?? []) pushRule(r);
  }
  for (const r of options.promptGuidelines ?? []) pushRule(r);
  if (visible.length === 0 && rules.length === 0) return "";
  const lines: string[] = [];
  if (visible.length > 0) {
    lines.push("Read-only cultural/fact lookup tools (call silently only when an unfamiliar slang, ACG title, or live fact is needed before drafting):");
    for (const name of visible) {
      lines.push(`- ${name}: ${snippets[name]}`);
    }
  }
  if (rules.length > 0) {
    for (const r of rules) lines.push(`- ${r}`);
  }
  return lines.join("\n");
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

function annotateGapOnUserMessage<T extends { role?: string; content?: unknown; timestamp?: number }>(
  msg: T,
  gapMinutes: number,
): T {
  const hours = gapMinutes >= 120 ? `${Math.round(gapMinutes / 60)}小时` : `${Math.round(gapMinutes)}分钟`;
  const prefix = `[间隔${hours}后，新一段对话] `;
  if (typeof msg.content === "string") {
    return { ...msg, content: `${prefix}${msg.content}` };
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
        return { ...(part as Record<string, unknown>), text: `${prefix}${(part as { text: string }).text}` };
      }
      return part;
    });
    return { ...msg, content: nextContent };
  }
  return msg;
}

export function applyHistoryBudgetAndSessionGaps<
  T extends { role?: string; content?: unknown; timestamp?: number },
>(
  messages: readonly T[],
  limits: {
    contextWindowMessages?: number;
    contextMaxChars?: number;
    sessionGapMinutes?: number;
  },
): T[] {
  if (messages.length <= 1) return [...messages];

  let activeStartIdx = messages.length - 1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      activeStartIdx = i;
      break;
    }
  }

  const history = messages.slice(0, activeStartIdx);
  const activeTail = messages.slice(activeStartIdx);
  const maxMsgs =
    typeof limits.contextWindowMessages === "number" && limits.contextWindowMessages >= 0
      ? limits.contextWindowMessages
      : 16;
  const maxChars =
    typeof limits.contextMaxChars === "number" && limits.contextMaxChars > 0
      ? limits.contextMaxChars
      : 2400;

  const keptHistory: T[] = [];
  let usedChars = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (keptHistory.length >= maxMsgs) break;
    const item = history[i]!;
    const itemChars = estimateMessageChars(item);
    if (keptHistory.length > 0 && usedChars + itemChars > maxChars) {
      break;
    }
    keptHistory.push(item);
    usedChars += itemChars;
  }
  keptHistory.reverse();

  const combined = [...keptHistory, ...activeTail];
  const gapThresholdMs =
    typeof limits.sessionGapMinutes === "number" && limits.sessionGapMinutes > 0
      ? limits.sessionGapMinutes * 60_000
      : 0;
  if (gapThresholdMs <= 0) return combined;

  let prevTs = 0;
  return combined.map((msg) => {
    const ts = typeof msg.timestamp === "number" && msg.timestamp > 0 ? msg.timestamp : 0;
    let out = msg;
    if (prevTs > 0 && ts > prevTs && ts - prevTs >= gapThresholdMs && msg.role === "user") {
      out = annotateGapOnUserMessage(msg, (ts - prevTs) / 60_000);
    }
    if (ts > 0) prevTs = ts;
    return out;
  });
}

export function createSuggestDrafterExtension(opts: {
  agentDir: string;
  userProfilePath?: string | null;
  temperature?: number;
  contextWindowMessages?: number;
  contextMaxChars?: number;
  sessionGapMinutes?: number;
  getTurnHint: (targetAlias: string) => SuggestTurnRuntimeHint | undefined;
}) {
  return function suggestDrafterExtension(pi: ExtensionAPI): void {
    if (opts.temperature !== undefined) {
      const configuredTemp = opts.temperature;
      pi.on("before_provider_request", (event) => {
        const payload = (event as { payload?: unknown }).payload;
        if (payload && typeof payload === "object" && !Array.isArray(payload)) {
          return {
            ...(payload as Record<string, unknown>),
            temperature: configuredTemp,
          };
        }
        return undefined;
      });
    }

    pi.on("context", (event) => {
      const msgs = (event as { messages?: Array<{ role?: string; content?: unknown; timestamp?: number }> }).messages;
      if (!Array.isArray(msgs) || msgs.length <= 1) return undefined;
      return {
        messages: applyHistoryBudgetAndSessionGaps(msgs, {
          contextWindowMessages: opts.contextWindowMessages,
          contextMaxChars: opts.contextMaxChars,
          sessionGapMinutes: opts.sessionGapMinutes,
        }) as never,
      };
    });

    pi.on("before_agent_start", async (event) => {
      const prompt =
        "prompt" in event && typeof (event as { prompt?: unknown }).prompt === "string"
          ? (event as { prompt: string }).prompt
          : undefined;
      const options = event.systemPromptOptions;
      if (!options) return;

      const route = parseWeChatEnvelopeRoute(prompt);
      const targetAlias = route?.alias || "default";
      const lookupToolsBody = buildLookupToolsSection(options);
      const memSlice = loadSafeReadOnlyMemorySlice({
        agentDir: opts.agentDir,
        targetAlias,
        userProfilePath: opts.userProfilePath,
      });
      const hint = opts.getTurnHint(targetAlias);
      const contractBody = hint ? buildSuggestContractSection(hint) : "";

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
      if (contractBody) {
        options.sections[SUGGEST_CONTRACT_KEY] = contractBody;
      } else {
        delete options.sections[SUGGEST_CONTRACT_KEY];
      }

      if (options.forceSystemPrompt !== undefined) {
        let next = event.systemPrompt;
        if (lookupToolsBody) next = mergeSectionIntoPrompt(next, LOOKUP_TOOLS_KEY, lookupToolsBody);
        if (memSlice) next = mergeSectionIntoPrompt(next, SCOPED_MEMORY_KEY, memSlice);
        if (contractBody) next = mergeSectionIntoPrompt(next, SUGGEST_CONTRACT_KEY, contractBody);
        return { systemPrompt: next };
      }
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

  text = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^={3,}$/.test(line))
    .join(" ");

  if (opts.normalizePunctuation) {
    text = normalizeChinesePunctuation(text);
  }
  if (opts.stripTrailingPeriod) {
    text = stripTrailingChatPeriod(text);
  }
  return text.trim();
}

function normalizeForSimilarity(text: string): string {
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
  const na = normalizeForSimilarity(a);
  const nb = normalizeForSimilarity(b);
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
    text = text.slice(0, 119).trimEnd() + "…";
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

export function evaluateCandidates(
  rawParsed: Array<{ angle: CandidateAngle; text: string }>,
  opts: {
    style: Pick<
      WeChatSuggestStyleConfig,
      "normalizePunctuation" | "stripTrailingPeriod"
    >;
    expectedCount?: number;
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
  const peerInvitedHelp = PEER_HELP_INVITE_RE.test(opts.combinedPeerText);

  for (let i = 0; i < rawParsed.length; i++) {
    const rawItem = rawParsed[i]!;
    const cleaned = cleanCandidateText(rawItem.text, opts.style);
    if (!cleaned) {
      problems.push(`第 ${i + 1} 条清洗后为空`);
      continue;
    }

    const issues = lintReply(cleaned, {
      userHadEmoji: opts.userFeatures.hasEmoji,
      userEmojis: opts.userFeatures.emojis,
      userLength: opts.userFeatures.length,
      userIsShort: opts.userFeatures.isShort,
      userText: opts.combinedPeerText,
      recentUserTexts: opts.recentPeerTexts,
      recentReplies: opts.recentCandidates,
    });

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

    for (let j = 0; j < evaluated.length; j++) {
      const other = evaluated[j]!;
      const sim = candidateSimilarity(cleaned, other.text);
      const repeated = findRepeatedPhrases(cleaned, [other.text], opts.combinedPeerText);
      if (sim >= 0.72 || repeated.length > 0) {
        issues.push({
          code: "duplicate_candidate",
          message: `与第 ${j + 1} 条表达过于雷同${repeated.length > 0 ? `（复用「${repeated.join("、")}」）` : ""}`,
        });
        break;
      }
    }

    const entry: ReplyCandidate = {
      angle: rawItem.angle,
      text: cleaned,
      issues,
    };
    evaluated.push(entry);

    if (issues.length === 0) {
      accepted.push(entry);
    } else {
      problems.push(
        `第 ${i + 1} 条（「${cleaned}」）：${issues.map((x) => `${x.code}: ${x.message}`).join("；")}`,
      );
    }
  }

  if (opts.expectedCount && evaluated.length < opts.expectedCount) {
    problems.push(
      `候选条数不足（仅解析出 ${evaluated.length} 条，必须输出完整的 ${opts.expectedCount} 条且条与条之间仅用单独一行 === 分隔）`,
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
    const key = normalizeForSimilarity(item.text);
    if (!key) continue;
    const prev = map.get(key);
    if (!prev || item.issues.length < prev.issues.length) {
      map.set(key, item);
    }
  }
  return [...map.values()];
}
