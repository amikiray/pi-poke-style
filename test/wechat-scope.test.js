import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { patchPokeConfig } from "../src/control.ts";
import pokeStyleExtension from "../src/index.ts";
import {
  buildStyleSection,
  detectChatPlatform,
  detectEnvelopePlatform,
  extractConversationScopeKey,
  extractPromptTime,
  isWeChatPrompt,
  parseWeChatEnvelopeRoute,
  stripChatEnvelope,
} from "../src/style.ts";

describe("WeChat [wechat|...] envelope, UIA-safe defaults & bridge delivery", () => {
  it("parses wechat/wx private, owner, and group headers consistently", () => {
    assert.equal(detectChatPlatform("[wechat] 你好"), "wechat");
    assert.equal(detectEnvelopePlatform("[wx|filehelper] 你好"), "wechat");
    assert.equal(isWeChatPrompt("[wechat|chat=filehelper|type=private|owner=1] 你好"), true);

    assert.equal(extractConversationScopeKey("[wechat] 你好"), "wechat:default");
    assert.equal(
      extractConversationScopeKey("[wechat|filehelper] 你好"),
      "wechat:private:filehelper",
    );
    assert.equal(
      extractConversationScopeKey("[wechat|chat=FileHelper|type=private|owner=1] 你好"),
      "wechat:private:filehelper",
    );
    assert.equal(
      extractConversationScopeKey("[wechat|group=dev_group|type=group|sender=alice|owner=0] 你好"),
      "wechat:group:dev_group",
    );

    const ownerRoute = parseWeChatEnvelopeRoute(
      "[wechat|chat=filehelper|type=private|owner=1] 你好",
    );
    assert.equal(ownerRoute?.chatType, "private");
    assert.equal(ownerRoute?.alias, "filehelper");
    assert.equal(ownerRoute?.isOwner, true);

    const guestRoute = parseWeChatEnvelopeRoute(
      "[wechat|chat=friend_a|type=private|owner=0] 你好",
    );
    assert.equal(guestRoute?.isOwner, false);
  });

  it("strips folded group context and injects WeChat delivery notes", () => {
    const raw =
      "[wechat|group=dev_group|type=group|sender=xiaohong|owner=0]\nRecent group context:\n- 阿明: 今晚部署了新版本\n\nCurrent WeChat message:\n小红: 帮忙看眼状态\n\n[time] 2026-12-14 21:30 Asia/Shanghai";
    assert.equal(stripChatEnvelope(raw), "小红: 帮忙看眼状态");
    assert.deepEqual(extractPromptTime(raw), {
      date: "2026-12-14",
      hour: 21,
      minute: 30,
      timeZone: "Asia/Shanghai",
    });

    const singleMsgSection = buildStyleSection({
      platform: "wechat",
      platformBubbles: false,
      progressBubbles: false,
    });
    assert.match(singleMsgSection, /WeChat delivery notes:/);
    assert.match(singleMsgSection, /Single-message UIA delivery is active/);
    assert.match(singleMsgSection, /Quiet work mode/);
  });

  it("coordinates WeChat style delivery, punctuation normalization, multi-bubble held circuit-breaker, slowAck, scope overrides, and USER.md firewall", async () => {
    const dir = mkdtempSync(join(tmpdir(), "poke-wechat-scope-"));
    try {
      const initialSnap = await patchPokeConfig({}, { agentDir: dir });
      assert.deepEqual(initialSnap.config.wechat, {
        bubbles: false,
        steer: true,
        slowAck: false,
        progressBubbles: false,
        normalizePunctuation: true,
      });

      const handlers = new Map();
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
        sendUserMessage() {},
      };
      const ctx = {
        ui: {
          notify(msg) {
            notifications.push(msg);
          },
          setStatus() {},
        },
      };
      const emit = async (ev, payload = {}) => {
        for (const h of handlers.get(ev) || []) await h(payload, ctx);
      };

      const sentBridgeCalls = [];
      let nextSendStatus = "sent";
      const reg = globalThis.__piWeChatBridgeRegistry__;

      pokeStyleExtension(pi, { agentDir: dir, ackDelayMs: 25 });
      await emit("session_start");

      const bridgeReg = globalThis.__piWeChatBridgeRegistry__;
      assert.ok(bridgeReg);
      const unregEndpoint = bridgeReg.registerEndpoint({
        agentDir: dir,
        getActiveTurnTarget() {
          return {
            chat: "filehelper",
            kind: "private",
            scopeKey: "wechat:private:filehelper",
          };
        },
        async sendBridgeText(chat, text, kind) {
          sentBridgeCalls.push({ chat, text, kind });
          return { status: nextSendStatus, reason: null, uncertainDelivery: nextSendStatus === "held" };
        },
      });

      for (const h of handlers.get("cmd:poke") || []) {
        await h("memory user 只喝冰美式", ctx);
      }

      const ownerSections = {};
      await emit("before_agent_start", {
        prompt: "[wechat|chat=filehelper|type=private|owner=1] 在吗",
        systemPrompt: "base",
        systemPromptOptions: { sections: ownerSections },
      });
      assert.match(ownerSections.poke_style, /WeChat delivery notes:/);
      assert.match(ownerSections.poke_style, /只喝冰美式/);

      const nonOwnerSections = {};
      await emit("before_agent_start", {
        prompt: "[wechat|chat=friend_bob|type=private|owner=0] 在吗",
        systemPrompt: "base",
        systemPromptOptions: { sections: nonOwnerSections },
      });
      assert.doesNotMatch(nonOwnerSections.poke_style, /只喝冰美式/);

      const groupSections = {};
      await emit("before_agent_start", {
        prompt: "[wechat|group=dev_group|type=group|owner=0] 在吗",
        systemPrompt: "base",
        systemPromptOptions: { sections: groupSections },
      });
      assert.doesNotMatch(groupSections.poke_style, /只喝冰美式/);

      const deliverer = bridgeReg.getStyleDeliverer(dir);
      assert.ok(deliverer);

      const singleRes = await deliverer({
        chat: "filehelper",
        scopeKey: "wechat:private:filehelper",
        rawText: "**好的**,我知道了.\n\n第二段也不拆气泡。",
        send: (bubbleText) =>
          bridgeReg.getEndpoint(dir).sendBridgeText("filehelper", bubbleText, "reply"),
      });
      assert.equal(singleRes.handled, true);
      assert.equal(singleRes.sentCount, 1);
      assert.equal(sentBridgeCalls.length, 1);
      assert.equal(sentBridgeCalls[0].text, "好的，我知道了。\n\n第二段也不拆气泡");

      for (const h of handlers.get("cmd:poke") || []) {
        await h("wechat bubbles on", ctx);
        await h("wechat ack on", ctx);
      }
      assert.match(notifications.at(-1), /wechat\.ack on/);

      sentBridgeCalls.length = 0;
      await emit("before_agent_start", {
        prompt: "[wechat|chat=filehelper|type=private|owner=1] 帮我查一下",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });
      await emit("tool_execution_start", { toolName: "read", args: { path: "a.ts" } });
      await new Promise((r) => setTimeout(r, 45));
      assert.equal(sentBridgeCalls.length, 1);
      assert.equal(sentBridgeCalls[0].kind, "ack");
      assert.equal(sentBridgeCalls[0].text, "稍等");

      sentBridgeCalls.length = 0;
      nextSendStatus = "held";
      const haltedRes = await deliverer({
        chat: "filehelper",
        scopeKey: "wechat:private:filehelper",
        rawText: "第一条气泡。\n\n第二条气泡在 held 后必须熔断不发。",
        send: (bubbleText) =>
          bridgeReg.getEndpoint(dir).sendBridgeText("filehelper", bubbleText, "reply"),
      });
      assert.equal(haltedRes.handled, true);
      assert.equal(haltedRes.sentCount, 0);
      assert.equal(haltedRes.lastResult?.status, "held");
      assert.equal(sentBridgeCalls.length, 1);

      nextSendStatus = "sent";
      await patchPokeConfig(
        { bubbles: false },
        { agentDir: dir, scope: "wechat:private:single_only" },
      );
      await patchPokeConfig(
        { enabled: false },
        { agentDir: dir, scope: "wechat:group:muted_style" },
      );

      sentBridgeCalls.length = 0;
      const scopedSingleRes = await deliverer({
        chat: "single_only",
        scopeKey: "wechat:private:single_only",
        rawText: "第一段内容。\n\n第二段按 scope 保持单条不拆分。",
        send: (bubbleText) =>
          bridgeReg.getEndpoint(dir).sendBridgeText("single_only", bubbleText, "reply"),
      });
      assert.equal(scopedSingleRes.handled, true);
      assert.equal(scopedSingleRes.sentCount, 1);
      assert.equal(sentBridgeCalls.length, 1);

      const scopedDisabledRes = await deliverer({
        chat: "muted_style",
        scopeKey: "wechat:group:muted_style",
        rawText: "该群已关闭 poke-style。",
        send: (bubbleText) =>
          bridgeReg.getEndpoint(dir).sendBridgeText("muted_style", bubbleText, "reply"),
      });
      assert.equal(scopedDisabledRes.handled, false);

      unregEndpoint();
      void reg;
      await emit("session_shutdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
