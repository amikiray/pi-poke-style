import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toBubbles } from "../src/bubbles.ts";
import { normalizeLoadedConfig } from "../src/config.ts";
import pokeStyleExtension, {
  mergePokeIntoForcedPrompt,
  stripPokeSection,
} from "../src/index.ts";
import { lintReply } from "../src/lint.ts";
import {
  normalizeChinesePunctuation,
  normalizeTelegramBody,
  stripTrailingChatPeriod,
} from "../src/punctuation.ts";
import { createTelegramBubbleFetch } from "../src/telegram-bubbles-fetch.ts";
import { ensureTelegramUpdateHandlerRegistry } from "../src/telegram-llblab.ts";

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function mockRecorder() {
  const calls = [];
  let id = 1;
  let updates = [];
  const fetchImpl = async (url, init) => {
    const method = String(url).split("/").pop();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ method, body });
    if (method === "getUpdates") {
      const result = updates;
      updates = [];
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        ok: true,
        result: { message_id: id++, chat: { id: body?.chat_id ?? 0 }, text: body?.text },
      }),
      { status: 200 },
    );
  };
  return {
    calls,
    fetchImpl,
    queueUpdate: (u) => updates.push(u),
  };
}

const tg = (method, body) =>
  globalThis.fetch(`https://api.telegram.org/botX/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });

describe("markdown spans, code fences, and UTF-16 safety regressions", () => {
  it("never splits UTF-16 surrogate pairs in overlong prose or fenced code", () => {
    const emojiLine = "🙂".repeat(120);
    const proseBubbles = toBubbles(emojiLine, { limit: 25 });
    assert.ok(proseBubbles.length > 4);
    for (const b of proseBubbles) {
      assert.ok(b.length <= 25);
      assert.equal(hasLoneSurrogate(b), false);
    }
    assert.equal(proseBubbles.join(""), emojiLine);

    const fenced = "```txt\n" + "🚀".repeat(80) + "\n```";
    const codeBubbles = toBubbles(fenced, { limit: 35 });
    assert.ok(codeBubbles.length > 2);
    for (const b of codeBubbles) {
      assert.ok(b.length <= 35);
      assert.equal(hasLoneSurrogate(b), false);
    }
  });

  it("handles 4-backtick outer fences, tilde fences, and inline triple backticks", () => {
    const nested = "````md\n示例\n\n```ts\nconst x = 1;\n```\n\n结尾\n````\n\n下一段";
    const nestedBubbles = toBubbles(nested);
    assert.equal(nestedBubbles.length, 2);
    assert.ok(nestedBubbles[0].startsWith("````md"));
    assert.ok(nestedBubbles[0].endsWith("````"));
    assert.equal(nestedBubbles[1], "下一段");

    const tilde = "~~~py\na = 1\n\nb = 2\n~~~\n\n搞定";
    const tildeBubbles = toBubbles(tilde);
    assert.equal(tildeBubbles.length, 2);
    assert.ok(tildeBubbles[0].startsWith("~~~py"));

    const inlineTriple = "用 ```foo``` 表示\n\n第二段";
    assert.deepEqual(toBubbles(inlineTriple), ["用 ```foo``` 表示", "第二段"]);
  });

  it("protects unclosed streaming code fences and multi-backtick inline code in Chinese punctuation", () => {
    const partialDraft = '代码：\n```ts\nconst msg = "hello, world"; // 注释';
    const draftBody = JSON.stringify({ chat_id: 1, draft_id: 1, text: partialDraft });
    const normalized = JSON.parse(normalizeTelegramBody("sendMessageDraft", draftBody));
    assert.equal(normalized.text, partialDraft);

    assert.equal(normalizeChinesePunctuation("看 ``a, b`` 这里, 好吗?"), "看 ``a, b`` 这里， 好吗？");
    assert.equal(stripTrailingChatPeriod("看 ``foo.``"), "看 ``foo.``");
    assert.equal(stripTrailingChatPeriod("代码如下：\n```\nfoo.\n```"), "代码如下：\n```\nfoo.\n```");
  });
});

