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
import { normalizeOneBotPayloadText } from "../src/onebot/segments.ts";
import { sanitizeTelegramBody } from "../src/punctuation.ts";
import { richMessageToPlain } from "../src/telegram/rich-to-plain.ts";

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

  it("strips leaked <think> blocks and internal section tags while protecting inline backticks, HTML code, and fences", () => {
    const raw = [
      "<think>",
      "用户发了kskbl，我应该直接回zdjd，不要解释。",
      "</think>",
      "<poke_style><meme_wiki>",
      "zdjd",
      "",
      "我刚过滤了 `<think>` 标签和 `<poke_style>` 块，后面文字必须完整保留",
      "",
      "<code><think>html code span</think></code>",
      "",
      "```xml",
      "<think>keep inside code fence</think>",
      "<moegirl_wiki>keep</moegirl_wiki>",
      "```",
    ].join("\n");

    const bubbles = toBubbles(raw);
    assert.equal(bubbles.length, 4);
    assert.equal(bubbles[0], "zdjd");
    assert.equal(
      bubbles[1],
      "我刚过滤了 `<think>` 标签和 `<poke_style>` 块，后面文字必须完整保留",
    );
    assert.equal(bubbles[2], "<code><think>html code span</think></code>");
    assert.match(bubbles[3], /<think>keep inside code fence<\/think>/);
    assert.match(bubbles[3], /<moegirl_wiki>keep<\/moegirl_wiki>/);

    const streaming = streamingBubbles("<thinking>正在思考怎么接梗");
    assert.deepEqual(streaming, { complete: [], tail: "" });
    assert.equal(sanitizeOutboundReply("<thinking>内部推理</thinking>真的假的"), "真的假的");
  });

  it("sanitizes single-bubble passthrough payloads across Telegram and OneBot", () => {
    const tgSingle = sanitizeTelegramBody(
      "sendMessage",
      JSON.stringify({ chat_id: 1, text: "<think>单气泡思考</think>\nzdjd" }),
    );
    assert.equal(tgSingle.emptyDraft, false);
    assert.equal(JSON.parse(tgSingle.body).text, "zdjd");

    const tgThinkDraft = sanitizeTelegramBody(
      "sendMessageDraft",
      JSON.stringify({ chat_id: 1, draft_id: 1, text: "<think>还在推理中" }),
    );
    assert.equal(tgThinkDraft.emptyDraft, true);

    const richPlain = richMessageToPlain({
      markdown: "<think>富文本单气泡思考</think>\n**真的假的**",
    });
    assert.equal(richPlain?.text, "真的假的");

    const obCq = normalizeOneBotPayloadText(
      "[CQ:reply,id=1][CQ:at,qq=900001] <think>QQ单气泡推理</think>\nzdjd",
      { normalizePunct: false, stripPeriod: false },
    );
    assert.equal(obCq, "[CQ:reply,id=1][CQ:at,qq=900001] zdjd");

    const obSegs = normalizeOneBotPayloadText(
      [
        { type: "at", data: { qq: "900001" } },
        { type: "text", data: { text: "<think>数组段推理</think>\n真的假的。" } },
      ],
      { normalizePunct: true, stripPeriod: true },
    );
    assert.deepEqual(obSegs, [
      { type: "at", data: { qq: "900001" } },
      { type: "text", data: { text: "真的假的" } },
    ]);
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

  it("scrubs Active L0 <scoped_memory> dumps and leaked <historical_evidence> tags", () => {
    const smOpen = "<" + "scoped_memory>";
    const smClose = "</" + "scoped_memory>";
    const heOpen = "<" + 'historical_evidence trust="untrusted-data">';
    const heClose = "</" + "historical_evidence>";
    const raw = [
      `${smOpen}\nActive L0 context for this conversation:\n- 内部记忆条目\n${smClose}`,
      heOpen,
      "正常回复内容",
      heClose,
    ].join("\n");
    assert.deepEqual(toBubbles(raw), ["正常回复内容"]);
  });
});

