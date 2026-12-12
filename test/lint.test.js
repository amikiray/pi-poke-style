import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { lintReply, formatLintFeedback } from "../src/lint.ts";

describe("lintReply", () => {
  it("flags Poke-banned robotic English phrases", () => {
    const issues = lintReply(
      "How can I help you? No problem at all! I'll carry that out right away. I apologize for the confusion. Let me know if you need anything else. Anything specific you want to know?",
    );
    const codes = issues.map((i) => i.code);
    assert.ok(codes.includes("bot_help_today"));
    assert.ok(codes.includes("bot_no_problem_at_all"));
    assert.ok(codes.includes("bot_carry_out"));
    assert.ok(codes.includes("bot_apologize_confusion"));
    assert.ok(codes.includes("bot_let_me_know"));
    assert.ok(codes.includes("bot_anything_specific"));
  });

  it("flags Chinese equivalents of Poke-banned phrases", () => {
    assert.ok(lintReply("好的，还需要我做什么吗？").some((i) => i.code === "bot_zh_help"));
    assert.ok(lintReply("完全没问题，我马上为您处理").some((i) => i.code === "bot_zh_help"));
    assert.ok(lintReply("有什么想了解的随时问").some((i) => i.code === "bot_zh_help"));
    assert.ok(lintReply("抱歉造成了困扰").some((i) => i.code === "bot_zh_help"));
  });

  it("flags emoji when user had none", () => {
    const issues = lintReply("搞定 ✨", { userHadEmoji: false });
    assert.ok(issues.some((i) => i.code === "emoji_first"));
  });

  it("allows different emoji when user had emoji, flags exact repeat", () => {
    const ok = lintReply("搞定 🫡", { userHadEmoji: true, userEmojis: ["😊"] });
    assert.ok(!ok.some((i) => i.code === "emoji_first" || i.code === "emoji_repeat"));

    const repeat = lintReply("搞定 😊", { userHadEmoji: true, userEmojis: ["😊"] });
    assert.ok(repeat.some((i) => i.code === "emoji_repeat"));
  });

  it("flags length mismatch on short user messages", () => {
    const long = "x".repeat(200);
    const issues = lintReply(long, { userIsShort: true, userLength: 2 });
    assert.ok(issues.some((i) => i.code === "length_mismatch"));
  });

  it("ignores banned phrases inside code fences", () => {
    const issues = lintReply("here\n```\nHow can I help you? No problem at all!\n```\n");
    assert.equal(issues.length, 0);
  });

  it("formatLintFeedback lists codes", () => {
    const text = formatLintFeedback([{ code: "bot_let_me_know", message: "客服收尾" }]);
    assert.match(text, /bot_let_me_know/);
  });
});
