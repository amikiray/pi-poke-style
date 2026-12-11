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
  const timeline = [];
  let id = 1;
  const fetchImpl = async (url, init) => {
    const method = String(url).split("/").pop();
    const body = JSON.parse(init.body);
    calls.push({ method, body });
    timeline.push({ method, body });
    return { ok: true, json: async () => ({ ok: true, result: { message_id: id++ } }), clone() { return this; } };
  };
  const sleepFn = async (ms) => { timeline.push({ sleep: ms }); };
  return { calls, timeline, fetchImpl, sleepFn };
}
const tg = (m, b) => globalThis.fetch(`https://api.telegram.org/botX/${m}`, { method: "POST", body: JSON.stringify(b) });

const seqOf = (calls) =>
  calls.filter((c) => c.method !== "getUpdates" && c.method !== "sendChatAction").map((c) => `${c.method}:${c.body.text}`);
const noEmptyDrafts = (calls) =>
  assert.ok(
    calls.every((c) => c.method !== "sendMessageDraft" || (typeof c.body.text === "string" && c.body.text.trim() !== "")),
    "no empty draft may be sent",
  );
const noDotsDrafts = (calls) =>
  assert.ok(
    calls.every((c) => c.method !== "sendMessageDraft" || !["...", "…"].includes(String(c.body.text ?? "").trim())),
    "no '...' or '…' draft may be sent",
  );

/**
 * Before every sent bubble: a 450 ms wait with no draft sent during it, then
 * the typing reveal (one or more growing drafts), then the sendMessage.
 */
function assertPauseThenReveal(timeline) {
  let pauses = 0;
  let since = [];
  for (const ev of timeline) {
    if (ev.sleep !== undefined) {
      since.push(ev);
      continue;
    }
    if (ev.method === "sendMessage") {
      const first = since[0];
      assert.ok(first && first.sleep === 450, `bubble "${ev.body.text}" must start with a 450 ms wait`);
      const drafts = since.filter((e) => e.method === "sendMessageDraft");
      assert.ok(drafts.length >= 1, `bubble "${ev.body.text}" must have a typing reveal`);
      const wait = since.indexOf(first);
      assert.ok(since.indexOf(drafts[0]) > wait, "reveal comes after the 450 ms wait");
      assert.ok(since.slice(wait + 1).every((e) => e.method === "sendMessageDraft" || e.sleep !== 450), "no second 450 ms wait");
      const texts = drafts.map((e) => e.body.text);
      texts.forEach((t, k) => assert.ok(ev.body.text.startsWith(t) && (k === 0 || t.length > texts[k - 1].length), "reveal drafts are growing prefixes"));
      assert.equal(texts[texts.length - 1], ev.body.text, "last reveal step is the full bubble");
      pauses++;
    }
    if (ev.method === "sendMessage" || ev.method === "sendMessageDraft") since.push(ev);
    if (ev.method === "sendMessage") since = [];
  }
  const sent = timeline.filter((e) => e.method === "sendMessage").length;
  assert.equal(pauses, sent);
  assert.equal(timeline.filter((e) => e.sleep === 450).length, sent, "exactly one 450 ms wait per bubble");
}

