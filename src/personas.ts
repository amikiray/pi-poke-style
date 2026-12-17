import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { withFileWriteLock } from "./config.ts";
import { isThinkingLevel, parseModelSpec, type ThinkingLevel } from "./models.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(HERE, "..");

export interface Persona {
  id: string;
  displayName: string;
  description?: string;
  pronouns?: string;
  model?: string;
  thinking?: ThinkingLevel;
  body: string;
  source: "builtin" | "user";
  filePath: string;
}

export interface UpsertPersonaInput {
  id: string;
  displayName?: string;
  description?: string;
  pronouns?: string;
  model?: string | null;
  thinking?: string | null;
  body: string;
}

export interface PersonaLookupOptions {
  agentDir?: string;
  builtinDir?: string;
  userDir?: string;
}

export interface PersonaValidationReport {
  valid: boolean;
  id: string;
  displayName: string;
  cjkChars: number;
  totalChars: number;
  errors: string[];
  warnings: string[];
}

interface CachedPersonaFile {
  ino: number;
  ctimeMs: number;
  mtimeMs: number;
  size: number;
  persona: Persona | null;
}

const fileCache = new Map<string, CachedPersonaFile>();
const DISABLED_VALUES = new Set(["none", "off", "default", "null", ""]);
const RESERVED_PERSONA_IDS = new Set([
  "none",
  "off",
  "default",
  "null",
  "clear",
  "inherit",
  "list",
]);
const SAFE_PERSONA_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const KNOWN_FRONTMATTER_KEYS = new Set([
  "id",
  "name",
  "displayName",
  "title",
  "description",
  "pronouns",
  "model",
  "thinking",
]);
const FORBIDDEN_INTERNAL_TAG_RE = new RegExp(
  "<\\s*\\/?\\s*(?:think|thinking|poke_" +
    "style|meme_wiki|moegirl_wiki|chat_memory|scoped_memory|historical_evidence|transcript_data)\\b[^>]*>",
  "gi",
);
const CJK_COUNT_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g;

export function builtinPersonasDir(): string {
  return join(PKG_ROOT, "personas");
}

export function userPersonasDir(agentDir?: string): string {
  const base = agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(base, "poke-personas");
}

export function normalizePersonaId(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.md$/i, "");
}

export function isPersonaDisabled(value: string | null | undefined): boolean {
  if (value === null || value === undefined) return true;
  return DISABLED_VALUES.has(value.trim().toLowerCase());
}

export function isValidPersonaId(id: string): boolean {
  const norm = normalizePersonaId(id);
  return SAFE_PERSONA_ID_RE.test(norm) && !RESERVED_PERSONA_IDS.has(norm);
}

export function invalidatePersonaCache(filePath?: string): void {
  if (!filePath) {
    fileCache.clear();
    return;
  }
  fileCache.delete(`user:${filePath}`);
  fileCache.delete(`builtin:${filePath}`);
}

