#!/usr/bin/env node
/**
 * Load pi-poke-style against a Pi-faithful before_agent_start runner
 * (mirrors ExtensionRunner.emitBeforeAgentStart + buildSystemPrompt from 1.9.1)
 * together with a stub of badlogic/pi-telegram's forceSystemPrompt suffix.
 * Verifies both load orders, and /poke off in both orders.
 */
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const spRel = "@earendil-works/pi-coding-agent/dist/core/system-prompt.js";
const spCandidates = [
  join(root, "node_modules", spRel),
  join("/opt/homebrew/lib/node_modules", spRel),
  join("/usr/local/lib/node_modules", spRel),
];
const spPath = spCandidates.find((p) => existsSync(p)) ?? spCandidates[0];
const sp = await import(pathToFileURL(spPath).href);

const TG_SUFFIX = "\n\nTelegram bridge extension is active.\n- Messages prefixed with [telegram].";

/** Faithful subset of ExtensionRunner.emitBeforeAgentStart (Pi 1.9.1). */
async function emitBeforeAgentStart(handlers, trigger, baseOptions) {
  const currentOptions = sp.normalizeBuildSystemPromptOptions(baseOptions);
  const render = () => sp.buildSystemPrompt(currentOptions);
  const messages = [];
  for (const handler of handlers) {
    const event = {
      ...trigger,
      type: "before_agent_start",
      get systemPrompt() {
        return render();
      },
      systemPromptOptions: currentOptions,
    };
    const result = await handler(event, {});
    if (result?.message) messages.push(result.message);
    if (result?.systemPrompt !== undefined) {
      currentOptions.forceSystemPrompt = result.systemPrompt;
    }
  }
  return { messages, systemPromptOptions: currentOptions, text: sp.buildSystemPrompt(currentOptions) };
}

function telegramHandler() {
  return async (event) => {
    const prompt = "prompt" in event ? event.prompt : undefined;
    const fromTg = typeof prompt === "string" && prompt.trimStart().startsWith("[telegram]");
    const suffix = fromTg ? `${TG_SUFFIX}\n- The current user message came from Telegram.` : TG_SUFFIX;
    // Upstream bug: throws if prompt is undefined — we mirror the return shape only when safe,
    // but also exercise custom turns without prompt for poke's resilience.
    return { systemPrompt: event.systemPrompt + suffix };
  };
}

async function loadPoke(agentDir) {
  process.env.PI_CODING_AGENT_DIR = agentDir;
  // Bust module cache so each scenario gets a fresh factory closure if needed.
  const mod = await import(pathToFileURL(join(root, "src/index.ts")).href + `?t=${agentDir}`);
  const handlers = new Map();
  const pi = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    registerCommand(name, opts) {
      handlers.set(`cmd:${name}`, [opts.handler]);
    },
    registerMarkdownTransformer() {},
  };
  await mod.default(pi);
  const ctx = {
    ui: { notify() {}, setStatus() {} },
  };
  for (const h of handlers.get("session_start") || []) await h({}, ctx);
  return { handlers, ctx };
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const baseOpts = { cwd: "/tmp", sections: {} };

// --- order: poke then telegram ---
{
  const agentDir = mkdtempSync(join(tmpdir(), "poke-order-"));
  const { handlers, ctx } = await loadPoke(agentDir);
  const pokeH = handlers.get("before_agent_start");
  const ordered = [...pokeH, telegramHandler()];
  const { text } = await emitBeforeAgentStart(
    ordered,
    { messageType: "user", prompt: "[telegram] 嗨" },
    baseOpts,
  );
  assert(text.includes("poke_style") || text.includes("Poke Style") || text.includes("Never output preamble or postamble"), "poke→tg: style missing");
  assert(text.includes("Telegram bridge"), "poke→tg: telegram suffix missing");
  console.log("ok order poke→telegram: style + telegram both present");

  for (const h of handlers.get("cmd:poke") || []) await h("off", ctx);
  const { text: offText } = await emitBeforeAgentStart(
    [...handlers.get("before_agent_start"), telegramHandler()],
    { messageType: "user", prompt: "[telegram] 嗨" },
    { cwd: agentDir, sections: { poke_style: "STALE" } },
  );
  assert(!offText.includes("STALE"), "poke→tg off: stale section should not remain under force");
  // When disabled, section deleted before telegram forces; forced prompt should not include our poke block marker from a prior enable in this fresh options...
  assert(!/<poke_style>/.test(offText), "poke→tg off: no poke_style tag");
  console.log("ok order poke→telegram with /poke off");
  rmSync(agentDir, { recursive: true, force: true });
}

// --- order: telegram then poke ---
{
  const agentDir = mkdtempSync(join(tmpdir(), "poke-order-"));
  const { handlers, ctx } = await loadPoke(agentDir);
  const ordered = [telegramHandler(), ...handlers.get("before_agent_start")];
  const { text } = await emitBeforeAgentStart(
    ordered,
    { messageType: "user", prompt: "[telegram] yo" },
    { cwd: agentDir, sections: {} },
  );
  assert(/<poke_style>/.test(text) && text.includes("Never output preamble or postamble"), "tg→poke: style missing");
  assert(text.includes("Telegram bridge"), "tg→poke: telegram suffix missing");
  console.log("ok order telegram→poke: style appended onto forceSystemPrompt");

  for (const h of handlers.get("cmd:poke") || []) await h("off", ctx);
  const { text: offText } = await emitBeforeAgentStart(
    [telegramHandler(), ...handlers.get("before_agent_start")],
    { messageType: "user", prompt: "hi" },
    { cwd: agentDir, sections: {} },
  );
  assert(!/<poke_style>/.test(offText), "tg→poke off: no poke_style tag");
  console.log("ok order telegram→poke with /poke off");
  rmSync(agentDir, { recursive: true, force: true });
}

// --- custom turn without prompt (must not throw) ---
{
  const agentDir = mkdtempSync(join(tmpdir(), "poke-order-"));
  const { handlers } = await loadPoke(agentDir);
  const ordered = [telegramHandlerSafe(), ...handlers.get("before_agent_start")];
  function telegramHandlerSafe() {
    return async (event) => {
      // Simulate what happens if upstream is fixed OR if prompt missing — poke must tolerate.
      const prompt = "prompt" in event ? event.prompt : undefined;
      const suffix = TG_SUFFIX;
      return { systemPrompt: event.systemPrompt + suffix };
    };
  }
  const { text } = await emitBeforeAgentStart(
    ordered,
    { messageType: "custom" }, // no prompt field
    { cwd: agentDir, sections: {} },
  );
  assert(text.includes("Telegram bridge"), "custom turn: telegram ok");
  assert(/<poke_style>/.test(text) && text.includes("Never output preamble or postamble"), "custom turn: poke style ok");
  console.log("ok custom turn without prompt");
  rmSync(agentDir, { recursive: true, force: true });
}

console.log("harness-load-order ok");
