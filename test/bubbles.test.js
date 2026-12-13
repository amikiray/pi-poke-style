import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  toBubbles,
  formatTerminalBubbles,
  sanitizeOutboundReply,
  streamingBubbles,
  utf16Length,
  TELEGRAM_LIMIT,
} from "../src/bubbles.ts";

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

  it("strips leaked <think> blocks and internal section tags outside code fences while keeping fenced XML untouched", () => {
    const raw = [
      "<think>",
      "用户发了kskbl，我应该直接回zdjd，不要解释。",
      "</think>",
      "<poke_style><meme_wiki>",
      "zdjd",
      "",
      "```xml",
      "<think>keep inside code fence</think>",
      "<moegirl_wiki>keep</moegirl_wiki>",
      "```",
    ].join("\n");

    const bubbles = toBubbles(raw);
    assert.equal(bubbles.length, 2);
    assert.equal(bubbles[0], "zdjd");
    assert.match(bubbles[1], /<think>keep inside code fence<\/think>/);
    assert.match(bubbles[1], /<moegirl_wiki>keep<\/moegirl_wiki>/);

    const streaming = streamingBubbles("<thinking>正在思考怎么接梗");
    assert.deepEqual(streaming, { complete: [], tail: "" });
    assert.equal(sanitizeOutboundReply("<thinking>内部推理</thinking>真的假的"), "真的假的");
  });

  it("keeps list items together across blank lines", () => {
    const text = "步骤：\n\n- 一\n\n- 二\n\n- 三\n\n搞定";
    const bubbles = toBubbles(text);
    const listBubble = bubbles.find((b) => b.includes("- 一"));
    assert.ok(listBubble, "expected a list bubble");
    assert.ok(listBubble.includes("- 二") && listBubble.includes("- 三"));
    assert.ok(bubbles.some((b) => b === "搞定"));
  });

  it("keeps list blocks together when using single-newline split", () => {
    const text = "步骤：\n- 一\n- 二\n\n搞定";
    const bubbles = toBubbles(text, { splitSingleNewlines: true });
    assert.ok(bubbles.some((b) => b.includes("- 一") && b.includes("- 二")));
  });

  it("re-wraps language fences when hard-splitting overlong code", () => {
    const lang = "ts";
    const line = "x".repeat(100);
    const body = Array.from({ length: 50 }, () => line).join("\n");
    const fence = "```" + lang + "\n" + body + "\n```";
    const limit = 400;
    const bubbles = toBubbles(fence, { limit });
    assert.ok(bubbles.length >= 2, "expected multiple parts");
    for (const b of bubbles) {
      assert.ok(b.startsWith("```ts\n"), `missing open fence: ${b.slice(0, 20)}`);
      assert.ok(b.trimEnd().endsWith("```"), `missing close fence: ${b.slice(-20)}`);
      assert.ok(utf16Length(b) <= limit, `part exceeds limit: ${utf16Length(b)}`);
    }
  });

  it("utf16Length matches JS string length (Telegram units)", () => {
    assert.equal(utf16Length("hi"), 2);
    assert.equal(utf16Length("嗨"), 1);
    assert.equal(utf16Length("🙂"), 2);
    assert.equal(TELEGRAM_LIMIT, 4096);
  });

  it("keeps every paragraph as its own bubble even when there are many", () => {
    const parts = Array.from({ length: 41 }, (_, i) => `第 ${i} 段，` + "内容".repeat(30));
    const text = parts.join("\n\n");
    assert.ok(text.length < 4096);
    const bubbles = toBubbles(text, { limit: 4096 });
    assert.deepEqual(bubbles, parts);
  });

  it("formatTerminalBubbles inserts separators", () => {
    const out = formatTerminalBubbles("a\n\nb");
    assert.match(out, /····/);
  });
});