describe("Telegram transport regressions", () => {
  let ctrl;
  afterEach(() => ctrl?.uninstall());

  it("does not swallow subsequent rich messages after a 4097-32768 char sendRichMessage", async () => {
    const r = mockRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl: r.fetchImpl, sleepFn: async () => {} });
    ctrl.install();

    const p1 = "第一段 " + "甲".repeat(2600);
    const p2 = "第二段 " + "乙".repeat(2600);
    const full = `${p1}\n\n${p2}`;
    assert.ok(full.length > 4096 && full.length < 32768);

    ctrl.arm(full);
    await tg("sendRichMessage", { chat_id: 10, rich_message: { markdown: full } });
    await tg("sendRichMessage", { chat_id: 10, rich_message: { markdown: "第一段" } });

    const sent = r.calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
    assert.deepEqual(sent, [p1, p2, "第一段"]);
  });

  it("drops empty bubbles left by stripped markdown horizontal rules and matches rich HTML", async () => {
    const r = mockRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl: r.fetchImpl, sleepFn: async () => {} });
    ctrl.install();

    const md = "第一段\n\n---\n\n第二段";
    ctrl.arm(md);
    await tg("sendRichMessage", { chat_id: 11, rich_message: { markdown: md } });
    const sentMd = r.calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
    assert.deepEqual(sentMd, ["第一段", "第二段"]);

    r.calls.length = 0;
    ctrl.arm("**你好**\n\n再见");
    await tg("sendRichMessage", {
      chat_id: 12,
      rich_message: { html: "<b>你好</b>\n\n再见" },
    });
    const sentHtml = r.calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
    assert.deepEqual(sentHtml, ["你好", "再见"]);
  });

  it("preserves thread, business connection, reply_parameters, and reply_markup across bubbles", async () => {
    const r = mockRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl: r.fetchImpl, sleepFn: async () => {} });
    ctrl.install();

    const text = "第一句\n\n第二句\n\n第三句";
    ctrl.arm(text);
    await tg("sendMessage", {
      chat_id: 77,
      message_thread_id: 404,
      business_connection_id: "conn_1",
      disable_notification: true,
      reply_parameters: { message_id: 9 },
      reply_markup: { inline_keyboard: [[{ text: "OK", callback_data: "ok" }]] },
      text,
    });

    const sends = r.calls.filter((c) => c.method === "sendMessage");
    assert.equal(sends.length, 3);
    for (const s of sends) {
      assert.equal(s.body.message_thread_id, 404);
      assert.equal(s.body.business_connection_id, "conn_1");
      assert.equal(s.body.disable_notification, true);
    }
    assert.deepEqual(sends[0].body.reply_parameters, { message_id: 9 });
    assert.equal(sends[1].body.reply_parameters, undefined);
    assert.equal(sends[2].body.reply_parameters, undefined);

    assert.equal(sends[0].body.reply_markup, undefined);
    assert.equal(sends[1].body.reply_markup, undefined);
    assert.ok(sends[2].body.reply_markup);
  });

  it("does not clobber an outer fetch wrapper installed after poke-style on uninstall()", async () => {
    const r = mockRecorder();
    ctrl = createTelegramBubbleFetch({ fetchImpl: r.fetchImpl, sleepFn: async () => {} });
    const beforeAll = globalThis.fetch;
    ctrl.install();

    let outerHits = 0;
    const innerWrapped = globalThis.fetch;
    const outerWrapper = async (input, init) => {
      outerHits++;
      return innerWrapped(input, init);
    };
    globalThis.fetch = outerWrapper;

    try {
      ctrl.uninstall();
      assert.equal(globalThis.fetch, outerWrapper);

      ctrl.arm("a\n\nb");
      await tg("sendMessage", { chat_id: 1, text: "a\n\nb" });
      assert.equal(outerHits, 1);
      const sends = r.calls.filter((c) => c.method === "sendMessage");
      assert.equal(sends.length, 1);
      assert.equal(sends[0].body.text, "a\n\nb");
    } finally {
      globalThis.fetch = beforeAll;
    }
  });

  it("prevents slash commands, edits, and unauthorized chats from poisoning slow-turn acks", async () => {
    const r = mockRecorder();
    ctrl = createTelegramBubbleFetch({
      fetchImpl: r.fetchImpl,
      sleepFn: async () => {},
      ackDelayMs: 50,
    });
    ctrl.install();

    r.queueUpdate({
      update_id: 1,
      message: { message_id: 1, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "/new" },
    });
    r.queueUpdate({
      update_id: 2,
      edited_message: { message_id: 2, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "旧编辑" },
    });
    r.queueUpdate({
      update_id: 3,
      message: { message_id: 3, chat: { id: 999, type: "private" }, from: { id: 999, is_bot: false }, text: "其他对话消息" },
    });
    await tg("getUpdates", { offset: 1 });

    ctrl.beginTelegramTurn("[telegram] 当前对话的提问");
    await tg("sendChatAction", { chat_id: 7, action: "typing" });
    ctrl.noteToolStart();
    await new Promise((res) => setTimeout(res, 80));

    const wrongChatSends = r.calls.filter(
      (c) => c.method === "sendMessage" && c.body?.chat_id === 999,
    );
    assert.equal(wrongChatSends.length, 0);
  });
});

