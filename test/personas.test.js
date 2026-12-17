import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  formatPersonaBlock,
  isPersonaDisabled,
  isValidPersonaId,
  listPersonas,
  parsePersonaMarkdown,
  resolvePersona,
  serializePersonaMarkdown,
  validatePersonaMarkdown,
} from "../src/personas.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const EVAL_CLI = join(ROOT, "scripts", "eval-style.mjs");

describe("personas", () => {
  it("parses frontmatter and body", () => {
    const parsed = parsePersonaMarkdown(
      `---\nname: alice\ndisplayName: Alice\ndescription: Test persona\npronouns: she/her\n---\nHello world`,
      "fallback",
    );
    assert.equal(parsed.id, "alice");
    assert.equal(parsed.displayName, "Alice");
    assert.equal(parsed.description, "Test persona");
    assert.equal(parsed.pronouns, "she/her");
    assert.equal(parsed.body, "Hello world");
  });

  it("supports plain markdown without frontmatter", () => {
    const parsed = parsePersonaMarkdown("Just a body", "plain-char");
    assert.equal(parsed.id, "plain-char");
    assert.equal(parsed.displayName, "plain-char");
    assert.equal(parsed.body, "Just a body");
  });

  it("discovers bundled perlica persona", () => {
    const all = listPersonas({ userDir: join(tmpdir(), "nonexistent-poke-personas-dir") });
    const perlica = all.find((p) => p.id === "perlica");
    assert.ok(perlica);
    assert.equal(perlica.source, "builtin");
    assert.ok(perlica.body.includes("Perlica"));
    assert.ok(perlica.body.includes("佩丽卡"));
    assert.ok(perlica.body.includes("Endfield Industries"));
  });

  it("lets user personas override built-in ones and adds custom personas", () => {
    const dir = mkdtempSync(join(tmpdir(), "poke-personas-test-"));
    try {
      const userDir = join(dir, "poke-personas");
      mkdirSync(userDir, { recursive: true });
      writeFileSync(
        join(userDir, "perlica.md"),
        "---\nname: perlica\ndisplayName: Custom Perlica\n---\nCustom override body",
        "utf8",
      );
      writeFileSync(
        join(userDir, "glados.md"),
        "---\nname: glados\ndisplayName: GLaDOS\ndescription: Dry science\n---\nTesting is mandatory.",
        "utf8",
      );

      const all = listPersonas({ agentDir: dir });
      const perlica = all.find((p) => p.id === "perlica");
      const glados = all.find((p) => p.id === "glados");

      assert.ok(perlica);
      assert.equal(perlica.source, "user");
      assert.equal(perlica.displayName, "Custom Perlica");
      assert.equal(perlica.body, "Custom override body");

      assert.ok(glados);
      assert.equal(glados.source, "user");
      assert.equal(glados.displayName, "GLaDOS");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves disabled values to null and blocks reserved control ids", () => {
    assert.equal(isPersonaDisabled(null), true);
    assert.equal(isPersonaDisabled("none"), true);
    assert.equal(isPersonaDisabled("off"), true);
    assert.equal(isPersonaDisabled("null"), true);
    assert.equal(resolvePersona("none"), null);
    assert.equal(resolvePersona(null), null);

    for (const reserved of ["none", "off", "default", "null", "clear", "inherit", "list"]) {
      assert.equal(isValidPersonaId(reserved), false);
      assert.throws(() => serializePersonaMarkdown({ id: reserved, body: "body" }));
    }
  });

  it("formats persona block with pronouns and escapes XML attribute metacharacters", () => {
    const p = resolvePersona("perlica", { userDir: join(tmpdir(), "nonexistent-poke-personas-dir") });
    assert.ok(p);
    const block = formatPersonaBlock(p);
    assert.match(block, /^<persona name="Perlica \(佩丽卡\)">/);
    assert.match(block, /Pronouns: she\/她/);
    assert.match(block, /<\/persona>$/);

    const escaped = formatPersonaBlock({
      ...p,
      displayName: 'Alpha "A" & <Beta>',
    });
    assert.match(escaped, /^<persona name="Alpha &quot;A&quot; &amp; &lt;Beta&gt;">/);
  });

  it("round-trips quoted scalars without backslash inflation, normalizes model:thinking, and falls back when frontmatter name is non-ASCII", () => {
    const original = {
      id: "chen-qianyu",
      displayName: '千语: "搭档" #1',
      description: '平时叫你"管理员"的搭档',
      pronouns: "she/她",
      model: "gateway/omni-mini:high",
      body: "<identity>\n角色身份\n</identity>\n\n<character>\n- 干脆直接\n</character>",
    };
    const serialized = serializePersonaMarkdown(original);
    const reparsed = parsePersonaMarkdown(serialized, "chen-qianyu");
    assert.equal(reparsed.id, "chen-qianyu");
    assert.equal(reparsed.displayName, '千语: "搭档" #1');
    assert.equal(reparsed.description, '平时叫你"管理员"的搭档');
    assert.equal(reparsed.model, "gateway/omni-mini");
    assert.equal(reparsed.thinking, "high");

    const handAuthored = parsePersonaMarkdown(
      "---\nname: 陈千语\ndescription: 干脆利落\nthinking: invalid_level\n---\n<identity>x</identity>",
      "chen-qianyu",
    );
    assert.equal(handAuthored.id, "chen-qianyu");
    assert.equal(handAuthored.displayName, "陈千语");
    assert.equal(handAuthored.thinking, undefined);
  });

  it("validates persona markdown structure offline and via eval-style.mjs --persona", () => {
    const broken = validatePersonaMarkdown(
      "---\nname: Bad Name\nthinking: ultra\n---\n<identity>ok</identity>\n<think>leaked</think>",
      "fallback-id",
    );
    assert.equal(broken.valid, false);
    assert.ok(broken.errors.some((e) => e.includes("Frontmatter name")));
    assert.ok(broken.errors.some((e) => e.includes("Invalid thinking level")));
    assert.ok(broken.errors.some((e) => e.includes("forbidden runtime tags")));

    const out = execFileSync(
      process.execPath,
      ["--experimental-strip-types", EVAL_CLI, "--persona", "personas/perlica.md"],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.match(out, /persona: perlica/);
    assert.match(out, /persona validation ok/);
  });
});
