import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildConversationContext,
  cleanCandidateText,
  createEmptyState,
  formatIncomingSummary,
  generatePokeSuggestions,
  loadMultiSuggestState,
  loadSuggestState,
  loadWeChatSuggestConfig,
  MultiSourceSuggestRunner,
  parseCandidatesFromRawOutput,
  parseSuggestResponseFromRawOutput,
  parseWeChatSuggestConfig,
  rememberSeenKey,
  saveSuggestState,
  WeChatAgentClient,
  WeChatAgentHttpError,
  WeChatSuggestRunner,
} from "../src/wechat-suggest/index.ts";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "pi-poke-wxsuggest-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

function jsonResp(statusCode, obj, headers = {}) {
  return {
    statusCode,
    headers: { "content-type": "application/json", ...headers },
    body: Buffer.from(JSON.stringify(obj), "utf8"),
  };
}

const silentLogger = {
  info() {},
  warn() {},
  error() {},
};

const instantSleep = async () => {};

describe("wechat-suggest config", () => {
  it("resolves credentials from tokenFile (wx_lan & wechat-agent config) and modelsJsonPath", async () => {
    await withTempDir((dir) => {
      const wxLanPath = join(dir, "wx_lan.json");
      writeFileSync(
        wxLanPath,
        JSON.stringify({ base_url: "http://127.0.0.1:8765", token: "tok_test_12345" }),
      );
      const modelsPath = join(dir, "models.json");
      writeFileSync(
        modelsPath,
        JSON.stringify({
          providers: {
            magpie: {
              baseUrl: "http://127.0.0.1:8317/v1",
              apiKey: "key_local_999",
              models: [{ id: "auto/deepseek-v4.1-flash" }],
            },
          },
        }),
      );
      const cfgPath = join(dir, "wechat-suggest.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          wechat: {
            tokenFile: "./wx_lan.json",
            sourceTarget: "alice",
            sinkTarget: "msg_candidates",
          },
          llm: {
            modelsJsonPath: "./models.json",
            provider: "magpie",
          },
        }),
      );

      const cfg = loadWeChatSuggestConfig(cfgPath);
      assert.equal(cfg.wechat.agentUrl, "http://127.0.0.1:8765");
      assert.equal(cfg.wechat.token, "tok_test_12345");
      assert.equal(cfg.wechat.sourceTarget, "alice");
      assert.equal(cfg.wechat.sinkTarget, "msg_candidates");
      assert.equal(cfg.llm.baseUrl, "http://127.0.0.1:8317/v1");
      assert.equal(cfg.llm.apiKey, "key_local_999");
      assert.equal(cfg.llm.model, "auto/deepseek-v4.1-flash");
      assert.equal(cfg.style.persona, null);
      assert.equal(cfg.style.candidateCount, 3);

      // Also verify wechat-agent config.json shape works as tokenFile.
      const wxaCfgPath = join(dir, "wxa-config.json");
      writeFileSync(
        wxaCfgPath,
        JSON.stringify({
          server: { bind: "127.0.0.1", port: 9876, token: "tok_wxa_67890" },
        }),
      );
      const cfg2 = parseWeChatSuggestConfig(
        {
          wechat: {
            tokenFile: wxaCfgPath,
            sourceTarget: "alice",
            sinkTarget: "msg_candidates",
          },
          llm: {
            baseUrl: "http://127.0.0.1:8317/v1",
            apiKey: "k",
            model: "m",
          },
        },
        { baseDir: dir },
      );
      assert.equal(cfg2.wechat.agentUrl, "http://127.0.0.1:9876");
      assert.equal(cfg2.wechat.token, "tok_wxa_67890");
    });
  });

  it("rejects identical sourceTarget and sinkTarget (fail-closed anti-loop)", () => {
    assert.throws(
      () =>
        parseWeChatSuggestConfig({
          wechat: {
            agentUrl: "http://127.0.0.1:8765",
            token: "tok_abc",
            sourceTarget: "alice",
            sinkTarget: "Alice",
          },
          llm: { baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "m" },
        }),
      /distinct targets/i,
    );
  });

  it("rejects unknown config keys fail-closed across top-level and subsections", () => {
    assert.throws(
      () =>
        parseWeChatSuggestConfig({
          wechat: {
            agentUrl: "http://127.0.0.1:8765",
            token: "tok_abc",
            sourceTarget: "alice",
            sinkTarget: "msg_candidates",
          },
          llm: { baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "m" },
          polling: { pollInterval: 2000 },
        }),
      /Unknown config key "polling\.pollInterval"/,
    );
  });

  it("supports multi-source configs and rejects duplicate or sink-colliding sources", () => {
    const cfg = parseWeChatSuggestConfig({
      wechat: {
        agentUrl: "http://127.0.0.1:8765",
        token: "tok_multi",
        sources: [
          { target: "alice", displayName: "alice" },
          { target: "bob", displayName: "Bob" },
        ],
        sinkTarget: "msg_candidates",
      },
      llm: { baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "m" },
    });
    assert.equal(cfg.wechat.sources.length, 2);
    assert.equal(cfg.wechat.sources[1].displayName, "Bob");

    assert.throws(
      () =>
        parseWeChatSuggestConfig({
          wechat: {
            agentUrl: "http://127.0.0.1:8765",
            token: "tok_multi",
            sources: [
              { target: "alice" },
              { target: "Alice" },
            ],
            sinkTarget: "msg_candidates",
          },
          llm: { baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "m" },
        }),
      /Duplicate source target/i,
    );

    assert.throws(
      () =>
        parseWeChatSuggestConfig({
          wechat: {
            agentUrl: "http://127.0.0.1:8765",
            token: "tok_multi",
            sources: [
              { target: "alice" },
              { target: "msg_candidates" },
            ],
            sinkTarget: "msg_candidates",
          },
          llm: { baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "m" },
        }),
      /distinct targets/i,
    );

    assert.throws(
      () =>
        parseWeChatSuggestConfig({
          wechat: {
            agentUrl: "http://127.0.0.1:8765",
            token: "tok_multi",
            sourceTarget: "alice",
            sources: [{ target: "bob" }],
            sinkTarget: "msg_candidates",
          },
          llm: { baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "m" },
        }),
      /not both/i,
    );
  });
});

describe("WeChatAgentClient safety invariants", () => {
  it("retries confirmed-unsent 503 busy and idle_active, sends exact Content-Length", async () => {
    let attempts = 0;
    const seenHeaders = [];
    const client = new WeChatAgentClient({
      wechat: {
        agentUrl: "http://127.0.0.1:8765",
        token: "secret_tok",
        healthTimeoutMs: 2000,
        statusTimeoutMs: 2000,
        readTimeoutMs: 2000,
        mediaTimeoutMs: 2000,
        sendTimeoutMs: 2000,
        maxImageBytes: 1024 * 1024,
      },
      delivery: { maxBusyRetries: 3, busyRetryDelayMs: 10 },
      sleepFn: instantSleep,
      requestFn: async (req) => {
        attempts++;
        seenHeaders.push({
          auth: req.headers.Authorization,
          cl: req.headers["Content-Length"],
          te: req.headers["Transfer-Encoding"],
          len: req.body?.length ?? 0,
        });
        if (attempts === 1) {
          return jsonResp(503, { error: { code: "busy", retryable: true } });
        }
        if (attempts === 2) {
          return jsonResp(200, {
            status: "rejected",
            results: [{ chat: "msg_candidates", status: "rejected", reason: "idle_active", stage: "preflight" }],
          });
        }
        return jsonResp(200, {
          status: "sent",
          results: [{ chat: "msg_candidates", status: "sent", reason: null, stage: "verified" }],
        });
      },
    });

    const outcome = await client.sendText("msg_candidates", "你好");
    assert.equal(outcome.status, "sent");
    assert.equal(outcome.attempts, 3);
    assert.equal(outcome.uncertainDelivery, false);
    assert.equal(seenHeaders[0].auth, "Bearer secret_tok");
    assert.equal(Number(seenHeaders[0].cl), seenHeaders[0].len);
    assert.equal(seenHeaders[0].te, undefined);
  });

  it("NEVER retries status=held, socket failure, or permanent rejection", async () => {
    let heldCalls = 0;
    let dropCalls = 0;
    let draftCalls = 0;
    const client = new WeChatAgentClient({
      wechat: {
        agentUrl: "http://127.0.0.1:8765",
        token: "secret_tok",
        healthTimeoutMs: 2000,
        statusTimeoutMs: 2000,
        readTimeoutMs: 2000,
        mediaTimeoutMs: 2000,
        sendTimeoutMs: 2000,
        maxImageBytes: 1024 * 1024,
      },
      delivery: { maxBusyRetries: 4, busyRetryDelayMs: 10 },
      sleepFn: instantSleep,
      requestFn: async (req) => {
        const body = JSON.parse(req.body.toString("utf8"));
        if (body.text === "trigger_held") {
          heldCalls++;
          return jsonResp(200, {
            status: "held",
            results: [
              {
                chat: "msg_candidates",
                status: "held",
                reason: "ambiguous_may_have_sent",
                stage: "dispatched",
              },
            ],
          });
        }
        if (body.text === "trigger_draft") {
          draftCalls++;
          return jsonResp(200, {
            status: "rejected",
            results: [
              {
                chat: "msg_candidates",
                status: "rejected",
                reason: "draft_occupied",
                stage: "draft_checked",
              },
            ],
          });
        }
        dropCalls++;
        throw new Error("socket hang up with secret_tok");
      },
    });

    const r1 = await client.sendText("msg_candidates", "trigger_held");
    assert.equal(r1.status, "held");
    assert.equal(r1.uncertainDelivery, true);
    assert.equal(r1.attempts, 1);
    assert.equal(heldCalls, 1);

    const r2 = await client.sendText("msg_candidates", "trigger_drop");
    assert.equal(r2.status, "held");
    assert.equal(r2.uncertainDelivery, true);
    assert.equal(r2.attempts, 1);
    assert.equal(dropCalls, 1);

    const r3 = await client.sendText("msg_candidates", "trigger_draft");
    assert.equal(r3.status, "rejected");
    assert.equal(r3.reason, "draft_occupied");
    assert.equal(r3.uncertainDelivery, false);
    assert.equal(r3.attempts, 1);
    assert.equal(draftCalls, 1);
  });
});

