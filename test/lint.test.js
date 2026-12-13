import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractRecentAssistantHooks, formatLintFeedback, lintReply } from "../src/lint.ts";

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

  it("flags deferential 您, literary em-dashes ——, corner quotes 「」, written prose, and leaked Administrator title", () => {
    const ninIssues = lintReply("您想吃清淡点的，还是来点热乎的重口味？", {
      userText: "今天中午吃什么",
    });
    assert.ok(ninIssues.some((i) => i.code === "formal_nin"));

    const mirroredNin = lintReply("您看下这个配置对不对", {
      userText: "您好，麻烦看下配置",
    });
    assert.ok(!mirroredNin.some((i) => i.code === "formal_nin"));

    const dashIssues = lintReply("这会儿去应该还能赶上一碗热汤面——街口那家。", {
      userText: "今天中午吃什么",
    });
    assert.ok(dashIssues.some((i) => i.code === "literary_dash"));

    const cornerIssues = lintReply("快十二点了，这个点答案是「泡面」", {
      userText: "今天晚上吃什么",
    });
    assert.ok(cornerIssues.some((i) => i.code === "corner_quotes"));

    const writtenIssues = lintReply("不过以上建议现在都不太用得上，你这会儿能翻的只有冰箱", {
      userText: "今天中午吃什么",
    });
    assert.ok(writtenIssues.some((i) => i.code === "written_prose"));

    const adminLeak = lintReply("你好啊\n\n这么晚还没睡，Administrator？", {
      userText: "你好",
    });
    assert.ok(adminLeak.some((i) => i.code === "mixed_en_title"));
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

  it("flags length mismatch, semicolons, and bloated bubbles on short chats while allowing punchy roasts", () => {
    const longEn = "x".repeat(200);
    assert.ok(
      lintReply(longEn, { userIsShort: true, userLength: 2 }).some(
        (i) => i.code === "length_mismatch",
      ),
    );

    const punchyRoast =
      "国家二级保护动物你也敢红烧\n\n而且那玩意儿一嘴巴鱼腥味，全是骨头，鹈鹕看了都想夹你的头\n\n换个阳间点的宵夜吧，红烧肉或者黄焖鸡不香吗";
    assert.equal(
      lintReply(punchyRoast, {
        userIsShort: true,
        userLength: 7,
        userText: "我想吃红烧鹈鹕",
      }).length,
      0,
    );

    const gourmetBloat =
      "要吃的话：煲仔饭点腊味排骨那款，锅巴那层焦饭才是重点；再来碗车仔面，牛腩加溏心蛋，汤先喝一口";
    const gourmetCodes = lintReply(gourmetBloat, {
      userIsShort: true,
      userLength: 7,
      userText: "今天中午吃什么",
    }).map((i) => i.code);
    assert.ok(gourmetCodes.includes("casual_semicolon"));
    assert.ok(gourmetCodes.includes("bubble_too_long"));
  });

  it("ignores banned phrases and dashes inside code fences", () => {
    const issues = lintReply(
      "here\n```\nHow can I help you? No problem at all! —— 您 「泡面」 Administrator 以上建议\n```\n",
    );
    assert.equal(issues.length, 0);
  });

  it("detects cross-turn catchphrase & sentence-skeleton self-repetition without flagging echoed user nouns", () => {
    const turn6 = "喂，我可不是早餐。\n\n再这么直勾勾地看着我，我可是要收利息的。";
    const turn7 = "行，那你是来吃夜宵的。\n\n先说好，吃归吃，不许咬。";
    const turn8 = "想得美，我可不是自助餐。\n\n再靠这么近，我可要收利息了。";
    const turn11 = "来，不过先说好，只许看，不许咬。";

    const issues8 = lintReply(turn8, {
      userText: "真的可以吃吗？",
      recentReplies: [turn6, turn7],
    });
    assert.ok(issues8.some((i) => i.code === "self_repeat"));

    const issues11 = lintReply(turn11, {
      userText: "你来呀",
      recentReplies: [turn6, turn7, turn8],
    });
    assert.ok(issues11.some((i) => i.code === "self_repeat"));

    const freshComeback = "胆子不小啊，连监督的主意都敢打\n\n小心明天排班表上全写你的名字";
    const freshIssues = lintReply(freshComeback, {
      userText: "真的可以吃吗？",
      recentReplies: [turn6, turn7],
    });
    assert.ok(!freshIssues.some((i) => i.code === "self_repeat"));

    const echoedTopic = "明日方舟终末地这次新出的干员是小刻";
    const topicIssues = lintReply(echoedTopic, {
      userText: "明日方舟终末地新干员是谁",
      recentReplies: ["明日方舟终末地目前在1.7版本"],
    });
    assert.ok(!topicIssues.some((i) => i.code === "self_repeat"));
  });

  it("splits book-title guillemets/Latin tokens cleanly and avoids false-positive self_repeat on isolated 4-char nouns", () => {
    const jojoEssay =
      "请各位不要教给小孩子奇怪的东西\n这孩子笑死我了\n发生什么事了\n我叫乔玥娇，名字里有两个乔的孩子需要去外国消灭吸血鬼";
    const reply1 =
      "哈哈，阿姨把《JOJO的奇妙冒险》安利得太成功了。\n\n孩子已经把“名字里有两个乔”理解成家族编制了。";
    const reply2 = "这阿姨也是真敢讲，动漫设定直接升级成祖传家规。";

    const hooks = extractRecentAssistantHooks([reply1], [jojoEssay]);
    assert.ok(!hooks.some((h) => h.includes("阿姨把的")));
    assert.ok(!hooks.includes("名字里有两个乔"));

    const nounFollowup = lintReply("动漫设定放在作文里确实出戏。", {
      userText: "有点尬",
      recentUserTexts: [jojoEssay, "吐槽一下", "有点尬"],
      recentReplies: [reply1, reply2],
    });
    assert.ok(!nounFollowup.some((i) => i.code === "self_repeat"));

    const quotedUserFollowup = lintReply("名字里有两个乔这句确实有画面感。", {
      userText: "有点尬",
      recentUserTexts: [jojoEssay, "有点尬"],
      recentReplies: [reply1],
    });
    assert.ok(!quotedUserFollowup.some((i) => i.code === "self_repeat"));
  });

  it("formatLintFeedback lists codes", () => {
    const text = formatLintFeedback([{ code: "bot_let_me_know", message: "客服收尾" }]);
    assert.match(text, /bot_let_me_know/);
  });
});
