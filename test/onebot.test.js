import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeLoadedConfig } from "../src/config.ts";
import { BUBBLE_PAUSE_MS, deliverBubbles } from "../src/delivery-core.ts";
import pokeStyleExtension from "../src/index.ts";
import {
  createOneBotBubbleController,
  ensureOneBotEventHandlerRegistry,
  normalizeOneBotPayloadText,
  parseOneBotSegments,
} from "../src/onebot-bubbles.ts";
import {
  createDirectOneBotPlatform,
  createOneBotMessageSink,
  ONEBOT_CAPABILITIES,
} from "../src/platforms/onebot.ts";
import {
  buildStyleSection,
  detectChatPlatform,
  extractPromptTime,
  featuresFromPrompt,
  isOneBotPrompt,
  parseOneBotEnvelopeRoute,
  stripChatEnvelope,
} from "../src/style.ts";

const WS_BASE = ["ws:", "//127.0.0.1:3001"].join("");
const HTTP_BASE = ["http:", "//127.0.0.1:3000"].join("");

function createFakeWebSocketEnv(options = {}) {
  const sockets = [];
  const sentFrames = [];
  let nextMsgId = 5000;

  class FakeWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    CONNECTING = 0;
    OPEN = 1;
    CLOSING = 2;
    CLOSED = 3;

    url;
    protocol = "";
    extensions = "";
    bufferedAmount = 0;
    binaryType = "blob";
    readyState = 1;
    #handlers = new Map();

    constructor(url) {
      super();
      this.url = String(url);
      sockets.push(this);
    }

    #setHandler(type, fn) {
      const prev = this.#handlers.get(type);
      if (prev) this.removeEventListener(type, prev);
      this.#handlers.delete(type);
      if (typeof fn === "function") {
        this.#handlers.set(type, fn);
        this.addEventListener(type, fn);
      }
    }

    get onopen() {
      return this.#handlers.get("open") ?? null;
    }
    set onopen(fn) {
      this.#setHandler("open", fn);
    }
    get onmessage() {
      return this.#handlers.get("message") ?? null;
    }
    set onmessage(fn) {
      this.#setHandler("message", fn);
    }
    get onerror() {
      return this.#handlers.get("error") ?? null;
    }
    set onerror(fn) {
      this.#setHandler("error", fn);
    }
    get onclose() {
      return this.#handlers.get("close") ?? null;
    }
    set onclose(fn) {
      this.#setHandler("close", fn);
    }

    send(data) {
      const parsed = typeof data === "string" ? JSON.parse(data) : data;
      sentFrames.push({ url: this.url, raw: data, frame: parsed });
      if (options.autoRespond !== false && parsed && typeof parsed.action === "string") {
        queueMicrotask(() => {
          if (this.readyState !== 1) return;
          const custom = options.onAction?.(parsed, this);
          if (custom === null) return;
          const response =
            custom ?? {
              status: "ok",
              retcode: 0,
              data: { message_id: nextMsgId++ },
              ...(parsed.echo !== undefined ? { echo: parsed.echo } : {}),
            };
          this.serverPush(response);
        });
      }
    }

    serverPush(payload) {
      const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
      this.dispatchEvent(new MessageEvent("message", { data: raw, origin: this.url }));
    }

    close(code = 1000, reason = "") {
      this.readyState = 3;
      const ev =
        typeof CloseEvent === "function"
          ? new CloseEvent("close", { code, reason, wasClean: true })
          : Object.assign(new Event("close"), { code, reason, wasClean: true });
      this.dispatchEvent(ev);
    }
  }

  return {
    FakeWebSocket,
    sockets,
    sentFrames,
  };
}

