import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mergePokeIntoForcedPrompt, stripPokeSection } from "../src/index.ts";

describe("forced prompt merge", () => {
  it("appends poke_style block", () => {
    const out = mergePokeIntoForcedPrompt("BASE\nTG", "STYLE BODY");
    assert.match(out, /BASE/);
    assert.match(out, /TG/);
    assert.match(out, /<poke_style>\nSTYLE BODY\n<\/poke_style>/);
  });

  it("replaces existing poke_style instead of duplicating", () => {
    const once = mergePokeIntoForcedPrompt("BASE", "ONE");
    const twice = mergePokeIntoForcedPrompt(once, "TWO");
    assert.equal((twice.match(/<poke_style>/g) || []).length, 1);
    assert.match(twice, /TWO/);
    assert.ok(!twice.includes("ONE"));
  });

  it("stripPokeSection removes the block", () => {
    const merged = mergePokeIntoForcedPrompt("BASE\nTG", "STYLE");
    const stripped = stripPokeSection(merged);
    assert.ok(!stripped.includes("poke_style"));
    assert.match(stripped, /BASE/);
  });
});
