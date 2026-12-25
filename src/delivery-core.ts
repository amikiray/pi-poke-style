/**
 * Platform-neutral chat delivery core for pi-poke-style.
 *
 * Baseline: a chat surface that only pushes messages over simple HTTP —
 * one message per send, no typing indicator, no draft preview. Split the
 * reply into bubbles, pause briefly before each, send them one by one.
 *
 * Platform adapters (see src/platforms/) may add optional enhancements such as
 * Telegram draft reveals or typing actions. Those must never be required for
 * correct delivery on a plain push transport.
 */

import { toBubbles, type BubbleOptions } from "./bubbles.ts";

/** Pause before each bubble on every platform (Telegram and plain HTTP alike). */
export const BUBBLE_PAUSE_MS = 450;

export const ACK_PHRASES_ZH = ["稍等"] as const;
export const ACK_PHRASES_EN = ["One sec", "Hold on"] as const;

const SILENT_PROGRESS_TOOLS = new Set([
  "remember_chat_fact",
  "memory_save",
  "memory_delete",
  "scoped_memory_write",
  "scoped_memory_clear",
]);

const SILENT_LOCAL_QUERY_TOOLS = new Set([
  "search_meme_wiki",
  "search_moegirl",
]);

export function isSilentLocalQueryTool(toolName: string): boolean {
  return SILENT_LOCAL_QUERY_TOOLS.has(toolName.trim().toLowerCase());
}

export interface ProgressBubbleOptions {
  lastPhrase?: string;
  lastAt?: number;
  now?: number;
  minIntervalMs?: number;
}

