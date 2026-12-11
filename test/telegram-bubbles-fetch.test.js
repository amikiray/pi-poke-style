import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  createTelegramBubbleFetch,
  norm,
  asChatId,
  previewMatchesFinal,
  isLeadingLongChunk,
} from "../src/telegram-bubbles-fetch.ts";
import { TELEGRAM_LIMIT } from "../src/bubbles.ts";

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

  it("isLeadingLongChunk detects first chunk only for long finals", () => {
    const long = "hello\n\n" + "y".repeat(TELEGRAM_LIMIT);
    assert.equal(isLeadingLongChunk("hello", long), true);
    assert.equal(isLeadingLongChunk("hello", "short\n\npiece"), false);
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
    const chunk1 = text.slice(0, TELEGRAM_LIMIT);
    // Use a realistic leading chunk (prefix)
    const first = text.slice(0, 3500);
    const second = text.slice(3500, 7000);
    const third = text.slice(7000);

    await tg("sendMessage", { chat_id: 11, text: first });
    await tg("sendMessage", { chat_id: 11, text: second });
    await tg("sendMessage", { chat_id: 11, text: third });

    // Our bubbles replace the chunk stream; residual chunks are swallowed
    // (synthetic responses — they never hit baseFetch, so they are absent from `calls`).
    const sentTexts = calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
    assert.ok(sentTexts.length >= 2, `expected multiple bubbles, got ${sentTexts.length}`);
    assert.equal(
      calls.filter((c) => c.method === "sendMessage" && c.body.text === second).length,
      0,
      "residual chunk must be swallowed",
    );
    assert.equal(
      calls.filter((c) => c.method === "sendMessage" && c.body.text === third).length,
      0,
    );
    void chunk1;
  });

  it("long >4096 message mode: arm rewrites truncated preview, swallows chunks", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();

    const text = ["块A " + "甲".repeat(1200), "块B " + "乙".repeat(1200), "块C " + "丙".repeat(1200), "块D " + "丁".repeat(1200), "块E " + "戊".repeat(1200)].join("\n\n");
    assert.ok(text.length > TELEGRAM_LIMIT);
    const truncated = text.slice(0, TELEGRAM_LIMIT);

    // Streaming preview capped at 4096
    await tg("sendMessage", { chat_id: 12, text: truncated.slice(0, 100) });
    await tg("editMessageText", { chat_id: 12, message_id: 1, text: truncated });

    const before = calls.length;
    ctrl.arm(text);
    await new Promise((r) => setTimeout(r, 30));

    // agent_end: clearPreview (no delete in message mode) + chunked sendTextReply
    const firstChunk = text.slice(0, 3000);
    const secondChunk = text.slice(3000, 6000);
    await tg("sendMessage", { chat_id: 12, text: firstChunk });
    await tg("sendMessage", { chat_id: 12, text: secondChunk });

    const afterArm = calls.slice(before);
    assert.ok(
      afterArm.some((c) => c.method === "editMessageText"),
      "should edit leftover preview into first bubble",
    );
    assert.equal(
      afterArm.filter((c) => c.method === "sendMessage" && c.body.text === firstChunk).length,
      0,
      "chunked sendTextReply must be swallowed",
    );
    assert.equal(
      afterArm.filter((c) => c.method === "sendMessage" && c.body.text === secondChunk).length,
      0,
    );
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
});
