import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { patchPokeConfig } from "../src/control.ts";
import pokeStyleExtension from "../src/index.ts";
import {
  buildStyleSection,
  detectEnvelopePlatform,
  extractConversationScopeKey,
  extractPromptTime,
  isWebPrompt,
  parseWebEnvelopeRoute,
  stripChatEnvelope,
} from "../src/style.ts";

describe("Web [web|...] envelope, scope resolution & feature flags", () => {
  it("parses web private, thread, group, and guest headers consistently", () => {
    assert.equal(detectEnvelopePlatform("[web] 你好"), "web");
    assert.equal(isWebPrompt("[web|thread=alpha] 你好"), true);

    assert.equal(extractConversationScopeKey("[web] 你好"), "web:default");
    assert.equal(extractConversationScopeKey("[web|alpha] 你好"), "web:alpha");
    assert.equal(extractConversationScopeKey("[web|thread=Alpha] 你好"), "web:alpha");
    assert.equal(extractConversationScopeKey("[web|group=room1] 你好"), "web:group:room1");
    assert.equal(extractConversationScopeKey("[web|thread=room1|group] 你好"), "web:group:room1");
    assert.equal(extractConversationScopeKey("[web|guest=bob] 你好"), "web:guest:bob");
    assert.equal(
      extractConversationScopeKey("[web|guest=bob|thread=t1] 你好"),
      "web:guest:bob:t1",
    );

    const route = parseWebEnvelopeRoute("[web|guest=bob|thread=t1] 你好");
    assert.equal(route.isGroup, true);
    assert.equal(route.guestId, "bob");
    assert.equal(route.threadId, "t1");
  });

  it("strips folded web history and extracts [time] trailer for web prompts", () => {
    const raw =
      "[web|thread=alpha] Prior Web thread context:\nUser: 早\nAssistant: 早\n\nCurrent Web message:\n吃了吗\n\n[time] 2026-12-13 22:15:00 Asia/Hong_Kong";
    assert.equal(stripChatEnvelope(raw), "吃了吗");
    assert.deepEqual(extractPromptTime(raw), {
      date: "2026-12-13",
      hour: 22,
      minute: 15,
      timeZone: "Asia/Hong_Kong",
    });

    const section = buildStyleSection({ platform: "web" });
    assert.match(section, /Web chat delivery notes:/);
  });

  it("applies web config flags, /poke web commands, and blocks group/guest USER.md memory injection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "poke-web-scope-"));
    try {
      const snap = await patchPokeConfig(
        { web: { slowAck: false } },
        { agentDir: dir },
      );
      assert.equal(snap.config.web.slowAck, false);
      assert.equal(snap.effective.web.bubbles, true);

      const scopedSnap = await patchPokeConfig(
        { bubbles: false },
        { scope: "web:alpha", agentDir: dir },
      );
      assert.equal(scopedSnap.effective.web.bubbles, false);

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

      pokeStyleExtension(pi, { agentDir: dir });
      await emit("session_start");

      for (const h of handlers.get("cmd:poke") || []) {
        await h("memory user 喜欢黑咖啡", ctx);
      }

      const privateSections = {};
      await emit("before_agent_start", {
        prompt: "[web|thread=beta] 你好",
        systemPrompt: "base",
        systemPromptOptions: { sections: privateSections },
      });
      assert.match(privateSections.poke_style, /Web chat delivery notes:/);
      assert.match(privateSections.poke_style, /喜欢黑咖啡/);

      const guestSections = {};
      await emit("before_agent_start", {
        prompt: "[web|guest=visitor1] 你好",
        systemPrompt: "base",
        systemPromptOptions: { sections: guestSections },
      });
      assert.doesNotMatch(guestSections.poke_style, /喜欢黑咖啡/);

      for (const h of handlers.get("cmd:poke") || []) {
        await h("web bubbles off", ctx);
      }
      assert.match(notifications.at(-1), /web\.bubbles off/);

      await emit("session_shutdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
