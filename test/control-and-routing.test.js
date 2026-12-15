import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfigSync, saveConfig } from "../src/config.ts";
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
  createSessionModelRouter,
  parseModelSpec,
  readHostModelDefaults,
  resolveModelFromAvailable,
  writeHostModelDefaults,
} from "../src/models.ts";
import { userPersonasDir } from "../src/personas.ts";
import { getStyleModuleRegistry, registerStyleModule } from "../src/registry.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = join(ROOT, "scripts", "poke-ctl.mjs");

function createTempWorkspace(opts = {}) {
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
  const settingsJson =
    opts.omitThinkingDefault === true
      ? {
          packages: ["/tmp/pkg-a"],
          defaultProvider: "gateway",
          defaultModel: "router/step-alpha",
        }
      : {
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

function createMockHost(agentDir, opts = {}) {
  const handlers = new Map();
  const notifications = [];
  const statuses = [];
  const modelCalls = [];
  const thinkingCalls = [];
  const refreshOptions = [];
  let refreshCount = 0;
  let idleState = true;

  let activeModel = { provider: "gateway", id: "router/step-alpha", name: "Step Alpha" };
  let activeThinking =
    "initialThinking" in opts ? opts.initialThinking : "high";
  let registryModels = listModels({ agentDir }).map((m) => ({
    provider: m.provider,
    id: m.id,
    name: m.name,
  }));

  const ctx = {
    get model() {
      return activeModel;
    },
    isIdle: () => idleState,
    modelRegistry: {
      refresh(options) {
        refreshCount++;
        refreshOptions.push(options);
        const reload = () => {
          registryModels = listModels({ agentDir }).map((m) => ({
            provider: m.provider,
            id: m.id,
            name: m.name,
          }));
        };
        if (opts.asyncRefresh) return Promise.resolve().then(reload);
        reload();
      },
      getAvailable() {
        return opts.emptyAvailable ? [] : registryModels;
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
    registerCommand(name, optsObj) {
      handlers.set(`cmd:${name}`, [optsObj.handler]);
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
    setIdle: (val) => {
      idleState = val;
    },
    getActiveModel: () => activeModel,
    getActiveThinking: () => activeThinking,
    getRefreshCount: () => refreshCount,
    getRefreshOptions: () => refreshOptions,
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
      assert.ok(host.getRefreshOptions().every((options) => options?.allowNetwork === false));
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

  it("does not apply a settings default that is missing from models.json as an incomplete host model", async () => {
    const dir = createTempWorkspace();
    const host = createMockHost(dir);

    try {
      pokeStyleExtension(host.pi, { agentDir: dir });
      await host.emit("session_start");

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

      await host.emit("before_agent_start", {
        prompt: "[telegram] 继续",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });

      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/router/step-alpha",
      );
      assert.equal(host.getActiveThinking(), "high");
      assert.ok(!host.modelCalls.includes("gateway/nextgen/v2-pro"));
      assert.ok(
        !listModels({ agentDir: dir }).some((m) => m.canonicalId === "gateway/nextgen/v2-pro"),
      );
      assert.ok(
        host.statuses.some(
          ({ text }) =>
            text.includes("poke model warn") &&
            text.includes("gateway/nextgen/v2-pro") &&
            text.includes("not available") &&
            text.includes("models.json"),
        ),
      );

      await host.emit("session_shutdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("awaits an async host registry refresh before applying a newly registered default", async () => {
    const dir = createTempWorkspace();
    const host = createMockHost(dir, { asyncRefresh: true });

    try {
      pokeStyleExtension(host.pi, { agentDir: dir });
      await host.emit("session_start");

      writeFileSync(
        join(dir, "models.json"),
        JSON.stringify(
          {
            providers: {
              gateway: {
                models: [
                  { id: "router/step-alpha", name: "Step Alpha", reasoning: true },
                  { id: "nextgen/v2-pro", name: "NextGen V2 Pro", reasoning: true },
                ],
              },
            },
          },
          null,
          2,
        ) + "\n",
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

      await host.emit("before_agent_start", {
        prompt: "[telegram] 继续",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });

      assert.ok(host.getRefreshCount() >= 1);
      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/nextgen/v2-pro",
      );
      assert.equal(host.getActiveThinking(), "max");
      assert.ok(host.modelCalls.includes("gateway/nextgen/v2-pro"));

      await host.emit("session_shutdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the current model when the host registry reports that no models are available", async () => {
    const dir = createTempWorkspace();
    const host = createMockHost(dir, { emptyAvailable: true });

    try {
      pokeStyleExtension(host.pi, { agentDir: dir });
      await host.emit("session_start");

      writeFileSync(
        join(dir, "models.json"),
        JSON.stringify(
          {
            providers: {
              gateway: {
                models: [
                  { id: "router/step-alpha", name: "Step Alpha", reasoning: true },
                  { id: "nextgen/v2-pro", name: "NextGen V2 Pro", reasoning: true },
                ],
              },
            },
          },
          null,
          2,
        ) + "\n",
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

      await host.emit("before_agent_start", {
        prompt: "[telegram] 继续",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });

      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/router/step-alpha",
      );
      assert.equal(host.getActiveThinking(), "high");
      assert.ok(!host.modelCalls.includes("gateway/nextgen/v2-pro"));
      assert.ok(
        host.statuses.some(
          ({ text }) =>
            text.includes("poke model warn") &&
            text.includes("not available in the host registry"),
        ),
      );

      await host.emit("session_shutdown");
    } finally {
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

  it("preserves security whitelists and settings.json packages when disk JSON is malformed (P1-1)", async () => {
    const dir = createTempWorkspace();
    const host = createMockHost(dir);

    try {
      pokeStyleExtension(host.pi, { agentDir: dir });
      await host.emit("session_start");

      await patchPokeConfig(
        {
          onebot: {
            allowedUsers: ["10001"],
            allowedGroups: ["80001"],
          },
        },
        { agentDir: dir },
      );

      writeFileSync(join(dir, "poke-style.json"), '{ "enabled": true, }\n', "utf8");

      const reloadCheck = loadConfigSync(dir);
      assert.ok(reloadCheck.parseError);
      assert.deepEqual(reloadCheck.config.onebot.allowedUsers, ["10001"]);
      assert.deepEqual(reloadCheck.config.onebot.allowedGroups, ["80001"]);

      await assert.rejects(
        () => patchPokeConfig({ terminalBubbles: false }, { agentDir: dir }),
        /Malformed JSON/,
      );
      assert.equal(readFileSync(join(dir, "poke-style.json"), "utf8"), '{ "enabled": true, }\n');

      writeFileSync(join(dir, "settings.json"), '{ "packages": ["/tmp/pkg-a"], ', "utf8");
      await assert.rejects(
        () =>
          writeHostModelDefaults(
            { provider: "gateway", id: "omni-mini", thinking: "low" },
            dir,
          ),
        /Malformed JSON/,
      );
      assert.ok(readFileSync(join(dir, "settings.json"), "utf8").includes("/tmp/pkg-a"));

      await host.emit("session_shutdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("propagates in-process saveConfig & deletePersona scope cleanup to live instances and isolates multiple agentDirs (P1-2)", async () => {
    const dirA = createTempWorkspace();
    const dirB = createTempWorkspace();
    const hostA = createMockHost(dirA);
    const hostB = createMockHost(dirB);

    try {
      pokeStyleExtension(hostA.pi, { agentDir: dirA });
      pokeStyleExtension(hostB.pi, { agentDir: dirB });
      await hostA.emit("session_start");
      await hostB.emit("session_start");

      const { persona } = await upsertPersona(
        {
          id: "temp-role",
          displayName: "Temp Role",
          body: "Short custom role.",
        },
        { activate: true, agentDir: dirA },
      );
      assert.equal(persona.id, "temp-role");
      await patchPokeConfig(
        { persona: "temp-role", bubbles: false },
        { scope: "onebot:group:3001", agentDir: dirA },
      );

      assert.equal(getControlSnapshot({ agentDir: dirB }).config.persona, "perlica");

      const del = await deletePersona("temp-role", { agentDir: dirA });
      assert.equal(del.deleted, true);
      assert.equal(del.snapshot.config.persona, null);
      assert.equal(del.snapshot.config.scopes?.["onebot:group:3001"]?.persona, undefined);
      assert.equal(del.snapshot.config.scopes?.["onebot:group:3001"]?.bubbles, false);

      await saveConfig(
        {
          ...del.snapshot.config,
          persona: "perlica",
          terminalBubbles: false,
        },
        dirA,
      );
      const refreshedLive = getControlSnapshot({ agentDir: dirA });
      assert.equal(refreshedLive.config.persona, "perlica");
      assert.equal(refreshedLive.config.terminalBubbles, false);

      await hostA.emit("session_shutdown");
      await hostB.emit("session_shutdown");
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("blocks mid-turn input model hijacking and preserves armed scoped multi-bubble replies across agent_settled (P1-3)", async () => {
    const dir = createTempWorkspace();
    const host = createMockHost(dir);
    const origFetch = globalThis.fetch;
    const sentTexts = [];

    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.includes("/sendMessage")) {
        const body = JSON.parse(init.body);
        sentTexts.push(body.text);
        return new Response(
          JSON.stringify({ ok: true, result: { message_id: sentTexts.length } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    try {
      pokeStyleExtension(host.pi, { agentDir: dir });
      await host.emit("session_start");

      await patchPokeConfig({ telegram: { bubbles: false } }, { agentDir: dir });
      await patchPokeConfig({ bubbles: true }, { scope: "telegram:default", agentDir: dir });
      await patchPokeConfig(
        { model: "gateway/auto/flash-lite:low" },
        { scope: "onebot:group:*", agentDir: dir },
      );

      host.setIdle(false);
      await host.emit("before_agent_start", {
        prompt: "[telegram] 先查下进度",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });
      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/router/step-alpha",
      );
      assert.equal(host.getActiveThinking(), "high");

      await host.emit("input", {
        text: "[onebot|group=7001|user=99] 插队消息",
      });
      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/router/step-alpha",
      );
      assert.equal(host.getActiveThinking(), "high");

      const multiBubbleText = "第一条短句\n\n第二条短句";
      await host.emit("message_end", {
        message: {
          role: "assistant",
          stopReason: "endTurn",
          content: [{ type: "text", text: multiBubbleText }],
        },
      });
      await host.emit("agent_end");
      host.setIdle(true);
      await host.emit("agent_settled");

      await globalThis.fetch("https://api.telegram.org/botTEST_TOKEN/sendMessage", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: 12345, text: multiBubbleText }),
      });

      assert.deepEqual(sentTexts, ["第一条短句", "第二条短句"]);

      const snap = getControlSnapshot({ agentDir: dir });
      assert.equal(snap.lastScopeKey, "telegram:default");
      await host.runPokeCmd("status");
      assert.match(host.notifications.at(-1).msg, /last scope: telegram:default/);

      await host.emit("session_shutdown");
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restores undefined baseline thinking to off and binds built-in persona models without shadowing persona markdown (P2-4)", async () => {
    const dir = createTempWorkspace({ omitThinkingDefault: true });
    const host = createMockHost(dir, { initialThinking: undefined });

    try {
      pokeStyleExtension(host.pi, { agentDir: dir });
      await host.emit("session_start");

      await patchPokeConfig(
        { model: "gateway/auto/flash-lite:low" },
        { scope: "onebot:group:1", agentDir: dir },
      );

      await host.emit("before_agent_start", {
        prompt: "[onebot|group=1|user=2] hi",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });
      assert.equal(host.getActiveThinking(), "low");

      await host.emit("before_agent_start", {
        prompt: "[telegram] 回到默认",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });
      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/router/step-alpha",
      );
      assert.equal(host.getActiveThinking(), "off");

      await switchModel("omni-mini:medium", { persona: "perlica", agentDir: dir });
      assert.equal(existsSync(join(userPersonasDir(dir), "perlica.md")), false);
      const snapBound = getControlSnapshot({ agentDir: dir });
      assert.equal(snapBound.activePersona?.source, "builtin");
      assert.equal(snapBound.activePersona?.model, "gateway/omni-mini");
      assert.equal(snapBound.activePersona?.thinking, "medium");

      await host.emit("before_agent_start", {
        prompt: "[telegram] 测试内置人格模型",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });
      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/omni-mini",
      );
      assert.equal(host.getActiveThinking(), "medium");

      await switchModel("clear", { persona: "perlica", agentDir: dir });
      assert.equal(existsSync(join(userPersonasDir(dir), "perlica.md")), false);
      const snapCleared = getControlSnapshot({ agentDir: dir });
      assert.equal(snapCleared.activePersona?.model, undefined);
      assert.equal(snapCleared.config.personaModels, undefined);

      await host.emit("session_shutdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates offline patchModuleConfig & poke-ctl aliases and serializes concurrent async writes without lost updates (P2-5 & P2-6)", async () => {
    const dir = createTempWorkspace();
    try {
      await Promise.all([
        patchPokeConfig({ bubbles: false }, { scope: "onebot:group:1", agentDir: dir }),
        patchPokeConfig({ steer: false }, { scope: "onebot:group:2", agentDir: dir }),
        patchPokeConfig({ slowAck: false }, { scope: "onebot:group:3", agentDir: dir }),
      ]);
      const snap = getControlSnapshot({ agentDir: dir });
      assert.equal(snap.config.scopes?.["onebot:group:1"]?.bubbles, false);
      assert.equal(snap.config.scopes?.["onebot:group:2"]?.steer, false);
      assert.equal(snap.config.scopes?.["onebot:group:3"]?.slowAck, false);

      await assert.rejects(
        () => patchModuleConfig("memewiki", { unknownField: 1 }, { agentDir: dir }),
        /Unknown memewiki config field/,
      );

      execFileSync(
        process.execPath,
        [
          "--experimental-strip-types",
          CLI_PATH,
          "module",
          "memewiki",
          "spice=75",
          "max=9",
          "auto=off",
          "--agent-dir",
          dir,
        ],
        { encoding: "utf8" },
      );
      let memeDisk = JSON.parse(readFileSync(join(dir, "memewiki.json"), "utf8"));
      assert.equal(memeDisk.spiceEnabled, true);
      assert.equal(memeDisk.spiceLevel, 75);
      assert.equal(memeDisk.maxInject, 5);
      assert.equal(memeDisk.autoPrefetch, false);

      execFileSync(
        process.execPath,
        [
          "--experimental-strip-types",
          CLI_PATH,
          "module",
          "memewiki",
          "spice=off",
          "--agent-dir",
          dir,
        ],
        { encoding: "utf8" },
      );
      memeDisk = JSON.parse(readFileSync(join(dir, "memewiki.json"), "utf8"));
      assert.equal(memeDisk.spiceEnabled, false);
      assert.equal("spice" in memeDisk, false);

      execFileSync(
        process.execPath,
        [
          "--experimental-strip-types",
          CLI_PATH,
          "scope",
          "set",
          "onebot:group:1",
          "model=gateway/omni-mini:low",
          "--agent-dir",
          dir,
        ],
        { encoding: "utf8" },
      );
      assert.equal(
        getControlSnapshot({ agentDir: dir }).config.scopes?.["onebot:group:1"]?.model,
        "gateway/omni-mini:low",
      );

      execFileSync(
        process.execPath,
        [
          "--experimental-strip-types",
          CLI_PATH,
          "scope",
          "set",
          "onebot:group:1",
          "model=clear",
          "--agent-dir",
          dir,
        ],
        { encoding: "utf8" },
      );
      assert.equal(
        getControlSnapshot({ agentDir: dir }).config.scopes?.["onebot:group:1"]?.model,
        undefined,
      );

      await patchModuleConfig(
        "memewiki",
        { enabled: false, maxInject: 1 },
        { scope: "web:group:*", agentDir: dir },
      );
      const offlineScopedSnap = getControlSnapshot({
        scope: "web:group:lobby",
        agentDir: dir,
      });
      assert.equal(offlineScopedSnap.modules.memewiki.effective.enabled, false);
      assert.equal(offlineScopedSnap.modules.memewiki.effective.maxInject, 1);
      assert.equal(offlineScopedSnap.modules.moegirl.effective.enabled, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("awaits async registry refresh across /poke model, /poke scope set, and non-persisted busy model staging", async () => {
    const dir = createTempWorkspace();
    const host = createMockHost(dir, { asyncRefresh: true });

    try {
      pokeStyleExtension(host.pi, { agentDir: dir });
      await host.emit("session_start");

      writeFileSync(
        join(dir, "models.json"),
        JSON.stringify(
          {
            providers: {
              gateway: {
                models: [
                  { id: "router/step-alpha", name: "Step Alpha", reasoning: true },
                  { id: "auto/flash-lite", name: "Flash Lite", reasoning: true },
                  { id: "nextgen/v2-pro", name: "NextGen V2 Pro", reasoning: true },
                ],
              },
            },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );

      await host.runPokeCmd("model list");
      assert.match(host.notifications.at(-1).msg, /gateway\/nextgen\/v2-pro/);

      await host.runPokeCmd("model nextgen/v2-pro:low --scope telegram:dm|88");
      assert.equal(
        getControlSnapshot({ scope: "telegram:dm|88", agentDir: dir }).effective.model,
        "gateway/nextgen/v2-pro:low",
      );

      writeFileSync(
        join(dir, "models.json"),
        JSON.stringify(
          {
            providers: {
              gateway: {
                models: [
                  { id: "router/step-alpha", name: "Step Alpha", reasoning: true },
                  { id: "auto/flash-lite", name: "Flash Lite", reasoning: true },
                  { id: "nextgen/v2-pro", name: "NextGen V2 Pro", reasoning: true },
                  { id: "nextgen/v3-ultra", name: "NextGen V3 Ultra", reasoning: true },
                ],
              },
            },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );

      await host.runPokeCmd("scope set onebot:group:88 model=nextgen/v3-ultra:medium");
      assert.equal(
        getControlSnapshot({ scope: "onebot:group:88", agentDir: dir }).effective.model,
        "gateway/nextgen/v3-ultra:medium",
      );

      host.setIdle(false);
      await switchModel("nextgen/v2-pro:max", {
        persistDefault: false,
        agentDir: dir,
      });
      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/router/step-alpha",
      );
      assert.equal(readHostModelDefaults(dir).canonicalId, "gateway/router/step-alpha");

      host.setIdle(true);
      await host.emit("before_agent_start", {
        prompt: "[telegram|dm|42] 应用暂存模型",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });
      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/nextgen/v2-pro",
      );
      assert.equal(host.getActiveThinking(), "max");

      await host.emit("session_shutdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("surfaces startup model warnings across turn lifecycle and self-heals when models.json adds the missing default", async () => {
    const dir = createTempWorkspace();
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
    const host = createMockHost(dir, { asyncRefresh: true });

    try {
      pokeStyleExtension(host.pi, { agentDir: dir });
      await host.emit("session_start");

      assert.match(host.statuses.at(-1).text, /poke model warn: .*gateway\/nextgen\/v2-pro/);
      assert.match(
        getControlSnapshot({ agentDir: dir }).model.warning ?? "",
        /gateway\/nextgen\/v2-pro/,
      );

      await host.emit("input", { text: "[telegram] 你好" });
      await host.emit("before_agent_start", {
        prompt: "[telegram] 你好",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });
      await host.emit("message_end", {
        message: {
          role: "assistant",
          stopReason: "endTurn",
          content: [{ type: "text", text: "在呢" }],
        },
      });
      assert.match(host.statuses.at(-1).text, /poke model warn: .*gateway\/nextgen\/v2-pro/);

      writeFileSync(
        join(dir, "models.json"),
        JSON.stringify(
          {
            providers: {
              gateway: {
                models: [
                  { id: "router/step-alpha", name: "Step Alpha", reasoning: true },
                  { id: "nextgen/v2-pro", name: "NextGen V2 Pro", reasoning: true },
                ],
              },
            },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );

      await host.emit("input", { text: "[telegram] 再试一次" });
      await host.emit("before_agent_start", {
        prompt: "[telegram] 再试一次",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      });
      assert.equal(
        `${host.getActiveModel().provider}/${host.getActiveModel().id}`,
        "gateway/nextgen/v2-pro",
      );
      assert.equal(host.getActiveThinking(), "max");
      assert.equal(getControlSnapshot({ agentDir: dir }).model.warning, undefined);
      assert.equal(host.statuses.at(-1).text, "poke: perlica");

      await host.emit("session_shutdown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("guards modelsStamp across missing ctx or transient refresh errors and handles setModel rejections safely", async () => {
    const dir = createTempWorkspace();
    try {
      let currentModel = { provider: "gateway", id: "router/step-alpha", name: "Step Alpha" };
      let currentThinking = "high";
      let failNextRefresh = false;
      let failSetModelFor = "";
      let refreshCalls = 0;
      const appliedModels = [];
      let registryModels = listModels({ agentDir: dir }).map((m) => ({
        provider: m.provider,
        id: m.id,
        name: m.name,
      }));

      const ctx = {
        get model() {
          return currentModel;
        },
        modelRegistry: {
          async refresh() {
            refreshCalls++;
            if (failNextRefresh) {
              failNextRefresh = false;
              throw new Error("transient disk read failure");
            }
            registryModels = listModels({ agentDir: dir }).map((m) => ({
              provider: m.provider,
              id: m.id,
              name: m.name,
            }));
          },
          getAvailable() {
            return registryModels;
          },
        },
      };

      const router = createSessionModelRouter({
        pi: {
          async setModel(model) {
            const cid = `${model.provider}/${model.id}`;
            if (cid === failSetModelFor) {
              throw new Error(`No API key for ${cid}`);
            }
            currentModel = model;
            appliedModels.push(cid);
            return true;
          },
          getThinkingLevel: () => currentThinking,
          setThinkingLevel: (lvl) => {
            currentThinking = lvl;
          },
        },
        getAgentDir: () => dir,
      });

      await router.syncOnSessionStart(ctx);
      assert.equal(refreshCalls, 0);

      writeFileSync(
        join(dir, "models.json"),
        JSON.stringify(
          {
            providers: {
              gateway: {
                models: [
                  { id: "router/step-alpha", name: "Step Alpha", reasoning: true },
                  { id: "nextgen/v2-pro", name: "NextGen V2 Pro", reasoning: true },
                ],
              },
            },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );

      router.getAvailableModels(undefined);
      failNextRefresh = true;
      await router.refreshAvailableModels(ctx);
      assert.equal(refreshCalls, 1);

      const refreshed = await router.refreshAvailableModels(ctx);
      assert.equal(refreshCalls, 2);
      assert.ok(refreshed.some((m) => m.id === "nextgen/v2-pro"));

      failSetModelFor = "gateway/nextgen/v2-pro";
      const rejectedTurn = await router.ensureTurnModel({
        scopeModel: "gateway/nextgen/v2-pro:low",
        ctx,
      });
      assert.equal(rejectedTurn.switched, false);
      assert.equal(rejectedTurn.source, "none");
      assert.match(rejectedTurn.warning ?? "", /Host Pi rejected model "gateway\/nextgen\/v2-pro"/);
      assert.equal(router.getActiveState(ctx).overrideActive, false);
      assert.equal(currentThinking, "high");

      const unlistedRes = await router.switchGlobalModel("gateway/unregistered", ctx, {
        allowUnlisted: true,
      });
      assert.equal(unlistedRes.ok, false);
      assert.match(unlistedRes.error ?? "", /not available in the host registry/);
      assert.ok(!appliedModels.includes("gateway/unregistered"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
