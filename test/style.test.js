import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildStyleSection, featuresFromPrompt, isTelegramPrompt, loadStyleGuide } from "../src/style.ts";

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
      previousIssues: [{ code: "bot_let_me_know", message: "客服收尾" }],
    });
    assert.match(withPerlica, /<persona name="Perlica \(佩丽卡\)">/);
    assert.ok(withPerlica.includes("Endfield Industries"));
    assert.ok(withPerlica.indexOf("<persona") < withPerlica.indexOf("# Poke Style"));
    assert.match(withPerlica, /Telegram delivery/);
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

  it("detects telegram prefix", () => {
    assert.equal(isTelegramPrompt("[telegram] hi"), true);
    assert.equal(isTelegramPrompt("hi"), false);
  });
});