describe("OneBot envelope, time context, and style section", () => {
  it("detects onebot/qq/napcat prompt headers and parses route hints", () => {
    assert.equal(detectChatPlatform("[onebot] 你好"), "onebot");
    assert.equal(detectChatPlatform("  [onebot|group=888001|user=10001] 吃啥"), "onebot");
    assert.equal(detectChatPlatform("[qq:private:10002] hi"), "onebot");
    assert.equal(detectChatPlatform("[napcat|group:999] yo"), "onebot");
    assert.equal(detectChatPlatform("[telegram] hi"), "telegram");
    assert.equal(detectChatPlatform("plain terminal"), undefined);
    assert.equal(isOneBotPrompt("[onebot] test"), true);

    assert.deepEqual(parseOneBotEnvelopeRoute("[onebot|group=888001|user=10001] 吃啥"), {
      tag: "onebot",
      chatType: "group",
      groupId: "888001",
      userId: "10001",
    });
    assert.deepEqual(parseOneBotEnvelopeRoute("[qq:group:777000] 嗨"), {
      tag: "qq",
      chatType: "group",
      groupId: "777000",
    });
  });

  it("strips CQ mentions, folded history, and trailers before analyzing style", () => {
    const prompt = [
      "[onebot|group=888001|user=10001]",
      "",
      "Earlier OneBot messages arrived after an aborted turn:",
      "1. some long english sentence before",
      "",
      "Current OneBot message:",
      "[CQ:reply,id=99][CQ:at,qq=900001] 今天中午吃什么",
      "",
      "[time] 2026-12-12 23:14:48 Asia/Hong_Kong",
    ].join("\n");

    assert.equal(stripChatEnvelope(prompt), "今天中午吃什么");
    const features = featuresFromPrompt(prompt);
    assert.ok(features);
    assert.equal(features.text, "今天中午吃什么");
    assert.equal(features.languageHint, "zh");
    assert.equal(features.isShort, true);

    assert.deepEqual(extractPromptTime(prompt), {
      date: "2026-12-12",
      hour: 23,
      minute: 14,
      timeZone: "Asia/Hong_Kong",
    });
  });

  it("injects OneBot delivery notes when platform is onebot", () => {
    const section = buildStyleSection({
      persona: "perlica",
      features: featuresFromPrompt("[onebot] 嗨"),
      platform: "onebot",
    });
    assert.match(section, /OneBot delivery notes:/);
    assert.ok(!section.includes("Telegram delivery notes:"));
  });
});

describe("OneBot segments, CQ escaping, punctuation, and platform sink", () => {
  it("parses CQ strings and segment arrays and protects CQ tags during punctuation normalization", () => {
    const segs = parseOneBotSegments(
      "[CQ:reply,id=12][CQ:at,qq=10001] 你好, &#91;世界&#93;[CQ:image,id=a&#44;b.png]",
    );
    assert.equal(segs.length, 4);
    assert.equal(segs[0].type, "reply");
    assert.equal(segs[1].data.qq, "10001");
    assert.equal(segs[2].data.text, " 你好, [世界]");
    assert.equal(segs[3].data.id, "a,b.png");

    const normalizedCq = normalizeOneBotPayloadText(
      "[CQ:at,qq=10001] 你好, 看看 ``a, b`` 和 [CQ:image,id=a,b.png] 吧.",
      { normalizePunct: true, stripPeriod: true },
    );
    assert.equal(
      normalizedCq,
      "[CQ:at,qq=10001] 你好， 看看 ``a, b`` 和 [CQ:image,id=a,b.png] 吧",
    );

    const normalizedArr = normalizeOneBotPayloadText(
      [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " 第一句, 好的." } },
      ],
      { normalizePunct: true, stripPeriod: true },
    );
    assert.deepEqual(normalizedArr, [
      { type: "at", data: { qq: "10001" } },
      { type: "text", data: { text: " 第一句， 好的" } },
    ]);
  });

  it("delivers private and group messages via createOneBotMessageSink and createDirectOneBotPlatform", async () => {
    const calls = [];
    const groupSink = createOneBotMessageSink("group:555666", {
      async call(action, params) {
        calls.push({ action, params });
      },
    });
    await deliverBubbles(groupSink, ["第一条", "第二条"], {
      capabilities: ONEBOT_CAPABILITIES,
      pauseMs: BUBBLE_PAUSE_MS,
      sleepFn: async () => {},
    });
    assert.deepEqual(calls, [
      { action: "send_group_msg", params: { group_id: 555666, message: "第一条" } },
      { action: "send_group_msg", params: { group_id: 555666, message: "第二条" } },
    ]);

    const httpCalls = [];
    const adapter = createDirectOneBotPlatform(`${HTTP_BASE}/`, {
      fetchFn: async (url, init) => {
        httpCalls.push({
          url: String(url),
          body: JSON.parse(String(init?.body)),
        });
        return new Response(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: 1 } }));
      },
    });
    const privSink = adapter.createSink("private:123456");
    await privSink.sendMessage("你好");
    assert.deepEqual(httpCalls, [
      {
        url: `${HTTP_BASE}/send_private_msg`,
        body: { user_id: 123456, message: "你好" },
      },
    ]);
  });
});

