import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatPersonaBlock,
  isPersonaDisabled,
  listPersonas,
  parsePersonaMarkdown,
  resolvePersona,
} from "../src/personas.ts";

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

  it("resolves disabled values to null", () => {
    assert.equal(isPersonaDisabled(null), true);
    assert.equal(isPersonaDisabled("none"), true);
    assert.equal(isPersonaDisabled("off"), true);
    assert.equal(resolvePersona("none"), null);
    assert.equal(resolvePersona(null), null);
  });

  it("formats persona block with pronouns", () => {
    const p = resolvePersona("perlica", { userDir: join(tmpdir(), "nonexistent-poke-personas-dir") });
    assert.ok(p);
    const block = formatPersonaBlock(p);
    assert.match(block, /^<persona name="Perlica \(佩丽卡\)">/);
    assert.match(block, /Pronouns: she\/她/);
    assert.match(block, /<\/persona>$/);
  });
});
