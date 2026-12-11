import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildStyleSection, featuresFromPrompt, isTelegramPrompt } from "../src/style.ts";
import { loadStyleGuide } from "../src/style.ts";

describe("style section", () => {
  it("loads style guide", () => {
    const guide = loadStyleGuide();
    assert.ok(guide.includes("Poke-inspired") || guide.includes("coding agent"));
    assert.ok(!guide.includes("send_message_to_agent")); // not a verbatim leak dump
  });

  it("builds section with telegram notes", () => {
    const section = buildStyleSection({
      features: featuresFromPrompt("嗨"),
      telegram: true,
      previousIssues: [{ code: "em_dash", message: "破折号" }],
    });
    assert.match(section, /Telegram delivery/);
    assert.match(section, /em_dash/);
    assert.match(section, /greeting/i);
  });

  it("detects telegram prefix", () => {
    assert.equal(isTelegramPrompt("[telegram] hi"), true);
    assert.equal(isTelegramPrompt("hi"), false);
  });
});