function cleanProgressTopic(raw: unknown, maxChars = 14): string {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (typeof first !== "string") return "";
  const cleaned = first
    .replace(/\b(?:site|filetype|inurl|intitle|after|before):[^\s]+/gi, "")
    .replace(/["'`[\](){}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return `${chars.slice(0, maxChars).join("")}…`;
}

function cleanProgressBasename(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/);
  const base = (parts[parts.length - 1] ?? "").trim();
  if (!base || base.startsWith(".") && base.length <= 2) return "";
  if (base.length > 24 || /[\s"'`]/.test(base)) return "";
  return base;
}

export function describeToolProgressBubble(
  toolName: string,
  args: unknown,
  userText: string,
  options?: ProgressBubbleOptions,
): string | null {
  const normalizedTool = toolName.trim().toLowerCase();
  if (
    !normalizedTool ||
    SILENT_PROGRESS_TOOLS.has(normalizedTool) ||
    SILENT_LOCAL_QUERY_TOOLS.has(normalizedTool)
  ) {
    return null;
  }

  const minInterval = options?.minIntervalMs ?? 1800;
  const now = options?.now ?? Date.now();
  if (
    options?.lastAt !== undefined &&
    minInterval > 0 &&
    now - options.lastAt < minInterval
  ) {
    return null;
  }

  const cjk = /[\u3400-\u9fff]/.test(userText);
  const latin = /[A-Za-z]/.test(userText);
  const useEn = !cjk && latin;
  const obj =
    args && typeof args === "object" && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};

  let phrase = "";

  if (
    normalizedTool.includes("web_search") ||
    normalizedTool.includes("google_search") ||
    normalizedTool === "search_web" ||
    normalizedTool === "search"
  ) {
    const topic = cleanProgressTopic(obj.query ?? obj.queries ?? obj.q);
    phrase = useEn
      ? topic
        ? `Searching for ${topic}`
        : "Searching online"
      : topic
        ? `我搜一下${topic}`
        : "我去网上搜一下";
  } else if (
    normalizedTool.includes("fetch_acg") ||
    normalizedTool.includes("moegirl")
  ) {
    const topic = cleanProgressTopic(obj.query ?? obj.name ?? obj.title ?? obj.entity, 12);
    phrase = useEn
      ? "Checking character lore"
      : topic
        ? `翻一下${topic}的资料`
        : "翻一下相关设定";
  } else if (normalizedTool.includes("meme")) {
    phrase = useEn ? "Checking that reference" : "回想一下这个梗";
  } else if (
    normalizedTool.includes("fetch") ||
    normalizedTool.includes("browse")
  ) {
    phrase = useEn ? "Opening the page to check details" : "打开页面看一眼细节";
  } else if (normalizedTool.includes("memory")) {
    phrase = useEn ? "Recalling our earlier chats" : "回想一下之前聊过的";
  } else if (
    normalizedTool === "read" ||
    normalizedTool === "view_file" ||
    normalizedTool.endsWith(":view_file") ||
    normalizedTool.includes("read_file")
  ) {
    const file = cleanProgressBasename(
      obj.path ?? obj.file_path ?? obj.AbsolutePath ?? obj.filePath,
    );
    phrase = useEn
      ? file
        ? `Reading ${file}`
        : "Checking the file"
      : file
        ? `先看下 ${file}`
        : "先打开文件看一眼";
  } else if (
    normalizedTool.includes("grep") ||
    normalizedTool.includes("find") ||
    normalizedTool === "ls" ||
    normalizedTool.includes("list_dir")
  ) {
    phrase = useEn ? "Looking through the directory" : "在目录里找下位置";
  } else if (
    normalizedTool === "edit" ||
    normalizedTool === "write" ||
    normalizedTool.includes("replace_file") ||
    normalizedTool.includes("write_to_file")
  ) {
    const file = cleanProgressBasename(
      obj.path ?? obj.file_path ?? obj.TargetFile ?? obj.filePath,
    );
    phrase = useEn
      ? file
        ? `Updating ${file}`
        : "Writing the changes"
      : file
        ? `改一下 ${file}`
        : "把改动写进去";
  } else if (
    normalizedTool === "bash" ||
    normalizedTool.includes("execute_bash") ||
    normalizedTool.includes("run_command")
  ) {
    const cmd = String(obj.command ?? obj.CommandLine ?? "").trim().toLowerCase();
    if (/\b(?:npm\s+test|node\s+--test|cargo\s+test|pytest|vitest|jest)\b/.test(cmd)) {
      phrase = useEn ? "Running tests to verify" : "跑下测试验证";
    } else if (/\b(?:tsc|npm\s+run\s+build|cargo\s+check|cargo\s+build)\b/.test(cmd)) {
      phrase = useEn ? "Running a build check" : "编译验证一下";
    } else if (/^\s*git\b/.test(cmd)) {
      phrase = useEn ? "Checking repo status" : "看下仓库状态";
    } else {
      phrase = useEn ? "Running a quick check" : "在终端跑一下看看";
    }
  } else {
    phrase = useEn ? "Checking on that" : "我先查一下";
  }

  if (!phrase || phrase === options?.lastPhrase) {
    return null;
  }
  return phrase;
}

export interface ChatCapabilities {
  /** Platform can show a live draft / partial message the user sees. */
  drafts: boolean;
  /** Platform can show a typing / composing indicator. */
  typingIndicator: boolean;
}

/** Plain HTTP push: one message per send, nothing else. */
export const PLAIN_PUSH_CAPABILITIES: ChatCapabilities = {
  drafts: false,
  typingIndicator: false,
};

export interface OutgoingBubble {
  text: string;
  /** Milliseconds to wait before sending this bubble. */
  pauseBeforeMs: number;
}

/**
 * Minimal sink every platform must implement. One call = one user-visible message.
 */
export interface MessageSink {
  /** Return `false` to halt remaining bubbles cleanly (circuit-breaker). */
  sendMessage(text: string): Promise<boolean | void>;
}

/**
 * Optional enhancements. Adapters that lack drafts/typing leave these undefined.
 */
export interface EnhancedMessageSink extends MessageSink {
  /** Show a non-empty draft/partial. Never called with empty or "..."/"…". */
  showDraft?(text: string): Promise<boolean>;
  /** Best-effort typing indicator; ignored on plain push. */
  showTyping?(): Promise<void>;
}

/** Split an assistant reply into outbound bubbles (shared across platforms). */
export function splitReplyBubbles(text: string, options?: BubbleOptions): string[] {
  return toBubbles(text, options);
}

/** Plan pauses for a plain-push or enhanced delivery: pause before every bubble. */
export function planBubbleDelivery(bubbles: string[], pauseMs: number = BUBBLE_PAUSE_MS): OutgoingBubble[] {
  return bubbles
    .map((b) => b.trim())
    .filter(Boolean)
    .map((text) => ({ text, pauseBeforeMs: pauseMs }));
}

export function pickAckPhrase(
  userText: string,
  options?: { lastPhrase?: string; randomFn?: () => number },
): string {
  const cjk = /[\u3400-\u9fff]/.test(userText);
  const latin = /[A-Za-z]/.test(userText);
  const pool = !cjk && latin ? ACK_PHRASES_EN : ACK_PHRASES_ZH;
  const last = options?.lastPhrase ?? "";
  const choices = pool.filter((p) => p !== last);
  const list = choices.length > 0 ? choices : [...pool];
  const randomFn = options?.randomFn ?? Math.random;
  return list[Math.min(list.length - 1, Math.floor(randomFn() * list.length))]!;
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Await `promise` up to `timeoutMs`, cleaning up any native timer on settlement
 * so idle timers never leak or keep the event loop alive.
 */
export async function awaitWithTimeout(
  promise: Promise<unknown>,
  timeoutMs: number,
  sleepFn?: (ms: number) => Promise<void>,
): Promise<void> {
  if (sleepFn) {
    await Promise.race([promise.catch(() => {}), sleepFn(timeoutMs)]);
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface GlobalEventRegistry<TEvent> {
  register(handler: (event: TEvent) => "pass" | "consume"): () => void;
  dispatch(event: TEvent): "pass" | "consume";
  count(): number;
}

export function createGlobalEventRegistry<TEvent>(
  registryKey: string,
): GlobalEventRegistry<TEvent> {
  type Handler = (event: TEvent) => "pass" | "consume";
  const getSet = (): Set<Handler> => {
    const g = globalThis as Record<string, unknown>;
    if (!(g[registryKey] instanceof Set)) {
      g[registryKey] = new Set<Handler>();
    }
    return g[registryKey] as Set<Handler>;
  };

  return {
    register(handler: Handler): () => void {
      const set = getSet();
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    },
    dispatch(event: TEvent): "pass" | "consume" {
      for (const h of [...getSet()]) {
        try {
          if (h(event) === "consume") return "consume";
        } catch {}
      }
      return "pass";
    },
    count(): number {
      return getSet().size;
    },
  };
}

/**
 * Send bubbles one by one with the planned pause. Optional draft reveal runs
 * only when the sink exposes showDraft and capabilities.drafts is true.
 * Never sends empty or literal "..." / "…" drafts.
 */
export async function deliverBubbles(
  sink: EnhancedMessageSink,
  bubbles: string[],
  options?: {
    capabilities?: ChatCapabilities;
    pauseMs?: number;
    pauseBeforeFirstMs?: number;
    signal?: AbortSignal;
    sleepFn?: (ms: number) => Promise<void>;
    /** Growing prefixes for an optional draft reveal (Telegram). */
    revealPrefixes?: (bubble: string) => string[];
    revealStepMs?: number;
  },
): Promise<void> {
  const caps = options?.capabilities ?? PLAIN_PUSH_CAPABILITIES;
  const signal = options?.signal;
  const sleep = options?.sleepFn
    ? (ms: number) => (ms > 0 ? options.sleepFn!(ms) : Promise.resolve())
    : (ms: number) => defaultAbortableSleep(ms, signal);
  const pauseMs = options?.pauseMs ?? BUBBLE_PAUSE_MS;
  const planned = planBubbleDelivery(bubbles, pauseMs);
  const reveal = caps.drafts ? options?.revealPrefixes : undefined;
  const stepMs = options?.revealStepMs ?? 110;

  for (let i = 0; i < planned.length; i++) {
    if (signal?.aborted) return;
    const item = planned[i]!;
    const delayMs =
      i === 0 && options?.pauseBeforeFirstMs !== undefined
        ? options.pauseBeforeFirstMs
        : item.pauseBeforeMs;
    if (caps.typingIndicator && sink.showTyping) {
      try {
        await sink.showTyping();
      } catch {
        /* optional */
      }
    }
    if (signal?.aborted) return;
    await sleep(delayMs);
    if (signal?.aborted) return;
    if (reveal && sink.showDraft) {
      for (const prefix of reveal(item.text)) {
        if (signal?.aborted) return;
        const trimmed = prefix.trim();
        if (!trimmed || trimmed === "..." || trimmed === "…") continue;
        let ok = false;
        try {
          ok = await sink.showDraft(prefix);
        } catch {
          ok = false;
        }
        if (!ok) break;
        await sleep(stepMs);
      }
    }
    if (signal?.aborted) return;
    const keepGoing = await sink.sendMessage(item.text);
    if (keepGoing === false) return;
  }
}