describe("draft streaming: 450 ms pause, typing reveal, then each bubble", () => {
  let ctrl;
  afterEach(() => ctrl?.uninstall());

  it("waits 450 ms then plays a typing reveal (no dots draft) before every streamed bubble and never resends committed bubbles", async () => {
    const { calls, timeline, fetchImpl, sleepFn } = recorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn });
    ctrl.install();
    const full = "第一段\n\n第二段\n\n第三段";
    for (const part of ["第一", "第一段\n\n第", "第一段\n\n第二段", "第一段\n\n第二段\n\n第三", full]) {
      await tg("sendMessageDraft", { chat_id: 1, draft_id: 3, text: part });
    }
    ctrl.arm(full);
    await tg("sendMessage", { chat_id: 1, text: full });
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 3, text: "" });

    assert.deepEqual(seqOf(calls), [
      "sendMessageDraft:第",
      "sendMessageDraft:第一",
      "sendMessageDraft:第一段",
      "sendMessage:第一段",
      "sendMessageDraft:第",
      "sendMessageDraft:第二",
      "sendMessageDraft:第二段",
      "sendMessage:第二段",
      "sendMessageDraft:第",
      "sendMessageDraft:第三",
      "sendMessageDraft:第三段",
      "sendMessage:第三段",
    ]);
    noEmptyDrafts(calls);
    assert.ok(calls.filter((c) => c.method === "sendMessageDraft").every((c) => c.body.draft_id === 3));
    const sent = calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
    assert.deepEqual(sent, ["第一段", "第二段", "第三段"]);
    noEmptyDrafts(calls);
    noDotsDrafts(calls);
    assertPauseThenReveal(timeline);
  });

  it("long reply: draft cleared before chunks does not duplicate streamed bubbles", async () => {
    const { calls, timeline, fetchImpl, sleepFn } = recorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn });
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
    noEmptyDrafts(calls);
    noDotsDrafts(calls);
    // Every bubble is preceded by its own 450 ms pause and typing reveal.
    assert.equal(timeline.filter((e) => e.sleep === 450).length, sent.length);
    assertPauseThenReveal(timeline);
  });

  it("single-bubble replies: partial drafts are held back, then a 450 ms pause and typing reveal before the bubble", async () => {
    const { calls, timeline, fetchImpl, sleepFn } = recorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn });
    ctrl.install();
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 3, text: "你好" });
    ctrl.arm("你好呀");
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 3, text: "你好呀" });
    await tg("sendMessage", { chat_id: 1, text: "你好呀" });
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 3, text: "" });
    assert.deepEqual(seqOf(calls), [
      "sendMessageDraft:你",
      "sendMessageDraft:你好",
      "sendMessageDraft:你好呀",
      "sendMessage:你好呀",
    ]);
    noEmptyDrafts(calls);
    noDotsDrafts(calls);
    assertPauseThenReveal(timeline);
  });

  it("draft mode without streamed commits: each final bubble gets a 450 ms pause then typing", async () => {
    const { calls, timeline, fetchImpl, sleepFn } = recorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn });
    ctrl.install();
    // Draft mode is known from an earlier draft in this chat.
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 5, text: "早" });
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 5, text: "" });
    calls.length = 0;
    const full = "第一句\n\n第二句";
    ctrl.arm(full);
    await tg("sendMessage", { chat_id: 1, text: full });
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 5, text: "" });
    assert.deepEqual(seqOf(calls), [
      "sendMessageDraft:第",
      "sendMessageDraft:第一",
      "sendMessageDraft:第一句",
      "sendMessage:第一句",
      "sendMessageDraft:第",
      "sendMessageDraft:第二",
      "sendMessageDraft:第二句",
      "sendMessage:第二句",
    ]);
    assert.ok(calls.filter((c) => c.method === "sendMessageDraft").every((c) => c.body.draft_id === 5));
    assert.ok(!calls.some((c) => c.method === "sendChatAction"));
    noEmptyDrafts(calls);
    noDotsDrafts(calls);
    assertPauseThenReveal(timeline);
  });
});

