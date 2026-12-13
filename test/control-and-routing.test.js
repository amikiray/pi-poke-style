import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  clearPokeScope,
  deletePersona,
  getControlSnapshot,
  listModels,
  patchModuleConfig,
  patchPokeConfig,
  switchModel,
  switchPersona,
  upsertPersona,
} from "../src/control.ts";
import pokeStyleExtension from "../src/index.ts";
import {
  parseModelSpec,
  readHostModelDefaults,
  resolveModelFromAvailable,
} from "../src/models.ts";
import { getStyleModuleRegistry, registerStyleModule } from "../src/registry.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = join(ROOT, "scripts", "poke-ctl.mjs");

function createTempWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "poke-ctrl-"));
  const modelsJson = {
    providers: {
      gateway: {
        models: [
          {
            id: "router/step-alpha",
            name: "Step Alpha",
            reasoning: true,
            contextWindow: 200000,
          },
          {
            id: "auto/flash-lite",
            name: "Flash Lite",
            reasoning: true,
            contextWindow: 200000,
          },
          {
            id: "omni-mini",
            name: "Omni Mini",
            reasoning: true,
            contextWindow: 500000,
          },
        ],
      },
      local: {
        models: [
          {
            id: "coder:32b",
            name: "Local Coder 32B",
            reasoning: true,
            contextWindow: 128000,
          },
        ],
      },
    },
  };
  const settingsJson = {
    packages: ["/tmp/pkg-a"],
    defaultProvider: "gateway",
    defaultModel: "router/step-alpha",
    defaultThinkingLevel: "high",
    modelThinkingLevels: {
      "gateway/router/step-alpha": "high",
    },
  };
  writeFileSync(join(dir, "models.json"), JSON.stringify(modelsJson, null, 2) + "\n", "utf8");
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settingsJson, null, 2) + "\n", "utf8");
  return dir;
}

function createMockHost(agentDir) {
  const handlers = new Map();
  const notifications = [];
  const statuses = [];
  const modelCalls = [];
  const thinkingCalls = [];
  let refreshCount = 0;

  let activeModel = { provider: "gateway", id: "router/step-alpha", name: "Step Alpha" };
  let activeThinking = "high";
  let registryModels = listModels({ agentDir }).map((m) => ({
    provider: m.provider,
    id: m.id,
    name: m.name,
  }));

  const ctx = {
    get model() {
      return activeModel;
    },
    isIdle: () => true,
    modelRegistry: {
      refresh() {
        refreshCount++;
        registryModels = listModels({ agentDir }).map((m) => ({
          provider: m.provider,
          id: m.id,
          name: m.name,
        }));
      },
      getAvailable() {
        return registryModels;
      },
    },
    ui: {
      notify(msg, level) {
        notifications.push({ msg, level });
      },
      setStatus(id, text) {
        statuses.push({ id, text });
      },
    },
  };

  const emit = async (ev, payload = {}) => {
    let lastResult;
    for (const h of handlers.get(ev) || []) {
      const r = await h(payload, ctx);
      if (r !== undefined) lastResult = r;
    }
    return lastResult;
  };

  const pi = {
    on(ev, h) {
      if (!handlers.has(ev)) handlers.set(ev, []);
      handlers.get(ev).push(h);
    },
    registerCommand(name, opts) {
      handlers.set(`cmd:${name}`, [opts.handler]);
    },
    registerTool() {},
    registerMarkdownTransformer() {},
    sendUserMessage() {},
    async setModel(model) {
      activeModel = model;
      modelCalls.push(`${model.provider}/${model.id}`);
      await emit("model_select", { model });
      return true;
    },
    getThinkingLevel() {
      return activeThinking;
    },
    setThinkingLevel(level) {
      activeThinking = level;
      thinkingCalls.push(level);
    },
  };

  const runPokeCmd = async (args) => {
    for (const h of handlers.get("cmd:poke") || []) {
      await h(args, ctx);
    }
  };

  return {
    pi,
    ctx,
    emit,
    runPokeCmd,
    notifications,
    statuses,
    modelCalls,
    thinkingCalls,
    getActiveModel: () => activeModel,
    getActiveThinking: () => activeThinking,
    getRefreshCount: () => refreshCount,
    simulateExternalTelegramMenuModelSelect: async (model, thinking) => {
      activeModel = model;
      if (thinking) activeThinking = thinking;
      await emit("model_select", { model });
    },
  };
}

