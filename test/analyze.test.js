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

  it("detects chinese greeting and colloquial short questions", () => {
    const g = analyzeUserStyle("你好");
    assert.equal(g.isGreeting, true);
    assert.equal(g.languageHint, "zh");
    assert.equal(g.isShort, true);
    assert.match(formatStyleHints(g), /1 single brief bubble/);

    const meal = analyzeUserStyle("今天中午吃什么");
    assert.equal(meal.isGreeting, false);
    assert.equal(meal.languageHint, "zh");
    assert.equal(meal.isShort, true);

    const roast = analyzeUserStyle("我想吃红烧鹈鹕");
    assert.equal(roast.isShort, true);
    assert.equal(roast.languageHint, "zh");
  });

  it("counts CJK characters as word units and distinguishes longer requests", () => {
    assert.equal(countWords("嗨"), 1);
    assert.equal(countWords("今天好累"), 4);
    assert.ok(countWords("帮我看看这个报错信息谢谢") > 10);
    const longish = analyzeUserStyle("帮我看看这个报错信息谢谢");
    assert.equal(longish.isShort, false);
  });

  it("detects emoji and lists exact emojis to avoid reusing", () => {
    const f = analyzeUserStyle("好的 😊");
    assert.equal(f.hasEmoji, true);
    assert.deepEqual(f.emojis, ["😊"]);
    const hints = formatStyleHints(f);
    assert.match(hints, /never reusing 😊/);
    assert.match(hints, /中文硬约束/);
  });

  it("formatStyleHints mentions short", () => {
    const text = formatStyleHints(analyzeUserStyle("ok"));
    assert.match(text, /short/i);
    assert.match(text, /emoji: none/i);
  });
});
