import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeChinesePunctuation, normalizeTelegramBody, stripTrailingChatPeriod, stripTrailingPeriodFromBody } from "../src/punctuation.ts";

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

describe("trailing chat period", () => {
  it("drops the final period of a casual Chinese bubble", () => {
    assert.equal(stripTrailingChatPeriod("笑吧。"), "笑吧");
    assert.equal(stripTrailingChatPeriod("笑吧."), "笑吧");
    assert.equal(stripTrailingChatPeriod("不猜。"), "不猜");
    assert.equal(stripTrailingChatPeriod("你好，管理员。"), "你好，管理员");
  });

  it("keeps a question mark, an exclamation mark, and an ellipsis", () => {
    assert.equal(stripTrailingChatPeriod("今天要处理什么？"), "今天要处理什么？");
    assert.equal(stripTrailingChatPeriod("真的！"), "真的！");
    assert.equal(stripTrailingChatPeriod("等一下..."), "等一下...");
    assert.equal(stripTrailingChatPeriod("我想想……"), "我想想……");
  });

  it("keeps periods that separate sentences inside the bubble", () => {
    assert.equal(
      stripTrailingChatPeriod("反正菜单我已经记下了。这笔账晚点算。"),
      "反正菜单我已经记下了。这笔账晚点算",
    );
  });

  it("drops a final period before a closing quote or an emoji", () => {
    assert.equal(stripTrailingChatPeriod("他说：“笑吧。”"), "他说：“笑吧”");
    assert.equal(stripTrailingChatPeriod("笑吧。😊"), "笑吧😊");
  });

  it("leaves English, code, and drafts alone", () => {
    assert.equal(stripTrailingChatPeriod("Hello."), "Hello.");
    assert.equal(stripTrailingChatPeriod("看 `foo.`"), "看 `foo.`");
    assert.equal(stripTrailingChatPeriod("```\nfoo.\n```"), "```\nfoo.\n```");
    const draft = JSON.stringify({ chat_id: 1, text: "笑吧。" });
    assert.equal(stripTrailingPeriodFromBody("sendMessageDraft", draft), draft);
    const sent = JSON.parse(stripTrailingPeriodFromBody("sendMessage", draft));
    assert.equal(sent.text, "笑吧");
  });
});

describe("Telegram HTML punctuation", () => {
  it("leaves Telegram HTML tags, attributes, and code contents unchanged", () => {
    assert.equal(
      normalizeChinesePunctuation('详见 <a href="https://x.com">文档</a>。'),
      '详见 <a href="https://x.com">文档</a>。',
    );
    assert.equal(
      normalizeChinesePunctuation("看 <code>a, b</code> 这里, 好吗?"),
      "看 <code>a, b</code> 这里， 好吗？",
    );
    assert.equal(
      normalizeChinesePunctuation("前 <pre>x, y.</pre> 后, 嗯"),
      "前 <pre>x, y.</pre> 后， 嗯",
    );
    assert.equal(normalizeChinesePunctuation("实体 &amp; 逗号, 在"), "实体 &amp; 逗号， 在");
  });

  it("drops a final Chinese period before a closing HTML tag", () => {
    assert.equal(stripTrailingChatPeriod("笑吧。</b>"), "笑吧</b>");
    assert.equal(stripTrailingChatPeriod("<b>笑吧。</b>"), "<b>笑吧</b>");
  });
});
