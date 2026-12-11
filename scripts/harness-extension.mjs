#!/usr/bin/env node
/**
 * Load the extension factory against a fake ExtensionAPI and simulate
 * before_agent_start / message_end / command handlers without a model.
 */
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const agentDir = mkdtempSync(join(tmpdir(), "poke-style-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const mod = await import(pathToFileURL(join(root, "src/index.ts")).href);
const factory = mod.default;

const handlers = new Map();
let transformer = null;
const notifications = [];
const statuses = [];

const pi = {
  on(event, handler) {
    if (!handlers.has(event)) handlers.set(event, []);
    handlers.get(event).push(handler);
  },
  registerCommand(name, opts) {
    handlers.set(`cmd:${name}`, [opts.handler]);
  },
  registerMarkdownTransformer(fn) {
    transformer = fn;
  },
};

const ctx = {
  ui: {
    notify: (msg, level) => notifications.push({ msg, level }),
    setStatus: (id, text) => statuses.push({ id, text }),
  },
  isProjectTrusted: () => true,
};

await factory(pi);

// session_start
for (const h of handlers.get("session_start") || []) await h({}, ctx);

// before_agent_start with short Chinese greeting
const event = {
  messageType: "user",
  prompt: "嗨",
  systemPrompt: "You are Pi.",
  systemPromptOptions: { sections: {} },
};
for (const h of handlers.get("before_agent_start") || []) await h(event, ctx);

if (!event.systemPromptOptions.sections.poke_style) {
  throw new Error("poke_style section was not injected");
}
if (!/greeting/i.test(event.systemPromptOptions.sections.poke_style)) {
  throw new Error("expected greeting hint in style section");
}
if (!/Poke-inspired|coding agent|客服/.test(event.systemPromptOptions.sections.poke_style)) {
  throw new Error("style guide missing from section");
}

// message_end with bad reply
const badMsg = {
  role: "assistant",
  content: [{ type: "text", text: "Certainly! Let me know if you need anything else." }],
};
for (const h of handlers.get("message_end") || []) await h({ message: badMsg }, ctx);

// next before_agent_start should include lint feedback
const event2 = {
  messageType: "user",
  prompt: "继续",
  systemPrompt: "You are Pi.",
  systemPromptOptions: { sections: {} },
};
for (const h of handlers.get("before_agent_start") || []) await h(event2, ctx);
if (!/bot_certainly|Style feedback/.test(event2.systemPromptOptions.sections.poke_style)) {
  throw new Error("expected lint feedback on next turn");
}

// /poke off
for (const h of handlers.get("cmd:poke") || []) await h("off", ctx);
const event3 = {
  messageType: "user",
  prompt: "嗨",
  systemPrompt: "You are Pi.",
  systemPromptOptions: { sections: { poke_style: "stale" } },
};
for (const h of handlers.get("before_agent_start") || []) await h(event3, ctx);
if (event3.systemPromptOptions.sections.poke_style) {
  throw new Error("poke_style should be removed when disabled");
}

// telegram prompt note
for (const h of handlers.get("cmd:poke") || []) await h("on", ctx);
const event4 = {
  messageType: "user",
  prompt: "[telegram] yo",
  systemPrompt: "You are Pi.",
  systemPromptOptions: { sections: {} },
};
for (const h of handlers.get("before_agent_start") || []) await h(event4, ctx);
if (!/Telegram delivery/.test(event4.systemPromptOptions.sections.poke_style)) {
  throw new Error("expected telegram delivery notes");
}

if (!transformer) throw new Error("markdown transformer not registered");
const shown = transformer("a\n\nb", { messageType: "assistant", isStreaming: false });
if (!shown.includes("····")) throw new Error("terminal bubbles not applied");

console.log("harness ok");
console.log("- injected style section");
console.log("- lint feedback carried to next turn");
console.log("- /poke off clears section");
console.log("- telegram prompt gets delivery notes");
console.log("- terminal bubble transformer works");
console.log("- notifications:", notifications.map((n) => n.msg).join(" | "));

rmSync(agentDir, { recursive: true, force: true });
