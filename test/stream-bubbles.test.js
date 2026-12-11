import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { streamingBubbles, toBubbles } from "../src/bubbles.ts";
import { createTelegramBubbleFetch, telegramChunks } from "../src/telegram-bubbles-fetch.ts";

describe("streamingBubbles", () => {
  it("commits a paragraph once the next one starts, and stays a prefix of the final split", () => {
    const full = "第一段\n\n第二段\n\n第三段";
    assert.deepEqual(streamingBubbles("第一段").complete, []);
    assert.deepEqual(streamingBubbles("第一段\n\n第").complete, ["第一段"]);
    let prev = [];
    for (let i = 1; i <= full.length; i++) {
      const { complete } = streamingBubbles(full.slice(0, i));
      assert.ok(complete.length >= prev.length);
      prev.forEach((p, j) => assert.equal(complete[j], p));
      prev = complete;
    }
    const fin = toBubbles(full);
    prev.forEach((p, j) => assert.equal(fin[j], p));
  });

  it("does not commit a list item while the next marker is still being typed", () => {
    assert.deepEqual(streamingBubbles("1. a\n\n2").complete, []);
    assert.deepEqual(streamingBubbles("1. a\n\n2.").complete, []);
    assert.deepEqual(streamingBubbles("1. a\n\n2. b").complete, []);
    assert.deepEqual(streamingBubbles("1. a\n\n2. b\n\n说明").complete, ["1. a\n2. b"]);
  });

  it("does not commit inside an open code fence", () => {
    assert.deepEqual(streamingBubbles("前言\n\n```js\nconst a = 1;\n\nconst b").complete, ["前言"]);
  });
});

function recorder() {
  const calls = [];
  let id = 1;
  const fetchImpl = async (url, init) => {
    const method = String(url).split("/").pop();
    const body = JSON.parse(init.body);
    calls.push({ method, body });
    return { ok: true, json: async () => ({ ok: true, result: { message_id: id++ } }), clone() { return this; } };
  };
  return { calls, fetchImpl };
}
const tg = (m, b) => globalThis.fetch(`https://api.telegram.org/botX/${m}`, { method: "POST", body: JSON.stringify(b) });

describe("draft streaming commits bubbles early", () => {
  let ctrl;
  afterEach(() => ctrl?.uninstall());

  it("shows only the paragraph in progress and never resends committed bubbles", async () => {
    const { calls, fetchImpl } = recorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const full = "第一段\n\n第二段\n\n第三段";
    for (const part of ["第一", "第一段\n\n第", "第一段\n\n第二段", "第一段\n\n第二段\n\n第三", full]) {
      await tg("sendMessageDraft", { chat_id: 1, draft_id: 3, text: part });
    }
    ctrl.arm(full);
    await tg("sendMessage", { chat_id: 1, text: full });
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 3, text: "" });

    const drafts = calls.filter((c) => c.method === "sendMessageDraft").map((c) => c.body.text);
    assert.deepEqual(drafts, ["第一", "第", "第二段", "第三", "第三段", ""]);
    assert.ok(calls.filter((c) => c.method === "sendMessageDraft").every((c) => c.body.draft_id === 3));
    const sent = calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
    assert.deepEqual(sent, ["第一段", "第二段", "第三段"]);
  });

  it("long reply: draft cleared before chunks does not duplicate streamed bubbles", async () => {
    const { calls, fetchImpl } = recorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    const paras = Array.from({ length: 60 }, (_, i) => `第${i}段 ` + "内容".repeat(40));
    const full = paras.join("\n\n\n");
    assert.ok(full.length > 4096);
    for (let i = 20; i < full.length; i += 90) await tg("sendMessageDraft", { chat_id: 1, draft_id: 3, text: full.slice(0, i).slice(0, 4096) });
    ctrl.arm(full);
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 3, text: "" });
    for (const c of telegramChunks(full)) await tg("sendMessage", { chat_id: 1, text: c });
    const sent = calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
    assert.deepEqual(sent, toBubbles(full));
  });

  it("single-bubble replies stream exactly as stock pi-telegram", async () => {
    const { calls, fetchImpl } = recorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 3, text: "你好" });
    ctrl.arm("你好呀");
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 3, text: "你好呀" });
    await tg("sendMessage", { chat_id: 1, text: "你好呀" });
    assert.deepEqual(calls.filter((c) => c.method === "sendMessageDraft").map((c) => c.body.text), ["你好", "你好呀"]);
    assert.deepEqual(calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text), ["你好呀"]);
  });
});
