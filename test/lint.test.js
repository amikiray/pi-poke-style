import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { lintReply, formatLintFeedback } from "../src/lint.ts";

describe("lintReply", () => {
  it("flags customer-support English", () => {
    const issues = lintReply("Certainly! I'd be happy to help. Let me know if you need anything else.");
    const codes = issues.map((i) => i.code);
    assert.ok(codes.includes("bot_certainly"));
    assert.ok(codes.includes("bot_happy_to"));
    assert.ok(codes.includes("bot_let_me_know"));
  });

  it("flags Chinese support phrasing", () => {
    const issues = lintReply("好的，希望对你有帮助，还需要我做什么吗？");
    assert.ok(issues.some((i) => i.code === "bot_zh_help"));
  });

  it("flags 好问题 only with exclamation (praise form)", () => {
    assert.ok(lintReply("好问题！").some((i) => i.code === "bot_zh_great"));
    assert.ok(!lintReply("这是个好问题").some((i) => i.code === "bot_zh_great"));
    assert.ok(!lintReply("好问题吗").some((i) => i.code === "bot_zh_great"));
  });

  it("flags em dash, en dash, and triple hyphen", () => {
    assert.ok(lintReply("先这样 — 然后再看").some((i) => i.code === "em_dash"));
    assert.ok(lintReply("先这样 – 然后再看").some((i) => i.code === "em_dash"));
    assert.ok(lintReply("先这样 --- 然后再看").some((i) => i.code === "em_dash"));
  });

  it("flags emoji when user had none", () => {
    const issues = lintReply("搞定 ✨", { userHadEmoji: false });
    assert.ok(issues.some((i) => i.code === "emoji_first"));
  });

  it("allows emoji when user had emoji", () => {
    const issues = lintReply("搞定 🫡", { userHadEmoji: true });
    assert.ok(!issues.some((i) => i.code === "emoji_first"));
  });

  it("flags length mismatch on short user messages", () => {
    const long = "x".repeat(200);
    const issues = lintReply(long, { userIsShort: true, userLength: 2 });
    assert.ok(issues.some((i) => i.code === "length_mismatch"));
  });

  it("ignores banned phrases inside code fences", () => {
    const issues = lintReply("here\n```\nCertainly! I'd be happy to\n```\n");
    assert.equal(issues.length, 0);
  });

  it("formatLintFeedback lists codes", () => {
    const text = formatLintFeedback([{ code: "em_dash", message: "破折号" }]);
    assert.match(text, /em_dash/);
  });
});
