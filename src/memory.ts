import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const TAG_SANITIZE_RE =
  /<\s*(\/?)\s*(poke_style|chat_memory|scoped_memory|persona|meme_wiki|moegirl_wiki|think|thinking|historical_evidence|transcript_data)\b[^>]*>/gi;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const DEFAULT_MAX_USER_CHARS = 600;
const DEFAULT_MAX_MEMORY_CHARS = 1000;
const MAX_USER_ITEMS = 25;
const MAX_MEMORY_ITEMS = 35;

export type MemoryTarget = "user" | "memory";

interface CachedFile {
  ino: number;
  ctimeMs: number;
  mtimeMs: number;
  size: number;
  content: string;
}

const fileCache = new Map<string, CachedFile>();

export function resolveMemoryDir(agentDir?: string): string {
  return resolve(agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
}

export function memoryFilePath(target: MemoryTarget, agentDir?: string): string {
  const dir = resolveMemoryDir(agentDir);
  return join(dir, target === "user" ? "USER.md" : "MEMORY.md");
}

function sanitizeMemoryText(raw: string): string {
  return raw.replace(CONTROL_CHAR_RE, "").replace(TAG_SANITIZE_RE, "＜$1$2＞");
}

function readCachedText(filePath: string): string {
  if (!existsSync(filePath)) {
    fileCache.delete(filePath);
    return "";
  }
  try {
    const st = statSync(filePath);
    const ino = Number(st.ino);
    const hit = fileCache.get(filePath);
    if (
      hit &&
      hit.ino === ino &&
      hit.ctimeMs === st.ctimeMs &&
      hit.mtimeMs === st.mtimeMs &&
      hit.size === st.size
    ) {
      return hit.content;
    }
    const content = readFileSync(filePath, "utf8");
    fileCache.set(filePath, {
      ino,
      ctimeMs: st.ctimeMs,
      mtimeMs: st.mtimeMs,
      size: st.size,
      content,
    });
    return content;
  } catch {
    return "";
  }
}

function compactMarkdownBody(raw: string, maxChars: number): string {
  const lines = sanitizeMemoryText(raw)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^#\s+(?:USER|MEMORY)(?:\.md)?$/i.test(l));
  if (lines.length === 0) return "";

  const chosenRev: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const nextLen = used === 0 ? line.length : used + 1 + line.length;
    if (nextLen > maxChars) {
      if (chosenRev.length === 0) {
        chosenRev.push(line.slice(0, Math.max(1, maxChars - 1)).trimEnd() + "…");
      }
      break;
    }
    chosenRev.push(line);
    used = nextLen;
  }
  return chosenRev.reverse().join("\n");
}

export function loadWorkspaceMemoryBlock(opts?: {
  agentDir?: string;
  maxUserChars?: number;
  maxMemoryChars?: number;
  includeUser?: boolean;
}): string {
  const userBody =
    opts?.includeUser === false
      ? ""
      : compactMarkdownBody(
          readCachedText(memoryFilePath("user", opts?.agentDir)),
          opts?.maxUserChars ?? DEFAULT_MAX_USER_CHARS,
        );
  const memBody = compactMarkdownBody(
    readCachedText(memoryFilePath("memory", opts?.agentDir)),
    opts?.maxMemoryChars ?? DEFAULT_MAX_MEMORY_CHARS,
  );

  if (!userBody && !memBody) return "";

  const parts: string[] = [
    "<chat_memory>",
    "Persistent context across sessions (use silently and naturally like a friend who remembers; never recite as a bullet list):",
  ];
  if (userBody) {
    parts.push("User profile & preferences:");
    parts.push(userBody);
  }
  if (memBody) {
    parts.push("Shared memories & ongoing context:");
    parts.push(memBody);
  }
  parts.push("</chat_memory>");
  return parts.join("\n");
}

function parseBulletItems(raw: string): string[] {
  const out: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^#{1,6}\s+/.test(trimmed)) continue;
    const body = trimmed.replace(/^[-*+]\s+/, "").trim();
    if (body) out.push(body);
  }
  return out;
}

function writeBulletFile(target: MemoryTarget, items: string[], agentDir?: string): void {
  const path = memoryFilePath(target, agentDir);
  const dir = resolveMemoryDir(agentDir);
  mkdirSync(dir, { recursive: true });
  const heading = target === "user" ? "# USER" : "# MEMORY";
  const body = items.length > 0 ? `${heading}\n\n${items.map((i) => `- ${i}`).join("\n")}\n` : "";
  if (!body) {
    if (existsSync(path)) {
      try {
        unlinkSync(path);
      } catch {}
    }
    fileCache.delete(path);
    return;
  }
  const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, body, "utf8");
    renameSync(tmpPath, path);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  fileCache.delete(path);
}

export function upsertWorkspaceMemoryFact(opts: {
  target: MemoryTarget;
  fact: string;
  agentDir?: string;
}): { saved: string; total: number } {
  const cleaned = sanitizeMemoryText(opts.fact ?? "")
    .replace(/\s+/g, " ")
    .replace(/^[-*+]\s+/, "")
    .trim()
    .slice(0, 220);
  if (!cleaned) {
    throw new Error("fact cannot be empty");
  }

  const path = memoryFilePath(opts.target, opts.agentDir);
  const existing = parseBulletItems(readCachedText(path));
  const normKey = cleaned.toLowerCase();
  const filtered = existing.filter((item) => item.toLowerCase() !== normKey);
  filtered.push(cleaned);

  const cap = opts.target === "user" ? MAX_USER_ITEMS : MAX_MEMORY_ITEMS;
  const bounded = filtered.length > cap ? filtered.slice(filtered.length - cap) : filtered;
  writeBulletFile(opts.target, bounded, opts.agentDir);
  return { saved: cleaned, total: bounded.length };
}

export function removeWorkspaceMemoryFact(opts: {
  query: string;
  target?: MemoryTarget | "all";
  agentDir?: string;
}): number {
  const needle = (opts.query ?? "").trim().toLowerCase();
  if (!needle) return 0;
  const targets: MemoryTarget[] =
    !opts.target || opts.target === "all" ? ["user", "memory"] : [opts.target];

  let removed = 0;
  for (const t of targets) {
    const path = memoryFilePath(t, opts.agentDir);
    const existing = parseBulletItems(readCachedText(path));
    if (existing.length === 0) continue;
    const kept = existing.filter((item) => !item.toLowerCase().includes(needle));
    if (kept.length !== existing.length) {
      removed += existing.length - kept.length;
      writeBulletFile(t, kept, opts.agentDir);
    }
  }
  return removed;
}

export function clearWorkspaceMemory(opts?: {
  target?: MemoryTarget | "all";
  agentDir?: string;
}): void {
  const targets: MemoryTarget[] =
    !opts?.target || opts.target === "all" ? ["user", "memory"] : [opts.target];
  for (const t of targets) {
    writeBulletFile(t, [], opts?.agentDir);
  }
}

export function inspectWorkspaceMemory(agentDir?: string): {
  userItems: string[];
  memoryItems: string[];
  dir: string;
} {
  return {
    dir: resolveMemoryDir(agentDir),
    userItems: parseBulletItems(readCachedText(memoryFilePath("user", agentDir))),
    memoryItems: parseBulletItems(readCachedText(memoryFilePath("memory", agentDir))),
  };
}