describe("OneBot v11 Forward WebSocket transport controller", () => {
  const savedWS = globalThis.WebSocket;
  const savedFetch = globalThis.fetch;
  let ctrl;

  afterEach(() => {
    ctrl?.uninstall();
    ctrl = undefined;
    globalThis.WebSocket = savedWS;
    globalThis.fetch = savedFetch;
  });

  it("splits private chat replies over Forward WebSocket, paces pauses, and correlates bridge echo", async () => {
    const env = createFakeWebSocketEnv();
    globalThis.WebSocket = env.FakeWebSocket;
    const pauses = [];

    ctrl = createOneBotBubbleController({
      sleepFn: async (ms) => {
        pauses.push(ms);
      },
    });
    ctrl.install();

    const ws = new globalThis.WebSocket(WS_BASE);
    assert.equal("on" in ws, false);

    const bridgeInbound = [];
    ws.addEventListener("message", (ev) => {
      bridgeInbound.push(JSON.parse(ev.data));
    });

    env.sockets[0].serverPush({
      time: 1734000000,
      self_id: 900001,
      post_type: "meta_event",
      meta_event_type: "lifecycle",
      sub_type: "connect",
    });

    const reply = "第一句, 晚上好.\n\n第二句, 吃夜宵吗?\n\n第三句.";
    ctrl.arm(reply);
    ws.send(
      JSON.stringify({
        action: "send_private_msg",
        params: { user_id: 10001, message: reply },
        echo: "bridge-req-1",
      }),
    );

    await new Promise((r) => setTimeout(r, 30));

    const sentBubbles = env.sentFrames
      .filter((f) => f.frame.action === "send_private_msg")
      .map((f) => f.frame.params.message);
    assert.deepEqual(sentBubbles, ["第一句， 晚上好", "第二句， 吃夜宵吗？", "第三句"]);
    assert.deepEqual(pauses, [BUBBLE_PAUSE_MS, BUBBLE_PAUSE_MS, BUBBLE_PAUSE_MS]);

    const echoReplies = bridgeInbound.filter((f) => f.echo !== undefined);
    assert.equal(echoReplies.length, 1);
    assert.equal(echoReplies[0].echo, "bridge-req-1");
    assert.equal(echoReplies[0].status, "ok");
    assert.equal(echoReplies[0].retcode, 0);
  });

  it("keeps leading reply and at segments only on the first group bubble for both array and CQ-string formats", async () => {
    const env = createFakeWebSocketEnv();
    globalThis.WebSocket = env.FakeWebSocket;

    ctrl = createOneBotBubbleController({ sleepFn: async () => {} });
    ctrl.install();

    const ws = new globalThis.WebSocket(WS_BASE);
    const text = "鹈鹕是保护动物.\n\n换红烧肉吧.";

    ctrl.arm(text);
    ws.send(
      JSON.stringify({
        action: "send_group_msg",
        params: {
          group_id: 888001,
          message: [
            { type: "reply", data: { id: "77" } },
            { type: "at", data: { qq: "10001" } },
            { type: "text", data: { text: ` ${text}` } },
          ],
        },
        echo: "grp-arr-1",
      }),
    );

    await new Promise((r) => setTimeout(r, 30));

    const arrFrames = env.sentFrames.filter((f) => f.frame.action === "send_group_msg");
    assert.equal(arrFrames.length, 2);
    assert.deepEqual(arrFrames[0].frame.params.message, [
      { type: "reply", data: { id: "77" } },
      { type: "at", data: { qq: "10001" } },
      { type: "text", data: { text: " 鹈鹕是保护动物" } },
    ]);
    assert.deepEqual(arrFrames[1].frame.params.message, [
      { type: "text", data: { text: "换红烧肉吧" } },
    ]);

    env.sentFrames.length = 0;
    ctrl.arm(text);
    ws.send(
      JSON.stringify({
        action: "send_group_msg",
        params: {
          group_id: 888001,
          message: `[CQ:reply,id=78][CQ:at,qq=10001] ${text}`,
        },
        echo: "grp-cq-1",
      }),
    );

    await new Promise((r) => setTimeout(r, 30));

    const cqFrames = env.sentFrames.filter((f) => f.frame.action === "send_group_msg");
    assert.equal(cqFrames.length, 2);
    assert.equal(
      cqFrames[0].frame.params.message,
      "[CQ:reply,id=78][CQ:at,qq=10001] 鹈鹕是保护动物",
    );
    assert.equal(cqFrames[1].frame.params.message, "换红烧肉吧");
  });

  it("passes media messages untouched and swallows overlong chunked sends", async () => {
    const env = createFakeWebSocketEnv();
    globalThis.WebSocket = env.FakeWebSocket;

    ctrl = createOneBotBubbleController({ sleepFn: async () => {} });
    ctrl.install();

    const ws = new globalThis.WebSocket(WS_BASE);
    const inbound = [];
    ws.onmessage = (ev) => inbound.push(JSON.parse(ev.data));

    ws.send(
      JSON.stringify({
        action: "send_group_msg",
        params: {
          group_id: 888001,
          message: "看图[CQ:image,id=pic1]\n\n下段",
        },
        echo: "media-1",
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(env.sentFrames.length, 1);

    env.sentFrames.length = 0;
    inbound.length = 0;

    const p1 = "第一段 " + "甲".repeat(2200);
    const p2 = "第二段 " + "乙".repeat(2200);
    const full = `${p1}\n\n${p2}`;
    ctrl.arm(full);

    ws.send(
      JSON.stringify({
        action: "send_private_msg",
        params: { user_id: 10001, message: p1 },
        echo: "chunk-1",
      }),
    );
    ws.send(
      JSON.stringify({
        action: "send_private_msg",
        params: { user_id: 10001, message: p2 },
        echo: "chunk-2",
      }),
    );

    await new Promise((r) => setTimeout(r, 30));

    assert.deepEqual(
      env.sentFrames.map((f) => f.frame.params.message),
      [p1, p2],
    );
    assert.deepEqual(
      inbound.map((m) => m.echo).sort(),
      ["chunk-1", "chunk-2"],
    );
  });

  it("enforces group @bot trigger, whitelists, and same-sender group mid-turn steer", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "poke-onebot-ext-"));
    const prevDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;

    try {
      const env = createFakeWebSocketEnv();
      globalThis.WebSocket = env.FakeWebSocket;

      const handlers = new Map();
      const steered = [];
      const notifications = [];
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
          steered.push({ content, opts });
        },
      };
      const ctx = {
        ui: {
          notify: (msg, level) => notifications.push({ msg, level }),
          setStatus() {},
        },
      };
      const emit = async (ev, e = {}) => {
        for (const h of handlers.get(ev) || []) await h(e, ctx);
      };
      const runCmd = async (argStr) => {
        for (const h of handlers.get("cmd:poke") || []) await h(argStr, ctx);
      };

      await pokeStyleExtension(pi, { ackDelayMs: 40 });
      await emit("session_start");

      await runCmd("onebot allow-group 888001");
      await runCmd("onebot allow-user 10001 10002");

      const ws = new globalThis.WebSocket(WS_BASE);
      const bridgeEvents = [];
      ws.addEventListener("message", (ev) => {
        bridgeEvents.push(JSON.parse(ev.data));
      });

      const rawSocket = env.sockets[0];

      rawSocket.serverPush({
        time: 1734000001,
        self_id: 900001,
        post_type: "message",
        message_type: "group",
        group_id: 888001,
        user_id: 10001,
        message_id: 1,
        message: "没艾特机器人的群聊闲聊",
      });

      rawSocket.serverPush({
        time: 1734000002,
        self_id: 900001,
        post_type: "message",
        message_type: "group",
        group_id: 999999,
        user_id: 10001,
        message_id: 2,
        message: "[CQ:at,qq=900001] 非白名单群",
      });

      rawSocket.serverPush({
        time: 1734000003,
        self_id: 900001,
        post_type: "message",
        message_type: "group",
        group_id: 888001,
        user_id: 10001,
        message_id: 3,
        message: [
          { type: "at", data: { qq: "900001" } },
          { type: "text", data: { text: " 帮我查下日志" } },
        ],
      });

      await emit("before_agent_start", {
        prompt: "[onebot|group=888001|user=10001] 帮我查下日志",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });

      rawSocket.serverPush({
        time: 1734000004,
        self_id: 900001,
        post_type: "message",
        message_type: "group",
        group_id: 888001,
        user_id: 10001,
        message_id: 4,
        message: "我跟群友说句话",
      });

      rawSocket.serverPush({
        time: 1734000005,
        self_id: 900001,
        post_type: "message",
        message_type: "group",
        group_id: 888001,
        user_id: 10002,
        message_id: 5,
        message: "[CQ:at,qq=900001] 另一个人插话",
      });

      rawSocket.serverPush({
        time: 1734000006,
        self_id: 900001,
        post_type: "message",
        message_type: "group",
        group_id: 888001,
        user_id: 10001,
        message_id: 6,
        message: "[CQ:at,qq=900001] 只看最近十行",
      });

      const reg = ensureOneBotEventHandlerRegistry();
      const dupVerdict = await reg.dispatch({
        time: 1734000006,
        self_id: 900001,
        post_type: "message",
        message_type: "group",
        group_id: 888001,
        user_id: 10001,
        message_id: 6,
        message: "[CQ:at,qq=900001] 只看最近十行",
      });
      assert.equal(dupVerdict, "consume");

      assert.equal(steered.length, 1);
      assert.equal(steered[0].content, "[onebot|group=888001|user=10001] 只看最近十行");
      assert.deepEqual(steered[0].opts, { deliverAs: "steer" });

      const seenMsgIds = bridgeEvents
        .filter((e) => e.post_type === "message")
        .map((e) => e.message_id);
      assert.deepEqual(seenMsgIds, [1, 2, 3, 4, 5]);

      await emit("tool_execution_start", {});
      await new Promise((r) => setTimeout(r, 70));

      const ackFrames = env.sentFrames.filter((f) => f.frame.action === "send_group_msg");
      assert.equal(ackFrames.length, 1);
      assert.equal(ackFrames[0].frame.params.group_id, 888001);
      assert.ok(
        ackFrames[0].frame.params.message === "等我一下" ||
          ackFrames[0].frame.params.message === "稍等我一下",
      );

      await emit("message_end", {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "查到了.\n\n一切正常." }],
        },
      });
      ws.send(
        JSON.stringify({
          action: "send_group_msg",
          params: { group_id: 888001, message: "查到了.\n\n一切正常." },
          echo: "final-1",
        }),
      );

      await new Promise((r) => setTimeout(r, 1200));
      const allGroupTexts = env.sentFrames
        .filter((f) => f.frame.action === "send_group_msg")
        .map((f) => f.frame.params.message);
      assert.equal(allGroupTexts.length, 3);
      assert.deepEqual(allGroupTexts.slice(1), ["查到了", "一切正常"]);

      await runCmd("status");
      assert.ok(notifications.some((n) => n.msg.includes("onebot (bubbles=on")));

      await emit("session_shutdown");
    } finally {
      if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevDir;
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("supports split /event and /api WebSockets on the same origin and non-destructive uninstall", async () => {
    const env = createFakeWebSocketEnv();
    globalThis.WebSocket = env.FakeWebSocket;

    ctrl = createOneBotBubbleController({
      sleepFn: async () => {},
      ackDelayMs: 30,
    });
    ctrl.install();

    let outerWrappedHits = 0;
    const WrappedWS = globalThis.WebSocket;
    class OuterWS extends WrappedWS {
      constructor(url, protocols) {
        outerWrappedHits++;
        super(url, protocols);
      }
    }
    globalThis.WebSocket = OuterWS;

    const eventWs = new globalThis.WebSocket(`${WS_BASE}/event`);
    const apiWs = new globalThis.WebSocket(`${WS_BASE}/api`);
    assert.equal(outerWrappedHits, 2);
    void eventWs;

    apiWs.send(JSON.stringify({ action: "get_login_info", echo: "login-1" }));
    env.sockets[1].serverPush({
      status: "ok",
      retcode: 0,
      data: { user_id: 900001, nickname: "Perlica" },
      echo: "login-1",
    });

    env.sockets[0].serverPush({
      time: 1734000010,
      self_id: 900001,
      post_type: "message",
      message_type: "private",
      user_id: 10001,
      message_id: 88,
      message: "check status",
    });

    ctrl.beginTurn("[onebot] check status");
    ctrl.noteToolStart();
    await new Promise((r) => setTimeout(r, 60));

    const ackOnApi = env.sentFrames.filter(
      (f) => f.url === `${WS_BASE}/api` && f.frame.action === "send_private_msg",
    );
    assert.equal(ackOnApi.length, 1);
    assert.ok(
      ackOnApi[0].frame.params.message === "Give me a sec" ||
        ackOnApi[0].frame.params.message === "One sec",
    );

    ctrl.uninstall();
    assert.equal(globalThis.WebSocket, OuterWS);
  });

  it("normalizes OneBot config defaults and legacy migration cleanly", () => {
    const def = normalizeLoadedConfig({});
    assert.equal(def.onebot.bubbles, true);
    assert.equal(def.onebot.groupRequireAt, true);
    assert.deepEqual(def.onebot.allowedUsers, []);
    assert.deepEqual(def.onebot.allowedGroups, []);

    const legacyOff = normalizeLoadedConfig({ enabled: true, terminalBubbles: false });
    assert.equal(legacyOff.telegram.bubbles, false);
    assert.equal(legacyOff.onebot.bubbles, false);
  });

  it("coexists cleanly with Telegram fetch interception and supports hybrid OneBot HTTP actions", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "poke-coexist-"));
    const prevDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;

    try {
      const env = createFakeWebSocketEnv();
      const origWS = env.FakeWebSocket;
      globalThis.WebSocket = origWS;

      const httpCalls = [];
      const baseFetch = async (url, init) => {
        const href = String(url);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        httpCalls.push({ href, body });
        if (href.includes("/bot")) {
          return new Response(
            JSON.stringify({ ok: true, result: { message_id: 1, chat: { id: 42 } } }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ status: "ok", retcode: 0, data: { message_id: 2 } }),
          { status: 200 },
        );
      };
      globalThis.fetch = baseFetch;

      const handlers = new Map();
      const pi = {
        on(ev, h) {
          if (!handlers.has(ev)) handlers.set(ev, []);
          handlers.get(ev).push(h);
        },
        registerCommand(name, o) {
          handlers.set(`cmd:${name}`, [o.handler]);
        },
        registerMarkdownTransformer() {},
        sendUserMessage() {},
      };
      const ctx = { ui: { notify() {}, setStatus() {} } };
      const emit = async (ev, e = {}) => {
        for (const h of handlers.get(ev) || []) await h(e, ctx);
      };
      const runCmd = async (argStr) => {
        for (const h of handlers.get("cmd:poke") || []) await h(argStr, ctx);
      };

      await pokeStyleExtension(pi);
      await emit("session_start");

      const tgEvent = {
        prompt: "[telegram] 你好",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      };
      await emit("before_agent_start", tgEvent);
      assert.match(tgEvent.systemPromptOptions.sections.poke_style, /Telegram delivery notes:/);

      const obEvent = {
        prompt: "[onebot] 你好",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      };
      await emit("before_agent_start", obEvent);
      assert.match(obEvent.systemPromptOptions.sections.poke_style, /OneBot delivery notes:/);

      await emit("message_end", {
        message: { role: "assistant", content: [{ type: "text", text: "第一泡.\n\n第二泡." }] },
      });
      await globalThis.fetch(`${HTTP_BASE}/send_private_msg`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_id: 10001, message: "第一泡.\n\n第二泡." }),
      });

      assert.deepEqual(
        httpCalls.map((c) => c.body?.message),
        ["第一泡", "第二泡"],
      );

      await runCmd("telegram off");
      await runCmd("onebot off");
      assert.equal(globalThis.fetch, baseFetch);
      assert.equal(globalThis.WebSocket, origWS);

      await emit("session_shutdown");
    } finally {
      if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevDir;
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});
