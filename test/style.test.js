import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildStyleSection,
  extractTelegramTime,
  featuresFromPrompt,
  formatLocalTimeContext,
  isTelegramPrompt,
  loadStyleGuide,
  stripTelegramEnvelope,
} from "../src/style.ts";

describe("style section", () => {
  it("keeps poke-style.md pure Poke with zero character lore", () => {
    const guide = loadStyleGuide();
    assert.ok(guide.includes("Never output preamble or postamble."));
    assert.ok(guide.includes("never repeat what the user says directly back at them"));
    assert.ok(guide.includes("single, unified entity"));
    assert.ok(!guide.includes("Perlica"));
    assert.ok(!guide.includes("佩丽卡"));
    assert.ok(!guide.includes("not just X, but Y"));
    assert.ok(!guide.includes("em dashes"));
    assert.ok(!guide.includes("send_message_to_agent"));
    assert.ok(!guide.includes("display_draft"));
    assert.ok(!guide.includes("react_to_message"));
  });

  it("composes external persona layer before pure Poke style", () => {
    const withPerlica = buildStyleSection({
      persona: "perlica",
      features: featuresFromPrompt("嗨"),
      telegram: true,
      localTime: "2026-12-12 23:14 (Saturday, late night / 深夜)",
      previousIssues: [{ code: "bot_let_me_know", message: "客服收尾" }],
    });
    assert.match(withPerlica, /<persona name="Perlica \(佩丽卡\)">/);
    assert.ok(withPerlica.includes("Endfield Industries"));
    assert.ok(withPerlica.indexOf("<persona") < withPerlica.indexOf("# Poke Style"));
    assert.match(withPerlica, /Current local time: 2026-12-12 23:14/);
    assert.match(withPerlica, /Telegram delivery/);
    assert.match(withPerlica, /without reading `telegram-bridge`/);
    assert.match(withPerlica, /bot_let_me_know/);
    assert.match(withPerlica, /greeting/i);
    assert.ok(!withPerlica.includes("## Examples"));
  });

  it("supports pure Poke mode when persona is null or none", () => {
    const purePoke = buildStyleSection({
      persona: null,
      features: featuresFromPrompt("yo"),
    });
    assert.ok(!purePoke.includes("<persona "));
    assert.ok(!purePoke.includes("</persona>"));
    assert.ok(!purePoke.includes("Perlica"));
    assert.ok(purePoke.includes("Never output preamble or postamble."));
  });

  it("detects standard and attributed telegram prefixes", () => {
    assert.equal(isTelegramPrompt("[telegram] hi"), true);
    assert.equal(isTelegramPrompt("  [telegram|thread:work|from-thread:ops] hi"), true);
    assert.equal(isTelegramPrompt("[telegram_attach] hi"), false);
    assert.equal(isTelegramPrompt("hi"), false);
  });

  it("strips pi-telegram metadata trailers so features reflect user text only", () => {
    const prompt = "[telegram] 你好\n\n[time] 2026-12-12 23:14:48 Asia/Hong_Kong";
    assert.equal(stripTelegramEnvelope(prompt), "你好");
    const f = featuresFromPrompt(prompt);
    assert.ok(f);
    assert.equal(f.text, "你好");
    assert.equal(f.length, 2);
    assert.equal(f.languageHint, "zh");
    assert.equal(f.isShort, true);
    assert.equal(f.isGreeting, true);
  });

  it("strips folded aborted-turn history, replies, attachments, and attributed headers", () => {
    const folded = [
      "[telegram|thread:main]",
      "",
      "Earlier Telegram messages arrived after an aborted turn. Treat them as prior user messages, in order:",
      "",
      "1. earlier long text in English with LOTS of words",
      "",
      "Current Telegram message:",
      "今天中午吃什么",
      "",
      "[reply|from:bot] 旧回复",
      "",
      "[attachments] /tmp/tg",
      "- /photo-1.jpg",
      "",
      "[time] 2026-12-12 23:15:35 Asia/Hong_Kong",
    ].join("\n");

    assert.equal(stripTelegramEnvelope(folded), "今天中午吃什么");
    const f = featuresFromPrompt(folded);
    assert.ok(f);
    assert.equal(f.languageHint, "zh");
    assert.equal(f.isShort, true);

    assert.equal(
      featuresFromPrompt("[telegram]\n\n[attachments] /tmp/tg\n- /a.jpg\n\n[time] 2026-12-12 23:15:35 Asia/Hong_Kong"),
      undefined,
    );
    assert.equal(featuresFromPrompt("[telegram] _\n\n[reply|from:bot] quoted"), undefined);
  });

  it("extracts telegram [time], preserves timezone internally, and hides city IANA names from prompt text", () => {
    const promptWithTime = "[telegram] 你好\n\n[time] 2026-12-13 00:07:14 Asia/Hong_Kong";
    const parsed = extractTelegramTime(promptWithTime);
    assert.deepEqual(parsed, {
      date: "2026-12-13",
      hour: 0,
      minute: 7,
      timeZone: "Asia/Hong_Kong",
    });

    const turn1 = formatLocalTimeContext({ prompt: promptWithTime });
    assert.equal(turn1.timeZone, "Asia/Hong_Kong");
    assert.equal(turn1.line, "2026-12-13 00:07 (Sunday, late night / 深夜)");
    assert.ok(!turn1.line.includes("Hong_Kong"));

    const turn2 = formatLocalTimeContext({
      prompt: "[telegram] 今天中午吃什么",
      now: new Date("2026-12-12T16:08:00Z"),
      timeZone: turn1.timeZone,
    });
    assert.equal(turn2.line, "2026-12-13 00:08 (Sunday, late night / 深夜)");
    assert.equal(turn2.bucketLine, "2026-12-13 00:00–00:59 (Sunday, late night / 深夜)");
  });

  it("keeps <poke_style> byte-identical across consecutive turns in the same hour and length tier for KV cache stability", () => {
    const p1 = "[telegram] 吐槽一下\n\n[time] 2026-12-13 14:12:05 Asia/Hong_Kong";
    const p2 = "[telegram] 有点尬\n\n[time] 2026-12-13 14:38:49 Asia/Hong_Kong";

    const t1 = formatLocalTimeContext({ prompt: p1 });
    const t2 = formatLocalTimeContext({ prompt: p2 });
    assert.equal(t1.bucketLine, t2.bucketLine);

    const s1 = buildStyleSection({
      persona: "perlica",
      features: featuresFromPrompt(p1),
      recentReplies: ["阿姨教育的好。"],
      platform: "telegram",
      localTime: t1.bucketLine,
    });
    const s2 = buildStyleSection({
      persona: "perlica",
      features: featuresFromPrompt(p2),
      recentReplies: ["阿姨教育的好。", "有点亏，下次多放几个。"],
      platform: "telegram",
      localTime: t2.bucketLine,
    });
    assert.equal(s1, s2);
    assert.ok(!s2.includes("Recent phrasing you already used"));

    const sWithRepeat = buildStyleSection({
      persona: "perlica",
      features: featuresFromPrompt(p2),
      previousIssues: [{ code: "self_repeat", message: "复用了句式" }],
      recentReplies: ["阿姨教育的好。", "有点亏，下次多放几个。"],
      platform: "telegram",
      localTime: t2.bucketLine,
    });
    assert.match(sWithRepeat, /Recent phrasing you already used/);
  });
});
