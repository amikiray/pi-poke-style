import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  createTelegramBubbleFetch,
  norm,
  asChatId,
  previewMatchesFinal,
  telegramChunks,
  extractRichMessageText,
  richMarkdownToPlainText,
  richHtmlToPlainText,
  TELEGRAM_RICH_LIMIT,
} from "../src/telegram-bubbles-fetch.ts";
import { TELEGRAM_LIMIT } from "../src/bubbles.ts";
import { BUBBLE_PAUSE_MS } from "../src/delivery-core.ts";

/**
 * Mock Bot API recorder. Optional per-call delay (ms) simulates in-flight previews.
 */
function mockFetchRecorder(options = {}) {
  const calls = [];
  let nextId = 1;
  const failOn = options.failOn ?? null; // { method, indexAmongMethod } 1-based
  const methodCounts = Object.create(null);
  const delays = options.delays ?? {}; // method -> ms

  const fetchImpl = async (url, init) => {
    const href = String(url);
    const method = href.split("/").pop();
    const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ method, body, href });
    methodCounts[method] = (methodCounts[method] || 0) + 1;

    const delay = delays[method] ?? options.delayMs ?? 0;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));

    if (
      failOn &&
      failOn.method === method &&
      methodCounts[method] === failOn.indexAmongMethod
    ) {
      return {
        ok: true,
        json: async () => ({ ok: false, description: "boom" }),
        clone() {
          return this;
        },
      };
    }

    if (method === "editMessageText") {
      const result = {
        message_id: body.message_id,
        chat: { id: body.chat_id, type: "private" },
        date: 1,
        text: body.text,
      };
      return {
        ok: true,
        json: async () => ({ ok: true, result }),
        clone() {
          return {
            json: async () => ({ ok: true, result }),
          };
        },
      };
    }

    const result = {
      message_id: nextId++,
      chat: { id: body?.chat_id ?? 0, type: "private" },
      date: 1,
      text: body?.text,
    };
    return {
      ok: true,
      json: async () => ({ ok: true, result }),
      clone() {
        return {
          json: async () => ({ ok: true, result }),
        };
      },
    };
  };

  return { calls, fetchImpl };
}

function bot(method) {
  return `https://api.telegram.org/botTOKEN/${method}`;
}

