#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lintReply } from "../src/lint.ts";
import { resolvePersona, validatePersonaMarkdown } from "../src/personas.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  let personaTarget;
  let agentDir;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--persona" && argv[i + 1]) {
      personaTarget = argv[++i];
    } else if (arg.startsWith("--persona=")) {
      personaTarget = arg.slice("--persona=".length);
    } else if (arg === "--agent-dir" && argv[i + 1]) {
      agentDir = argv[++i];
    } else if (arg.startsWith("--agent-dir=")) {
      agentDir = arg.slice("--agent-dir=".length);
    }
  }
  return { personaTarget, agentDir };
}

function runPersonaCheck(target, agentDir) {
  let filePath = resolve(target);
  if (!existsSync(filePath)) {
    const found = resolvePersona(target, { agentDir });
    if (!found) {
      console.error(`persona file or id not found: ${target}`);
      process.exit(1);
    }
    filePath = found.filePath;
  }
  const raw = readFileSync(filePath, "utf8");
  const fallbackId = basename(filePath, extname(filePath));
  const report = validatePersonaMarkdown(raw, fallbackId);
  console.log(
    `persona: ${report.id} (${report.displayName}) | cjk=${report.cjkChars} total=${report.totalChars} | file=${filePath}`,
  );
  for (const w of report.warnings) {
    console.log(`WARN: ${w}`);
  }
  for (const e of report.errors) {
    console.error(`ERROR: ${e}`);
  }
  if (!report.valid) {
    process.exit(1);
  }
  console.log("persona validation ok");
}

const { personaTarget, agentDir } = parseArgs(process.argv.slice(2));
if (personaTarget) {
  runPersonaCheck(personaTarget, agentDir);
  process.exit(0);
}

const samples = JSON.parse(readFileSync(join(root, "samples/eval-cases.json"), "utf8"));

function scoreBucket(name, texts, expectClean) {
  let failed = 0;
  for (const text of texts) {
    const issues = lintReply(text, {
      userHadEmoji: false,
      userIsShort: text.length < 20,
      userLength: text.length,
    });
    const clean = issues.length === 0;
    const ok = expectClean ? clean : !clean;
    if (!ok) {
      failed++;
      console.log(
        `FAIL [${name}] issues=${issues.map((i) => i.code).join(",") || "(none)"} :: ${text.slice(0, 80)}`,
      );
    }
  }
  return failed;
}

let failed = 0;
failed += scoreBucket("good", samples.good, true);
failed += scoreBucket("bad", samples.bad, false);

if (failed) {
  console.error(`eval failed: ${failed} case(s)`);
  process.exit(1);
}
console.log(`eval ok: ${samples.good.length} good, ${samples.bad.length} bad`);
if (samples.notes) console.log("note:", samples.notes);
