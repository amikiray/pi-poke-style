import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTelegramBubbleFetch } from "../src/telegram-bubbles-fetch.ts";

const ACK_ZH = ["稍等"];
const ACK_EN = ["One sec", "Hold on"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function recorder() {
  const calls = [];
  let id = 100;
  let updates = [];
  const fetchImpl = async (url, init) => {
    const method = String(url).split("/").pop();
    let body = null;
    try { body = typeof init?.body === "string" ? JSON.parse(init.body) : null; } catch {}
    calls.push({ method, body });
    if (method === "getUpdates") {
      const result = updates;
      updates = [];
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: id++ } }), { status: 200 });
  };
  return {
    calls,
    fetchImpl,
    sleepFn: async () => {},
    queueUpdate: (u) => updates.push(u),
  };
}

const tg = (m, b) => globalThis.fetch(`https://api.telegram.org/botX/${m}`, { method: "POST", body: JSON.stringify(b ?? {}) });
const userUpdate = (text, chatId = 7, update_id = 1) => ({
  update_id,
  message: { message_id: update_id, chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false }, text },
});
const sent = (calls) => calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
const acks = (calls) => sent(calls).filter((t) => ACK_ZH.includes(t) || ACK_EN.includes(t));
const noEmptyDrafts = (calls) =>
  assert.ok(calls.every((c) => c.method !== "sendMessageDraft" || (typeof c.body.text === "string" && c.body.text.trim() !== "")));
const noDotsDrafts = (calls) =>
  assert.ok(calls.every((c) => c.method !== "sendMessageDraft" || !["...", "…"].includes(String(c.body.text ?? "").trim())));