function unquoteFrontmatterScalar(rawVal: string): string {
  const trimmed = rawVal.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {}
    return trimmed.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function normalizeModelAndThinking(
  rawModel?: string | null,
  rawThinking?: string | null,
): { model?: string; thinking?: ThinkingLevel } {
  let explicitThinking: ThinkingLevel | undefined;
  if (typeof rawThinking === "string" && rawThinking.trim()) {
    const lower = rawThinking.trim().toLowerCase();
    if (isThinkingLevel(lower)) {
      explicitThinking = lower;
    }
  }
  if (typeof rawModel === "string" && rawModel.trim()) {
    const parsed = parseModelSpec(rawModel);
    return {
      ...(parsed.modelQuery ? { model: parsed.modelQuery } : {}),
      ...(explicitThinking ?? parsed.thinking
        ? { thinking: explicitThinking ?? parsed.thinking }
        : {}),
    };
  }
  return explicitThinking ? { thinking: explicitThinking } : {};
}

export function parsePersonaMarkdown(
  raw: string,
  fallbackId: string,
): Omit<Persona, "source" | "filePath"> {
  const text = raw.replace(/\r\n/g, "\n");
  const meta: Record<string, string> = {};
  let body = text.trim();

  if (text.startsWith("---\n")) {
    const end = text.indexOf("\n---", 4);
    if (end >= 0) {
      const header = text.slice(4, end);
      for (const line of header.split("\n")) {
        const m = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
        if (!m) continue;
        const key = m[1]!.trim();
        const val = unquoteFrontmatterScalar(m[2]!);
        if (val) meta[key] = val;
      }
      body = text.slice(end + 4).replace(/^\n+/, "").trim();
    }
  }

  const candidateMetaId = meta.id || meta.name;
  const normalizedFallback = normalizePersonaId(fallbackId);
  const normalizedCandidate = candidateMetaId
    ? normalizePersonaId(candidateMetaId)
    : "";
  const id =
    normalizedCandidate && isValidPersonaId(normalizedCandidate)
      ? normalizedCandidate
      : normalizedFallback;
  const displayName = meta.displayName || meta.title || meta.name || fallbackId;
  const modelAndThinking = normalizeModelAndThinking(meta.model, meta.thinking);

  return {
    id,
    displayName,
    description: meta.description || undefined,
    pronouns: meta.pronouns || undefined,
    ...(modelAndThinking.model ? { model: modelAndThinking.model } : {}),
    ...(modelAndThinking.thinking ? { thinking: modelAndThinking.thinking } : {}),
    body,
  };
}

function escapeFrontmatterScalar(value: string): string {
  const clean = value.replace(/[\r\n]+/g, " ").trim();
  if (/[:#"']/.test(clean)) {
    return JSON.stringify(clean);
  }
  return clean;
}

export function serializePersonaMarkdown(input: UpsertPersonaInput): string {
  const id = normalizePersonaId(input.id);
  const body = input.body.replace(/\r\n/g, "\n").trim();
  if (!isValidPersonaId(id)) {
    throw new Error(`Invalid persona id "${input.id}". Use lowercase [a-z0-9_-] (1-64 chars).`);
  }
  if (!body) {
    throw new Error("Persona body must not be empty.");
  }
  if (
    typeof input.thinking === "string" &&
    input.thinking.trim() &&
    !isThinkingLevel(input.thinking.trim().toLowerCase())
  ) {
    throw new Error(`Invalid persona thinking level "${input.thinking}".`);
  }

  const modelAndThinking = normalizeModelAndThinking(input.model, input.thinking);
  const lines = ["---", `name: ${id}`];
  if (input.displayName?.trim()) {
    lines.push(`displayName: ${escapeFrontmatterScalar(input.displayName)}`);
  }
  if (input.description?.trim()) {
    lines.push(`description: ${escapeFrontmatterScalar(input.description)}`);
  }
  if (input.pronouns?.trim()) {
    lines.push(`pronouns: ${escapeFrontmatterScalar(input.pronouns)}`);
  }
  if (modelAndThinking.model) {
    lines.push(`model: ${escapeFrontmatterScalar(modelAndThinking.model)}`);
  }
  if (modelAndThinking.thinking) {
    lines.push(`thinking: ${escapeFrontmatterScalar(modelAndThinking.thinking)}`);
  }
  lines.push("---", body, "");
  return lines.join("\n");
}

export function validatePersonaMarkdown(
  raw: string,
  fallbackId = "persona",
): PersonaValidationReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const text = raw.replace(/\r\n/g, "\n");

  if (text.startsWith("---\n")) {
    const end = text.indexOf("\n---", 4);
    if (end < 0) {
      errors.push("Unclosed YAML frontmatter block (missing closing `---`).");
    } else {
      const header = text.slice(4, end);
      for (const rawLine of header.split("\n")) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        const m = rawLine.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
        if (!m) {
          errors.push(`Invalid frontmatter line (single-line key: value required): "${trimmed}".`);
          continue;
        }
        const key = m[1]!.trim();
        const val = unquoteFrontmatterScalar(m[2]!);
        if (!KNOWN_FRONTMATTER_KEYS.has(key)) {
          warnings.push(`Unrecognized frontmatter field "${key}" will be ignored.`);
        }
        if ((key === "name" || key === "id") && val && !isValidPersonaId(val)) {
          errors.push(
            `Frontmatter ${key} "${val}" must match lowercase [a-z0-9_-] (1-64 chars) and not be a reserved word.`,
          );
        }
        if (key === "thinking" && val && !isThinkingLevel(val.toLowerCase())) {
          errors.push(`Invalid thinking level "${val}".`);
        }
        if (key === "model" && val) {
          const parsedSpec = parseModelSpec(val);
          if (parsedSpec.thinking) {
            warnings.push(
              `Put thinking level "${parsedSpec.thinking}" in the separate \`thinking\` field rather than \`model\`.`,
            );
          }
        }
      }
    }
  } else {
    warnings.push("Missing YAML frontmatter (`name`, `displayName`, `description`, `pronouns`).");
  }

  const parsed = parsePersonaMarkdown(raw, fallbackId);
  if (!isValidPersonaId(parsed.id)) {
    errors.push(`Resolved persona id "${parsed.id}" is invalid or reserved.`);
  }
  if (!parsed.body) {
    errors.push("Persona body must not be empty.");
  }

  const leakedTags = [...new Set(parsed.body.match(FORBIDDEN_INTERNAL_TAG_RE) ?? [])];
  if (leakedTags.length > 0) {
    errors.push(`Persona body contains forbidden runtime tags: ${leakedTags.join(", ")}.`);
  }

  const hasIdentity =
    /<identity>[\s\S]+<\/identity>/.test(parsed.body);
  const hasCharacter =
    /<character>[\s\S]+<\/character>/.test(parsed.body);
  if (parsed.body && (!hasIdentity || !hasCharacter)) {
    warnings.push("Recommended `<identity>...</identity>` and `<character>...</character>` structure is incomplete.");
  }

  const cjkChars = (parsed.body.match(CJK_COUNT_RE) ?? []).length;
  const totalChars = parsed.body.length;
  if (cjkChars > 1800 || totalChars > 4500) {
    warnings.push(
      `Persona body is large (${cjkChars} CJK chars / ${totalChars} total chars); target 600-1500 CJK chars to avoid lore bloat and protect KV cache.`,
    );
  }

  return {
    valid: errors.length === 0,
    id: parsed.id,
    displayName: parsed.displayName,
    cjkChars,
    totalChars,
    errors,
    warnings,
  };
}

