#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { lintReply } from "../src/lint.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const samples = JSON.parse(readFileSync(join(root, "samples/eval-cases.json"), "utf8"));

function scoreBucket(name, texts, expectClean) {
  let failed = 0;
  for (const text of texts) {
    const issues = lintReply(text, { userHadEmoji: false, userIsShort: text.length < 20, userLength: text.length });
    const clean = issues.length === 0;
    const ok = expectClean ? clean : !clean;
    if (!ok) {
      failed++;
      console.log(`FAIL [${name}] issues=${issues.map((i) => i.code).join(",") || "(none)"} :: ${text.slice(0, 80)}`);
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
