import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFile, isEnoentError, withFileWriteLock } from "./config.ts";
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
  const base = resolve(
    agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
  );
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
  const keyPath = resolve(filePath);
  fileCache.delete(`user:${keyPath}`);
  fileCache.delete(`builtin:${keyPath}`);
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

function findFrontmatterClose(text: string): { headerEnd: number; bodyStart: number } | null {
  if (!/^---[ \t]*\n/.test(text)) return null;
  const openNl = text.indexOf("\n");
  const closeRe = /\n---[ \t]*(?:\n|$)/g;
  closeRe.lastIndex = openNl;
  const m = closeRe.exec(text);
  if (!m) return null;
  return { headerEnd: m.index, bodyStart: m.index + m[0].length };
}

export function parsePersonaMarkdown(
  raw: string,
  fallbackId: string,
): Omit<Persona, "source" | "filePath"> {
  const text = raw.replace(/\r\n/g, "\n");
  const meta: Record<string, string> = {};
  let body = text.trim();

  const fm = findFrontmatterClose(text);
  if (fm) {
    const openNl = text.indexOf("\n");
    const header = text.slice(openNl + 1, fm.headerEnd);
    for (const line of header.split("\n")) {
      const m = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (!m) continue;
      const key = m[1]!.trim();
      const val = unquoteFrontmatterScalar(m[2]!);
      if (val) meta[key] = val;
    }
    body = text.slice(fm.bodyStart).replace(/^\n+/, "").trim();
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

  if (/^---[ \t]*\n/.test(text)) {
    const fm = findFrontmatterClose(text);
    if (!fm) {
      errors.push("Unclosed YAML frontmatter block (missing closing `---`).");
    } else {
      const openNl = text.indexOf("\n");
      const header = text.slice(openNl + 1, fm.headerEnd);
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
  const keyPath = resolve(filePath);
  const cacheKey = `${source}:${keyPath}`;
  try {
    const st = statSync(filePath);
    const ino = Number(st.ino);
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
    fileCache.delete(cacheKey);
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
  if (!isValidPersonaId(target)) return null;

  const userDir = opts.userDir ?? userPersonasDir(opts.agentDir);
  const directUser = join(userDir, `${target}.md`);
  if (existsSync(directUser)) {
    const loaded = loadPersonaFileCached(directUser, "user");
    if (loaded && loaded.id === target) return loaded;
  }

  // Check if any custom-named user file declares id === target before falling back to builtin.
  if (existsSync(userDir)) {
    for (const p of readPersonasFromDir(userDir, "user")) {
      if (p.id === target) return p;
    }
  }

  const builtinDir = opts.builtinDir ?? builtinPersonasDir();
  const directBuiltin = join(builtinDir, `${target}.md`);
  if (existsSync(directBuiltin)) {
    const loaded = loadPersonaFileCached(directBuiltin, "builtin");
    if (loaded && loaded.id === target) return loaded;
  }

  for (const p of readPersonasFromDir(builtinDir, "builtin")) {
    if (p.id === target) return p;
  }
  return null;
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
    await atomicWriteFile(targetPath, content);
    invalidatePersonaCache(targetPath);

    // Clean up any duplicate custom-named user files declaring the same persona id.
    // Compare (dev, ino) so case-insensitive filesystems (APFS/NTFS) never unlink the file we just wrote.
    if (existsSync(dir)) {
      let targetStat: ReturnType<typeof statSync> | undefined;
      try {
        targetStat = statSync(targetPath);
      } catch {}
      for (const p of readPersonasFromDir(dir, "user")) {
        if (p.id !== id || resolve(p.filePath) === resolve(targetPath)) continue;
        if (targetStat) {
          try {
            const st = statSync(p.filePath);
            if (st.dev === targetStat.dev && st.ino === targetStat.ino) continue;
          } catch {
            continue;
          }
        }
        await unlink(p.filePath).catch((err: unknown) => {
          if (!isEnoentError(err)) throw err;
        });
        invalidatePersonaCache(p.filePath);
      }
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
    const matchedFiles = new Set<string>();
    if (existsSync(directPath)) {
      const directLoaded = loadPersonaFileCached(directPath, "user");
      if (!directLoaded || directLoaded.id === id) {
        matchedFiles.add(resolve(directPath));
      }
    }
    if (existsSync(userDir)) {
      for (const p of readPersonasFromDir(userDir, "user")) {
        if (p.id === id) {
          matchedFiles.add(resolve(p.filePath));
        }
      }
    }

    if (matchedFiles.size > 0) {
      let deletedAny = false;
      for (const fp of matchedFiles) {
        try {
          await unlink(fp);
          deletedAny = true;
        } catch (err) {
          if (!isEnoentError(err)) throw err;
        }
        invalidatePersonaCache(fp);
      }
      if (deletedAny) return { deleted: true };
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