function loadPersonaFileCached(filePath: string, source: "builtin" | "user"): Persona | null {
  try {
    const st = statSync(filePath);
    const ino = Number(st.ino);
    const cacheKey = `${source}:${filePath}`;
    const hit = fileCache.get(cacheKey);
    if (
      hit &&
      hit.ino === ino &&
      hit.ctimeMs === st.ctimeMs &&
      hit.mtimeMs === st.mtimeMs &&
      hit.size === st.size
    ) {
      return hit.persona;
    }
    const raw = readFileSync(filePath, "utf8");
    const fallbackId = basename(filePath, extname(filePath));
    const parsed = parsePersonaMarkdown(raw, fallbackId);
    const persona =
      parsed.body && isValidPersonaId(parsed.id)
        ? { ...parsed, source, filePath }
        : null;
    fileCache.set(cacheKey, {
      ino,
      ctimeMs: st.ctimeMs,
      mtimeMs: st.mtimeMs,
      size: st.size,
      persona,
    });
    return persona;
  } catch {
    fileCache.delete(`${source}:${filePath}`);
    return null;
  }
}

function readPersonasFromDir(dir: string, source: "builtin" | "user"): Persona[] {
  if (!existsSync(dir)) return [];
  const results: Persona[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      entry.name.startsWith(".") ||
      extname(entry.name).toLowerCase() !== ".md"
    ) {
      continue;
    }
    const p = loadPersonaFileCached(join(dir, entry.name), source);
    if (p) results.push(p);
  }
  return results;
}

export function listPersonas(opts: PersonaLookupOptions = {}): Persona[] {
  const builtinDir = opts.builtinDir ?? builtinPersonasDir();
  const userDir = opts.userDir ?? userPersonasDir(opts.agentDir);

  const byId = new Map<string, Persona>();
  for (const p of readPersonasFromDir(builtinDir, "builtin")) {
    byId.set(p.id, p);
  }
  for (const p of readPersonasFromDir(userDir, "user")) {
    byId.set(p.id, p);
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function resolvePersona(
  idOrName: string | null | undefined,
  opts: PersonaLookupOptions = {},
): Persona | null {
  if (isPersonaDisabled(idOrName)) return null;
  const target = normalizePersonaId(idOrName!);
  const all = listPersonas(opts);
  return all.find((p) => p.id === target) ?? null;
}

export async function upsertUserPersona(
  input: UpsertPersonaInput,
  opts: PersonaLookupOptions = {},
): Promise<Persona> {
  const id = normalizePersonaId(input.id);
  const content = serializePersonaMarkdown({ ...input, id });
  const dir = opts.userDir ?? userPersonasDir(opts.agentDir);
  const targetPath = join(dir, `${id}.md`);
  return withFileWriteLock(targetPath, async () => {
    await mkdir(dir, { recursive: true });
    const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    try {
      await writeFile(tmpPath, content, "utf8");
      await rename(tmpPath, targetPath);
      invalidatePersonaCache(targetPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
    const loaded = loadPersonaFileCached(targetPath, "user");
    if (!loaded) {
      throw new Error(`Failed to load saved persona "${id}"`);
    }
    return loaded;
  });
}

export async function deleteUserPersona(
  idOrName: string,
  opts: PersonaLookupOptions = {},
): Promise<{ deleted: boolean; reason?: "not_found" | "builtin_protected" }> {
  const id = normalizePersonaId(idOrName);
  if (!isValidPersonaId(id)) {
    return { deleted: false, reason: "not_found" };
  }
  const userDir = opts.userDir ?? userPersonasDir(opts.agentDir);
  const builtinDir = opts.builtinDir ?? builtinPersonasDir();
  const directPath = join(userDir, `${id}.md`);

  return withFileWriteLock(directPath, async () => {
    let matchedUserFile: string | undefined = existsSync(directPath) ? directPath : undefined;
    if (!matchedUserFile && existsSync(userDir)) {
      for (const p of readPersonasFromDir(userDir, "user")) {
        if (p.id === id) {
          matchedUserFile = p.filePath;
          break;
        }
      }
    }

    if (matchedUserFile) {
      await unlink(matchedUserFile);
      invalidatePersonaCache(matchedUserFile);
      return { deleted: true };
    }

    const builtinMatch = readPersonasFromDir(builtinDir, "builtin").some((p) => p.id === id);
    if (builtinMatch) {
      return { deleted: false, reason: "builtin_protected" };
    }
    return { deleted: false, reason: "not_found" };
  });
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function formatPersonaBlock(persona: Persona): string {
  const lines: string[] = [`<persona name="${escapeXmlAttr(persona.displayName)}">`];
  if (persona.pronouns) {
    lines.push(`Pronouns: ${persona.pronouns}`);
    lines.push("");
  }
  lines.push(persona.body);
  lines.push("</persona>");
  return lines.join("\n");
}
