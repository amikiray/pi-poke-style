import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { analyzeUserStyle, formatStyleHints } from "../src/analyze.ts";

describe("analyzeUserStyle", () => {
  it("detects short lowercase english", () => {
    const f = analyzeUserStyle("yo what's up");
    assert.equal(f.mostlyLowercase, true);
    assert.equal(f.isShort, true);
    assert.equal(f.languageHint, "en");
    assert.equal(f.hasEmoji, false);
  });

  it("detects chinese greeting", () => {
    const f = analyzeUserStyle("嗨");
    assert.equal(f.isGreeting, true);
    assert.equal(f.languageHint, "zh");
    assert.equal(f.isShort, true);
  });

  it("detects emoji", () => {
    const f = analyzeUserStyle("好的 😊");
    assert.equal(f.hasEmoji, true);
  });

  it("formatStyleHints mentions short", () => {
    const text = formatStyleHints(analyzeUserStyle("ok"));
    assert.match(text, /short/i);
    assert.match(text, /emoji: none/i);
  });
});
