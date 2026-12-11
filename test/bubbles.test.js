import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { toBubbles, formatTerminalBubbles, typingDelayMs } from "../src/bubbles.ts";

describe("toBubbles", () => {
  it("splits on blank lines", () => {
    const bubbles = toBubbles("嗨，怎么了\n\n要我帮你看代码吗");
    assert.deepEqual(bubbles, ["嗨，怎么了", "要我帮你看代码吗"]);
  });

  it("keeps fenced code intact", () => {
    const text = "先改这里\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n然后跑测试";
    const bubbles = toBubbles(text);
    assert.equal(bubbles.length, 3);
    assert.ok(bubbles[1].startsWith("```ts"));
    assert.ok(bubbles[1].endsWith("```"));
    assert.match(bubbles[1], /const b = 2/);
  });

  it("keeps list blocks together when using single-newline split", () => {
    const text = "步骤：\n- 一\n- 二\n\n搞定";
    const bubbles = toBubbles(text, { splitSingleNewlines: true });
    assert.ok(bubbles.some((b) => b.includes("- 一") && b.includes("- 二")));
  });

  it("packs when too many segments", () => {
    const parts = Array.from({ length: 12 }, (_, i) => `msg ${i}`);
    const bubbles = toBubbles(parts.join("\n\n"), { maxBubbles: 4, limit: 4096 });
    assert.ok(bubbles.length <= 4);
    assert.ok(bubbles.join("\n\n").includes("msg 11"));
  });

  it("formatTerminalBubbles inserts separators", () => {
    const out = formatTerminalBubbles("a\n\nb");
    assert.match(out, /····/);
  });

  it("typingDelayMs scales with length", () => {
    assert.ok(typingDelayMs("hi") < typingDelayMs("x".repeat(100)));
    assert.ok(typingDelayMs("x".repeat(10000)) <= 1200);
  });
});
