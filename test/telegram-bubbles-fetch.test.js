import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createTelegramBubbleFetch } from "../src/telegram-bubbles-fetch.ts";

function mockFetchRecorder() {
  const calls = [];
  let nextId = 1;
  const fetchImpl = async (url, init) => {
    const href = String(url);
    const method = href.split("/").pop();
    const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ method, body, href });
    if (method === "editMessageText") {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          result: {
            message_id: body.message_id,
            chat: { id: body.chat_id, type: "private" },
            date: 1,
            text: body.text,
          },
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        ok: true,
        result: {
          message_id: nextId++,
          chat: { id: body?.chat_id ?? 0, type: "private" },
          date: 1,
          text: body?.text,
        },
      }),
    };
  };
  return { calls, fetchImpl };
}

describe("telegram bubble fetch wrap", () => {
  let ctrl;
  afterEach(() => {
    ctrl?.uninstall();
  });

  it("splits draft-mode final sendMessage into bubbles", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const text = "第一句\n\n第二句\n\n第三句";
    ctrl.arm(text);

    const res = await globalThis.fetch("https://api.telegram.org/botTOKEN/sendMessage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: 42, text }),
    });
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.ok(data.result.message_id);

    const sent = calls.filter((c) => c.method === "sendMessage");
    assert.equal(sent.length, 3);
    assert.deepEqual(
      sent.map((c) => c.body.text),
      ["第一句", "第二句", "第三句"],
    );
    assert.ok(calls.some((c) => c.method === "sendChatAction"));
  });

  it("rewrites message-mode final editMessageText into first bubble + extras", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const text = "alpha\n\nbeta";
    ctrl.arm(text);

    const res = await globalThis.fetch("https://api.telegram.org/botTOKEN/editMessageText", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: 7, message_id: 99, text }),
    });
    const data = await res.json();
    assert.equal(data.ok, true);

    const edits = calls.filter((c) => c.method === "editMessageText");
    const sends = calls.filter((c) => c.method === "sendMessage");
    assert.equal(edits.length, 1);
    assert.equal(edits[0].body.text, "alpha");
    assert.equal(edits[0].body.message_id, 99);
    assert.equal(sends.length, 1);
    assert.equal(sends[0].body.text, "beta");
  });

  it("passes through when text does not match armed assistant reply", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    ctrl.arm("assistant final\n\nsecond");

    await globalThis.fetch("https://api.telegram.org/botTOKEN/sendMessage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: 1, text: "Telegram bridge: pi failed" }),
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.text, "Telegram bridge: pi failed");
  });

  it("passes through streaming partial editMessageText", async () => {
    const { calls, fetchImpl } = mockFetchRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    ctrl.arm("完整回复\n\n第二段");

    await globalThis.fetch("https://api.telegram.org/botTOKEN/editMessageText", {
      method: "POST",
      body: JSON.stringify({ chat_id: 1, message_id: 5, text: "完整" }),
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.text, "完整");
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

  it("on sendBubbles failure falls back to original fetch", async () => {
    let n = 0;
    const fetchImpl = async (url, init) => {
      n++;
      const method = String(url).split("/").pop();
      if (method === "sendMessage" && n === 1) {
        // first attempt inside sendBubbles fails
        return { ok: true, json: async () => ({ ok: false, description: "boom" }) };
      }
      return {
        ok: true,
        json: async () => ({ ok: true, result: { message_id: 1, text: JSON.parse(init.body).text } }),
      };
    };
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    ctrl.arm("a\n\nb");
    const res = await globalThis.fetch("https://api.telegram.org/botT/sendMessage", {
      method: "POST",
      body: JSON.stringify({ chat_id: 1, text: "a\n\nb" }),
    });
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.result.text, "a\n\nb"); // passthrough single original message
  });
});