describe("state persistence", () => {
  it("saves atomically with 0o600 permissions and enforces 256 seenKeys ring cap", async () => {
    await withTempDir(async (dir) => {
      const stateFile = join(dir, "nested", "state.json");
      const st = createEmptyState("alice");
      st.bootstrapped = true;
      st.afterSeq = 999001;
      for (let i = 0; i < 300; i++) {
        rememberSeenKey(st, `svr:${i}`);
      }
      await saveSuggestState(stateFile, st);
      const mode = statSync(stateFile).mode & 0o777;
      assert.equal(mode, 0o600);

      const loaded = loadSuggestState(stateFile, "alice");
      assert.equal(loaded.bootstrapped, true);
      assert.equal(loaded.afterSeq, 999001);
      assert.equal(loaded.seenKeys.length, 256);
      assert.equal(loaded.seenKeys[0], "svr:44");
      assert.equal(loaded.seenKeys[255], "svr:299");
    });
  });
});

describe("session-aware conversation context", () => {
  it("segments active ongoing thread from earlier ended sessions, merges rapid same-speaker bubbles, and respects char budget", () => {
    const baseTs = Math.floor(new Date("2026-12-16T20:00:00+08:00").getTime() / 1000);
    const yesterdayTs = baseTs - 22 * 3600; // 22h ago (12-15 22:00, previous day)
    const ancientTs = baseTs - 90 * 3600; // >72h ago (dropped)

    const ctx = buildConversationContext({
      sourceDisplayName: "alice",
      anchorTsSec: baseTs,
      timeZone: "Asia/Shanghai",
      sessionGapMinutes: 90,
      recentMessages: [
        { key: "k0", ts: ancientTs, role: "peer", kind: "text", text: "四天前的陈年旧事" },
        { key: "k1", ts: yesterdayTs, role: "peer", kind: "text", text: "昨晚那家烧烤真香" },
        { key: "k2", ts: yesterdayTs + 60, role: "self", kind: "text", text: "确实不错，下次再去" },
        { key: "k3", ts: baseTs - 600, role: "peer", kind: "text", text: "我刚下班" },
        { key: "k4", ts: baseTs - 560, role: "peer", kind: "text", text: "地铁超级挤" },
        { key: "k5", ts: baseTs - 480, role: "self", kind: "text", text: "辛苦了，快到家了吧" },
        { key: "k6", ts: baseTs - 120, role: "peer", kind: "text", text: "还有两站" },
      ],
    });

    assert.equal(ctx.earlierTurns.length, 2);
    assert.equal(ctx.activeTurns.length, 3);
    assert.equal(ctx.activeTurns[0].text, "我刚下班 / 地铁超级挤");
    assert.equal(ctx.activeTurns[0].messageCount, 2);
    assert.deepEqual(ctx.recentSelfReplies, ["辛苦了，快到家了吧"]);
    assert.doesNotMatch(ctx.renderedBlock, /四天前的陈年旧事/);
    assert.match(ctx.renderedBlock, /Earlier conversation with alice/);
    assert.match(ctx.renderedBlock, /gap of ~22 小时/);
    assert.match(ctx.renderedBlock, /12-15 22:00/);
    assert.match(ctx.renderedBlock, /Active ongoing conversation with alice/);
    assert.match(ctx.renderedBlock, /我刚下班 \/ 地铁超级挤/);

    // Tight char budget trims oldest turns while preserving the latest active turn.
    const tight = buildConversationContext({
      sourceDisplayName: "alice",
      anchorTsSec: baseTs,
      timeZone: "Asia/Shanghai",
      contextMaxChars: 200,
      recentMessages: [
        { key: "t1", ts: baseTs - 300, role: "peer", kind: "text", text: "这是一段很长的早期背景内容".repeat(6) },
        { key: "t2", ts: baseTs - 200, role: "self", kind: "text", text: "收到，我知道了".repeat(5) },
        { key: "t3", ts: baseTs - 30, role: "peer", kind: "text", text: "那我们七点见" },
      ],
    });
    assert.equal(tight.activeTurns[tight.activeTurns.length - 1].text, "那我们七点见");

    // 12 contiguous messages within 15 minutes (NO session gap): overflow beyond activeMax
    // must NOT be mislabeled as an "ended session".
    const contiguous = Array.from({ length: 12 }, (_, idx) => ({
      key: `c${idx}`,
      ts: baseTs - (12 - idx) * 60,
      role: idx % 2 === 0 ? "peer" : "self",
      kind: "text",
      text: `连续对话第${idx + 1}条`,
    }));
    const contCtx = buildConversationContext({
      sourceDisplayName: "alice",
      anchorTsSec: baseTs,
      timeZone: "Asia/Shanghai",
      sessionGapMinutes: 90,
      activeMaxMessages: 10,
      recentMessages: contiguous,
    });
    assert.equal(contCtx.gapSecondsBeforeActive, null);
    assert.equal(contCtx.earlierTurns.length, 0);
    assert.doesNotMatch(contCtx.renderedBlock, /Earlier conversation|ended session/);
    assert.equal(contCtx.activeTurns.length, 10);
  });

  it("inherits active thread language on punctuation-only messages and prevents echoing recent self replies", async () => {
    const baseTs = Math.floor(new Date("2026-12-16T21:00:00+08:00").getTime() / 1000);
    let calls = 0;
    let capturedUserPrompt = "";

    const res = await generatePokeSuggestions(
      {
        sourceDisplayName: "alice",
        burstMessages: [
          {
            key: "svr:q1",
            sort_seq: 1500,
            ts: baseTs,
            kind: "text",
            sender_role: "peer",
            sender_name: "alice",
            text: "？？",
            redacted: false,
          },
        ],
        recentMessages: [
          { key: "svr:p1", ts: baseTs - 300, role: "peer", kind: "text", text: "你刚是不是忘了带钥匙" },
          { key: "svr:s1", ts: baseTs - 240, role: "self", kind: "text", text: "我发誓绝对没有下次了" },
        ],
        recentCandidates: [],
        style: {
          persona: null,
          normalizePunctuation: true,
          stripTrailingPeriod: true,
          candidateCount: 3,
          maxRepairAttempts: 1,
          timeZone: "Asia/Shanghai",
        },
        llm: {
          baseUrl: "http://127.0.0.1:8317/v1",
          apiKey: "k",
          model: "test-model",
          timeoutMs: 5000,
          temperature: 0.7,
          maxTokens: 500,
        },
        now: new Date("2026-12-16T21:00:00+08:00"),
      },
      async (msgs) => {
        calls++;
        if (calls === 1) {
          capturedUserPrompt = String(msgs[1].content);
          // Candidate 1 echoes the user's actual recent self reply ("我发誓绝对没有下次") -> triggers self_repeat repair!
          return JSON.stringify({
            candidates: [
              { angle: "warm", text: "我发誓绝对没有下次了真的" },
              { angle: "wit", text: "别问，问就是门锁先动的手" },
              { angle: "direct", text: "刚摸口袋发现还在包里" },
            ],
          });
        }
        return JSON.stringify({
          candidates: [
            { angle: "warm", text: "放心，这次真揣兜里了" },
            { angle: "wit", text: "别问，问就是门锁先动的手" },
            { angle: "direct", text: "刚摸口袋发现还在包里" },
          ],
        });
      },
    );

    assert.equal(calls, 2);
    assert.equal(res.repaired, true);
    assert.equal(res.userFeatures.languageHint, "zh");
    assert.match(capturedUserPrompt, /Active ongoing conversation with alice/);
    assert.match(capturedUserPrompt, /你刚是不是忘了带钥匙/);
    assert.match(capturedUserPrompt, /我发誓绝对没有下次了/);
  });
});

