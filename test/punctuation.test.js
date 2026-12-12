import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeChinesePunctuation, normalizeTelegramBody } from "../src/punctuation.ts";

describe("Chinese punctuation", () => {
  it("rewrites the commas and quotes from the live lunch reply", () => {
    const input = '说实话,我自己也不知道。食堂阿姨只说是"发酵产物加了点本地产的菌菇",编号是她在研发记录里顺手编的。';
    assert.equal(
      normalizeChinesePunctuation(input),
      "说实话，我自己也不知道。食堂阿姨只说是“发酵产物加了点本地产的菌菇”，编号是她在研发记录里顺手编的。",
    );
  });

  it("rewrites ASCII question marks in Chinese", () => {
    assert.equal(normalizeChinesePunctuation("你想吃哪种?"), "你想吃哪种？");
  });

  it("leaves English sentences alone", () => {
    assert.equal(normalizeChinesePunctuation("Hello, world? Yes!"), "Hello, world? Yes!");
  });

  it("keeps code, urls, decimals, and versions", () => {
    const input = "看 `a,b` 和 https://example.com/a,b 还有 3.14 与 0.1.16，时间 12:30。";
    assert.equal(normalizeChinesePunctuation(input), input);
    const fenced = "示例：\n```\nfoo, bar.\n```";
    assert.equal(normalizeChinesePunctuation(fenced), fenced);
  });


  it("leaves an ellipsis written with dots unchanged", () => {
    assert.equal(normalizeChinesePunctuation("我想想...再看看"), "我想想...再看看");
    assert.equal(normalizeChinesePunctuation("等一下...."), "等一下....");
    assert.equal(normalizeChinesePunctuation("真的吗...?"), "真的吗...？");
    assert.equal(normalizeChinesePunctuation("我想想……"), "我想想……");
    assert.equal(normalizeChinesePunctuation("范围1...10"), "范围1...10");
    assert.equal(normalizeChinesePunctuation("看 `a...b` 和 https://example.com/a...b"), "看 `a...b` 和 https://example.com/a...b");
    assert.equal(normalizeChinesePunctuation("是的."), "是的。");
  });

  it("rewrites sendMessage bodies only", () => {
    const body = JSON.stringify({ chat_id: 1, text: "不过我可以先去后厨问清楚,你想吃哪种?" });
    const next = JSON.parse(normalizeTelegramBody("sendMessage", body));
    assert.equal(next.text, "不过我可以先去后厨问清楚，你想吃哪种？");
    assert.equal(normalizeTelegramBody("getMe", body), body);
  });
});