describe("Slim v2 unified persona, config & model control plane", () => {
  it("parses slash-containing and colon-containing model specs accurately", () => {
    assert.deepEqual(parseModelSpec("gateway/router/step-alpha:high"), {
      modelQuery: "gateway/router/step-alpha",
      thinking: "high",
    });
    assert.deepEqual(parseModelSpec("local/coder:32b"), {
      modelQuery: "local/coder:32b",
    });
    assert.deepEqual(parseModelSpec("local/coder:32b:medium"), {
      modelQuery: "local/coder:32b",
      thinking: "medium",
    });

    const dir = createTempWorkspace();
    try {
      const models = listModels({ agentDir: dir });
      assert.equal(models.length, 4);

      const exactId = resolveModelFromAvailable("router/step-alpha:low", models);
      assert.equal(exactId.status, "matched");
      assert.equal(exactId.canonicalId, "gateway/router/step-alpha");
      assert.equal(exactId.thinking, "low");

      const subHit = resolveModelFromAvailable("flash-lite:minimal", models);
      assert.equal(subHit.status, "matched");
      assert.equal(subHit.canonicalId, "gateway/auto/flash-lite");
      assert.equal(subHit.thinking, "minimal");

      const ollamaHit = resolveModelFromAvailable("coder:32b:high", models);
      assert.equal(ollamaHit.status, "matched");
      assert.equal(ollamaHit.canonicalId, "local/coder:32b");
      assert.equal(ollamaHit.thinking, "high");

      const ambig = resolveModelFromAvailable("gateway/", models);
      assert.equal(ambig.status, "ambiguous");
      assert.equal(ambig.candidates.length, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("manages persona CRUD atomically, protects built-ins, and rejects path traversal", async () => {
    const dir = createTempWorkspace();
    try {
      await assert.rejects(() =>
        upsertPersona({ id: "../escape", body: "bad" }, { agentDir: dir }),
      );
      await assert.rejects(() =>
        upsertPersona({ id: "none", body: "bad" }, { agentDir: dir }),
      );

      const { persona, snapshot } = await upsertPersona(
        {
          id: "analyst",
          displayName: "Analyst",
          description: " calm strategist",
          model: "gateway/omni-mini",
          thinking: "medium",
          body: "Stay concise and analytical.",
        },
        { activate: true, agentDir: dir },
      );
      assert.equal(persona.id, "analyst");
      assert.equal(persona.model, "gateway/omni-mini");
      assert.equal(persona.thinking, "medium");
      assert.equal(snapshot.effective.persona, "analyst");

      const protectedRes = await deletePersona("perlica", { agentDir: dir });
      assert.equal(protectedRes.deleted, false);
      assert.equal(protectedRes.reason, "builtin_protected");

      const deletedRes = await deletePersona("analyst", { agentDir: dir });
      assert.equal(deletedRes.deleted, true);
      assert.equal(deletedRes.snapshot.config.persona, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("routes models across scope > persona > baseline, auto-restores baseline, and cooperates with external model_select", async () => {
    const dir = createTempWorkspace();
    const host = createMockHost(dir);

    try {
      await upsertPersona(
        {
          id: "strategist",
          displayName: "Strategist",
          model: "gateway/omni-mini",
          thinking: "medium",
          body: "Think carefully.",
        },
        { agentDir: dir },
      );

      pokeStyleExtension(host.pi, { agentDir: dir });
      await host.emit("session_start");

      await patchPokeConfig(
        {
          persona: null,
          model: "gateway/auto/flash-lite:low",
          bubbles: false,
        },
        { scope: "onebot:group:*", agentDir: dir },
      );

      const groupEv = {
        prompt: "[onebot|group=555001|user=1001] 大家好",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      };
      await host.emit("before_agent_start", groupEv);
      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/auto/flash-lite",
      );
      assert.equal(host.getActiveThinking(), "low");
      assert.ok(!groupEv.systemPromptOptions.sections.poke_style.includes("Perlica"));
      assert.ok(!groupEv.systemPromptOptions.sections.poke_style.includes("OneBot delivery notes:"));

      const dmEv = {
        prompt: "[telegram|dm|42] 你好",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      };
      await host.emit("before_agent_start", dmEv);
      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/router/step-alpha",
      );
      assert.equal(host.getActiveThinking(), "high");
      assert.ok(dmEv.systemPromptOptions.sections.poke_style.includes("Perlica"));
      assert.ok(dmEv.systemPromptOptions.sections.poke_style.includes("Telegram delivery notes:"));

      await switchPersona("strategist", { agentDir: dir });
      const stratEv = {
        prompt: "[telegram|dm|42] 看看方案",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      };
      await host.emit("before_agent_start", stratEv);
      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/omni-mini",
      );
      assert.equal(host.getActiveThinking(), "medium");
      assert.ok(stratEv.systemPromptOptions.sections.poke_style.includes("Strategist"));

      await switchModel("baseline", { scope: "telegram:dm|99", agentDir: dir });
      const pinnedEv = {
        prompt: "[telegram|dm|99] hi",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      };
      await host.emit("before_agent_start", pinnedEv);
      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/router/step-alpha",
      );
      assert.equal(host.getActiveThinking(), "high");

      await switchPersona("perlica", { agentDir: dir });
      await host.simulateExternalTelegramMenuModelSelect(
        { provider: "local", id: "coder:32b", name: "Local Coder 32B" },
        "xhigh",
      );
      await host.emit("before_agent_start", {
        prompt: "[telegram|dm|42] 再测一次",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });
      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "local/coder:32b",
      );
      assert.equal(host.getActiveThinking(), "xhigh");

      await host.emit("session_shutdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hot-reloads external disk edits to poke-style.json, settings.json, and models.json and resets scopes across modules", async () => {
    const dir = createTempWorkspace();
    const host = createMockHost(dir);
    const resetCalls = [];

    const unregisterSpy = registerStyleModule({
      id: "spy-lorebook",
      getState: () => ({}),
      patchConfig: async () => ({}),
      resetScope(sc) {
        resetCalls.push(sc);
      },
    });

    try {
      pokeStyleExtension(host.pi, { agentDir: dir });
      await host.emit("session_start");
      assert.ok(getStyleModuleRegistry().has("poke"));

      await host.emit("before_agent_start", {
        prompt: "[telegram|dm|42] hi",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });
      await host.emit("message_end", {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Certainly! Let me know if you need anything else." }],
        },
      });

      const updatedModels = {
        providers: {
          gateway: {
            models: [
              { id: "router/step-alpha", name: "Step Alpha", reasoning: true },
              { id: "nextgen/v2-pro", name: "NextGen V2 Pro", reasoning: true },
            ],
          },
        },
      };
      writeFileSync(
        join(dir, "models.json"),
        JSON.stringify(updatedModels, null, 2) + "\n",
        "utf8",
      );
      writeFileSync(
        join(dir, "settings.json"),
        JSON.stringify(
          {
            packages: ["/tmp/pkg-a"],
            defaultProvider: "gateway",
            defaultModel: "nextgen/v2-pro",
            defaultThinkingLevel: "max",
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      writeFileSync(
        join(dir, "poke-style.json"),
        JSON.stringify(
          {
            enabled: true,
            persona: null,
            terminalBubbles: true,
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );

      const nextEv = {
        prompt: "[telegram|dm|42] 继续",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      };
      await host.emit("before_agent_start", nextEv);

      assert.ok(host.getRefreshCount() >= 1);
      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/nextgen/v2-pro",
      );
      assert.equal(host.getActiveThinking(), "max");
      assert.ok(!nextEv.systemPromptOptions.sections.poke_style.includes("Perlica"));
      assert.ok(!nextEv.systemPromptOptions.sections.poke_style.includes("bot_certainly"));
      assert.ok(resetCalls.includes("*"));

      await host.emit("session_shutdown");
    } finally {
      unregisterSpy();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports /poke model, /poke scope, patchModuleConfig, and poke-ctl CLI", async () => {
    const dir = createTempWorkspace();
    const host = createMockHost(dir);

    try {
      pokeStyleExtension(host.pi, { agentDir: dir });
      await host.emit("session_start");

      await host.runPokeCmd("model flash-lite:low");
      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/auto/flash-lite",
      );
      assert.equal(host.getActiveThinking(), "low");
      const persisted = readHostModelDefaults(dir);
      assert.equal(persisted.canonicalId, "gateway/auto/flash-lite");
      assert.equal(persisted.thinking, "low");

      await host.runPokeCmd(
        "scope set onebot:group:9001 persona=none model=omni-mini:medium bubbles=off",
      );
      const snap = getControlSnapshot({ scope: "onebot:group:9001", agentDir: dir });
      assert.equal(snap.effective.persona, null);
      assert.equal(snap.effective.model, "gateway/omni-mini:medium");
      assert.equal(snap.effective.onebot.bubbles, false);

      await clearPokeScope("onebot:group:9001", { agentDir: dir });
      const afterClear = getControlSnapshot({ scope: "onebot:group:9001", agentDir: dir });
      assert.equal(afterClear.effective.persona, "perlica");
      assert.equal(afterClear.effective.model, undefined);

      await patchModuleConfig(
        "memewiki",
        { maxInject: 4 },
        { scope: "onebot:group:*", agentDir: dir },
      );

      const cliOut = execFileSync(
        process.execPath,
        ["--experimental-strip-types", CLI_PATH, "status", "--agent-dir", dir, "--json"],
        { encoding: "utf8" },
      );
      const parsedCli = JSON.parse(cliOut);
      assert.equal(parsedCli.model.defaults.canonicalId, "gateway/auto/flash-lite");
      assert.equal(parsedCli.modules.memewiki.config.scopes["onebot:group:*"].maxInject, 4);

      await host.emit("session_shutdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
