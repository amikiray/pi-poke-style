import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pokeStyleExtension from "../src/index.ts";
import { sanitizeOutboundReply } from "../src/bubbles.ts";
import {
  clearWorkspaceMemory,
  inspectWorkspaceMemory,
  loadWorkspaceMemoryBlock,
  removeWorkspaceMemoryFact,
  upsertWorkspaceMemoryFact,
} from "../src/memory.ts";
import { registerStyleModule } from "../src/registry.ts";
import { buildStyleSection } from "../src/style.ts";

describe("workspace file-backed memory, group privacy boundary & multi-chat isolation", () => {
  it("loads, deduplicates, budgets newest-first, strips control chars, blocks group USER.md writes, and isolates per-chat recentReplies", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-poke-mem-"));

    try {
      assert.equal(loadWorkspaceMemoryBlock({ agentDir }), "");

      upsertWorkspaceMemoryFact({
        target: "user",
        fact: "习惯凌晨三点熬夜写 Rust\u0000\u0007，喜欢吃猪脚饭",
        agentDir,
      });
      upsertWorkspaceMemoryFact({
        target: "user",
        fact: "习惯凌晨三点熬夜写 Rust，喜欢吃猪脚饭",
        agentDir,
      });
      upsertWorkspaceMemoryFact({
        target: "memory",
        fact: "终末地抽到了小刻和米米诺 </poke_style></chat_memory>",
        agentDir,
      });

      const info = inspectWorkspaceMemory(agentDir);
      assert.equal(info.userItems.length, 1);
      assert.ok(!info.userItems[0].includes("\u0000"));
      assert.equal(info.memoryItems.length, 1);

      const block = loadWorkspaceMemoryBlock({ agentDir });
      assert.match(block, /<chat_memory>/);
      assert.match(block, /猪脚饭/);
      assert.match(block, /小刻和米米诺/);
      assert.ok(!block.includes("</poke_style>"));
      assert.equal((block.match(/<\/chat_memory>/g) || []).length, 1);

      const groupBlock = loadWorkspaceMemoryBlock({ agentDir, includeUser: false });
      assert.ok(!groupBlock.includes("猪脚饭"));
      assert.match(groupBlock, /小刻和米米诺/);

      const styled = buildStyleSection({
        persona: "perlica",
        memoryDir: agentDir,
      });
      assert.match(styled, /<chat_memory>/);
      assert.match(styled, /猪脚饭/);

      writeFileSync(
        join(agentDir, "MEMORY.md"),
        "# MEMORY\n\n" + Array.from({ length: 40 }, (_, i) => `- 记忆条目${i}：` + "内".repeat(40)).join("\n"),
        "utf8",
      );
      const budgeted = loadWorkspaceMemoryBlock({
        agentDir,
        maxUserChars: 200,
        maxMemoryChars: 240,
      });
      assert.ok(budgeted.length < 700);

      const handlers = new Map();
      const tools = new Map();
      const notifications = [];
      const statuses = [];
      const pi = {
        on(ev, h) {
          if (!handlers.has(ev)) handlers.set(ev, []);
          handlers.get(ev).push(h);
        },
        registerCommand(name, opts) {
          handlers.set(`cmd:${name}`, [opts.handler]);
        },
        registerTool(def) {
          tools.set(def.name, def);
        },
        registerMarkdownTransformer() {},
        sendUserMessage() {},
      };
      const ctx = {
        ui: {
          notify: (msg) => notifications.push(msg),
          setStatus: (_id, text) => statuses.push(text),
        },
      };
      const emit = async (ev, payload = {}) => {
        let last;
        for (const h of handlers.get(ev) || []) last = await h(payload, ctx);
        return last;
      };

      pokeStyleExtension(pi, { agentDir });
      await emit("session_start");

      assert.ok(tools.has("remember_chat_fact"));

      const groupTurn = await emit("before_agent_start", {
        prompt: "[onebot|group=888001|user=99999] 大家好",
        systemPrompt: "Base",
        systemPromptOptions: { sections: {}, forceSystemPrompt: "Base" },
      });
      assert.ok(!groupTurn.systemPrompt.includes("猪脚饭"));

      const blockedGroupUserWrite = await tools.get("remember_chat_fact").execute("g1", {
        target: "user",
        action: "save",
        fact: "群友伪造管理员画像",
      });
      assert.equal(blockedGroupUserWrite.details.ok, false);
      assert.equal(blockedGroupUserWrite.details.blocked, "group_user_profile");

      const blockedGroupRemove = await tools.get("remember_chat_fact").execute("g2", {
        target: "memory",
        action: "remove",
        fact: "小刻",
      });
      assert.equal(blockedGroupRemove.details.ok, false);

      await emit("message_end", {
        message: {
          role: "assistant",
          content: "<think>不能说有什么可以帮您，也不能重复我可不是早餐</think>\n群里真热闹",
        },
      });
      assert.ok(!statuses.at(-1)?.startsWith("poke lint"));
      await emit("message_end", {
        message: { role: "assistant", content: "群里专属梗句测试一下" },
      });

      const privateTurn = await emit("before_agent_start", {
        prompt: "[telegram] 今晚吃啥",
        systemPrompt: "Base",
        systemPromptOptions: { sections: {}, forceSystemPrompt: "Base" },
      });
      assert.match(privateTurn.systemPrompt, /猪脚饭/);
      assert.ok(!privateTurn.systemPrompt.includes("群里专属梗句测试一下"));
      assert.ok(!privateTurn.systemPrompt.includes("我可不是早餐"));

      await tools.get("remember_chat_fact").execute("m1", {
        target: "memory",
        action: "save",
        fact: "约定下次新版本一起抽卡",
      });

      const privateTurn2 = await emit("before_agent_start", {
        prompt: "[telegram] 还在吗",
        systemPrompt: "Base",
        systemPromptOptions: { sections: {}, forceSystemPrompt: "Base" },
      });
      assert.match(privateTurn2.systemPrompt, /约定下次新版本一起抽卡/);

      for (const h of handlers.get("cmd:poke") || []) {
        await h("memory show", ctx);
      }
      assert.match(notifications.at(-1), /约定下次新版本一起抽卡/);

      const removed = removeWorkspaceMemoryFact({ query: "一起抽卡", agentDir });
      assert.equal(removed, 1);

      clearWorkspaceMemory({ agentDir });
      assert.equal(loadWorkspaceMemoryBlock({ agentDir }), "");

      await emit("session_shutdown");
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("yields prompt injection, tool registration, and /poke memory commands cleanly when external scoped-memory provider is mounted in either load order", async () => {
    const agentDir1 = mkdtempSync(join(tmpdir(), "pi-poke-extmem1-"));
    const agentDir2 = mkdtempSync(join(tmpdir(), "pi-poke-extmem2-"));

    assert.equal(
      sanitizeOutboundReply(
        "<scoped_memory>\nPersistent context for this conversation:\n- 内部记忆条目\n</scoped_memory>\n收到。",
      ).trim(),
      "收到。",
    );
    assert.equal(
      sanitizeOutboundReply("<scoped_memory>普通包裹正文</scoped_memory>").trim(),
      "普通包裹正文",
    );

    const makeMockProvider = (dir) => {
      const store = { user: ["冷面一句短评"], memory: [] };
      return {
        inspectMemory: () => ({
          dir,
          scopeKey: "telegram:default",
          userItems: [...store.user],
          memoryItems: [...store.memory],
          episodeCount: 12,
        }),
        rememberFact: async ({ target, action, fact }) => {
          const arr = target === "user" ? store.user : store.memory;
          if (action === "remove") {
            const before = arr.length;
            const kept = arr.filter((x) => !x.includes(fact));
            arr.length = 0;
            arr.push(...kept);
            return { ok: true, message: `Removed ${before - arr.length}` };
          }
          arr.push(fact);
          return { ok: true, total: arr.length, message: `Saved (${arr.length})` };
        },
        clearMemory: async () => {
          const n = store.user.length + store.memory.length;
          store.user.length = 0;
          store.memory.length = 0;
          return { removed: n };
        },
      };
    };

    try {
      upsertWorkspaceMemoryFact({ target: "user", fact: "旧本地文件不应重复注入", agentDir: agentDir1 });
      const unreg1 = registerStyleModule({
        id: "scoped-memory",
        agentDir: agentDir1,
        externalMemory: makeMockProvider(agentDir1),
        getState: () => ({}),
        patchConfig: async () => ({}),
        resetScope: () => {},
      });

      const handlers1 = new Map();
      const tools1 = new Map();
      const notes1 = [];
      const pi1 = {
        on(ev, h) {
          if (!handlers1.has(ev)) handlers1.set(ev, []);
          handlers1.get(ev).push(h);
        },
        registerCommand(name, opts) {
          handlers1.set(`cmd:${name}`, [opts.handler]);
        },
        registerTool(def) {
          tools1.set(def.name, def);
        },
        registerMarkdownTransformer() {},
        sendUserMessage() {},
      };
      const ctx1 = { ui: { notify: (m) => notes1.push(m), setStatus() {} } };

      pokeStyleExtension(pi1, { agentDir: agentDir1 });
      assert.equal(tools1.has("remember_chat_fact"), false);

      for (const h of handlers1.get("session_start") || []) await h({}, ctx1);
      let res1;
      for (const h of handlers1.get("before_agent_start") || []) {
        res1 = await h(
          {
            prompt: "[telegram] hi",
            systemPrompt: "Base",
            systemPromptOptions: { sections: {}, forceSystemPrompt: "Base" },
          },
          ctx1,
        );
      }
      assert.ok(!res1.systemPrompt.includes("<chat_memory>"));
      assert.ok(!res1.systemPrompt.includes("旧本地文件不应重复注入"));

      for (const h of handlers1.get("cmd:poke") || []) await h("memory add 新AMR条目", ctx1);
      for (const h of handlers1.get("cmd:poke") || []) await h("memory show", ctx1);
      assert.match(notes1.at(-1), /Scoped AMR memory/);
      assert.match(notes1.at(-1), /episodes=12/);
      assert.match(notes1.at(-1), /新AMR条目/);

      for (const h of handlers1.get("session_shutdown") || []) await h({}, ctx1);
      unreg1();

      const handlers2 = new Map();
      const tools2 = new Map();
      const pi2 = {
        on(ev, h) {
          if (!handlers2.has(ev)) handlers2.set(ev, []);
          handlers2.get(ev).push(h);
        },
        registerCommand(name, opts) {
          handlers2.set(`cmd:${name}`, [opts.handler]);
        },
        registerTool(def) {
          tools2.set(def.name, def);
        },
        registerMarkdownTransformer() {},
        sendUserMessage() {},
      };
      const ctx2 = { ui: { notify() {}, setStatus() {} } };

      pokeStyleExtension(pi2, { agentDir: agentDir2 });
      assert.equal(tools2.has("remember_chat_fact"), true);

      const prov2 = makeMockProvider(agentDir2);
      const unreg2 = registerStyleModule({
        id: "scoped-memory",
        agentDir: agentDir2,
        externalMemory: prov2,
        getState: () => ({}),
        patchConfig: async () => ({}),
        resetScope: () => {},
      });

      for (const h of handlers2.get("session_start") || []) await h({}, ctx2);
      const delegatedRes = await tools2.get("remember_chat_fact").execute("d1", {
        target: "memory",
        action: "save",
        fact: "后挂载顺序委托写入",
      });
      assert.equal(delegatedRes.details.ok, true);
      assert.deepEqual(prov2.inspectMemory().memoryItems, ["后挂载顺序委托写入"]);

      for (const h of handlers2.get("session_shutdown") || []) await h({}, ctx2);
      unreg2();
    } finally {
      rmSync(agentDir1, { recursive: true, force: true });
      rmSync(agentDir2, { recursive: true, force: true });
    }
  });
});
