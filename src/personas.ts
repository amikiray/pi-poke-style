import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { withFileWriteLock } from "./config.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(HERE, "..");

export interface Persona {
  id: string;
  displayName: string;
  description?: string;
  pronouns?: string;
  model?: string;
  thinking?: string;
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

interface CachedPersonaFile {
  mtimeMs: number;
  size: number;
  persona: Persona | null;
}

const fileCache = new Map<string, CachedPersonaFile>();
const DISABLED_VALUES = new Set(["none", "off", "default", ""]);
const SAFE_PERSONA_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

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
  return SAFE_PERSONA_ID_RE.test(norm) && !DISABLED_VALUES.has(norm);
}

export function invalidatePersonaCache(filePath?: string): void {
  if (!filePath) {
    fileCache.clear();
    return;
  }
  fileCache.delete(`user:${filePath}`);
  fileCache.delete(`builtin:${filePath}`);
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
        let val = m[2]!.trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        if (val) meta[key] = val;
      }
      body = text.slice(end + 4).replace(/^\n+/, "").trim();
    }
  }

  const id = normalizePersonaId(meta.id || meta.name || fallbackId);
  const displayName = meta.displayName || meta.title || meta.name || fallbackId;
  return {
    id,
    displayName,
    description: meta.description || undefined,
    pronouns: meta.pronouns || undefined,
    model: meta.model || undefined,
    thinking: meta.thinking ? meta.thinking.toLowerCase() : undefined,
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
  if (input.model?.trim()) {
    lines.push(`model: ${escapeFrontmatterScalar(input.model)}`);
  }
  if (input.thinking?.trim()) {
    lines.push(`thinking: ${escapeFrontmatterScalar(input.thinking.toLowerCase())}`);
  }
  lines.push("---", body, "");
  return lines.join("\n");
}

function loadPersonaFileCached(filePath: string, source: "builtin" | "user"): Persona | null {
  try {
    const st = statSync(filePath);
    const cacheKey = `${source}:${filePath}`;
    const hit = fileCache.get(cacheKey);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      return hit.persona;
    }
    const raw = readFileSync(filePath, "utf8");
    const fallbackId = basename(filePath, extname(filePath));
    const parsed = parsePersonaMarkdown(raw, fallbackId);
    const persona = parsed.body ? { ...parsed, source, filePath } : null;
    fileCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, persona });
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
    if (!entry.isFile() || extname(entry.name).toLowerCase() !== ".md") continue;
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

export function formatPersonaBlock(persona: Persona): string {
  const lines: string[] = [`<persona name="${persona.displayName}">`];
  if (persona.pronouns) {
    lines.push(`Pronouns: ${persona.pronouns}`);
    lines.push("");
  }
  lines.push(persona.body);
  lines.push("</persona>");
  return lines.join("\n");
}
