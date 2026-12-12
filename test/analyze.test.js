import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { analyzeUserStyle, formatStyleHints, countWords } from "../src/analyze.ts";

describe("analyzeUserStyle", () => {
  it("detects short lowercase english", () => {
    const f = analyzeUserStyle("yo what's up");
    assert.equal(f.mostlyLowercase, true);
    assert.equal(f.isShort, true);
    assert.equal(f.languageHint, "en");
    assert.equal(f.hasEmoji, false);
    assert.deepEqual(f.emojis, []);
  });

  it("detects chinese greeting", () => {
    const f = analyzeUserStyle("嗨");
    assert.equal(f.isGreeting, true);
    assert.equal(f.languageHint, "zh");
    assert.equal(f.isShort, true);
  });

  it("counts CJK characters as word units", () => {
    assert.equal(countWords("嗨"), 1);
    assert.equal(countWords("今天好累"), 4);
    assert.ok(countWords("帮我看看这个报错信息谢谢") > 6);
    const longish = analyzeUserStyle("帮我看看这个报错信息谢谢");
    assert.equal(longish.isShort, false);
  });

  it("detects emoji and lists exact emojis to avoid reusing", () => {
    const f = analyzeUserStyle("好的 😊");
    assert.equal(f.hasEmoji, true);
    assert.deepEqual(f.emojis, ["😊"]);
    const hints = formatStyleHints(f);
    assert.match(hints, /never reusing 😊/);
  });

  it("formatStyleHints mentions short", () => {
    const text = formatStyleHints(analyzeUserStyle("ok"));
    assert.match(text, /short/i);
    assert.match(text, /emoji: none/i);
  });
});