describe("no leading or trailing three-dot bubble", () => {
  let ctrl;
  afterEach(() => ctrl?.uninstall());

  function updatesRecorder(updates) {
    const calls = [];
    const timeline = [];
    let id = 1;
    const fetchImpl = async (url, init) => {
      const method = String(url).split("/").pop();
      const body = init?.body ? JSON.parse(init.body) : {};
      calls.push({ method, body });
      timeline.push({ method, body });
      const result = method === "getUpdates" ? updates : { message_id: id++ };
      return { ok: true, json: async () => ({ ok: true, result }), clone() { return this; } };
    };
    const sleepFn = async (ms) => { timeline.push({ sleep: ms }); };
    return { calls, timeline, fetchImpl, sleepFn };
  }

  it("sends nothing when the user's message arrives, and drops the trailing empty draft", async () => {
    const { calls, timeline, fetchImpl, sleepFn } = updatesRecorder([
      { update_id: 1, message: { chat: { id: 1, type: "private" }, text: "你想吃什么" } },
    ]);
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn });
    ctrl.install();
    await tg("getUpdates", {});
    assert.deepEqual(seqOf(calls), []);
    await tg("sendChatAction", { chat_id: 1, action: "typing" });
    const full = "都可以，我不挑\n\n不过要说的话，城郊那家炭火烤肉我没去过，听说不错\n\n你呢，想吃什么";
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 1, text: "都可以" });
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 1, text: "都可以，我不挑\n\n不过" });
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 1, text: full });
    ctrl.arm(full);
    await tg("sendMessage", { chat_id: 1, text: full });
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 1, text: "" });
    const seq = seqOf(calls);
    assert.ok(seq[0].startsWith("sendMessageDraft:") && seq[0] !== "sendMessageDraft:...");
    assert.deepEqual(seq.filter((s) => s.startsWith("sendMessage:")), [
      "sendMessage:都可以，我不挑",
      "sendMessage:不过要说的话，城郊那家炭火烤肉我没去过，听说不错",
      "sendMessage:你呢，想吃什么",
    ]);
    // Last call is the final bubble; nothing (dots or empty draft) follows it.
    assert.equal(seq[seq.length - 1], "sendMessage:你呢，想吃什么");
    noEmptyDrafts(calls);
    noDotsDrafts(calls);
    assertPauseThenReveal(timeline);
    assert.ok(calls.filter((c) => c.method === "sendMessageDraft").every((c) => c.body.draft_id !== 0));
  });

  it("next user message does not bring back a dots bubble", async () => {
    const { calls, timeline, fetchImpl, sleepFn } = updatesRecorder([
      { update_id: 2, message: { chat: { id: 1, type: "private" }, text: "然后呢" } },
    ]);
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn });
    ctrl.install();
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 1, text: "在" });
    ctrl.arm("在的");
    await tg("sendMessage", { chat_id: 1, text: "在的" });
    await tg("sendMessageDraft", { chat_id: 1, draft_id: 1, text: "" });
    const before = calls.length;
    await tg("getUpdates", {});
    assert.equal(calls.filter((c, i) => i >= before && c.method !== "getUpdates").length, 0);
    noEmptyDrafts(calls);
    noDotsDrafts(calls);
  });

  it("message mode (no drafts): shared-core 450 ms pause + typing, never a dots draft", async () => {
    const { calls, timeline, fetchImpl, sleepFn } = recorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn });
    ctrl.install();
    const full = "alpha one\n\nbeta two";
    await tg("sendMessage", { chat_id: 7, text: "alpha" }); // message-mode preview
    ctrl.arm(full);
    await tg("editMessageText", { chat_id: 7, message_id: 1, text: full });
    assert.ok(!calls.some((c) => c.method === "sendMessageDraft"));
    noDotsDrafts(calls);
    // First bubble edits the preview; later bubbles use delivery-core (pause + typing).
    assert.ok(calls.some((c) => c.method === "sendChatAction"));
    assert.ok(timeline.some((e) => e.sleep === 450), "shared core pauses before each sendMessage bubble");
  });
});

describe("chat never seen in draft mode", () => {
  let ctrl;
  afterEach(() => ctrl?.uninstall());

  it("does not animate or pause a plain sendMessage in a chat with no drafts", async () => {
    const { calls, timeline, fetchImpl, sleepFn } = recorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn });
    ctrl.install();
    ctrl.arm("hello there");
    await tg("sendMessage", { chat_id: 9, text: "hello there" });
    assert.deepEqual(seqOf(calls), ["sendMessage:hello there"]);
    assert.ok(!timeline.some((e) => e.sleep === 450));
  });
});
