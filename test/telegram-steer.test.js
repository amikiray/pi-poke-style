import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  findMidTurnSteerCandidates,
  fingerprintTelegramPrompt,
  formatTelegramSteerPrompt,
  neuterSteeredUpdates,
  telegramMessageHasMedia,
} from "../src/telegram-steer.ts";
import {
  extractPrivateUserText,
  ensureTelegramUpdateHandlerRegistry,
  registerLlblabUpdateHandler,
} from "../src/telegram-llblab.ts";
import { createTelegramBubbleFetch } from "../src/telegram-bubbles-fetch.ts";

describe("telegram-steer helpers", () => {
  it("formats prompts like badlogic/llblab text-only turns", () => {
    assert.equal(formatTelegramSteerPrompt("  hello  "), "[telegram] hello");
    assert.equal(fingerprintTelegramPrompt("[telegram] hello\r\n"), "[telegram] hello");
  });

  it("detects media that must not be steered", () => {
    assert.equal(telegramMessageHasMedia({ text: "hi" }), false);
    assert.equal(telegramMessageHasMedia({ photo: [{ file_id: "x" }], caption: "hi" }), true);
    assert.equal(telegramMessageHasMedia({ media_group_id: "g1" }), true);
    assert.equal(telegramMessageHasMedia({ voice: { file_id: "v" } }), true);
  });

  it("finds same-chat mid-turn text candidates and skips commands/media", () => {
    const updates = [
      { update_id: 1, message: { message_id: 1, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "stop" } },
      { update_id: 2, message: { message_id: 2, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "换一家" } },
      { update_id: 3, message: { message_id: 3, chat: { id: 9, type: "private" }, from: { id: 9, is_bot: false }, text: "other chat" } },
      { update_id: 4, message: { message_id: 4, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, photo: [{}], caption: "pic" } },
      { update_id: 5, message: { message_id: 5, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "/status" } },
    ];
    const found = findMidTurnSteerCandidates(updates, 7);
    assert.deepEqual(found.map((c) => c.text), ["换一家"]);
  });

  it("does not steer other slash commands seen in getUpdates", () => {
    const updates = [
      { update_id: 1, message: { message_id: 1, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "/new" } },
      { update_id: 2, message: { message_id: 2, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "/continue" } },
      { update_id: 3, message: { message_id: 3, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "/new@TyphonTyphonBot" } },
      { update_id: 4, message: { message_id: 4, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "还在吗" } },
    ];
    assert.deepEqual(findMidTurnSteerCandidates(updates, 7).map((c) => c.text), ["还在吗"]);
    assert.equal(findMidTurnSteerCandidates(updates, undefined).length, 0);
  });

  it("neuters steered updates as bot messages while keeping update_id", () => {
    const data = {
      ok: true,
      result: [
        { update_id: 10, message: { message_id: 1, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "x" } },
      ],
    };
    assert.equal(neuterSteeredUpdates(data, [0]), 1);
    assert.equal(data.result[0].update_id, 10);
    assert.equal(data.result[0].message.from.is_bot, true);
  });
});

describe("llblab update handler registry", () => {
  it("installs a v1 registry and supports consume", async () => {
    const g = globalThis;
    const prev = g.__piTelegramUpdateHandlerRegistry__;
    delete g.__piTelegramUpdateHandlerRegistry__;
    const off = registerLlblabUpdateHandler(() => "consume");
    const reg = ensureTelegramUpdateHandlerRegistry();
    assert.equal(reg.version, 1);
    assert.equal(await reg.dispatch({ update_id: 1 }), "consume");
    off();
    assert.equal(await reg.dispatch({ update_id: 2 }), "pass");
    if (prev) g.__piTelegramUpdateHandlerRegistry__ = prev;
    else delete g.__piTelegramUpdateHandlerRegistry__;
  });

  it("extracts private user text", () => {
    const got = extractPrivateUserText({
      update_id: 1,
      message: { chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: " hi " },
    });
    assert.deepEqual({ chatId: got.chatId, text: got.text }, { chatId: 7, text: "hi" });
    assert.equal(
      extractPrivateUserText({
        message: { chat: { id: 7, type: "private" }, from: { id: 1, is_bot: true }, text: "bot" },
      }),
      undefined,
    );
  });
});