describe("slow-turn acknowledgement", () => {
  let ctrl;
  afterEach(() => ctrl?.uninstall());

  async function start(opts = {}, text = "看一下示例城市有没有城南小吃店") {
    const r = recorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl: r.fetchImpl, sleepFn: r.sleepFn, ackDelayMs: 60, ...opts });
    ctrl.install();
    r.queueUpdate(userUpdate(text));
    await tg("getUpdates", { offset: 5, timeout: 30 });
    return r;
  }

  it("sends one short bubble when tools run and ~3 s passed with nothing visible", async () => {
    const r = await start();
    ctrl.beginTelegramTurn();
    await tg("sendChatAction", { chat_id: 7, action: "typing" });
    ctrl.noteToolStart();
    await sleep(30);
    assert.deepEqual(acks(r.calls), [], "not before the delay");
    ctrl.noteToolStart(); // second tool call: still at most one
    await sleep(80);
    assert.equal(acks(r.calls).length, 1);
    assert.ok(ACK_ZH.includes(acks(r.calls)[0]));
    const ackCall = r.calls.find((c) => c.method === "sendMessage");
    assert.equal(ackCall.body.chat_id, 7);
    ctrl.noteToolStart();
    await sleep(80);
    assert.equal(acks(r.calls).length, 1, "at most one per turn");

    // Normal 0.1.11 delivery afterwards: 450 ms pause, typing reveal, bubble.
    const full = "有，示例城市是有的。\n\n旗舰店在示范路。";
    await tg("sendMessageDraft", { chat_id: 7, draft_id: 3, text: full });
    ctrl.arm(full);
    await tg("sendMessage", { chat_id: 7, text: full });
    const seq = r.calls.filter((c) => c.method === "sendMessage" || c.method === "sendMessageDraft").map((c) => `${c.method}:${c.body.text}`);
    assert.equal(seq[0].startsWith("sendMessage:"), true);
    assert.deepEqual(sent(r.calls).slice(1), ["有，示例城市是有的", "旗舰店在示范路"]);
    assert.ok(seq.some((s) => s.startsWith("sendMessageDraft:")), "typing reveal still happens");
    noEmptyDrafts(r.calls);
    noDotsDrafts(r.calls);
    ctrl.endTurn();
  });

  it("does not send when no tool was called", async () => {
    const r = await start();
    ctrl.beginTelegramTurn();
    await sleep(100);
    assert.deepEqual(acks(r.calls), []);
  });

  it("does not send when the reply arrives quickly", async () => {
    const r = await start();
    ctrl.beginTelegramTurn();
    ctrl.noteToolStart();
    await sleep(20);
    ctrl.arm("查到了");
    await tg("sendMessage", { chat_id: 7, text: "查到了" });
    ctrl.endTurn();
    await sleep(100);
    assert.deepEqual(acks(r.calls), []);
    assert.deepEqual(sent(r.calls), ["查到了"]);
  });

  it("does not send when the model already showed text (committed paragraph) before tools", async () => {
    const r = await start();
    ctrl.beginTelegramTurn();
    await tg("sendMessageDraft", { chat_id: 7, draft_id: 3, text: "我先看看。\n\n稍" });
    assert.ok(sent(r.calls).includes("我先看看"));
    ctrl.noteToolStart();
    await sleep(100);
    assert.deepEqual(acks(r.calls), []);
  });

  it("still sends when pi-telegram streamed a draft that 0.1.11 does not forward", async () => {
    const r = await start();
    ctrl.beginTelegramTurn();
    await tg("sendMessageDraft", { chat_id: 7, draft_id: 3, text: "我先看看" }); // suppressed partial paragraph
    assert.deepEqual(sent(r.calls), []);
    ctrl.noteToolStart();
    await sleep(100);
    assert.equal(acks(r.calls).length, 1);
  });

  it("does not send when a message-mode preview is visible", async () => {
    const r = await start();
    ctrl.beginTelegramTurn();
    await tg("sendMessage", { chat_id: 7, text: "先说一句" });
    ctrl.noteToolStart();
    await sleep(100);
    assert.deepEqual(acks(r.calls), []);
  });

  it("does not send after the turn ended or was aborted", async () => {
    const r = await start();
    ctrl.beginTelegramTurn();
    ctrl.noteToolStart();
    ctrl.endTurn();
    await sleep(100);
    assert.deepEqual(acks(r.calls), []);
  });

  it("does not send when the user says stop", async () => {
    const r = await start();
    ctrl.beginTelegramTurn();
    ctrl.noteToolStart();
    r.queueUpdate(userUpdate("stop", 7, 2));
    await tg("getUpdates", { offset: 6, timeout: 30 });
    await sleep(100);
    assert.deepEqual(acks(r.calls), []);
  });

  it("does not send for non-Telegram turns or without an observed Telegram message", async () => {
    const r = await start();
    ctrl.beginOtherTurn();
    ctrl.noteToolStart();
    await sleep(100);
    assert.deepEqual(acks(r.calls), []);

    ctrl.beginTelegramTurn(); // incoming message consumed by nothing yet -> available
    ctrl.beginOtherTurn();
    ctrl.beginTelegramTurn(); // no incoming left
    ctrl.noteToolStart();
    await sleep(100);
    assert.deepEqual(acks(r.calls), []);
  });

  it("does not send when bubbles/poke-style are disabled (wrapper uninstalled)", async () => {
    const r = await start();
    ctrl.beginTelegramTurn();
    ctrl.noteToolStart();
    ctrl.uninstall();
    await sleep(100);
    assert.deepEqual(acks(r.calls), []);
  });

  it("ignores the startup getUpdates drain (offset -1) and bridge commands", async () => {
    const r = recorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl: r.fetchImpl, sleepFn: r.sleepFn, ackDelayMs: 60 });
    ctrl.install();
    r.queueUpdate(userUpdate("旧消息"));
    await tg("getUpdates", { offset: -1, limit: 1, timeout: 0 });
    r.queueUpdate(userUpdate("/status", 7, 3));
    await tg("getUpdates", { offset: 5, timeout: 30 });
    ctrl.beginTelegramTurn();
    ctrl.noteToolStart();
    await sleep(100);
    assert.deepEqual(acks(r.calls), []);
  });

  it("counts the delay from when the user's message arrived (queued message)", async () => {
    const r = await start();
    await sleep(80); // message waited in the queue longer than the delay
    ctrl.beginTelegramTurn();
    ctrl.noteToolStart();
    await sleep(15);
    assert.equal(acks(r.calls).length, 1);
  });

  it("uses an English line for an English message", async () => {
    const r = await start({}, "check if hangzhou has that restaurant");
    ctrl.beginTelegramTurn();
    ctrl.noteToolStart();
    await sleep(100);
    assert.equal(acks(r.calls).length, 1);
    assert.ok(ACK_EN.includes(acks(r.calls)[0]));
  });

  it("uses 稍等 consistently in Chinese and varies English phrases between turns", async () => {
    const r = await start({}, "看看");
    ctrl.beginTelegramTurn();
    ctrl.noteToolStart();
    await sleep(90);
    ctrl.endTurn();
    assert.equal(acks(r.calls).at(-1), "稍等");

    const enPhrases = [];
    for (let i = 0; i < 3; i++) {
      r.queueUpdate(userUpdate("check logs", 7, 10 + i));
      await tg("getUpdates", { offset: 5, timeout: 30 });
      ctrl.beginTelegramTurn();
      ctrl.noteToolStart();
      await sleep(90);
      ctrl.endTurn();
      enPhrases.push(acks(r.calls).at(-1));
    }
    for (let i = 1; i < enPhrases.length; i++) assert.notEqual(enPhrases[i], enPhrases[i - 1]);
  });

  it("matches attributed prompts without false-matching [time] metadata", async () => {
    const r = recorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl: r.fetchImpl, sleepFn: r.sleepFn, ackDelayMs: 60 });
    ctrl.install();
    r.queueUpdate(userUpdate("2026", 99, 1));
    r.queueUpdate(userUpdate("查一下配置", 7, 2));
    await tg("getUpdates", { offset: 5, timeout: 30 });
    ctrl.beginTelegramTurn("[telegram|thread:main] 查一下配置\n\n[time] 2026-12-12 23:14:48 Asia/Hong_Kong");
    ctrl.noteToolStart();
    await sleep(90);
    const ackCall = r.calls.find((c) => c.method === "sendMessage");
    assert.ok(ackCall);
    assert.equal(ackCall.body.chat_id, 7);
    ctrl.endTurn();
  });
});