describe("Poke-style candidate generator & lint repair", () => {
  it("strips numbering, quotes, markdown, and trailing period for one-tap copy", () => {
    const style = { normalizePunctuation: true, stripTrailingPeriod: true };
    assert.equal(cleanCandidateText('1. "行啊，七点见。"', style), "行啊，七点见");
    assert.equal(cleanCandidateText("方案2：**晚上吃火锅**。", style), "晚上吃火锅");
    assert.equal(
      cleanCandidateText("<think>internal</think>① 「算了吧，今天太累了。」", style),
      "算了吧，今天太累了",
    );
  });

  it("parses think-prefixed fenced JSON and repairs lint/duplicate violations automatically", async () => {
    let calls = 0;
    const mockComplete = async () => {
      calls++;
      if (calls === 1) {
        return `<think>drafting</think>
\`\`\`json
{
  "candidates": [
    {"angle": "warm", "text": "1. 您好，完全没问题，有什么我可以帮您的吗 😊"},
    {"angle": "wit", "text": "2. 行啊晚上去吃啥"},
    {"angle": "direct", "text": "3. 行啊晚上去吃啥啊"}
  ]
}
\`\`\``;
      }
      return JSON.stringify({
        candidates: [
          { angle: "warm", text: "行啊，刚好我也还没想好吃啥" },
          { angle: "wit", text: "你这是又馋火锅了还是懒得做饭" },
          { angle: "direct", text: "可以，七点碰头？" },
        ],
      });
    };

    const res = await generatePokeSuggestions(
      {
        sourceDisplayName: "alice",
        burstMessages: [
          {
            key: "svr:101",
            sort_seq: 1001,
            ts: 1765872000,
            kind: "text",
            sender_role: "peer",
            sender_name: "alice",
            text: "晚上要不要一起吃饭",
            redacted: false,
          },
        ],
        recentMessages: [],
        recentCandidates: [],
        style: {
          persona: null,
          normalizePunctuation: true,
          stripTrailingPeriod: true,
          candidateCount: 3,
          maxRepairAttempts: 1,
          timeZone: "Asia/Shanghai",
        },
        llm: {
          baseUrl: "http://127.0.0.1:8317/v1",
          apiKey: "k",
          model: "test-model",
          timeoutMs: 5000,
          temperature: 0.7,
          maxTokens: 500,
        },
        now: new Date("2026-12-16T17:30:00+08:00"),
      },
      mockComplete,
    );

    assert.equal(calls, 2);
    assert.equal(res.repaired, true);
    assert.equal(res.candidates.length, 3);
    assert.deepEqual(
      res.candidates.map((c) => c.issues.length),
      [0, 0, 0],
    );
    assert.equal(res.candidates[0].text, "行啊，刚好我也还没想好吃啥");
    assert.equal(res.candidates[1].text, "你这是又馋火锅了还是懒得做饭");
    assert.equal(res.candidates[2].text, "可以，七点碰头？");

    const parsedFallback = parseCandidatesFromRawOutput("直接来吧\n算了明天\n七点见", 3);
    assert.equal(parsedFallback.length, 3);
  });

  it("never leaks raw JSON syntax on truncated JSON and does not treat image-only bursts as short Chinese prose", async () => {
    const truncated = `{
  "candidates": [
    {"angle": "warm", "text": "看着还挺不错的"},
    {"angle": "wit", "text": "你这是又去哪`;
    const parsedTrunc = parseCandidatesFromRawOutput(truncated, 3);
    assert.equal(parsedTrunc.length, 1);
    assert.equal(parsedTrunc[0].text, "看着还挺不错的");

    const brokenNoText = `{\n  "candidates": [\n    {"angle": "warm"`;
    assert.deepEqual(parseCandidatesFromRawOutput(brokenNoText, 3), []);

    const res = await generatePokeSuggestions(
      {
        sourceDisplayName: "alice",
        burstMessages: [
          {
            key: "svr:img_only",
            sort_seq: 1200,
            ts: 1765872000,
            kind: "image",
            sender_role: "peer",
            sender_name: "alice",
            text: "",
            redacted: false,
            media: { kind: "image", name: "", ext: "jpg", size: 12345 },
          },
        ],
        recentMessages: [],
        recentCandidates: [],
        style: {
          persona: null,
          normalizePunctuation: true,
          stripTrailingPeriod: true,
          candidateCount: 3,
          maxRepairAttempts: 0,
          timeZone: "Asia/Shanghai",
        },
        llm: {
          baseUrl: "http://127.0.0.1:8317/v1",
          apiKey: "k",
          model: "test-model",
          timeoutMs: 5000,
          temperature: 0.7,
          maxTokens: 500,
        },
      },
      async () =>
        JSON.stringify({
          candidates: [
            { angle: "warm", text: "这张拍得挺有氛围的，你今天跑到哪边去逛了" },
            { angle: "wit", text: "大晚上突然放毒，你这是打算把我也馋醒吗" },
            { angle: "direct", text: "看着不错，具体位置发我一下呗" },
          ],
        }),
    );
    assert.equal(res.userFeatures.isShort, false);
    assert.deepEqual(
      res.candidates.map((c) => c.issues.length),
      [0, 0, 0],
    );
  });
});

