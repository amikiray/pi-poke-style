import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sendBubblesToTelegram } from "../src/telegram-api.ts";

describe("sendBubblesToTelegram (mock)", () => {
  it("sends each bubble and typing actions between them", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      const method = String(url).split("/").pop();
      const body = JSON.parse(String(init.body));
      calls.push({ method, body });
      return {
        ok: true,
        json: async () => ({ ok: true, result: { message_id: calls.length } }),
      };
    };

    // Shrink delays by stubbing — we can't easily stub sleep, so use tiny bubbles
    // and accept real short sleeps; override via monkeypatching Date? Just run with 1 short bubble pair.
    const start = Date.now();
    await sendBubblesToTelegram({
      botToken: "TEST",
      chatId: 1,
      bubbles: ["hi", "there"],
      fetchImpl,
      sendTyping: true,
    });
    const elapsed = Date.now() - start;

    assert.equal(calls.filter((c) => c.method === "sendMessage").length, 2);
    assert.equal(calls.filter((c) => c.method === "sendChatAction").length, 1);
    assert.equal(calls[0].method, "sendMessage");
    assert.equal(calls[0].body.text, "hi");
    assert.ok(elapsed >= 300); // typing delay before second bubble
  });
});