describe("Mid-turn steer repeated short messages & granular config", () => {
  const savedFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = savedFetch;
  });

  it("steers repeated identical short messages (different message_id) while deduplicating same message_id across hooks", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "poke-steer-dup-"));
    const prevDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;

    try {
      const r = mockRecorder();
      globalThis.fetch = r.fetchImpl;

      const handlers = new Map();
      const steeredPrompts = [];
      const pi = {
        on(ev, h) {
          if (!handlers.has(ev)) handlers.set(ev, []);
          handlers.get(ev).push(h);
        },
        registerCommand(name, o) {
          handlers.set(`cmd:${name}`, [o.handler]);
        },
        registerMarkdownTransformer() {},
        sendUserMessage(content, opts) {
          steeredPrompts.push({ content, opts });
        },
      };
      const ctx = { ui: { notify() {}, setStatus() {} } };
      const emit = async (ev, e = {}) => {
        for (const h of handlers.get(ev) || []) await h(e, ctx);
      };

      await pokeStyleExtension(pi);
      await emit("session_start");

      r.queueUpdate({
        update_id: 10,
        message: { message_id: 10, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "开始任务" },
      });
      await tg("getUpdates", { offset: 10 });
      await emit("before_agent_start", {
        prompt: "[telegram] 开始任务",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });

      const updateA = {
        update_id: 11,
        message: { message_id: 11, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "继续" },
      };
      const reg = ensureTelegramUpdateHandlerRegistry();
      const verdictA = await reg.dispatch(updateA);
      assert.equal(verdictA, "consume");

      r.queueUpdate(updateA);
      const resA = await tg("getUpdates", { offset: 11 });
      const dataA = await resA.json();
      assert.equal(dataA.result[0].message.from.is_bot, true);
      assert.equal(steeredPrompts.length, 1);

      const updateB = {
        update_id: 12,
        message: { message_id: 12, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "继续" },
      };
      const verdictB = await reg.dispatch(updateB);
      assert.equal(verdictB, "consume");
      assert.equal(steeredPrompts.length, 2);

      await emit("session_shutdown");
    } finally {
      if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevDir;
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("protects inline <poke_style> mentions in workspace docs during forced prompt merge", () => {
    const baseWithInlineMention =
      "System base.\nWorkspace doc says: wrap blocks in `<poke_style>…</poke_style>` tags.";
    const merged = mergePokeIntoForcedPrompt(baseWithInlineMention, "ACTIVE STYLE");
    assert.ok(merged.includes("`<poke_style>…</poke_style>`"));
    assert.ok(merged.endsWith("<poke_style>\nACTIVE STYLE\n</poke_style>"));

    const updated = mergePokeIntoForcedPrompt(merged, "NEXT STYLE");
    assert.ok(updated.includes("`<poke_style>…</poke_style>`"));
    assert.ok(!updated.includes("ACTIVE STYLE"));
    assert.ok(updated.endsWith("<poke_style>\nNEXT STYLE\n</poke_style>"));

    const stripped = stripPokeSection(updated);
    assert.equal(stripped, baseWithInlineMention);
  });

  it("avoids false emoji_first on checkmarks/prompts, catches variation-selector emoji repeats, and ignores URLs in length check", () => {
    assert.deepEqual(lintReply("✓ 测试通过\n❯ npm test", { userHadEmoji: false }), []);

    const repeatHeart = lintReply("收到 ❤", { userHadEmoji: true, userEmojis: ["❤️"] });
    assert.ok(repeatHeart.some((i) => i.code === "emoji_repeat"));

    const urlReply =
      "在这个文件里 https://example.com/" + "very-long-segment/".repeat(10);
    assert.deepEqual(lintReply(urlReply, { userIsShort: true, userLength: 2 }), []);
  });

  it("migrates legacy terminalBubbles=false config while supporting orthogonal flags", () => {
    const legacyOff = normalizeLoadedConfig({ enabled: true, terminalBubbles: false });
    assert.equal(legacyOff.terminalBubbles, false);
    assert.equal(legacyOff.telegram.bubbles, false);
    assert.equal(legacyOff.telegram.slowAck, false);

    const orthogonal = normalizeLoadedConfig({
      enabled: true,
      terminalBubbles: false,
      telegram: { bubbles: true, steer: true, slowAck: true, normalizePunctuation: true },
    });
    assert.equal(orthogonal.terminalBubbles, false);
    assert.equal(orthogonal.telegram.bubbles, true);
  });

  it("handles backticks inside HTML code tags without leaking placeholders or mispairing spans", () => {
    assert.equal(
      normalizeChinesePunctuation("看 <code>`a, b`</code>, 好吗?"),
      "看 <code>`a, b`</code>， 好吗？",
    );
    assert.equal(
      normalizeChinesePunctuation("看 <code>`</code>, 这里, 还有 <code>`</code>!"),
      "看 <code>`</code>， 这里， 还有 <code>`</code>！",
    );
  });

  it("strips standalone <poke_style> blocks in the middle of a forced prompt cleanly", () => {
    const middle = "HEAD\n\n<poke_style>\nOLD\n</poke_style>\n\nTAIL";
    assert.equal(stripPokeSection(middle), "HEAD\n\nTAIL");
  });

  it("does not leak route metadata (reply_parameters, reply_markup, thread) across turns, and keeps reply_markup when empty bubbles are filtered", async () => {
    const r = mockRecorder();
    const ctrl = createTelegramBubbleFetch({ fetchImpl: r.fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    try {
      const turn1 = "---\n\n第一段\n\n---\n\n第二段";
      ctrl.arm(turn1);
      await tg("sendRichMessage", {
        chat_id: 88,
        message_thread_id: 500,
        reply_parameters: { message_id: 42 },
        reply_markup: { inline_keyboard: [[{ text: "Btn", callback_data: "1" }]] },
        rich_message: { markdown: turn1 },
      });

      const turn1Sends = r.calls.filter((c) => c.method === "sendMessage");
      assert.deepEqual(
        turn1Sends.map((c) => c.body.text),
        ["第一段", "第二段"],
      );
      assert.deepEqual(turn1Sends[0].body.reply_parameters, { message_id: 42 });
      assert.equal(turn1Sends[0].body.reply_markup, undefined);
      assert.ok(turn1Sends[1].body.reply_markup);

      r.calls.length = 0;
      const turn2 = "新第一段\n\n新第二段";
      ctrl.arm(turn2);
      await tg("sendRichMessage", {
        chat_id: 88,
        rich_message: { markdown: turn2 },
      });

      const turn2Sends = r.calls.filter((c) => c.method === "sendMessage");
      assert.equal(turn2Sends.length, 2);
      for (const s of turn2Sends) {
        assert.equal(s.body.message_thread_id, undefined);
        assert.equal(s.body.reply_parameters, undefined);
        assert.equal(s.body.reply_markup, undefined);
      }
    } finally {
      ctrl.uninstall();
    }
  });

  it("keeps mid-turn steering functional even when slowAck is turned off (/poke telegram ack off)", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "poke-ack-off-steer-"));
    const prevDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;

    try {
      const r = mockRecorder();
      globalThis.fetch = r.fetchImpl;

      const handlers = new Map();
      const steered = [];
      const pi = {
        on(ev, h) {
          if (!handlers.has(ev)) handlers.set(ev, []);
          handlers.get(ev).push(h);
        },
        registerCommand(name, o) {
          handlers.set(`cmd:${name}`, [o.handler]);
        },
        registerMarkdownTransformer() {},
        sendUserMessage(content) {
          steered.push(content);
        },
      };
      const ctx = { ui: { notify() {}, setStatus() {} } };
      const emit = async (ev, e = {}) => {
        for (const h of handlers.get(ev) || []) await h(e, ctx);
      };

      await pokeStyleExtension(pi, { ackDelayMs: 30 });
      await emit("session_start");

      for (const h of handlers.get("cmd:poke") || []) await h("telegram ack off", ctx);

      r.queueUpdate({
        update_id: 1,
        message: { message_id: 1, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "写个脚本" },
      });
      await tg("getUpdates", { offset: 1 });
      await emit("before_agent_start", {
        prompt: "[telegram] 写个脚本",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });
      await emit("tool_execution_start", {});
      await new Promise((res) => setTimeout(res, 60));

      assert.equal(
        r.calls.filter((c) => c.method === "sendMessage").length,
        0,
        "slowAck is disabled so no ack message should be sent",
      );

      r.queueUpdate({
        update_id: 2,
        message: { message_id: 2, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "用 TypeScript" },
      });
      const res2 = await tg("getUpdates", { offset: 2 });
      const data2 = await res2.json();
      assert.deepEqual(steered, ["[telegram] 用 TypeScript"]);
      assert.equal(data2.result[0].message.from.is_bot, true);

      await emit("session_shutdown");
    } finally {
      if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevDir;
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});
