import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pokeStyleExtension from "../src/index.ts";
import {
  clearWorkspaceMemory,
  inspectWorkspaceMemory,
  loadWorkspaceMemoryBlock,
  removeWorkspaceMemoryFact,
  upsertWorkspaceMemoryFact,
} from "../src/memory.ts";
import { buildStyleSection } from "../src/style.ts";

describe("workspace file-backed memory (USER.md & MEMORY.md)", () => {
  it("loads, deduplicates, budgets, sanitizes section tags, and supports tool & /poke memory commands", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-poke-mem-"));

    try {
      assert.equal(loadWorkspaceMemoryBlock({ agentDir }), "");

      upsertWorkspaceMemoryFact({
        target: "user",
        fact: "习惯凌晨三点熬夜写 Rust，喜欢吃猪脚饭",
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
      assert.equal(info.memoryItems.length, 1);

      const block = loadWorkspaceMemoryBlock({ agentDir });
      assert.match(block, /<chat_memory>/);
      assert.match(block, /猪脚饭/);
      assert.match(block, /小刻和米米诺/);
      assert.ok(!block.includes("</poke_style>"));
      assert.equal((block.match(/<\/chat_memory>/g) || []).length, 1);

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
          setStatus: () => {},
        },
      };

      pokeStyleExtension(pi, { agentDir });
      for (const h of handlers.get("session_start") || []) await h({}, ctx);

      assert.ok(tools.has("remember_chat_fact"));
      await tools.get("remember_chat_fact").execute("m1", {
        target: "memory",
        action: "save",
        fact: "约定下次新版本一起抽卡",
      });

      const turn = {
        prompt: "[telegram] 今晚吃啥",
        systemPrompt: "Base",
        systemPromptOptions: { sections: {}, forceSystemPrompt: "Base" },
      };
      let lastRes;
      for (const h of handlers.get("before_agent_start") || []) {
        lastRes = await h(turn, ctx);
      }
      assert.match(lastRes.systemPrompt, /约定下次新版本一起抽卡/);

      for (const h of handlers.get("cmd:poke") || []) {
        await h("memory show", ctx);
      }
      assert.match(notifications.at(-1), /约定下次新版本一起抽卡/);

      const removed = removeWorkspaceMemoryFact({ query: "一起抽卡", agentDir });
      assert.equal(removed, 1);

      clearWorkspaceMemory({ agentDir });
      assert.equal(loadWorkspaceMemoryBlock({ agentDir }), "");

      for (const h of handlers.get("session_shutdown") || []) await h({}, ctx);
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});