describe("mid-turn getUpdates steer+neuter", () => {
  let ctrl;
  afterEach(() => ctrl?.uninstall());

  it("steers a same-chat mid-turn text message and neuters it for the bridge", async () => {
    const steered = [];
    const calls = [];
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
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    };
    ctrl = createTelegramBubbleFetch({
      fetchImpl,
      sleepFn: async () => {},
      ackDelayMs: 60,
      onMidTurnMessage: (m) => steered.push(m.text),
    });
    ctrl.install();
    // First message starts the turn
    updates = [{
      update_id: 1,
      message: { message_id: 1, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "查餐厅" },
    }];
    const r1 = await globalThis.fetch("https://api.telegram.org/botX/getUpdates", {
      method: "POST", body: JSON.stringify({ offset: 5 }),
    });
    const j1 = await r1.json();
    assert.equal(j1.result[0].message.from.is_bot, false);
    ctrl.beginTelegramTurn();
    assert.equal(ctrl.getActiveChatId(), 7);

    // Mid-turn follow-up
    updates = [{
      update_id: 2,
      message: { message_id: 2, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "只要杭帮菜" },
    }];
    const r2 = await globalThis.fetch("https://api.telegram.org/botX/getUpdates", {
      method: "POST", body: JSON.stringify({ offset: 6 }),
    });
    const j2 = await r2.json();
    assert.deepEqual(steered, ["只要杭帮菜"]);
    assert.equal(j2.result[0].message.from.is_bot, true, "neutered so bridge will not queue");
    assert.equal(j2.result[0].update_id, 2, "update_id preserved for offset");
  });

  it("does not wait forever when acknowledgement send hangs", async () => {
    let resolveHang;
    const hang = new Promise((r) => { resolveHang = r; });
    const fetchImpl = async (url, init) => {
      const method = String(url).split("/").pop();
      if (method === "getUpdates") {
        return new Response(JSON.stringify({
          ok: true,
          result: [{
            update_id: 1,
            message: { message_id: 1, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "查一下" },
          }],
        }), { status: 200 });
      }
      if (method === "sendMessage" && init?.signal) {
        // Never resolve unless aborted
        return await new Promise((resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
          hang.then(() => resolve(new Response(JSON.stringify({ ok: true, result: { message_id: 9 } }), { status: 200 })));
        });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 2 } }), { status: 200 });
    };
    ctrl = createTelegramBubbleFetch({
      fetchImpl,
      sleepFn: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
      ackDelayMs: 10,
      ackFetchTimeoutMs: 30,
      ackWaitCapMs: 40,
    });
    ctrl.install();
    await globalThis.fetch("https://api.telegram.org/botX/getUpdates", { method: "POST", body: "{}" });
    ctrl.beginTelegramTurn();
    ctrl.noteToolStart();
    await new Promise((r) => setTimeout(r, 50));
    const started = Date.now();
    await globalThis.fetch("https://api.telegram.org/botX/sendMessage", {
      method: "POST",
      body: JSON.stringify({ chat_id: 7, text: "正式回复" }),
    });
    assert.ok(Date.now() - started < 500, "delivery must not block on hung ack");
    resolveHang();
  });
});


describe("steer safety", () => {
  it("does not treat edited_message as a mid-turn steer candidate", () => {
    const updates = [
      { update_id: 1, edited_message: { message_id: 1, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "改一下" } },
      { update_id: 2, message: { message_id: 2, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "新消息" } },
    ];
    assert.deepEqual(findMidTurnSteerCandidates(updates, 7).map((c) => c.text), ["新消息"]);
  });

  it("does not extract edited_message for llblab consume path", () => {
    assert.equal(
      extractPrivateUserText({
        update_id: 1,
        edited_message: { chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "edit" },
      }),
      undefined,
    );
  });
});

describe("neuter only after successful steer", () => {
  let ctrl;
  afterEach(() => ctrl?.uninstall());

  it("leaves the update intact when the mid-turn handler refuses", async () => {
    let updates = [{
      update_id: 2,
      message: { message_id: 2, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "只要杭帮菜" },
    }];
    const fetchImpl = async (url) => {
      const method = String(url).split("/").pop();
      if (method === "getUpdates") {
        const result = updates;
        updates = [];
        return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    };
    ctrl = createTelegramBubbleFetch({
      fetchImpl,
      sleepFn: async () => {},
      onMidTurnMessage: () => false, // refuse
    });
    ctrl.install();
    // Seed chat via an earlier inbound, then begin turn
    updates = [{
      update_id: 1,
      message: { message_id: 1, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "查餐厅" },
    }];
    await globalThis.fetch("https://api.telegram.org/botX/getUpdates", { method: "POST", body: "{}" });
    ctrl.beginTelegramTurn();
    updates = [{
      update_id: 2,
      message: { message_id: 2, chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false }, text: "只要杭帮菜" },
    }];
    const r2 = await globalThis.fetch("https://api.telegram.org/botX/getUpdates", {
      method: "POST", body: JSON.stringify({ offset: 6 }),
    });
    const j2 = await r2.json();
    assert.equal(j2.result[0].message.from.is_bot, false, "must not neuter a refused steer");
  });

  it("latches active chat from outbound typing when inbound was not observed", async () => {
    const fetchImpl = async (url, init) => {
      const method = String(url).split("/").pop();
      if (method === "getUpdates") {
        return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    };
    ctrl = createTelegramBubbleFetch({ fetchImpl, sleepFn: async () => {} });
    ctrl.install();
    ctrl.beginTelegramTurn();
    assert.equal(ctrl.getActiveChatId(), undefined);
    await globalThis.fetch("https://api.telegram.org/botTOK/sendChatAction", {
      method: "POST",
      body: JSON.stringify({ chat_id: 42, action: "typing" }),
    });
    assert.equal(ctrl.getActiveChatId(), 42);
  });
});