describe("WeChatSuggestRunner end-to-end integration", () => {
  it("bootstraps silently, coalesces bursts, sends 1 summary + 3 pure candidates ONLY to sinkTarget, and preempts on self reply", async () => {
    await withTempDir(async (dir) => {
      const messages = [
        {
          key: "svr:1",
          sort_seq: 100,
          ts: 1765870000,
          kind: "text",
          sender_role: "peer",
          sender_name: "alice",
          text: "历史消息不应触发",
          redacted: false,
        },
      ];
      const sentCalls = [];
      let readFailing = true;

      const cfg = parseWeChatSuggestConfig(
        {
          stateFile: join(dir, "state.json"),
          wechat: {
            agentUrl: "http://127.0.0.1:8765",
            token: "tok_e2e",
            sourceTarget: "alice",
            sourceDisplayName: "alice",
            sinkTarget: "msg_candidates",
            fetchImages: false,
          },
          llm: {
            baseUrl: "http://127.0.0.1:8317/v1",
            apiKey: "k",
            model: "m",
          },
          polling: {
            bootstrap: "latest",
            debounceMs: 3000,
            maxDebounceMs: 10_000,
          },
          delivery: {
            sendGapMs: 0,
          },
          style: {
            timeZone: "Asia/Shanghai",
          },
        },
        { baseDir: dir },
      );

      const client = new WeChatAgentClient({
        wechat: cfg.wechat,
        delivery: cfg.delivery,
        sleepFn: instantSleep,
        requestFn: async (req) => {
          const path = new URL(req.url).pathname;
          const body = req.body ? JSON.parse(req.body.toString("utf8")) : {};
          if (path === "/v1/messages/read") {
            if (readFailing) {
              return jsonResp(500, { error: { code: "read_failed", retryable: true } });
            }
            assert.equal(body.chat, "alice");
            const filtered = messages.filter((m) => m.sort_seq > body.after_seq);
            const nextSeq =
              filtered.length > 0 ? filtered[filtered.length - 1].sort_seq : body.after_seq;
            return jsonResp(200, {
              schema: 2,
              items: filtered,
              next_seq: nextSeq,
              has_more: false,
              sync_ts: 1765872000,
              db_mtime: 1765872000,
              wal_applied: true,
            });
          }
          if (path === "/v1/messages/send") {
            sentCalls.push(body);
            return jsonResp(200, {
              status: "sent",
              results: [{ chat: body.chat, status: "sent", reason: null, stage: "verified" }],
            });
          }
          return jsonResp(404, { error: { code: "not_found", retryable: false } });
        },
      });

      let fakeNow = 1_765_872_000_000;
      let llmCalls = 0;
      const mockComplete = async () => {
        llmCalls++;
        return JSON.stringify({
          candidates: [
            { angle: "warm", text: "走啊，我也正好饿了" },
            { angle: "wit", text: "又到饭点精准召唤我了" },
            { angle: "direct", text: "行，你想吃哪家" },
          ],
        });
      };

      const runner = new WeChatSuggestRunner(cfg, {
        client,
        completeFn: mockComplete,
        logger: silentLogger,
        nowFn: () => fakeNow,
        sleepFn: instantSleep,
      });

      // 1. Keystore not yet ready -> graceful wait, zero crash, zero sends.
      assert.equal(await runner.pollOnce(), null);
      assert.equal(runner.getState().bootstrapped, false);
      assert.equal(sentCalls.length, 0);

      // 2. Keystore becomes ready -> silent latest bootstrap, zero sends.
      readFailing = false;
      assert.equal(await runner.pollOnce(), null);
      assert.equal(runner.getState().bootstrapped, true);
      assert.equal(runner.getState().afterSeq, 100);
      assert.equal(runner.getState().recentMessages.length, 1);
      assert.equal(sentCalls.length, 0);

      // 3. alice sends 2 rapid messages -> buffered during debounce window.
      messages.push({
        key: "svr:2",
        sort_seq: 200,
        ts: 1765872000,
        kind: "text",
        sender_role: "peer",
        sender_name: "alice",
        text: "在吗",
        redacted: false,
      });
      assert.equal(await runner.pollOnce(), null);
      assert.equal(runner.getPendingCount(), 1);
      assert.equal(sentCalls.length, 0);

      fakeNow += 1500;
      messages.push({
        key: "svr:3",
        sort_seq: 201,
        ts: 1765872001,
        kind: "text",
        sender_role: "peer",
        sender_name: "alice",
        text: "晚上一起吃点啥",
        redacted: false,
      });
      assert.equal(await runner.pollOnce(), null);
      assert.equal(runner.getPendingCount(), 2);
      assert.equal(sentCalls.length, 0);

      // 4. Debounce window elapses -> coalesced into 1 LLM call and 4 split messages to msg_candidates.
      fakeNow += 3500;
      const delivered = await runner.pollOnce();
      assert.ok(delivered);
      assert.equal(delivered.burstCount, 2);
      assert.equal(llmCalls, 1);
      assert.equal(sentCalls.length, 4);
      assert.ok(sentCalls.every((c) => c.chat === "msg_candidates"));
      assert.match(sentCalls[0].text, /^alice · \d{2}:\d{2}\n来信：在吗 \/ 晚上一起吃点啥/);
      assert.equal(sentCalls[1].text, "走啊，我也正好饿了");
      assert.equal(sentCalls[2].text, "又到饭点精准召唤我了");
      assert.equal(sentCalls[3].text, "行，你想吃哪家");
      assert.equal(runner.getState().afterSeq, 201);

      // 5. Next burst preempted by self reply before debounce finishes -> 0 LLM calls, 0 sends.
      fakeNow += 5000;
      messages.push({
        key: "svr:4",
        sort_seq: 300,
        ts: 1765872010,
        kind: "text",
        sender_role: "peer",
        sender_name: "alice",
        text: "你出门了吗",
        redacted: false,
      });
      assert.equal(await runner.pollOnce(), null);
      assert.equal(runner.getPendingCount(), 1);

      fakeNow += 1000;
      messages.push({
        key: "svr:5",
        sort_seq: 301,
        ts: 1765872011,
        kind: "text",
        sender_role: "self",
        sender_name: "我",
        text: "刚出门",
        redacted: false,
      });
      assert.equal(await runner.pollOnce(), null);
      assert.equal(runner.getPendingCount(), 0);
      assert.equal(llmCalls, 1);
      assert.equal(sentCalls.length, 4);
      assert.equal(runner.getState().afterSeq, 301);
      assert.equal(
        runner.getState().recentMessages[runner.getState().recentMessages.length - 1].role,
        "self",
      );
    });
  });

  it("halts split sequence immediately on held without retrying or sending remaining candidates, and supports multimodal images", async () => {
    await withTempDir(async (dir) => {
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
        "base64",
      );
      const sentCalls = [];
      let mediaCalls = 0;

      const cfg = parseWeChatSuggestConfig(
        {
          stateFile: join(dir, "state.json"),
          wechat: {
            agentUrl: "http://127.0.0.1:8765",
            token: "tok_held",
            sourceTarget: "alice",
            sourceDisplayName: "alice",
            sinkTarget: "msg_candidates",
            fetchImages: true,
          },
          llm: { baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "m" },
          polling: { bootstrap: "from_zero", debounceMs: 0 },
          delivery: { sendGapMs: 0 },
        },
        { baseDir: dir },
      );

      const client = new WeChatAgentClient({
        wechat: cfg.wechat,
        delivery: cfg.delivery,
        sleepFn: instantSleep,
        requestFn: async (req) => {
          const path = new URL(req.url).pathname;
          const body = req.body ? JSON.parse(req.body.toString("utf8")) : {};
          if (path === "/v1/messages/read") {
            const items =
              body.after_seq < 500
                ? [
                    {
                      key: "svr:img1",
                      sort_seq: 500,
                      ts: 1765872500,
                      kind: "image",
                      sender_role: "peer",
                      sender_name: "alice",
                      text: "",
                      redacted: false,
                      media: { kind: "image", name: "", ext: "png", size: tinyPng.length },
                    },
                  ]
                : [];
            return jsonResp(200, {
              schema: 2,
              items,
              next_seq: 500,
              has_more: false,
              sync_ts: 1765872501,
              db_mtime: 1765872500,
              wal_applied: true,
            });
          }
          if (path === "/v1/messages/media") {
            mediaCalls++;
            return {
              statusCode: 200,
              headers: { "content-type": "image/png" },
              body: tinyPng,
            };
          }
          if (path === "/v1/messages/send") {
            sentCalls.push(body);
            const status = sentCalls.length === 2 ? "held" : "sent";
            return jsonResp(200, {
              status,
              results: [
                {
                  chat: body.chat,
                  status,
                  reason: status === "held" ? "ambiguous_may_have_sent" : null,
                  stage: status === "held" ? "dispatched" : "verified",
                },
              ],
            });
          }
          return jsonResp(404, { error: { code: "not_found", retryable: false } });
        },
      });

      let sawImagePart = false;
      const mockComplete = async (msgs) => {
        const userMsg = msgs.find((m) => m.role === "user");
        if (Array.isArray(userMsg?.content)) {
          sawImagePart = userMsg.content.some(
            (p) => p.type === "image_url" && p.image_url.url.startsWith("data:image/png;base64,"),
          );
        }
        return JSON.stringify({
          candidates: [
            { angle: "warm", text: "这张看着还挺香的" },
            { angle: "wit", text: "大晚上发这个你是故意的吧" },
            { angle: "direct", text: "哪家店，发个定位" },
          ],
        });
      };

      const runner = new WeChatSuggestRunner(cfg, {
        client,
        completeFn: mockComplete,
        logger: silentLogger,
        sleepFn: instantSleep,
      });

      const rec = await runner.pollOnce({ flushImmediately: true });
      assert.ok(rec);
      assert.equal(mediaCalls, 1);
      assert.equal(sawImagePart, true);
      assert.equal(rec.haltedByHeld, true);
      // Sent summary (#1) -> held on cand1 (#2) -> halted immediately (cand2 & cand3 NOT sent).
      assert.equal(sentCalls.length, 2);
      assert.equal(runner.getState().afterSeq, 500);
      assert.match(runner.getState().lastError ?? "", /delivery_held_step_1/);

      const summaryWithHint = formatIncomingSummary({
        sourceDisplayName: "alice",
        burstMessages: [
          {
            key: "k1",
            sort_seq: 1,
            ts: 1765872500,
            kind: "text",
            sender_role: "peer",
            sender_name: "alice",
            text: "测试摘要",
            redacted: false,
          },
        ],
        candidates: rec.candidates,
        summaryMaxChars: 200,
        includeAngleHintInSummary: true,
        timeZone: "Asia/Shanghai",
      });
      assert.match(summaryWithHint, /角度：稳妥 \/ 轻调侃 \/ 直球/);
    });
  });

  it("commits cursor immediately after summary lands and completes all 4 messages with real defaultSleep", async () => {
    await withTempDir(async (dir) => {
      const stateFile = join(dir, "state.json");
      const sentTexts = [];
      let stateSnapshotAfterSummary = null;

      const cfg = parseWeChatSuggestConfig(
        {
          stateFile,
          wechat: {
            agentUrl: "http://127.0.0.1:8765",
            token: "tok_reg",
            sourceTarget: "alice",
            sinkTarget: "msg_candidates",
            fetchImages: false,
          },
          llm: { baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "m" },
          polling: { bootstrap: "from_zero", debounceMs: 0 },
          delivery: { sendGapMs: 25 },
        },
        { baseDir: dir },
      );

      const client = new WeChatAgentClient({
        wechat: cfg.wechat,
        delivery: cfg.delivery,
        requestFn: async (req) => {
          const path = new URL(req.url).pathname;
          const body = req.body ? JSON.parse(req.body.toString("utf8")) : {};
          if (path === "/v1/messages/read") {
            const items =
              body.after_seq < 777
                ? [
                    {
                      key: "svr:777",
                      sort_seq: 777,
                      ts: 1765872900,
                      kind: "text",
                      sender_role: "peer",
                      sender_name: "alice",
                      text: "晚点聊聊",
                      redacted: false,
                    },
                  ]
                : [];
            return jsonResp(200, {
              schema: 2,
              items,
              next_seq: 777,
              has_more: false,
              sync_ts: 1765872901,
              db_mtime: 1765872900,
              wal_applied: true,
            });
          }
          if (path === "/v1/messages/send") {
            // Before candidate #1 is sent, verify the state file already recorded afterSeq=777 after summary landed.
            if (sentTexts.length === 1) {
              stateSnapshotAfterSummary = loadSuggestState(stateFile, "alice");
            }
            sentTexts.push(body.text);
            return jsonResp(200, {
              status: "sent",
              results: [{ chat: body.chat, status: "sent", reason: null, stage: "verified" }],
            });
          }
          return jsonResp(404, { error: { code: "not_found", retryable: false } });
        },
      });

      // Omit sleepFn intentionally to exercise real ref'd defaultSleep with sendGapMs=25.
      const runner = new WeChatSuggestRunner(cfg, {
        client,
        completeFn: async () =>
          JSON.stringify({
            candidates: [
              { angle: "warm", text: "好呀，忙完喊我" },
              { angle: "wit", text: "行，先给你留个号" },
              { angle: "direct", text: "可以，大概几点" },
            ],
          }),
        logger: silentLogger,
      });

      const rec = await runner.pollOnce({ flushImmediately: true });
      assert.ok(rec);
      assert.equal(sentTexts.length, 4);
      assert.ok(stateSnapshotAfterSummary);
      assert.equal(stateSnapshotAfterSummary.afterSeq, 777);
      assert.ok(stateSnapshotAfterSummary.seenKeys.includes("svr:777"));

      // Verify a fresh runner starting from persisted state will not replay svr:777.
      const restarted = new WeChatSuggestRunner(cfg, {
        client,
        completeFn: async () => {
          throw new Error("should not regenerate");
        },
        logger: silentLogger,
      });
      assert.equal(await restarted.pollOnce({ flushImmediately: true }), null);
      assert.equal(sentTexts.length, 4);
    });
  });

  it("enforces retry backoff after deferred flush failure even when maxDebounceMs already elapsed", async () => {
    await withTempDir(async (dir) => {
      let fakeNow = 1_765_880_000_000;
      let llmAttempts = 0;

      const cfg = parseWeChatSuggestConfig(
        {
          stateFile: join(dir, "state.json"),
          wechat: {
            agentUrl: "http://127.0.0.1:8765",
            token: "tok_backoff",
            sourceTarget: "alice",
            sinkTarget: "msg_candidates",
            fetchImages: false,
          },
          llm: { baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "m" },
          polling: { bootstrap: "from_zero", debounceMs: 2000, maxDebounceMs: 5000 },
          delivery: { sendGapMs: 0, busyRetryDelayMs: 3000 },
        },
        { baseDir: dir },
      );

      const client = new WeChatAgentClient({
        wechat: cfg.wechat,
        delivery: cfg.delivery,
        sleepFn: instantSleep,
        requestFn: async (req) => {
          const path = new URL(req.url).pathname;
          const body = req.body ? JSON.parse(req.body.toString("utf8")) : {};
          if (path === "/v1/messages/read") {
            const items =
              body.after_seq < 900
                ? [
                    {
                      key: "svr:900",
                      sort_seq: 900,
                      ts: 1765880000,
                      kind: "text",
                      sender_role: "peer",
                      sender_name: "alice",
                      text: "在干嘛",
                      redacted: false,
                    },
                  ]
                : [];
            return jsonResp(200, {
              schema: 2,
              items,
              next_seq: 900,
              has_more: false,
              sync_ts: 1765880001,
              db_mtime: 1765880000,
              wal_applied: true,
            });
          }
          return jsonResp(200, {
            status: "sent",
            results: [{ chat: body.chat, status: "sent", reason: null, stage: "verified" }],
          });
        },
      });

      const runner = new WeChatSuggestRunner(cfg, {
        client,
        completeFn: async () => {
          llmAttempts++;
          if (llmAttempts === 1) {
            // Simulate a slow LLM failure exceeding maxDebounceMs.
            fakeNow += 10_000;
            throw new Error("transient llm timeout");
          }
          return JSON.stringify({
            candidates: [
              { angle: "warm", text: "刚忙完歇会儿，你呢" },
              { angle: "wit", text: "在等你找我聊天呢" },
              { angle: "direct", text: "在家摸鱼，咋了" },
            ],
          });
        },
        logger: silentLogger,
        nowFn: () => fakeNow,
        sleepFn: instantSleep,
      });

      // Arrival -> buffered.
      assert.equal(await runner.pollOnce(), null);
      // Debounce elapses -> attempt #1 fails after 10s (> maxDebounceMs).
      fakeNow += 2500;
      assert.equal(await runner.pollOnce(), null);
      assert.equal(llmAttempts, 1);

      // 500ms later: MUST NOT hammer-retry even though maxDebounceMs has long elapsed.
      fakeNow += 500;
      assert.equal(await runner.pollOnce(), null);
      assert.equal(llmAttempts, 1);

      // After retry backoff (3000ms) elapses -> attempt #2 succeeds cleanly.
      fakeNow += 3000;
      const rec = await runner.pollOnce();
      assert.ok(rec);
      assert.equal(llmAttempts, 2);
      assert.equal(rec.outcomes.length, 4);
    });
  });

  it("migrates legacy v1 state seamlessly and monitors alice + Bob simultaneously with isolated context and serialized 4-message delivery", async () => {
    await withTempDir(async (dir) => {
      const stateFile = join(dir, "state.json");
      // Seed a legacy v1 state file for alice (already bootstrapped at seq=100).
      const legacy = createEmptyState("alice");
      legacy.bootstrapped = true;
      legacy.afterSeq = 100;
      legacy.seenKeys = ["svr:b0"];
      legacy.recentMessages = [
        { key: "svr:b0", ts: 1765890000, role: "peer", kind: "text", text: "alice的专属旧上下文" },
      ];
      await saveSuggestState(stateFile, legacy);

      const migrated = loadMultiSuggestState(stateFile, ["alice", "bob"]);
      assert.equal(migrated.sources.alice.bootstrapped, true);
      assert.equal(migrated.sources.alice.afterSeq, 100);
      assert.equal(migrated.sources.bob.bootstrapped, false);
      assert.equal(migrated.sources.bob.afterSeq, 0);

      const db = {
        alice: [
          {
            key: "svr:b0",
            sort_seq: 100,
            ts: 1765890000,
            kind: "text",
            sender_role: "peer",
            sender_name: "alice",
            text: "alice的专属旧上下文",
            redacted: false,
          },
        ],
        bob: [
          {
            key: "svr:n0",
            sort_seq: 50,
            ts: 1765890010,
            kind: "text",
            sender_role: "peer",
            sender_name: "Bob",
            text: "Bob的历史消息不应触发",
            redacted: false,
          },
        ],
      };

      const sentTexts = [];
      const seenPrompts = new Map();
      let activeReads = 0;
      let maxConcurrentReads = 0;

      const cfg = parseWeChatSuggestConfig(
        {
          stateFile,
          wechat: {
            agentUrl: "http://127.0.0.1:8765",
            token: "tok_multi_e2e",
            sources: [
              { target: "alice", displayName: "alice" },
              { target: "bob", displayName: "Bob" },
            ],
            sinkTarget: "msg_candidates",
            fetchImages: false,
          },
          llm: { baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "m" },
          polling: { bootstrap: "latest", debounceMs: 0 },
          delivery: { sendGapMs: 15 },
          style: { timeZone: "Asia/Shanghai" },
        },
        { baseDir: dir },
      );

      const client = new WeChatAgentClient({
        wechat: cfg.wechat,
        delivery: cfg.delivery,
        requestFn: async (req) => {
          const path = new URL(req.url).pathname;
          const body = req.body ? JSON.parse(req.body.toString("utf8")) : {};
          if (path === "/v1/messages/read") {
            activeReads++;
            if (activeReads > maxConcurrentReads) maxConcurrentReads = activeReads;
            await new Promise((r) => setTimeout(r, 10));
            activeReads--;
            const list = db[body.chat] ?? [];
            const filtered = list.filter((m) => m.sort_seq > body.after_seq);
            const nextSeq =
              filtered.length > 0 ? filtered[filtered.length - 1].sort_seq : body.after_seq;
            return jsonResp(200, {
              schema: 2,
              items: filtered,
              next_seq: nextSeq,
              has_more: false,
              sync_ts: 1765890100,
              db_mtime: 1765890100,
              wal_applied: true,
            });
          }
          if (path === "/v1/messages/send") {
            assert.equal(body.chat, "msg_candidates");
            sentTexts.push(body.text);
            return jsonResp(200, {
              status: "sent",
              results: [{ chat: body.chat, status: "sent", reason: null, stage: "verified" }],
            });
          }
          return jsonResp(404, { error: { code: "not_found", retryable: false } });
        },
      });

      const multi = new MultiSourceSuggestRunner(cfg, {
        client,
        completeFn: async (msgs) => {
          const userPrompt = String(msgs[1].content);
          if (userPrompt.includes("alice")) {
            seenPrompts.set("alice", userPrompt);
            return JSON.stringify({
              candidates: [
                { angle: "warm", text: "B方案一：行啊待会见" },
                { angle: "wit", text: "B方案二：你卡点挺准的" },
                { angle: "direct", text: "B方案三：七点老地方" },
              ],
            });
          }
          seenPrompts.set("bob", userPrompt);
          return JSON.stringify({
            candidates: [
              { angle: "warm", text: "N方案一：刚看到，这就来" },
              { angle: "wit", text: "N方案二：半夜突袭我是吧" },
              { angle: "direct", text: "N方案三：可以，发我位置" },
            ],
          });
        },
        logger: silentLogger,
      });

      // Poll 1: bob silently bootstraps (zero sends), alice has no new msgs.
      await multi.pollOnce({ flushImmediately: true });
      assert.equal(sentTexts.length, 0);
      assert.equal(multi.getStates().bob.bootstrapped, true);
      assert.equal(multi.getStates().bob.afterSeq, 50);

      // Poll 2: BOTH alice and Bob send new messages at the same time.
      db.alice.push({
        key: "svr:b1",
        sort_seq: 200,
        ts: 1765890200,
        kind: "text",
        sender_role: "peer",
        sender_name: "alice",
        text: "今晚还去吗",
        redacted: false,
      });
      db.bob.push({
        key: "svr:n1",
        sort_seq: 201,
        ts: 1765890201,
        kind: "text",
        sender_role: "peer",
        sender_name: "Bob",
        text: "睡了没",
        redacted: false,
      });

      await multi.pollOnce({ flushImmediately: true });

      // Total 8 messages: 4 for one source consecutively, THEN 4 for the other (zero interleaving).
      assert.equal(sentTexts.length, 8);
      const firstGroup = sentTexts.slice(0, 4);
      const secondGroup = sentTexts.slice(4, 8);
      const firstIsAlice = firstGroup[0].startsWith("alice ·");
      const aliceBlock = firstIsAlice ? firstGroup : secondGroup;
      const noNickBlock = firstIsAlice ? secondGroup : firstGroup;

      assert.match(aliceBlock[0], /^alice · \d{2}:\d{2}\n来信：今晚还去吗\n↓ 3 条 Poke 建议$/);
      assert.equal(aliceBlock[1], "B方案一：行啊待会见");
      assert.equal(aliceBlock[2], "B方案二：你卡点挺准的");
      assert.equal(aliceBlock[3], "B方案三：七点老地方");

      assert.match(noNickBlock[0], /^Bob · \d{2}:\d{2}\n来信：睡了没\n↓ 3 条 Poke 建议$/);
      assert.equal(noNickBlock[1], "N方案一：刚看到，这就来");
      assert.equal(noNickBlock[2], "N方案二：半夜突袭我是吧");
      assert.equal(noNickBlock[3], "N方案三：可以，发我位置");

      // Context isolation & serialized reads check: neither prompt contains the other contact's messages,
      // and concurrent read polls never overlap on wechat-agent's read rwlock.
      assert.equal(maxConcurrentReads, 1);
      assert.match(seenPrompts.get("alice"), /alice的专属旧上下文/);
      assert.doesNotMatch(seenPrompts.get("alice"), /Bob的历史消息/);
      assert.match(seenPrompts.get("bob"), /Bob的历史消息/);
      assert.doesNotMatch(seenPrompts.get("bob"), /alice的专属旧上下文/);
    });
  });

  it("preserves uncommitted cursor when shutdown interrupts before summary sends inside delivery lock", async () => {
    await withTempDir(async (dir) => {
      const stateFile = join(dir, "state.json");
      let sendCalled = 0;
      let releaseLock;
      const lockGate = new Promise((r) => {
        releaseLock = r;
      });

      const cfg = parseWeChatSuggestConfig(
        {
          stateFile,
          wechat: {
            agentUrl: "http://127.0.0.1:8765",
            token: "tok_stop",
            sourceTarget: "alice",
            sinkTarget: "msg_candidates",
            fetchImages: false,
          },
          llm: { baseUrl: "http://127.0.0.1:8317/v1", apiKey: "k", model: "m" },
          polling: { bootstrap: "from_zero", debounceMs: 0 },
          delivery: { sendGapMs: 0 },
        },
        { baseDir: dir },
      );

      const client = new WeChatAgentClient({
        wechat: cfg.wechat,
        delivery: cfg.delivery,
        requestFn: async (req) => {
          const path = new URL(req.url).pathname;
          if (path === "/v1/messages/read") {
            return jsonResp(200, {
              schema: 2,
              items: [
                {
                  key: "svr:888",
                  sort_seq: 888,
                  ts: 1765895000,
                  kind: "text",
                  sender_role: "peer",
                  sender_name: "alice",
                  text: "停机前别丢我",
                  redacted: false,
                },
              ],
              next_seq: 888,
              has_more: false,
              sync_ts: 1765895001,
              db_mtime: 1765895000,
              wal_applied: true,
            });
          }
          sendCalled++;
          return jsonResp(200, {
            status: "sent",
            results: [{ chat: "msg_candidates", status: "sent", reason: null, stage: "verified" }],
          });
        },
      });

      const runner = new WeChatSuggestRunner(cfg, {
        client,
        completeFn: async () =>
          JSON.stringify({
            candidates: [
              { angle: "warm", text: "不会丢的放心" },
              { angle: "wit", text: "稳得很，跑不了" },
              { angle: "direct", text: "收到，马上看" },
            ],
          }),
        logger: silentLogger,
        withDeliveryLock: async (fn) => {
          await lockGate;
          return await fn();
        },
      });

      const pollPromise = runner.pollOnce({ flushImmediately: true });
      // Allow poll + LLM generation to reach withDeliveryLock, then request stop before lock releases.
      await new Promise((r) => setTimeout(r, 20));
      const stopPromise = runner.stop();
      releaseLock();
      const [rec] = await Promise.all([pollPromise, stopPromise]);

      assert.equal(rec, null);
      assert.equal(sendCalled, 0);
      assert.equal(runner.getState().afterSeq, 0);
      assert.equal(runner.getState().seenKeys.includes("svr:888"), false);
    });
  });

  it("retries transient media_not_found with fresh=true, falls back to thumb on oversize images, routes visionModel, and persists imageSummary into follow-up context", async () => {
    await withTempDir(async (dir) => {
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
        "base64",
      );
      const stateFile = join(dir, "state.json");
      const sentTexts = [];
      const mediaReqs = [];
      const llmCalls = [];
      let messages = [
        {
          key: "svr:img_race",
          sort_seq: 601,
          ts: 1765900100,
          kind: "image",
          sender_role: "peer",
          sender_name: "alice",
          text: "",
          redacted: false,
          media: { kind: "image", name: "", ext: "png", size: 90000 },
        },
        {
          key: "svr:img_huge",
          sort_seq: 602,
          ts: 1765900101,
          kind: "image",
          sender_role: "peer",
          sender_name: "alice",
          text: "",
          redacted: false,
          media: { kind: "image", name: "", ext: "png", size: 999999 },
        },
        {
          key: "svr:txt_short",
          sort_seq: 603,
          ts: 1765900102,
          kind: "text",
          sender_role: "peer",
          sender_name: "alice",
          text: "选哪",
          redacted: false,
        },
      ];

      const cfg = parseWeChatSuggestConfig(
        {
          stateFile,
          wechat: {
            agentUrl: "http://127.0.0.1:8765",
            token: "tok_vision",
            sourceTarget: "alice",
            sourceDisplayName: "alice",
            sinkTarget: "msg_candidates",
            fetchImages: true,
            maxImageBytes: 65536,
            maxImagesPerBurst: 3,
            imageFetchRetries: 2,
            imageFetchRetryDelayMs: 50,
          },
          llm: {
            baseUrl: "http://127.0.0.1:8317/v1",
            apiKey: "k",
            model: "text-fast-model",
            visionModel: "vision-pro-model",
            maxTokens: 1200,
            visionMaxTokens: 3600,
          },
          polling: { bootstrap: "from_zero", debounceMs: 0 },
          delivery: { sendGapMs: 0 },
          style: { timeZone: "Asia/Shanghai" },
        },
        { baseDir: dir },
      );

      let raceAttempts = 0;
      const client = new WeChatAgentClient({
        wechat: cfg.wechat,
        delivery: cfg.delivery,
        sleepFn: instantSleep,
        requestFn: async (req) => {
          const path = new URL(req.url).pathname;
          const body = req.body ? JSON.parse(req.body.toString("utf8")) : {};
          if (path === "/v1/messages/read") {
            const filtered = messages.filter((m) => m.sort_seq > body.after_seq);
            const nextSeq =
              filtered.length > 0 ? filtered[filtered.length - 1].sort_seq : body.after_seq;
            return jsonResp(200, {
              schema: 2,
              items: filtered,
              next_seq: nextSeq,
              has_more: false,
              sync_ts: 1765900200,
              db_mtime: 1765900200,
              wal_applied: true,
            });
          }
          if (path === "/v1/messages/media") {
            mediaReqs.push(body);
            if (body.key === "svr:img_race") {
              raceAttempts++;
              if (raceAttempts === 1) {
                return jsonResp(404, { error: { code: "media_not_found", retryable: false } });
              }
              assert.equal(body.fresh, true);
              return {
                statusCode: 200,
                headers: { "content-type": "image/png", "x-media-variant": "original" },
                body: tinyPng,
              };
            }
            if (body.key === "svr:img_huge") {
              if (body.variant === "auto") {
                return jsonResp(413, { error: { code: "media_too_large", retryable: false } });
              }
              assert.equal(body.variant, "thumb");
              return {
                statusCode: 200,
                headers: { "content-type": "image/jpeg", "x-media-variant": "thumb" },
                body: tinyPng,
              };
            }
          }
          if (path === "/v1/messages/send") {
            sentTexts.push(body.text);
            return jsonResp(200, {
              status: "sent",
              results: [{ chat: body.chat, status: "sent", reason: null, stage: "verified" }],
            });
          }
          return jsonResp(404, { error: { code: "not_found", retryable: false } });
        },
      });

      const runner = new WeChatSuggestRunner(cfg, {
        client,
        completeFn: async (msgs, llm) => {
          llmCalls.push({ msgs, model: llm.model, maxTokens: llm.maxTokens });
          if (llmCalls.length === 1) {
            return JSON.stringify({
              image_summary: "黑白两款机械键盘对比照片",
              candidates: [
                { angle: "warm", text: "白色那把看着更清爽一点，摆你桌面上应该挺搭的，键帽也耐看" },
                { angle: "wit", text: "小孩子才做选择，反正你最后大概率还是会嫌白的不耐脏" },
                { angle: "direct", text: "投白色一票，颜值高不少" },
              ],
            });
          }
          return JSON.stringify({
            candidates: [
              { angle: "warm", text: "确实怕脏的话黑色省心很多" },
              { angle: "wit", text: "我就知道你纠结半天还是会倒向耐脏派" },
              { angle: "direct", text: "那就直接冲黑色吧" },
            ],
          });
        },
        logger: silentLogger,
        sleepFn: instantSleep,
      });

      const rec1 = await runner.pollOnce({ flushImmediately: true });
      assert.ok(rec1);
      assert.equal(rec1.imageCount, 2);
      assert.equal(rec1.imageSummary, "黑白两款机械键盘对比照片");
      assert.equal(llmCalls.length, 1);
      assert.equal(llmCalls[0].model, "vision-pro-model");
      assert.equal(llmCalls[0].maxTokens, 3600);
      assert.ok(Array.isArray(llmCalls[0].msgs[1].content));
      assert.equal(
        llmCalls[0].msgs[1].content.filter((p) => p.type === "image_url").length,
        2,
      );
      assert.match(
        sentTexts[0],
        /来信：\[图片\] \/ \[图片：黑白两款机械键盘对比照片\] \/ 选哪/,
      );
      assert.deepEqual(
        rec1.candidates.map((c) => c.issues.length),
        [0, 0, 0],
      );

      messages = [
        ...messages,
        {
          key: "svr:txt_followup",
          sort_seq: 604,
          ts: 1765900130,
          kind: "text",
          sender_role: "peer",
          sender_name: "alice",
          text: "白色的会不会不耐脏",
          redacted: false,
        },
      ];

      const rec2 = await runner.pollOnce({ flushImmediately: true });
      assert.ok(rec2);
      assert.equal(llmCalls.length, 2);
      assert.equal(llmCalls[1].model, "text-fast-model");
      assert.equal(llmCalls[1].maxTokens, 1200);
      assert.equal(typeof llmCalls[1].msgs[1].content, "string");
      assert.match(String(llmCalls[1].msgs[1].content), /黑白两款机械键盘对比照片/);
    });
  });

  it("cleans quote-wrapped numbering and angle labels, and supports content/message candidate aliases", () => {
    const style = { normalizePunctuation: true, stripTrailingPeriod: true };
    assert.equal(cleanCandidateText("“1. 行啊，七点见。”", style), "行啊，七点见");
    assert.equal(cleanCandidateText('"方案一：这就下楼。"', style), "这就下楼");
    assert.equal(cleanCandidateText("轻调侃：你这反射弧有点长。", style), "你这反射弧有点长");
    assert.equal(cleanCandidateText("warm: 路上注意安全。", style), "路上注意安全");
    assert.equal(cleanCandidateText("direct-flight faster", style), "direct-flight faster");

    const parsed = parseSuggestResponseFromRawOutput(
      JSON.stringify({
        image_summary: "截图：排队等位 38 桌",
        candidates: [
          { angle: "warm", content: "还要排三十多桌啊，先去旁边逛逛" },
          { angle: "wit", message: "这队排完刚好直接吃宵夜" },
          { angle: "direct", reply: "要不换隔壁那家" },
        ],
      }),
      3,
    );
    assert.equal(parsed.imageSummary, "排队等位 38 桌");
    assert.equal(parsed.candidates.length, 3);
    assert.equal(parsed.candidates[0].text, "还要排三十多桌啊，先去旁边逛逛");
    assert.equal(parsed.candidates[1].text, "这队排完刚好直接吃宵夜");
    assert.equal(parsed.candidates[2].text, "要不换隔壁那家");
  });

  it("maps oversize HTTP media streams (Content-Length and chunked) to 413 media_too_large and falls back to thumb", async () => {
    await withTempDir(async (dir) => {
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
        "base64",
      );
      const seenVariants = [];
      const srv = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
          if (req.url === "/v1/messages/read") {
            const items =
              body.after_seq < 700
                ? [
                    {
                      key: "svr:cl_big",
                      sort_seq: 699,
                      ts: 1765905000,
                      kind: "image",
                      sender_role: "peer",
                      sender_name: "alice",
                      text: "",
                      redacted: false,
                    },
                    {
                      key: "svr:chunk_big",
                      sort_seq: 700,
                      ts: 1765905001,
                      kind: "image",
                      sender_role: "peer",
                      sender_name: "alice",
                      text: "",
                      redacted: false,
                    },
                  ]
                : [];
            const payload = Buffer.from(
              JSON.stringify({
                schema: 2,
                items,
                next_seq: 700,
                has_more: false,
                sync_ts: 1765905002,
                db_mtime: 1765905000,
                wal_applied: true,
              }),
            );
            res.writeHead(200, { "content-type": "application/json", "content-length": payload.length });
            res.end(payload);
            return;
          }
          if (req.url === "/v1/messages/media") {
            seenVariants.push(`${body.key}:${body.variant}`);
            if (body.variant === "thumb") {
              res.writeHead(200, {
                "content-type": "image/png",
                "content-length": tinyPng.length,
                "x-media-variant": "thumb",
              });
              res.end(tinyPng);
              return;
            }
            const bigBuf = Buffer.alloc(90_000, 0x61);
            if (body.key === "svr:cl_big") {
              res.writeHead(200, {
                "content-type": "image/png",
                "content-length": bigBuf.length,
              });
              res.end(bigBuf);
              return;
            }
            res.writeHead(200, { "content-type": "image/png" });
            res.write(bigBuf.subarray(0, 40_000));
            res.end(bigBuf.subarray(40_000));
            return;
          }
          const sent = Buffer.from(
            JSON.stringify({
              status: "sent",
              results: [{ chat: body.chat, status: "sent", reason: null, stage: "verified" }],
            }),
          );
          res.writeHead(200, { "content-type": "application/json", "content-length": sent.length });
          res.end(sent);
        });
      });

      await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
      try {
        const addr = srv.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const cfg = parseWeChatSuggestConfig(
          {
            stateFile: join(dir, "state.json"),
            wechat: {
              agentUrl: `127.0.0.1:${port}`,
              token: "tok_stream",
              sourceTarget: "alice",
              sinkTarget: "msg_candidates",
              maxImageBytes: 65_536,
            },
            llm: { baseUrl: "127.0.0.1:8317/v1", apiKey: "k", model: "m" },
            polling: { bootstrap: "from_zero", debounceMs: 0 },
            delivery: { sendGapMs: 0 },
          },
          { baseDir: dir },
        );
        const client = new WeChatAgentClient({
          wechat: cfg.wechat,
          delivery: cfg.delivery,
          sleepFn: instantSleep,
        });

        await assert.rejects(
          () => client.fetchMedia({ chat: "alice", key: "svr:chunk_big", variant: "auto" }),
          (err) => err instanceof WeChatAgentHttpError && err.statusCode === 413 && err.code === "media_too_large",
        );

        const runner = new WeChatSuggestRunner(cfg, {
          client,
          completeFn: async () =>
            JSON.stringify({
              image_summary: "两张缩略图均成功回退加载",
              candidates: [
                { angle: "warm", text: "这两张看着都挺清楚的，直接订第一家吧" },
                { angle: "wit", text: "你这截图截得比菜单还长" },
                { angle: "direct", text: "选第一个就行" },
              ],
            }),
          logger: silentLogger,
          sleepFn: instantSleep,
        });
        const rec = await runner.pollOnce({ flushImmediately: true });
        assert.ok(rec);
        assert.equal(rec.imageCount, 2);
        assert.ok(seenVariants.includes("svr:cl_big:thumb"));
        assert.ok(seenVariants.includes("svr:chunk_big:thumb"));
      } finally {
        await new Promise((resolve) => srv.close(resolve));
      }
    });
  });

  it("attributes imageSummary to last fetched image on partial fetch failure, aborts during image retry on stop, and excludes unsent candidates from recentCandidates", async () => {
    await withTempDir(async (dir) => {
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
        "base64",
      );
      const sentTexts = [];
      let capturedPromptText = "";
      let rejectSend = false;

      const cfg = parseWeChatSuggestConfig(
        {
          stateFile: join(dir, "state.json"),
          wechat: {
            agentUrl: "127.0.0.1:8765",
            token: "tok_partial",
            sourceTarget: "alice",
            sinkTarget: "msg_candidates",
            imageFetchRetries: 0,
          },
          llm: { baseUrl: "127.0.0.1:8317/v1", apiKey: "k", model: "m" },
          polling: { bootstrap: "from_zero", debounceMs: 0 },
          delivery: { sendGapMs: 0 },
        },
        { baseDir: dir },
      );

      let messages = [
        {
          key: "svr:img_ok",
          sort_seq: 801,
          ts: 1765910000,
          kind: "image",
          sender_role: "peer",
          sender_name: "alice",
          text: "",
          redacted: false,
        },
        {
          key: "svr:img_missing",
          sort_seq: 802,
          ts: 1765910001,
          kind: "image",
          sender_role: "peer",
          sender_name: "alice",
          text: "",
          redacted: false,
        },
      ];

      const client = new WeChatAgentClient({
        wechat: cfg.wechat,
        delivery: cfg.delivery,
        sleepFn: instantSleep,
        requestFn: async (req) => {
          const path = new URL(req.url).pathname;
          const body = req.body ? JSON.parse(req.body.toString("utf8")) : {};
          if (path === "/v1/messages/read") {
            const items = messages.filter((m) => m.sort_seq > body.after_seq);
            return jsonResp(200, {
              schema: 2,
              items,
              next_seq: items.length > 0 ? items[items.length - 1].sort_seq : body.after_seq,
              has_more: false,
              sync_ts: 1765910005,
              db_mtime: 1765910001,
              wal_applied: true,
            });
          }
          if (path === "/v1/messages/media") {
            if (body.key === "svr:img_ok") {
              return { statusCode: 200, headers: { "content-type": "image/png" }, body: tinyPng };
            }
            return jsonResp(404, { error: { code: "media_not_found", retryable: false } });
          }
          if (rejectSend) {
            return jsonResp(404, { error: { code: "target_not_found", retryable: false } });
          }
          sentTexts.push(body.text);
          return jsonResp(200, {
            status: "sent",
            results: [{ chat: body.chat, status: "sent", reason: null, stage: "verified" }],
          });
        },
      });

      const runner = new WeChatSuggestRunner(cfg, {
        client,
        completeFn: async (msgs) => {
          const userContent = msgs[1].content;
          if (Array.isArray(userContent)) {
            capturedPromptText = userContent.find((p) => p.type === "text")?.text ?? "";
          }
          return JSON.stringify({
            image_summary: "橘猫趴在显示器上方睡觉",
            candidates: [
              { angle: "warm", text: "你家主子这睡姿也太惬意了，小心待会滑下来" },
              { angle: "wit", text: "天然显示器增高架加暖手宝" },
              { angle: "direct", text: "第二张图没刷出来，刚发的是啥" },
            ],
          });
        },
        logger: silentLogger,
        sleepFn: instantSleep,
      });

      const rec1 = await runner.pollOnce({ flushImmediately: true });
      assert.ok(rec1);
      assert.equal(rec1.imageCount, 1);
      assert.match(capturedPromptText, /\[图片\][\s\S]*\[图片（未加载）\]/);
      assert.match(sentTexts[0], /来信：\[图片：橘猫趴在显示器上方睡觉\] \/ \[图片\]/);
      const storedByKey = Object.fromEntries(
        runner.getState().recentMessages.map((m) => [m.key, m.text]),
      );
      assert.equal(storedByKey["svr:img_ok"], "[图片：橘猫趴在显示器上方睡觉]");
      assert.equal(storedByKey["svr:img_missing"], "[图片]");
      assert.equal(runner.getState().recentCandidates.length, 3);

      rejectSend = true;
      messages.push({
        key: "svr:txt_fail_send",
        sort_seq: 803,
        ts: 1765910020,
        kind: "text",
        sender_role: "peer",
        sender_name: "alice",
        text: "这只猫八斤了",
        redacted: false,
      });
      const recFail = await runner.pollOnce({ flushImmediately: true });
      assert.ok(recFail);
      assert.equal(runner.getState().recentCandidates.length, 3);

      let releaseRetrySleep;
      const retrySleepGate = new Promise((r) => {
        releaseRetrySleep = r;
      });
      let notifyEnteringSleep;
      const enteredSleep = new Promise((r) => {
        notifyEnteringSleep = r;
      });
      let llmCalledOnStop = 0;
      const cfgStop = parseWeChatSuggestConfig(
        {
          stateFile: join(dir, "state-stop.json"),
          wechat: {
            agentUrl: "127.0.0.1:8765",
            token: "tok_stop_img",
            sourceTarget: "alice",
            sinkTarget: "msg_candidates",
            imageFetchRetries: 2,
            imageFetchRetryDelayMs: 500,
          },
          llm: { baseUrl: "127.0.0.1:8317/v1", apiKey: "k", model: "m" },
          polling: { bootstrap: "from_zero", debounceMs: 0 },
          delivery: { sendGapMs: 0 },
        },
        { baseDir: dir },
      );
      const clientStop = new WeChatAgentClient({
        wechat: cfgStop.wechat,
        delivery: cfgStop.delivery,
        requestFn: async (req) => {
          const path = new URL(req.url).pathname;
          if (path === "/v1/messages/read") {
            return jsonResp(200, {
              schema: 2,
              items: [
                {
                  key: "svr:img_slow",
                  sort_seq: 901,
                  ts: 1765910100,
                  kind: "image",
                  sender_role: "peer",
                  sender_name: "alice",
                  text: "",
                  redacted: false,
                },
              ],
              next_seq: 901,
              has_more: false,
              sync_ts: 1765910101,
              db_mtime: 1765910100,
              wal_applied: true,
            });
          }
          return jsonResp(404, { error: { code: "media_not_found", retryable: false } });
        },
      });
      const runnerStop = new WeChatSuggestRunner(cfgStop, {
        client: clientStop,
        completeFn: async () => {
          llmCalledOnStop++;
          return JSON.stringify({ candidates: [] });
        },
        logger: silentLogger,
        sleepFn: async () => {
          notifyEnteringSleep();
          await retrySleepGate;
        },
      });
      const pPoll = runnerStop.pollOnce({ flushImmediately: true });
      await enteredSleep;
      const pStop = runnerStop.stop();
      releaseRetrySleep();
      const [stopRec] = await Promise.all([pPoll, pStop]);
      assert.equal(stopRec, null);
      assert.equal(llmCalledOnStop, 0);
      assert.equal(runnerStop.getState().afterSeq, 0);
    });
  });
});