async function tg(method, body) {
  return globalThis.fetch(bot(method), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("norm / asChatId / match helpers", () => {
  it("norm trims and normalizes CRLF", () => {
    assert.equal(norm("  a\r\nb\r\n  "), "a\nb");
  });

  it("asChatId accepts number and numeric string", () => {
    assert.equal(asChatId(42), 42);
    assert.equal(asChatId("42"), 42);
    assert.equal(asChatId(""), undefined);
    assert.equal(asChatId("x"), undefined);
  });

  it("previewMatchesFinal handles truncated long text", () => {
    const long = "x".repeat(TELEGRAM_LIMIT + 50);
    assert.equal(previewMatchesFinal(long.slice(0, TELEGRAM_LIMIT), long), true);
    assert.equal(previewMatchesFinal(long.slice(0, 10), long), false);
    assert.equal(previewMatchesFinal("a\n\nb", "a\n\nb\n"), true);
  });

  it("telegramChunks mirrors pi-telegram chunkParagraphs (collapses 3+ newlines)", () => {
    const long = "hello\n\n\n" + "y".repeat(TELEGRAM_LIMIT);
    const chunks = telegramChunks(long);
    assert.ok(chunks.length >= 2);
    assert.equal(chunks[0], "hello");
    const multi = ["段落1 " + "字".repeat(1500), "段落2 " + "字".repeat(1500), "段落3 " + "字".repeat(1500)].join("\n\n\n");
    const mc = telegramChunks(multi);
    assert.ok(mc.length >= 2);
    assert.equal(multi.startsWith(mc[0]), false); // collapsed newlines: not a prefix
    assert.equal(mc.every((c) => multi.includes(c)), false);
    assert.deepEqual(telegramChunks("short\n\npiece"), ["short\n\npiece"]);
  });
});

describe("telegram bubble fetch wrap — pi-telegram sequences", () => {
  let ctrl;
  afterEach(() => {
    ctrl?.uninstall();
  });

  it("draft mode: final sendMessage splits into bubbles", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const text = "第一句\n\n第二句\n\n第三句";
    ctrl.arm(text);

    // pi-telegram finalizePreview (draft): sendMessage(full) + clear draft
    await tg("sendMessage", { chat_id: 42, text });

    const sent = calls.filter((c) => c.method === "sendMessage");
    assert.equal(sent.length, 3);
    assert.deepEqual(
      sent.map((c) => c.body.text),
      ["第一句", "第二句", "第三句"],
    );
    assert.ok(calls.some((c) => c.method === "sendChatAction"));
  });

  it("message mode: final editMessageText at agent_end rewrites", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const text = "alpha\n\nbeta";

    // streaming preview (before arm)
    await tg("sendMessage", { chat_id: 7, text: "alpha" });
    const previewId = calls.find((c) => c.method === "sendMessage").body
      ? 1
      : 1;
    // message_end arms, then agent_end finalize edits to full text
    ctrl.arm(text);
    await tg("editMessageText", { chat_id: 7, message_id: previewId, text });

    const edits = calls.filter((c) => c.method === "editMessageText");
    const sends = calls.filter((c) => c.method === "sendMessage");
    // first sendMessage was the preview; then edit first bubble + send beta
    assert.ok(edits.some((c) => c.body.text === "alpha"));
    assert.ok(sends.some((c) => c.body.text === "beta"));
  });

  it("message mode: preview already shows final before arm — arm rewrites", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const text = "第一句\n\n第二句\n\n第三句";

    // Last throttled flush already pushed the full text (before message_end).
    await tg("sendMessage", { chat_id: 9, text: "第一句" });
    await tg("editMessageText", { chat_id: 9, message_id: 1, text: "第一句\n\n第二句" });
    await tg("editMessageText", { chat_id: 9, message_id: 1, text });

    const before = calls.length;
    // message_end arms; agent_end finalize is a no-op (text === lastSentText).
    ctrl.arm(text);
    // allow async arm-time takeover
    await new Promise((r) => setTimeout(r, 20));

    const after = calls.slice(before);
    const edits = after.filter((c) => c.method === "editMessageText");
    const sends = after.filter((c) => c.method === "sendMessage");
    assert.ok(
      edits.some((c) => c.body.text === "第一句"),
      "should edit preview to first bubble",
    );
    assert.deepEqual(
      sends.map((c) => c.body.text),
      ["第二句", "第三句"],
    );
  });

  it("message mode: in-flight final preview completes after arm — then rewrites", async () => {
    const { calls, fetchImpl } = mockFetchRecorder({ delays: { editMessageText: 40 } });
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const text = "one\n\ntwo";

    await tg("sendMessage", { chat_id: 3, text: "one" });
    // Start final preview edit (flush scheduled at message_end timing) without awaiting.
    const pending = tg("editMessageText", { chat_id: 3, message_id: 1, text });
    // Arm while edit is in flight.
    ctrl.arm(text);
    await pending;
    // maybeRewriteAfterPreview runs inside the wrapped fetch
    await new Promise((r) => setTimeout(r, 20));

    const edits = calls.filter((c) => c.method === "editMessageText");
    const sends = calls.filter((c) => c.method === "sendMessage");
    // At least one edit to "one" (first bubble) after the full-text preview edit
    assert.ok(edits.some((c) => c.body.text === "one"));
    assert.ok(sends.some((c) => c.body.text === "two"));
    // Must not leave only the monolithic preview
    assert.ok(edits.filter((c) => c.body.text === text).length >= 1);
  });

  it("long >4096 draft: intercepts leading chunk, swallows residuals", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();

    const para = (n) => `段落${n} ` + "字".repeat(800);
    const text = [1, 2, 3, 4, 5, 6].map(para).join("\n\n");
    assert.ok(text.length > TELEGRAM_LIMIT);
    ctrl.arm(text);

    // pi-telegram: clearPreview (draft) then sendTextReply chunks
    const chunks = telegramChunks(text);
    assert.ok(chunks.length >= 2);
    for (const c of chunks) await tg("sendMessage", { chat_id: 11, text: c });

    const sentTexts = calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
    assert.ok(sentTexts.length >= 2, `expected multiple bubbles, got ${sentTexts.length}`);
    // A trailing chunk can coincide with a bubble; compare the whole delivery instead.
    const { toBubbles } = await import("../src/bubbles.ts");
    assert.deepEqual(
      sentTexts,
      toBubbles(text, { maxBubbles: 8, limit: TELEGRAM_LIMIT, splitSingleNewlines: false }),
    );
  });

  it("long >4096 message mode: arm rewrites truncated preview, swallows chunks", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();

    const text = ["块A " + "甲".repeat(1200), "块B " + "乙".repeat(1200), "块C " + "丙".repeat(1200), "块D " + "丁".repeat(1200), "块E " + "戊".repeat(1200)].join("\n\n");
    assert.ok(text.length > TELEGRAM_LIMIT);
    const truncated = text.slice(0, TELEGRAM_LIMIT);

    await tg("sendMessage", { chat_id: 12, text: truncated.slice(0, 100) });
    await tg("editMessageText", { chat_id: 12, message_id: 1, text: truncated });

    const before = calls.length;
    ctrl.arm(text);
    await new Promise((r) => setTimeout(r, 30));

    for (const c of telegramChunks(text)) await tg("sendMessage", { chat_id: 12, text: c });

    const afterArm = calls.slice(before);
    assert.ok(
      afterArm.some((c) => c.method === "editMessageText"),
      "should edit leftover preview into first bubble",
    );
    const delivered = afterArm.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
    for (const c of telegramChunks(text)) {
      assert.equal(delivered.filter((t) => t === c).length, 0, "chunked sendTextReply must be swallowed");
    }
  });

  it("partial bubble failure does not resend full text", async () => {
    // fail the 2nd sendMessage overall from baseFetch during takeover:
    // takeover sendMessage #1 (first bubble) ok, #2 (second bubble) fails.
    // Prior tests had fail on first attempt falling back to full text — now with
    // bubblesSent > 0 we must NOT call baseFetch with the full armed text.
    let sendMessageCount = 0;
    const calls = [];
    const fetchImpl = async (url, init) => {
      const method = String(url).split("/").pop();
      const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ method, body });
      if (method === "sendMessage") {
        sendMessageCount++;
        if (sendMessageCount === 2) {
          return {
            ok: true,
            json: async () => ({ ok: false, description: "boom" }),
            clone() {
              return this;
            },
          };
        }
      }
      const result = {
        message_id: sendMessageCount || 1,
        chat: { id: body?.chat_id ?? 0, type: "private" },
        date: 1,
        text: body?.text,
      };
      return {
        ok: true,
        json: async () => ({ ok: true, result }),
        clone() {
          return { json: async () => ({ ok: true, result }) };
        },
      };
    };

    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const text = "a\n\nb\n\nc";
    ctrl.arm(text);
    const res = await tg("sendMessage", { chat_id: 1, text });
    const data = await res.json();
    assert.equal(data.ok, true);
    // First bubble delivered; second failed — must not fall back to full "a\n\nb\n\nc"
    const fullResends = calls.filter(
      (c) => c.method === "sendMessage" && c.body?.text === text,
    );
    assert.equal(fullResends.length, 0, "must not resend full text after partial bubbles");
    assert.ok(
      calls.some((c) => c.method === "sendMessage" && c.body?.text === "a"),
      "first bubble should have been sent",
    );
  });

  it("accepts chat_id as string", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const text = "x\n\ny";
    ctrl.arm(text);
    await tg("sendMessage", { chat_id: "99", text });
    const sent = calls.filter((c) => c.method === "sendMessage");
    assert.equal(sent.length, 2);
    assert.equal(sent[0].body.chat_id, 99);
  });

  it("trim / trailing newline differences still match", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    ctrl.arm("hello\n\nworld\n");
    await tg("sendMessage", { chat_id: 1, text: "hello\n\nworld" });
    assert.equal(calls.filter((c) => c.method === "sendMessage").length, 2);
  });

  it("multi-assistant: intermediate finalize then final, each split correctly", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();

    // Assistant 1 (pre-tool): streaming + message_end arm + message_start of #2 finalizes
    const text1 = "先查一下\n\n稍等";
    await tg("sendMessage", { chat_id: 5, text: "先查一下" });
    ctrl.arm(text1);
    await tg("editMessageText", { chat_id: 5, message_id: 1, text: text1 });
    await new Promise((r) => setTimeout(r, 10));

    const midSends = calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
    assert.ok(midSends.includes("稍等"));

    // Assistant 2 (final): new preview cycle
    const text2 = "结果来了\n\n搞定";
    await tg("sendMessage", { chat_id: 5, text: "结果来了" });
    ctrl.arm(text2);
    await tg("editMessageText", { chat_id: 5, message_id: 2, text: text2 });
    await new Promise((r) => setTimeout(r, 10));

    const allSends = calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
    assert.ok(allSends.includes("搞定"));
    assert.ok(allSends.includes("稍等"));
  });

  it("passes through when text does not match armed assistant reply", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    ctrl.arm("assistant final\n\nsecond");

    await tg("sendMessage", { chat_id: 1, text: "Telegram bridge: pi failed" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.text, "Telegram bridge: pi failed");
  });

  it("passes through streaming partial editMessageText", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    ctrl.arm("完整回复\n\n第二段");

    await tg("editMessageText", { chat_id: 1, message_id: 5, text: "完整" });
    assert.equal(calls.filter((c) => c.body?.text === "完整").length, 1);
  });

  it("uninstall restores original fetch", async () => {
    const original = globalThis.fetch;
    const { fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    assert.notEqual(globalThis.fetch, original);
    ctrl.uninstall();
    assert.equal(globalThis.fetch, original);
  });

  it("single-bubble reply is not rewritten", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    ctrl.arm("just one line");
    await tg("sendMessage", { chat_id: 1, text: "just one line" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.text, "just one line");
  });

  // ---- Visible-chat model: tracks what the Telegram chat actually shows ----
  function chatModel() {
    const messages = new Map(); // id -> { chat, text }
    const calls = [];
    let nextId = 100;
    const fetchImpl = async (url, init) => {
      const method = String(url).split("/").pop();
      const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ method, body });
      let result;
      if (method === "sendMessage") {
        const id = nextId++;
        messages.set(id, { chat: Number(body.chat_id), text: body.text });
        result = { message_id: id, chat: { id: body.chat_id }, date: 1, text: body.text };
      } else if (method === "editMessageText") {
        const m = messages.get(body.message_id);
        if (m) m.text = body.text;
        result = { message_id: body.message_id, chat: { id: body.chat_id }, date: 1, text: body.text };
      } else if (method === "deleteMessage") {
        messages.delete(body.message_id);
        result = true;
      } else {
        result = true;
      }
      return {
        ok: true,
        json: async () => ({ ok: true, result }),
        clone() {
          return { json: async () => ({ ok: true, result }) };
        },
      };
    };
    const visible = (chat) => [...messages.values()].filter((m) => m.chat === chat).map((m) => m.text);
    return { calls, fetchImpl, visible };
  }

  const tripleText = () => {
    const parts = [];
    for (let i = 1; i <= 7; i++) parts.push(`第${i}段 ` + "内容".repeat(380));
    return parts.join("\n\n\n");
  };

  /** Compare visible chat against expected bubbles, ignoring whitespace layout. */
  function squash(t) {
    return t.replace(/\s+/g, "");
  }

  it(">4096 with \\n\\n\\n, draft mode: bubbles complete, no duplicate chunks in chat", async () => {
    const { toBubbles } = await import("../src/bubbles.ts");
    const m = chatModel();
    ctrl = createTelegramBubbleFetch({ fetchImpl: m.fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const text = tripleText();
    assert.ok(text.length > TELEGRAM_LIMIT);
    const chunks = telegramChunks(text);
    assert.ok(chunks.length >= 2);
    assert.equal(text.startsWith(chunks[0]), false, "fixture must exercise collapsed newlines");

    ctrl.arm(text);
    // draft mode agent_end: clearPreview clears the draft, then sendTextReply chunks
    for (const c of chunks) await tg("sendMessage", { chat_id: 21, text: c });

    const bubbles = toBubbles(text, { maxBubbles: 8, limit: TELEGRAM_LIMIT, splitSingleNewlines: false });
    assert.deepEqual(m.visible(21), bubbles, "chat should show exactly the bubbles");
    assert.equal(squash(m.visible(21).join("")), squash(text), "content complete and not duplicated");
  });

  it(">4096 with \\n\\n\\n, message mode: preview rewritten, chunks swallowed, no duplicates", async () => {
    const { toBubbles } = await import("../src/bubbles.ts");
    const m = chatModel();
    ctrl = createTelegramBubbleFetch({ fetchImpl: m.fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const text = tripleText();
    const truncated = text.slice(0, TELEGRAM_LIMIT);

    // streaming preview in message mode, last flush shows truncated final
    await tg("sendMessage", { chat_id: 22, text: truncated.slice(0, 300) });
    await tg("editMessageText", { chat_id: 22, message_id: 100, text: truncated });

    ctrl.arm(text); // message_end
    await new Promise((r) => setTimeout(r, 40));

    // agent_end: clearPreview does not delete message-mode preview; sendTextReply chunks
    for (const c of telegramChunks(text)) await tg("sendMessage", { chat_id: 22, text: c });

    const bubbles = toBubbles(text, { maxBubbles: 8, limit: TELEGRAM_LIMIT, splitSingleNewlines: false });
    assert.deepEqual(m.visible(22), bubbles, "chat should show exactly the bubbles");
    assert.equal(squash(m.visible(22).join("")), squash(text), "content complete and not duplicated");
  });

  it(">4096 with \\n\\n\\n, message mode, chunks race in while takeover is running", async () => {
    const { toBubbles } = await import("../src/bubbles.ts");
    const m = chatModel();
    ctrl = createTelegramBubbleFetch({ fetchImpl: m.fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const text = tripleText();
    const truncated = text.slice(0, TELEGRAM_LIMIT);
    await tg("sendMessage", { chat_id: 23, text: truncated });
    ctrl.arm(text);
    // Do not wait: chunks arrive while the arm-time rewrite is still in flight.
    for (const c of telegramChunks(text)) await tg("sendMessage", { chat_id: 23, text: c });
    await new Promise((r) => setTimeout(r, 60));

    const bubbles = toBubbles(text, { maxBubbles: 8, limit: TELEGRAM_LIMIT, splitSingleNewlines: false });
    assert.deepEqual(m.visible(23), bubbles);
  });

  it(">4096 with \\n\\n\\n, message mode where preview never showed final: first chunk triggers rewrite", async () => {
    const { toBubbles } = await import("../src/bubbles.ts");
    const m = chatModel();
    ctrl = createTelegramBubbleFetch({ fetchImpl: m.fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const text = tripleText();
    // preview shows only a partial
    await tg("sendMessage", { chat_id: 24, text: text.slice(0, 200) });
    ctrl.arm(text);
    for (const c of telegramChunks(text)) await tg("sendMessage", { chat_id: 24, text: c });
    await new Promise((r) => setTimeout(r, 60));
    const bubbles = toBubbles(text, { maxBubbles: 8, limit: TELEGRAM_LIMIT, splitSingleNewlines: false });
    // Known limitation: a message-mode preview that never reached the final text is
    // left in place by pi-telegram (clearPreview does not delete it) and we cannot
    // safely tell it apart from an earlier delivered message, so it stays above the bubbles.
    assert.deepEqual(m.visible(24), [text.slice(0, 200), ...bubbles]);
    for (const c of telegramChunks(text)) {
      assert.equal(m.visible(24).filter((t) => t === c).length, 0, "chunk must be swallowed");
    }
  });

  it("unrelated messages in the same chat are not swallowed after a long takeover", async () => {
    const m = chatModel();
    ctrl = createTelegramBubbleFetch({ fetchImpl: m.fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const text = tripleText();
    ctrl.arm(text);
    const chunks = telegramChunks(text);
    await tg("sendMessage", { chat_id: 25, text: chunks[0] });

    // Unrelated messages while residual chunks are still expected
    const unrelated = [
      "Aborted current turn.",
      "Telegram bridge: pi failed while processing the request.",
      "第1段", // appears in the reply, but is not the next chunk
      chunks[2] ?? "later chunk out of order",
    ];
    for (const u of unrelated) await tg("sendMessage", { chat_id: 25, text: u });
    // other chat with identical chunk text must pass too
    await tg("sendMessage", { chat_id: 26, text: chunks[1] });

    for (const c of chunks.slice(1)) await tg("sendMessage", { chat_id: 25, text: c });
    // after all chunks consumed, a repeat of a chunk text is delivered normally
    await tg("sendMessage", { chat_id: 25, text: chunks[chunks.length - 1] });

    const v = m.visible(25);
    for (const u of unrelated) assert.ok(v.includes(u), `unrelated message swallowed: ${u}`);
    assert.deepEqual(m.visible(26), [chunks[1]]);
    for (const c of chunks) {
      const count = v.filter((t) => t === c).length;
      const expected = c === chunks[chunks.length - 1] ? 1 : 0;
      assert.equal(count, expected, `chunk delivered unexpectedly: ${c.slice(0, 12)}`);
    }
  });

  it("first bubble fails on long reply: pi-telegram chunks pass through unchanged", async () => {
    const m = chatModel();
    let failNext = false;
    const fetchImpl = async (url, init) => {
      const method = String(url).split("/").pop();
      if (failNext && method === "sendMessage") {
        failNext = false;
        return { ok: true, json: async () => ({ ok: false, description: "boom" }), clone() { return this; } };
      }
      return m.fetchImpl(url, init);
    };
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const text = tripleText();
    ctrl.arm(text);
    failNext = true;
    const chunks = telegramChunks(text);
    for (const c of chunks) await tg("sendMessage", { chat_id: 27, text: c });
    assert.deepEqual(m.visible(27), chunks, "fallback must deliver the original chunks");
  });
});

describe("extractRichMessageText", () => {
  it("prefers markdown, then html, then blocks", () => {
    assert.equal(extractRichMessageText({ markdown: "hi" }), "hi");
    assert.equal(extractRichMessageText({ html: "<b>x</b>" }), "<b>x</b>");
    assert.equal(
      extractRichMessageText({ blocks: [{ type: "heading", text: "Title" }] }),
      "Title",
    );
    assert.equal(extractRichMessageText(null), undefined);
  });
});

describe("richMarkdownToPlainText", () => {
  it("removes formatting markers rich rendering would hide, keeps text", () => {
    assert.equal(richMarkdownToPlainText("**加粗** and *斜体* and ~~del~~"), "加粗 and 斜体 and del");
    assert.equal(richMarkdownToPlainText("## 标题\n\n> 引用"), "标题\n\n引用");
    assert.equal(richMarkdownToPlainText("run \`ls -la\` now"), "run ls -la now");
    assert.equal(richMarkdownToPlainText("[站点](https://example.com)"), "站点 (https://example.com)");
    assert.equal(richMarkdownToPlainText("\`\`\`js\nlet **x** = a_b;\n\`\`\`"), "let **x** = a_b;");
  });
  it("leaves plain chat text, arithmetic and snake_case untouched", () => {
    for (const t of [
      "你好，管理员。",
      "有什么要处理的，尽管说。",
      "2 * 3 * 4",
      "snake_case_name",
      "- 第一项\n- 第二项",
    ]) {
      assert.equal(richMarkdownToPlainText(t), t);
    }
  });
  it("rich html becomes plain text without tags", () => {
    assert.equal(richHtmlToPlainText("<b>x</b> &amp; <i>y</i><br>z"), "x & y\nz");
  });
});

describe("telegram bubble fetch wrap — llblab rich delivery as ordinary text", () => {
  let ctrl;
  afterEach(() => {
    ctrl?.uninstall();
  });

  async function tgRich(method, body) {
    return globalThis.fetch("https://api.telegram.org/botTOKEN/" + method, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  const richCalls = (calls) =>
    calls.filter((c) => c.method === "sendRichMessage" || c.method === "sendRichMessageDraft");
  const draftText = (d) => (d.method === "sendRichMessageDraft" ? d.body.rich_message?.markdown : d.body.text);
  function assertDraftsClean(calls) {
    for (const d of calls.filter((c) => c.method === "sendMessageDraft" || c.method === "sendRichMessageDraft")) {
      const t = draftText(d);
      if (t === undefined) continue;
      assert.ok(String(t).trim().length > 0, "no empty draft");
      assert.notEqual(String(t).trim(), "...");
      assert.notEqual(String(t).trim(), "…");
    }
  }

  it("sendRichMessage two-paragraph reply becomes two plain sendMessage bubbles, never one combined", async () => {
    const sleeps = [];
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({
      fetchImpl,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    ctrl.install();
    const text = "你好，管理员。\n\n有什么要处理的，尽管说。";
    ctrl.arm(text);

    await tgRich("sendRichMessage", {
      chat_id: 12,
      rich_message: { markdown: text },
    });

    assert.equal(richCalls(calls).length, 0, "no rich call forwarded for assistant reply");
    const plainSends = calls.filter((c) => c.method === "sendMessage");
    assert.equal(plainSends.length, 2, "two plain bubbles");
    assert.deepEqual(
      plainSends.map((c) => c.body.text),
      ["你好，管理员。", "有什么要处理的，尽管说。"],
    );
    assert.ok(plainSends.every((c) => c.body.parse_mode === undefined), "plain text, no parse_mode");
    assert.ok(
      sleeps.filter((ms) => ms === BUBBLE_PAUSE_MS).length >= 2,
      "expected >=2 pauses of " + BUBBLE_PAUSE_MS + "ms, got " + JSON.stringify(sleeps),
    );
  });

  it("rich markdown formatting is delivered as plain text without raw markers", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const text = "**结论**：可行。\n\n详见 [文档](https://example.com/doc)。";
    ctrl.arm(text);
    await tgRich("sendRichMessageDraft", { chat_id: 12, draft_id: 4, rich_message: { markdown: "**结" } });
    await tgRich("sendRichMessage", { chat_id: 12, rich_message: { markdown: text } });
    assert.equal(richCalls(calls).length, 0);
    const sends = calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
    assert.deepEqual(sends, ["结论：可行。", "详见 文档 （https://example.com/doc）。"]);
    for (const d of calls.filter((c) => c.method === "sendMessageDraft")) {
      assert.ok(!String(d.body.text).includes("**"), "draft reveal has no raw bold markers");
    }
    assertDraftsClean(calls);
  });

  it("sendRichMessageDraft streams commits as plain sendMessage bubbles; reveals use sendMessageDraft; no empty or dots drafts", async () => {
    const sleeps = [];
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({
      fetchImpl,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    ctrl.install();
    const text = "第一段\n\n第二段";

    await tgRich("sendRichMessageDraft", {
      chat_id: 9,
      draft_id: 1,
      rich_message: { markdown: "第一段\n\n第二" },
    });

    const mid = calls.filter((c) => c.method === "sendMessage");
    assert.ok(
      mid.some((c) => c.body.text === "第一段"),
      "first paragraph committed as plain bubble while streaming",
    );

    ctrl.arm(text);
    await tgRich("sendRichMessage", {
      chat_id: 9,
      rich_message: { markdown: text },
    });
    // llblab clearing drafts: empty rich draft must not be forwarded.
    await tgRich("sendRichMessageDraft", { chat_id: 9, draft_id: 1, rich_message: { markdown: "" } });

    assert.equal(richCalls(calls).length, 0, "no sendRichMessage / sendRichMessageDraft forwarded");
    const bubbles = calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
    assert.ok(bubbles.includes("第一段"));
    assert.ok(bubbles.includes("第二段"));
    assert.ok(!bubbles.includes(text), "no combined final");
    assert.equal(bubbles.filter((b) => b === "第一段").length, 1, "first bubble not duplicated");

    const drafts = calls.filter((c) => c.method === "sendMessageDraft");
    assert.ok(drafts.length > 0, "typing reveal drafts went out as sendMessageDraft");
    assertDraftsClean(calls);
    assert.ok(sleeps.some((ms) => ms === BUBBLE_PAUSE_MS), "450ms pause used");
  });

  it("single-bubble rich reply goes out once as plain sendMessage", async () => {
    const sleeps = [];
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async (ms) => sleeps.push(ms) });
    ctrl.install();
    await tgRich("sendRichMessageDraft", { chat_id: 3, draft_id: 2, rich_message: { markdown: "just" } });
    ctrl.arm("just one line");
    await tgRich("sendRichMessage", {
      chat_id: 3,
      rich_message: { markdown: "just one line" },
    });
    assert.equal(richCalls(calls).length, 0);
    const sends = calls.filter((c) => c.method === "sendMessage");
    assert.equal(sends.length, 1);
    assert.equal(sends[0].body.text, "just one line");
    assert.ok(sleeps.includes(BUBBLE_PAUSE_MS), "pause before the single bubble");
    assertDraftsClean(calls);
  });

  it("unarmed rich text send and rich html send are delivered as ordinary text, fields kept", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    await tgRich("sendRichMessage", {
      chat_id: 4,
      message_thread_id: 8,
      rich_message: { markdown: "*hi* there" },
      reply_markup: { inline_keyboard: [] },
    });
    await tgRich("sendRichMessage", { chat_id: 4, rich_message: { html: "<b>bold</b> html" } });
    assert.equal(richCalls(calls).length, 0);
    const sends = calls.filter((c) => c.method === "sendMessage");
    assert.deepEqual(sends.map((c) => c.body.text), ["hi there", "bold html"]);
    assert.equal(sends[0].body.message_thread_id, 8);
    assert.deepEqual(sends[0].body.reply_markup, { inline_keyboard: [] });
  });

  it("block-built rich messages (tool activity) are left alone", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    await tgRich("sendRichMessage", { chat_id: 4, rich_message: { blocks: [{ type: "paragraph", text: "tool" }] } });
    assert.equal(calls.filter((c) => c.method === "sendRichMessage").length, 1);
  });

  it("rich outbound latches active chat when inbound was not observed", async () => {
    const { fetchImpl } = mockFetchRecorder();
    const base = fetchImpl;
    const fetch2 = async (url, init) => {
      const method = String(url).split("/").pop();
      if (method === "getUpdates") {
        return {
          ok: true,
          json: async () => ({ ok: true, result: [] }),
          clone() {
            return this;
          },
        };
      }
      return base(url, init);
    };
    ctrl = createTelegramBubbleFetch({
      fetchImpl: fetch2,
      sleepFn: async () => {},
    });
    ctrl.install();
    ctrl.beginTelegramTurn();
    assert.equal(ctrl.getActiveChatId(), undefined);
    await tgRich("sendRichMessage", {
      chat_id: 55,
      rich_message: { markdown: "hello" },
    });
    assert.equal(ctrl.getActiveChatId(), 55);
  });

  it("TELEGRAM_RICH_LIMIT is 32768", () => {
    assert.equal(TELEGRAM_RICH_LIMIT, 32768);
  });
});
