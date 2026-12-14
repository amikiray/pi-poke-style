import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BUBBLE_PAUSE_MS,
  PLAIN_PUSH_CAPABILITIES,
  deliverBubbles,
  pickAckPhrase,
  planBubbleDelivery,
  splitReplyBubbles,
} from "../src/delivery-core.ts";
import { TELEGRAM_CAPABILITIES, createTelegramMessageSink } from "../src/platforms/telegram.ts";

describe("delivery-core", () => {
  it("splits replies into separate bubbles", () => {
    assert.deepEqual(splitReplyBubbles("a\n\nb\n\nc"), ["a", "b", "c"]);
  });

  it("plans a pause before every bubble for plain push", () => {
    const plan = planBubbleDelivery(["one", "two"]);
    assert.equal(BUBBLE_PAUSE_MS, 450);
    assert.deepEqual(plan, [
      { text: "one", pauseBeforeMs: 450 },
      { text: "two", pauseBeforeMs: 450 },
    ]);
    assert.equal(PLAIN_PUSH_CAPABILITIES.drafts, false);
    assert.equal(PLAIN_PUSH_CAPABILITIES.typingIndicator, false);
  });

  it("delivers one HTTP message per bubble with pauses and no drafts on plain push", async () => {
    const sent = [];
    const sleeps = [];
    await deliverBubbles(
      {
        async sendMessage(text) {
          sent.push(text);
        },
        async showDraft() {
          throw new Error("plain push must not call showDraft");
        },
      },
      ["第一句", "第二句"],
      {
        capabilities: PLAIN_PUSH_CAPABILITIES,
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
        revealPrefixes: () => ["…"], // would be illegal; must not run
      },
    );
    assert.deepEqual(sent, ["第一句", "第二句"]);
    assert.deepEqual(sleeps, [450, 450]);
  });

  it("may reveal drafts only when the platform advertises drafts", async () => {
    const drafts = [];
    const sent = [];
    await deliverBubbles(
      {
        async sendMessage(text) {
          sent.push(text);
        },
        async showDraft(text) {
          drafts.push(text);
          return true;
        },
      },
      ["你好世界"],
      {
        capabilities: TELEGRAM_CAPABILITIES,
        sleepFn: async () => {},
        revealPrefixes: (b) => [b.slice(0, 2), b],
        revealStepMs: 0,
      },
    );
    assert.deepEqual(drafts, ["你好", "你好世界"]);
    assert.deepEqual(sent, ["你好世界"]);
  });

  it("picks ack phrases and avoids immediate repeats when multiple exist", () => {
    assert.equal(pickAckPhrase("看看天气", { randomFn: () => 0 }), "稍等");
    assert.equal(pickAckPhrase("看看天气", { lastPhrase: "稍等", randomFn: () => 0 }), "稍等");
    const enA = pickAckPhrase("check hangzhou", { randomFn: () => 0 });
    const enB = pickAckPhrase("check hangzhou", { lastPhrase: enA, randomFn: () => 0 });
    assert.notEqual(enA, enB);
    assert.ok(["One sec", "Hold on"].includes(enA));
  });
});

describe("telegram adapter sink", () => {
  it("createTelegramMessageSink pushes one HTTP message per bubble via deliverBubbles", async () => {
    const calls = [];
    const sink = createTelegramMessageSink(7, {
      async call(method, body) {
        calls.push({ method, body });
      },
    });
    await deliverBubbles(sink, ["a", "b"], {
      capabilities: PLAIN_PUSH_CAPABILITIES,
      sleepFn: async () => {},
    });
    assert.deepEqual(calls, [
      { method: "sendMessage", body: { chat_id: 7, text: "a" } },
      { method: "sendMessage", body: { chat_id: 7, text: "b" } },
    ]);
  });
});