describe("slow-turn acknowledgement through the extension hooks", () => {
  let ext;
  const handlers = new Map();
  const savedFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = savedFetch;
  });

  it("acknowledges a Telegram tool turn, not a terminal turn, keeps ack independent of /poke bubbles off, and respects /poke telegram ack off", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "poke-ack-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const r = recorder();
    globalThis.fetch = r.fetchImpl;
    ext = (await import("../src/index.ts")).default;
    handlers.clear();
    const pi = {
      on(ev, h) { if (!handlers.has(ev)) handlers.set(ev, []); handlers.get(ev).push(h); },
      registerCommand(name, o) { handlers.set(`cmd:${name}`, [o.handler]); },
      registerMarkdownTransformer() {},
    };
    const ctx = { ui: { notify() {}, setStatus() {} } };
    const emit = async (ev, e = {}) => { for (const h of handlers.get(ev) || []) await h(e, ctx); };
    await ext(pi, { ackDelayMs: 50 });
    await emit("session_start");

    const turn = async (prompt) => {
      await emit("before_agent_start", { prompt, systemPrompt: "x", systemPromptOptions: { sections: {} } });
      await emit("agent_start");
      await emit("tool_execution_start", { toolName: "bash", toolCallId: "1", args: {} });
      await sleep(90);
      await emit("agent_end", { messages: [] });
      await emit("agent_settled", { aborted: false });
    };

    r.queueUpdate(userUpdate("看一下示例城市有没有城南小吃店"));
    await tg("getUpdates", { offset: 1 });
    await turn("[telegram] 看一下示例城市有没有城南小吃店");
    assert.equal(acks(r.calls).length, 1, "telegram tool turn gets one acknowledgement");

    await turn("local terminal question");
    assert.equal(acks(r.calls).length, 1, "terminal turn gets none");

    for (const h of handlers.get("cmd:poke")) await h("bubbles off", ctx);
    r.queueUpdate(userUpdate("再看看", 7, 2));
    await tg("getUpdates", { offset: 2 });
    await turn("[telegram] 再看看");
    assert.equal(acks(r.calls).length, 2, "bubbles off only disables bubble splitting, not slow ack");

    for (const h of handlers.get("cmd:poke")) await h("telegram ack off", ctx);
    r.queueUpdate(userUpdate("第三次", 7, 3));
    await tg("getUpdates", { offset: 3 });
    await turn("[telegram] 第三次");
    assert.equal(acks(r.calls).length, 2, "telegram ack off disables slow ack");

    await emit("session_shutdown");
    rmSync(agentDir, { recursive: true, force: true });
  });

  it("toggles between hiding intermediate process (ack only) and live progress narration bubbles", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "poke-progress-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const r = recorder();
    globalThis.fetch = r.fetchImpl;
    ext = (await import("../src/index.ts")).default;
    handlers.clear();
    const pi = {
      on(ev, h) {
        if (!handlers.has(ev)) handlers.set(ev, []);
        handlers.get(ev).push(h);
      },
      registerCommand(name, o) {
        handlers.set(`cmd:${name}`, [o.handler]);
      },
      registerMarkdownTransformer() {},
    };
    const ctx = { ui: { notify() {}, setStatus() {} } };
    const emit = async (ev, e = {}) => {
      for (const h of handlers.get(ev) || []) await h(e, ctx);
    };
    const runPoke = async (argStr) => {
      for (const h of handlers.get("cmd:poke") || []) await h(argStr, ctx);
    };

    await ext(pi, { ackDelayMs: 40 });
    await emit("session_start");

    r.queueUpdate(userUpdate("帮我查一下最近的报错日志", 7, 1));
    await tg("getUpdates", { offset: 1 });
    const quietEv = {
      prompt: "[telegram] 帮我查一下最近的报错日志",
      systemPrompt: "x",
      systemPromptOptions: { sections: {} },
    };
    await emit("before_agent_start", quietEv);
    assert.match(quietEv.systemPromptOptions.sections.poke_style, /Quiet work mode:/);
    await emit("agent_start");
    await emit("message_start", { message: { role: "assistant" } });
    await emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "我先帮你去翻一下日志文件" },
    });
    await emit("message_update", {
      assistantMessageEvent: { type: "toolcall_start" },
    });
    await tg("sendRichMessageDraft", {
      chat_id: 7,
      draft_id: 1,
      rich_message: { markdown: "我先帮你去翻" },
    });
    await tg("sendRichMessage", {
      chat_id: 7,
      rich_message: { markdown: "我先帮你去翻一下日志文件" },
    });
    await emit("message_end", {
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "text", text: "我先帮你去翻一下日志文件" }],
      },
    });
    await emit("tool_execution_start", {
      toolName: "read",
      toolCallId: "tc1",
      args: { path: "/tmp/app.log" },
    });
    await sleep(75);

    const quietSent = sent(r.calls);
    assert.equal(quietSent.includes("我先帮你去翻一下日志文件"), false);
    assert.equal(quietSent.length, 1);
    assert.ok(ACK_ZH.includes(quietSent[0]));

    await emit("message_start", { message: { role: "assistant" } });
    await emit("message_end", {
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "看完了，端口正常" }],
      },
    });
    await tg("sendMessage", { chat_id: 7, text: "看完了，端口正常" });
    await emit("agent_end", { messages: [] });
    await emit("agent_settled", { aborted: false });
    assert.deepEqual(sent(r.calls).slice(1), ["看完了，端口正常"]);

    r.calls.length = 0;
    await runPoke("progress bubbles");

    r.queueUpdate(userUpdate("搜一下终末地最新动态", 7, 2));
    await tg("getUpdates", { offset: 2 });
    const liveEv = {
      prompt: "[telegram] 搜一下终末地最新动态",
      systemPrompt: "x",
      systemPromptOptions: { sections: {} },
    };
    await emit("before_agent_start", liveEv);
    assert.match(liveEv.systemPromptOptions.sections.poke_style, /Live progress bubbles:/);
    await emit("agent_start");
    await emit("message_start", { message: { role: "assistant" } });
    await emit("tool_execution_start", {
      toolName: "web_search",
      toolCallId: "tc2",
      args: { query: "终末地 最新动态" },
    });
    await emit("tool_execution_start", {
      toolName: "remember_chat_fact",
      toolCallId: "tc3",
      args: { fact: "关注终末地" },
    });
    await sleep(70);

    const liveSent = sent(r.calls);
    assert.deepEqual(liveSent, ["我搜一下终末地 最新动态"]);
    assert.equal(acks(r.calls).length, 0);

    await emit("agent_end", { messages: [] });
    await emit("agent_settled", { aborted: false });

    r.calls.length = 0;
    await runPoke("progress ack");

    r.queueUpdate(userUpdate("这个角色什么设定", 7, 3));
    await tg("getUpdates", { offset: 3 });
    await emit("before_agent_start", {
      prompt: "[telegram] 这个角色什么设定",
      systemPrompt: "x",
      systemPromptOptions: { sections: {} },
    });
    await emit("agent_start");
    await emit("tool_execution_start", {
      toolName: "search_moegirl",
      toolCallId: "tc-local-1",
      args: { query: "示例" },
    });
    await emit("tool_execution_end", {
      toolName: "search_moegirl",
      toolCallId: "tc-local-1",
    });
    await emit("tool_execution_start", {
      toolName: "search_meme_wiki",
      toolCallId: "tc-local-2",
      args: { query: "示例梗" },
    });
    await emit("tool_execution_end", {
      toolName: "search_meme_wiki",
      toolCallId: "tc-local-2",
    });
    await sleep(75);
    assert.deepEqual(sent(r.calls), []);
    await emit("agent_end", { messages: [] });
    await emit("agent_settled", { aborted: false });

    r.calls.length = 0;
    r.queueUpdate(userUpdate("快速工具测试", 7, 4));
    await tg("getUpdates", { offset: 4 });
    await emit("before_agent_start", {
      prompt: "[telegram] 快速工具测试",
      systemPrompt: "x",
      systemPromptOptions: { sections: {} },
    });
    await emit("agent_start");
    await emit("tool_execution_start", {
      toolName: "web_search",
      toolCallId: "tc-fast",
      args: { query: "fast" },
    });
    await sleep(10);
    await emit("tool_execution_end", {
      toolName: "web_search",
      toolCallId: "tc-fast",
    });
    await sleep(75);
    assert.deepEqual(acks(r.calls), []);
    await emit("agent_end", { messages: [] });
    await emit("agent_settled", { aborted: false });

    r.calls.length = 0;
    r.queueUpdate(userUpdate("并发慢工具与本地查词", 7, 5));
    await tg("getUpdates", { offset: 5 });
    await emit("before_agent_start", {
      prompt: "[telegram] 并发慢工具与本地查词",
      systemPrompt: "x",
      systemPromptOptions: { sections: {} },
    });
    await emit("agent_start");
    await emit("tool_execution_start", {
      toolName: "web_search",
      toolCallId: "tc-slow-web",
      args: { query: "slow" },
    });
    await emit("tool_execution_start", {
      toolName: "search_moegirl",
      toolCallId: "tc-local-concurrent",
      args: { query: "示例" },
    });
    await sleep(10);
    await emit("tool_execution_end", {
      toolCallId: "tc-local-concurrent",
    });
    await sleep(75);
    assert.equal(acks(r.calls).length, 1);
    await emit("tool_execution_end", {
      toolName: "web_search",
      toolCallId: "tc-slow-web",
    });
    await emit("agent_end", { messages: [] });
    await emit("agent_settled", { aborted: false });

    await emit("session_shutdown");
    rmSync(agentDir, { recursive: true, force: true });
  });
});
