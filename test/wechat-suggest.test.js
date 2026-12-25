import assert from "node:assert/strict";
import http from "node:http";
import { Duplex } from "node:stream";
import { deflateSync } from "node:zlib";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { analyzeUserStyle } from "../src/analyze.ts";
import {
  appendRecentCandidates,
  applyHistoryBudgetAndSessionGaps,
  buildSuggestContractSection,
  classifyTurnDynamicsFromLastTurn,
  cleanCandidateText,
  cleanImageSummary,
  createEmptyState,
  DEFAULT_SUGGEST_PERSONA,
  evaluateCandidates,
  evaluateSingleCandidate,
  foldHistoricalLongPasteMessage,
  formatIncomingSummary,
  generatePokeSuggestions,
  hasSubstantivePeerQuestion,
  loadMultiSuggestState,
  loadSuggestState,
  loadWeChatSuggestConfig,
  mergeReadOnlyCursorSnapshot,
  MultiSourceSuggestRunner,
  openSyncedCursorStore,
  parseCandidatesFromRawOutput,
  parseSuggestResponseFromRawOutput,
  parseWeChatSuggestConfig,
  rememberSeenKey,
  reorderSuggestSystemPrompt,
  saveSuggestState,
  selectFreshRecentCandidates,
  shouldSkipClosingAckBurst,
  sliceFreshHistoryWindow,
  SuggestSessionPool,
  summarizeLongStructuredPaste,
  WeChatAgentClient,
  WeChatAgentHttpError,
  WeChatSuggestRunner,
} from "../src/wechat-suggest/index.ts";

const HTTP_PREFIX = ["ht", "tp://"].join("");

function loopbackUrl(hostPortPath) {
  return `${HTTP_PREFIX}${hostPortPath}`;
}

function crc32Png(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32Png(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createValid1x1PngBuffer() {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = deflateSync(Buffer.from([0, 240, 240, 240]));
  return Buffer.concat([
    sig,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function createInMemorySocketPair() {
  let clientSide;
  let serverSide;
  const makeHalf = (getPeer) => {
    const sock = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        const peer = getPeer();
        if (peer && !peer.destroyed) {
          peer.push(chunk);
        }
        cb();
      },
      final(cb) {
        const peer = getPeer();
        if (peer && !peer.destroyed) {
          peer.push(null);
        }
        cb();
      },
    });
    sock.connecting = false;
    sock.setTimeout = () => sock;
    sock.setNoDelay = () => sock;
    sock.setKeepAlive = () => sock;
    sock.unref = () => sock;
    sock.ref = () => sock;
    sock.remoteAddress = "127.0.0.1";
    sock.remotePort = 54321;
    return sock;
  };
  clientSide = makeHalf(() => serverSide);
  serverSide = makeHalf(() => clientSide);
  clientSide.on("close", () => {
    if (!serverSide.destroyed) serverSide.destroy();
  });
  serverSide.on("close", () => {
    if (!clientSide.destroyed) clientSide.destroy();
  });
  return { clientSide, serverSide };
}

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

let mockPortSeq = 19100;

async function withMockOpenAiServer(handler, fn) {
  const port = ++mockPortSeq;
  const hostPrefix = loopbackUrl(`127.0.0.1:${port}/v1`);
  const recorded = [];
  const origFetch = globalThis.fetch;

  globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (!url.startsWith(hostPrefix)) {
      return origFetch(input, init);
    }

    let rawBody = "";
    if (typeof init?.body === "string") {
      rawBody = init.body;
    } else if (init?.body instanceof Uint8Array || Buffer.isBuffer(init?.body)) {
      rawBody = Buffer.from(init.body).toString("utf8");
    } else if (typeof input === "object" && input && "text" in input && !init?.body) {
      rawBody = await input.clone().text();
    }
    const body = rawBody ? JSON.parse(rawBody) : {};
    recorded.push({ url, body });

    const replyText = await handler(body, recorded.length);
    if (body.stream) {
      const encoder = new TextEncoder();
      const chunk1 = {
        id: `chatcmpl-test-${recorded.length}`,
        object: "chat.completion.chunk",
        created: 1765900000,
        model: body.model || "test-model",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: replyText },
            finish_reason: null,
          },
        ],
      };
      const chunk2 = {
        id: `chatcmpl-test-${recorded.length}`,
        object: "chat.completion.chunk",
        created: 1765900000,
        model: body.model || "test-model",
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 },
      };
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk1)}\n\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk2)}\n\n`));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    }

    return new Response(
      JSON.stringify({
        id: `chatcmpl-test-${recorded.length}`,
        object: "chat.completion",
        created: 1765900000,
        model: body.model || "test-model",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: replyText },
          },
        ],
        usage: { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 },
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  };

  try {
    return await fn({
      baseUrl: `127.0.0.1:${port}/v1`,
      recorded,
    });
  } finally {
    globalThis.fetch = origFetch;
  }
}

const silentLogger = {
  info() {},
  warn() {},
  error() {},
};

const instantSleep = async () => {};

describe("wechat-suggest v2 config", () => {
  it("resolves credentials from tokenFile & agentDir settings/models and inherits default persona from poke-style.json", async () => {
    await withTempDir((dir) => {
      writeFileSync(
        join(dir, "wechat-token.json"),
        JSON.stringify({ base_url: loopbackUrl("127.0.0.1:8765"), token: "tok_test_12345678" }),
      );
      writeFileSync(
        join(dir, "settings.json"),
        JSON.stringify({
          defaultProvider: "gateway",
          defaultModel: "auto/deepseek-v4.1-flash",
          defaultThinkingLevel: "max",
        }),
      );
      writeFileSync(
        join(dir, "models.json"),
        JSON.stringify({
          providers: {
            gateway: {
              baseUrl: loopbackUrl("127.0.0.1:18080/v1"),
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
            tokenFile: "./wechat-token.json",
            sourceTarget: "alice",
            sinkTarget: "suggest_sink",
          },
          style: {},
        }),
      );

      const cfg = loadWeChatSuggestConfig(cfgPath);
      assert.equal(cfg.wechat.agentUrl, loopbackUrl("127.0.0.1:8765"));
      assert.equal(cfg.wechat.token, "tok_test_12345678");
      assert.equal(cfg.wechat.sourceTarget, "alice");
      assert.equal(cfg.wechat.sinkTarget, "suggest_sink");
      assert.equal(cfg.llm.provider, "gateway");
      assert.equal(cfg.llm.baseUrl, loopbackUrl("127.0.0.1:18080/v1"));
      assert.equal(cfg.llm.apiKey, "key_local_999");
      assert.equal(cfg.llm.model, "auto/deepseek-v4.1-flash");
      assert.equal(cfg.llm.reasoningEffort, "max");
      assert.equal(DEFAULT_SUGGEST_PERSONA, "perlica");
      assert.equal(cfg.style.persona, "perlica");
      assert.equal(cfg.style.inheritDefaultPersona, true);
      assert.equal(cfg.style.candidateCount, 3);

      const pureCfg = parseWeChatSuggestConfig(
        {
          wechat: {
            token: "tok_pure_12345678",
            sourceTarget: "alice",
            sinkTarget: "suggest_sink",
          },
          llm: { baseUrl: "127.0.0.1:18080/v1", apiKey: "k", model: "m" },
          style: { persona: "none" },
        },
        { baseDir: dir },
      );
      assert.equal(pureCfg.style.persona, null);
      assert.equal(pureCfg.style.inheritDefaultPersona, false);

      const explicitNullCfg = parseWeChatSuggestConfig(
        {
          wechat: {
            token: "tok_null_12345678",
            sourceTarget: "alice",
            sinkTarget: "suggest_sink",
          },
          llm: { baseUrl: "127.0.0.1:18080/v1", apiKey: "k", model: "m" },
          style: { persona: null },
        },
        { baseDir: dir },
      );
      assert.equal(explicitNullCfg.style.persona, null);
      assert.equal(explicitNullCfg.style.inheritDefaultPersona, false);
    });
  });

  it("enforces fail-closed anti-loop and closed-key checks", () => {
    assert.throws(
      () =>
        parseWeChatSuggestConfig({
          wechat: {
            agentUrl: "127.0.0.1:8765",
            token: "tok_abc_12345678",
            sourceTarget: "alice",
            sinkTarget: "Alice",
          },
          llm: { baseUrl: "127.0.0.1:18080/v1", apiKey: "k", model: "m" },
        }),
      /distinct targets/i,
    );

    assert.throws(
      () =>
        parseWeChatSuggestConfig({
          wechat: {
            agentUrl: "127.0.0.1:8765",
            token: "tok_abc_12345678",
            sourceTarget: "alice",
            sinkTarget: "suggest_sink",
          },
          llm: { baseUrl: "127.0.0.1:18080/v1", apiKey: "k", model: "m" },
          polling: { pollInterval: 2000 },
        }),
      /Unknown config key "polling\.pollInterval"/,
    );
  });
});

describe("pi-wechat Keep-Alive transport & safety invariants", () => {
  it("reuses HTTP/1.1 Keep-Alive connections across multi-source polling and aborts oversize media streams with 413", async () => {
    let createdSockets = 0;
    let totalRequests = 0;
    const srv = http.createServer((req, res) => {
      totalRequests++;
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        if (req.url === "/v1/messages/media") {
          const bigBuf = Buffer.alloc(90_000, 0x61);
          res.writeHead(200, { "content-type": "image/png" });
          res.write(bigBuf.subarray(0, 40_000));
          res.end(bigBuf.subarray(40_000));
          return;
        }
        const payload = Buffer.from(
          JSON.stringify({
            schema: 2,
            items: [],
            next_seq: body.after_seq ?? 0,
            has_more: false,
            sync_ts: 1765900000,
            db_mtime: 1765900000,
            wal_applied: true,
          }),
          "utf8",
        );
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": payload.length,
        });
        res.end(payload);
      });
    });

    const client = new WeChatAgentClient({
      wechat: {
        agentUrl: "127.0.0.1:8765",
        token: "tok_keepalive_123456",
        healthTimeoutMs: 2000,
        statusTimeoutMs: 2000,
        readTimeoutMs: 2000,
        mediaTimeoutMs: 2000,
        sendTimeoutMs: 2000,
        maxImageBytes: 65_536,
      },
      delivery: { maxBusyRetries: 2, busyRetryDelayMs: 10 },
      keepAlive: true,
      maxSockets: 2,
      createConnection: () => {
        createdSockets++;
        const { clientSide, serverSide } = createInMemorySocketPair();
        process.nextTick(() => {
          srv.emit("connection", serverSide);
          clientSide.emit("connect");
        });
        return clientSide;
      },
    });

    try {
      for (let i = 0; i < 20; i++) {
        const chat = i % 2 === 0 ? "alice" : "bob";
        await client.readMessages({ chat, afterSeq: i });
      }
      assert.equal(totalRequests, 20);
      assert.equal(createdSockets, 1);

      await assert.rejects(
        () => client.fetchMedia({ chat: "alice", key: "svr:chunk_big", variant: "auto" }),
        (err) =>
          err instanceof WeChatAgentHttpError &&
          err.statusCode === 413 &&
          err.code === "media_too_large",
      );
    } finally {
      await client.close();
    }
  });

  it("retries confirmed-unsent 503 busy and idle_active, and NEVER retries status=held or socket drops", async () => {
    let busyAttempts = 0;
    let heldCalls = 0;
    let dropCalls = 0;
    const client = new WeChatAgentClient({
      wechat: {
        agentUrl: "127.0.0.1:8765",
        token: "secret_tok_12345678",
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
        const body = JSON.parse(req.body.toString("utf8"));
        if (body.text === "retry_ok") {
          busyAttempts++;
          if (busyAttempts === 1) {
            return jsonResp(503, { error: { code: "busy", retryable: true } });
          }
          if (busyAttempts === 2) {
            return jsonResp(200, {
              status: "rejected",
              results: [
                {
                  chat: "suggest_sink",
                  status: "rejected",
                  reason: "idle_active",
                  stage: "preflight",
                },
              ],
            });
          }
          return jsonResp(200, {
            status: "sent",
            results: [{ chat: "suggest_sink", status: "sent", reason: null, stage: "verified" }],
          });
        }
        if (body.text === "trigger_held") {
          heldCalls++;
          return jsonResp(200, {
            status: "held",
            results: [
              {
                chat: "suggest_sink",
                status: "held",
                reason: "ambiguous_may_have_sent",
                stage: "dispatched",
              },
            ],
          });
        }
        dropCalls++;
        throw new Error("socket hang up with secret_tok_12345678");
      },
    });

    const ok = await client.sendText("suggest_sink", "retry_ok");
    assert.equal(ok.status, "sent");
    assert.equal(ok.attempts, 3);

    const held = await client.sendText("suggest_sink", "trigger_held");
    assert.equal(held.status, "held");
    assert.equal(held.uncertainDelivery, true);
    assert.equal(held.attempts, 1);
    assert.equal(heldCalls, 1);

    const dropped = await client.sendText("suggest_sink", "trigger_drop");
    assert.equal(dropped.status, "held");
    assert.equal(dropped.uncertainDelivery, true);
    assert.equal(dropped.attempts, 1);
    assert.equal(dropCalls, 1);
  });
});

describe("state & WeChatCursorStore persistence", () => {
  it("saves atomically with 0o600 permissions, caps 256 seenKeys, and migrates cursors into WeChatCursorStore", async () => {
    await withTempDir(async (dir) => {
      const stateFile = join(dir, "nested", "state.json");
      const cursorFile = join(dir, "nested", "cursors.json");
      const st = createEmptyState("alice");
      st.bootstrapped = true;
      st.afterSeq = 999001;
      for (let i = 0; i < 300; i++) {
        rememberSeenKey(st, `svr:${i}`);
      }
      await saveSuggestState(stateFile, st);
      assert.equal(statSync(stateFile).mode & 0o777, 0o600);

      const loaded = loadSuggestState(stateFile, "alice");
      assert.equal(loaded.afterSeq, 999001);
      assert.equal(loaded.seenKeys.length, 256);

      const store = await openSyncedCursorStore({
        cursorFile,
        agentDir: dir,
        states: { alice: loaded },
      });
      assert.equal(statSync(cursorFile).mode & 0o777, 0o600);
      assert.equal(store.get("alice")?.afterSeq, 999001);
      assert.equal(store.get("alice")?.recentKeys.length, 256);
    });
  });
});

describe("Embedded Pi SDK Shadow AgentSession, DAG Trunk/Branch & Privacy Sandbox", () => {
  it("parses plain-text === candidates, strips decorations, and keeps legacy JSON fallback compatible", () => {
    const style = { normalizePunctuation: true, stripTrailingPeriod: true };
    assert.equal(cleanCandidateText('1. "行啊，七点见。"', style), "行啊，七点见");
    assert.equal(cleanCandidateText("方案2：**晚上吃火锅**。", style), "晚上吃火锅");
    assert.equal(cleanCandidateText("warm: 路上注意安全。", style), "路上注意安全");

    const plainParsed = parseSuggestResponseFromRawOutput(
      "<think>reasoning</think>\n[画面: 排队等位 38 桌]\n还要排三十多桌啊，先去旁边逛逛\n===\n这队排完刚好直接吃宵夜\n===\n要不换隔壁那家",
      3,
    );
    assert.equal(plainParsed.imageSummary, "排队等位 38 桌");
    assert.deepEqual(
      plainParsed.candidates.map((c) => c.text),
      ["还要排三十多桌啊，先去旁边逛逛", "这队排完刚好直接吃宵夜", "要不换隔壁那家"],
    );

    const blankFallback = parseCandidatesFromRawOutput(
      "行啊待会见\n\n你卡点挺准的\n\n七点老地方",
      3,
    );
    assert.equal(blankFallback.length, 3);
  });

  it("isolates unchosen draft branches from canonical DAG trunk, enforces tool sandbox, and blocks private users/owner.md leakage", async () => {
    await withTempDir(async (dir) => {
      const amrDir = join(dir, "amr-memory");
      mkdirSync(join(amrDir, "users"), { recursive: true });
      mkdirSync(join(amrDir, "scopes", "demo", "wechat-private-alice"), { recursive: true });

      writeFileSync(
        join(amrDir, "users", "owner.md"),
        "- TOP_SECRET_BANK_BALANCE_987654321\n",
        "utf8",
      );
      writeFileSync(
        join(amrDir, "scopes", "demo", "USER.md"),
        "# USER: demo\n- 聊天审美：偏好冷面留白、点到即止的一句话短评。\n",
        "utf8",
      );
      writeFileSync(
        join(amrDir, "scopes", "demo", "wechat-private-alice", "MEMORY.md"),
        "- alice 周五常约火锅。\n",
        "utf8",
      );
      writeFileSync(
        join(dir, "scoped-memory.json"),
        JSON.stringify({ namespace: "demo", amrRepoDir: amrDir }),
        "utf8",
      );
      writeFileSync(
        join(dir, "poke-style.json"),
        JSON.stringify({ enabled: true, persona: "perlica" }),
        "utf8",
      );

      await withMockOpenAiServer(
        async (_body, callIdx) => {
          if (callIdx === 1) return "多半就是运营商自己干的";
          if (callIdx === 2) return "1. 您好，完全没问题，回头我帮你看看 😊";
          if (callIdx === 3) return "问就是反诈";
          if (callIdx === 4) return "改个加密DNS能挡掉大半";
          return "笑问客从何处来";
        },
        async ({ baseUrl, recorded }) => {
          const cfg = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              stateFile: join(dir, "state", "state.json"),
              cursorFile: join(dir, "state", "cursors.json"),
              sessionDir: join(dir, "sessions"),
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_dag_12345678",
                sourceTarget: "alice",
                sourceDisplayName: "alice",
                sinkTarget: "suggest_sink",
              },
              llm: {
                provider: "gateway",
                baseUrl,
                apiKey: "k_local",
                model: "auto/deepseek-v4.1-flash",
                reasoningEffort: "max",
              },
              style: {
                timeZone: "Asia/Shanghai",
              },
            },
            { baseDir: dir },
          );

          const pool = new SuggestSessionPool(cfg);
          try {
            let leaf = await pool.seedHistoryIfEmpty({
              sourceTarget: "alice",
              sourceDisplayName: "alice",
              items: [
                {
                  key: "svr:s1",
                  ts: 1765920000,
                  role: "self",
                  kind: "text",
                  text: "有人发现宽带光猫在偷偷上报浏览记录",
                },
              ],
            });

            const draft1 = await pool.draftSuggestions({
              sourceTarget: "alice",
              sourceDisplayName: "alice",
              burstMessages: [
                {
                  key: "svr:p1",
                  sort_seq: 101,
                  ts: 1765920020,
                  kind: "text",
                  sender_role: "peer",
                  sender_name: "alice",
                  text: "背后一凉",
                  redacted: false,
                },
              ],
              recentCandidates: [],
              trunkLeafId: leaf,
            });

            assert.equal(draft1.turnDynamics, "peer_reacting_to_self");
            assert.equal(draft1.repaired, true);
            assert.equal(draft1.attempts, 2);
            assert.deepEqual(
              draft1.candidates.map((c) => c.text),
              ["多半就是运营商自己干的", "问就是反诈", "改个加密DNS能挡掉大半"],
            );

            for (const forbidden of [
              "bash",
              "read",
              "write",
              "edit",
              "wechat_send",
              "wechat_read",
              "remember_fact",
              "remember_chat_fact",
            ]) {
              assert.ok(
                !draft1.activeTools.includes(forbidden),
                `Forbidden tool "${forbidden}" must not be active`,
              );
            }

            const firstReqMsgs = recorded[0].body.messages;
            const sysText = firstReqMsgs
              .filter((m) => m.role === "system" || m.role === "developer")
              .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
              .join("\n");
            assert.match(sysText, /<poke_style>/);
            assert.match(sysText, /Perlica \(佩丽卡\)/);
            assert.match(sysText, /WeChat delivery notes:/);
            assert.match(sysText, /Reply only to the latest incoming message/);
            assert.doesNotMatch(sysText, /<wechat_suggest_contract>/);
            assert.doesNotMatch(sysText, /You are a coding assistant|<docs>/);
            assert.match(sysText, /偏好冷面留白/);
            assert.match(sysText, /火锅/);
            assert.doesNotMatch(sysText, /TOP_SECRET_BANK_BALANCE_987654321/);
            assert.equal(existsSync(join(dir, "state", "scoped-memory")), false);

            // Verify full KV cache prefix stability: system prompt & prior history messages stay
            // byte-for-byte identical across Slot 1 and Slot 3, with zero leaked repair/draft turns.
            const slot3SysText = recorded[3].body.messages
              .filter((m) => m.role === "system" || m.role === "developer")
              .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
              .join("\n");
            assert.equal(slot3SysText, sysText);

            const slot3NonSys = recorded[3].body.messages.filter(
              (m) => m.role !== "system" && m.role !== "developer",
            );
            assert.doesNotMatch(JSON.stringify(slot3NonSys.slice(0, -1)), /多半就是运营商自己干的|刚才这句草稿|完全没问题/);
            assert.doesNotMatch(JSON.stringify(slot3NonSys), /刚才这句草稿|完全没问题/);
            assert.match(JSON.stringify(slot3NonSys[slot3NonSys.length - 1]), /\[Alternative angle\].*多半就是运营商自己干的/);

            leaf = await pool.commitSelfMessageToTrunk({
              sourceTarget: "alice",
              sourceDisplayName: "alice",
              text: "问就是反诈",
              timestampSec: 1765920040,
              trunkLeafId: draft1.trunkLeafId,
            });

            const draft2 = await pool.draftSuggestions({
              sourceTarget: "alice",
              sourceDisplayName: "alice",
              burstMessages: [
                {
                  key: "svr:p2",
                  sort_seq: 102,
                  ts: 1765920100,
                  kind: "text",
                  sender_role: "peer",
                  sender_name: "alice",
                  text: "垂死病中惊坐起",
                  redacted: false,
                },
              ],
              recentCandidates: draft1.candidates.map((c) => c.text),
              trunkLeafId: leaf,
            });

            assert.equal(draft2.repaired, false);
            assert.equal(draft2.attempts, 1);
            assert.deepEqual(
              draft2.candidates.map((c) => c.text),
              ["笑问客从何处来", "笑问客从何处来", "笑问客从何处来"],
            );
            assert.equal(recorded.length, 7);

            const round2NonSys = recorded[4].body.messages.filter(
              (m) => m.role !== "system" && m.role !== "developer",
            );
            const serializedRound2 = JSON.stringify(round2NonSys);
            assert.match(serializedRound2, /有人发现宽带光猫在偷偷上报浏览记录/);
            assert.match(serializedRound2, /背后一凉/);
            assert.match(serializedRound2, /问就是反诈/);
            assert.doesNotMatch(serializedRound2, /改个加密DNS能挡掉大半/);
            assert.doesNotMatch(serializedRound2, /多半就是运营商自己干的/);
            assert.doesNotMatch(serializedRound2, /刚才这句草稿/);

            const snap = await pool.inspectSourceSession("alice", "alice", draft2.trunkLeafId);
            assert.equal(snap.trunkMessages.length, 4);
            assert.deepEqual(
              snap.trunkMessages.map((m) => m.role),
              ["assistant", "user", "assistant", "user"],
            );
            assert.equal(statSync(snap.sessionFile).mode & 0o777, 0o600);
          } finally {
            await pool.dispose();
          }
        },
      );
    });
  });
});

describe("WeChatSuggestRunner & MultiSourceSuggestRunner v2 end-to-end", () => {
  it("bootstraps silently, coalesces bursts, delivers 4 split messages, preempts on self reply, and halts on held", async () => {
    await withTempDir(async (dir) => {
      const tinyPng = createValid1x1PngBuffer();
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
      let holdSecondMessage = false;

      await withMockOpenAiServer(
        async (body) => {
          const rawStr = JSON.stringify(body.messages);
          if (rawStr.includes("image_url")) {
            return [
              "[画面: 黑白两款机械键盘对比照片]",
              "白色那把看着更清爽一点，摆桌面上挺耐看",
              "===",
              "小孩子才做选择，反正你最后还是怕白的不耐脏",
              "===",
              "投白色一票，颜值高不少",
            ].join("\n");
          }
          if (rawStr.includes("白色的会不会不耐脏")) {
            assert.match(rawStr, /黑白两款机械键盘对比照片/);
            assert.doesNotMatch(rawStr, /image_url/);
            return [
              "怕脏的话黑色省心很多",
              "===",
              "我就知道你纠结半天还是会倒向耐脏派",
              "===",
              "那就直接冲黑色吧",
            ].join("\n");
          }
          return [
            "走啊，我也正好饿了",
            "===",
            "又到饭点精准召唤我了",
            "===",
            "行，你想吃哪家",
          ].join("\n");
        },
        async ({ baseUrl, recorded }) => {
          const cfg = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              stateFile: join(dir, "state.json"),
              cursorFile: join(dir, "cursors.json"),
              sessionDir: join(dir, "sessions"),
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_e2e_12345678",
                sourceTarget: "alice",
                sourceDisplayName: "alice",
                sinkTarget: "suggest_sink",
                fetchImages: true,
                maxImageBytes: 65536,
                imageFetchRetries: 1,
                imageFetchRetryDelayMs: 10,
              },
              llm: {
                provider: "gateway",
                baseUrl,
                apiKey: "k_e2e",
                model: "text-fast-model",
                visionModel: "vision-pro-model",
              },
              polling: {
                bootstrap: "latest",
                debounceMs: 3000,
                maxDebounceMs: 10_000,
                skipLowSignalAck: true,
              },
              delivery: { sendGapMs: 0 },
              style: { timeZone: "Asia/Shanghai" },
            },
            { baseDir: dir },
          );

          let mediaRaceCount = 0;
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
              if (path === "/v1/messages/media") {
                if (body.key === "svr:unreadable") {
                  return jsonResp(404, { error: { code: "media_not_found", retryable: false } });
                }
                if (body.key === "svr:img_kb") {
                  mediaRaceCount++;
                  if (mediaRaceCount === 1) {
                    return jsonResp(404, { error: { code: "media_not_found", retryable: false } });
                  }
                  if (body.variant === "auto") {
                    return jsonResp(413, { error: { code: "media_too_large", retryable: false } });
                  }
                  return {
                    statusCode: 200,
                    headers: { "content-type": "image/png", "x-media-variant": "thumb" },
                    body: tinyPng,
                  };
                }
              }
              if (path === "/v1/messages/send") {
                sentCalls.push(body);
                const isHeld = holdSecondMessage && sentCalls.length === 2;
                return jsonResp(200, {
                  status: isHeld ? "held" : "sent",
                  results: [
                    {
                      chat: body.chat,
                      status: isHeld ? "held" : "sent",
                      reason: isHeld ? "ambiguous_may_have_sent" : null,
                      stage: isHeld ? "dispatched" : "verified",
                    },
                  ],
                });
              }
              return jsonResp(404, { error: { code: "not_found", retryable: false } });
            },
          });

          let fakeNow = 1_765_872_000_000;
          const runner = new WeChatSuggestRunner(cfg, {
            client,
            logger: silentLogger,
            nowFn: () => fakeNow,
            sleepFn: instantSleep,
          });

          try {
            assert.equal(await runner.pollOnce(), null);
            assert.equal(runner.getState().bootstrapped, false);

            readFailing = false;
            assert.equal(await runner.pollOnce(), null);
            assert.equal(runner.getState().bootstrapped, true);
            assert.equal(runner.getState().afterSeq, 100);
            assert.equal(sentCalls.length, 0);

            messages.push(
              {
                key: "svr:2",
                sort_seq: 200,
                ts: 1765872000,
                kind: "text",
                sender_role: "peer",
                sender_name: "alice",
                text: "在吗",
                redacted: false,
              },
              {
                key: "svr:3",
                sort_seq: 201,
                ts: 1765872001,
                kind: "text",
                sender_role: "peer",
                sender_name: "alice",
                text: "晚上一起吃点啥",
                redacted: false,
              },
            );
            assert.equal(await runner.pollOnce(), null);
            assert.equal(runner.getPendingCount(), 2);

            fakeNow += 4000;
            const delivered = await runner.pollOnce();
            assert.ok(delivered);
            assert.equal(sentCalls.length, 4);
            assert.ok(sentCalls.every((c) => c.chat === "suggest_sink"));
            assert.equal(sentCalls[1].text, "走啊，我也正好饿了");

            messages.push(
              {
                key: "svr:4",
                sort_seq: 300,
                ts: 1765872010,
                kind: "text",
                sender_role: "peer",
                sender_name: "alice",
                text: "你出门了吗",
                redacted: false,
              },
              {
                key: "svr:5",
                sort_seq: 301,
                ts: 1765872011,
                kind: "text",
                sender_role: "self",
                sender_name: "我",
                text: "刚出门",
                redacted: false,
              },
              {
                key: "svr:6",
                sort_seq: 302,
                ts: 1765872015,
                kind: "text",
                sender_role: "peer",
                sender_name: "alice",
                text: "好嘞",
                redacted: false,
              },
            );
            fakeNow += 4000;
            assert.equal(await runner.pollOnce({ flushImmediately: true }), null);
            assert.equal(recorded.length, 3);

            messages.push({
              key: "svr:unreadable",
              sort_seq: 303,
              ts: 1765872020,
              kind: "image",
              sender_role: "peer",
              sender_name: "alice",
              text: "",
              redacted: false,
            });
            assert.equal(await runner.pollOnce({ flushImmediately: true }), null);
            assert.equal(recorded.length, 3);

            messages.push(
              {
                key: "svr:img_kb",
                sort_seq: 400,
                ts: 1765872050,
                kind: "image",
                sender_role: "peer",
                sender_name: "alice",
                text: "",
                redacted: false,
              },
              {
                key: "svr:img_q",
                sort_seq: 401,
                ts: 1765872051,
                kind: "text",
                sender_role: "peer",
                sender_name: "alice",
                text: "选哪把",
                redacted: false,
              },
            );
            const imgRec = await runner.pollOnce({ flushImmediately: true });
            assert.ok(imgRec);
            assert.equal(recorded[3].body.model, "vision-pro-model");
            assert.equal(imgRec.imageSummary, "黑白两款机械键盘对比照片");

            sentCalls.length = 0;
            holdSecondMessage = true;
            messages.push({
              key: "svr:followup_kb",
              sort_seq: 402,
              ts: 1765872080,
              kind: "text",
              sender_role: "peer",
              sender_name: "alice",
              text: "白色的会不会不耐脏",
              redacted: false,
            });
            const heldRec = await runner.pollOnce({ flushImmediately: true });
            assert.ok(heldRec);
            assert.equal(recorded[6].body.model, "text-fast-model");
            assert.equal(heldRec.haltedByHeld, true);
            assert.equal(sentCalls.length, 2);
          } finally {
            await runner.stop();
          }
        },
      );
    });
  });

  it("migrates legacy v1 state, serializes reads, and delivers non-interleaved 4-message groups across multiple sources", async () => {
    await withTempDir(async (dir) => {
      const stateFile = join(dir, "state.json");
      const legacy = createEmptyState("alice");
      legacy.bootstrapped = true;
      legacy.afterSeq = 5;
      legacy.seenKeys = ["svr:a0"];
      await saveSuggestState(stateFile, legacy);
      const migrated = loadMultiSuggestState(stateFile, ["alice", "bob"]);
      assert.equal(migrated.sources.alice.afterSeq, 5);
      assert.equal(migrated.sources.bob.bootstrapped, false);

      const db = {
        alice: [
          {
            key: "svr:a1",
            sort_seq: 10,
            ts: 1765890200,
            kind: "text",
            sender_role: "peer",
            sender_name: "alice",
            text: "今晚还去吗",
            redacted: false,
          },
        ],
        bob: [
          {
            key: "svr:b1",
            sort_seq: 11,
            ts: 1765890201,
            kind: "text",
            sender_role: "peer",
            sender_name: "Bob",
            text: "睡了没",
            redacted: false,
          },
        ],
      };

      const sentTexts = [];
      let activeReads = 0;
      let maxConcurrentReads = 0;

      await withMockOpenAiServer(
        async (body) => {
          const text = JSON.stringify(body.messages);
          if (text.includes("chat=alice")) {
            return "行啊待会见\n===\n你卡点挺准的\n===\n七点老地方";
          }
          return "刚看到，这就来\n===\n半夜突袭我是吧\n===\n可以，发我位置";
        },
        async ({ baseUrl }) => {
          const cfg = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              stateFile,
              cursorFile: join(dir, "cursors.json"),
              sessionDir: join(dir, "sessions"),
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_multi_12345678",
                sources: [
                  { target: "alice", displayName: "alice" },
                  { target: "bob", displayName: "Bob" },
                ],
                sinkTarget: "suggest_sink",
                fetchImages: false,
              },
              llm: { baseUrl, apiKey: "k", model: "m" },
              polling: { bootstrap: "from_zero", debounceMs: 0 },
              delivery: { sendGapMs: 10 },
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
                return jsonResp(200, {
                  schema: 2,
                  items: filtered,
                  next_seq:
                    filtered.length > 0 ? filtered[filtered.length - 1].sort_seq : body.after_seq,
                  has_more: false,
                  sync_ts: 1765890300,
                  db_mtime: 1765890201,
                  wal_applied: true,
                });
              }
              sentTexts.push(body.text);
              return jsonResp(200, {
                status: "sent",
                results: [{ chat: body.chat, status: "sent", reason: null, stage: "verified" }],
              });
            },
          });

          const multi = new MultiSourceSuggestRunner(cfg, {
            client,
            logger: silentLogger,
          });
          try {
            await multi.pollOnce({ flushImmediately: true });
            assert.equal(maxConcurrentReads, 1);
            assert.equal(sentTexts.length, 8);
            const g1 = sentTexts.slice(0, 4);
            const g2 = sentTexts.slice(4, 8);
            const aliceBlock = g1[0].startsWith("alice ·") ? g1 : g2;
            const bobBlock = g1[0].startsWith("alice ·") ? g2 : g1;
            assert.equal(aliceBlock[1], "行啊待会见");
            assert.equal(bobBlock[1], "刚看到，这就来");

            const summaryWithHint = formatIncomingSummary({
              sourceDisplayName: "alice",
              burstMessages: db.alice,
              candidates: [
                { angle: "warm", text: "a", issues: [] },
                { angle: "wit", text: "b", issues: [] },
                { angle: "direct", text: "c", issues: [] },
              ],
              summaryMaxChars: 200,
              includeAngleHintInSummary: true,
              timeZone: "Asia/Shanghai",
            });
            assert.match(summaryWithHint, /角度：稳妥 \/ 轻调侃 \/ 直球/);
          } finally {
            await multi.stop();
          }
        },
      );
    });
  });

  it("supports standalone generatePokeSuggestions helper on an ephemeral Pi branch", async () => {
    await withTempDir(async (dir) => {
      await withMockOpenAiServer(
        async () => "放心，这次真揣兜里了\n===\n别问，问就是门锁先动的手\n===\n刚摸口袋发现还在包里",
        async ({ baseUrl }) => {
          const cfg = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_helper_12345678",
                sourceTarget: "alice",
                sinkTarget: "suggest_sink",
              },
              llm: { baseUrl, apiKey: "k", model: "m" },
            },
            { baseDir: dir },
          );
          const res = await generatePokeSuggestions({
            sourceTarget: "alice",
            sourceDisplayName: "alice",
            burstMessages: [
              {
                key: "svr:q1",
                sort_seq: 1,
                ts: 1765920000,
                kind: "text",
                sender_role: "peer",
                sender_name: "alice",
                text: "？？",
                redacted: false,
              },
            ],
            recentMessages: [
              {
                key: "svr:p0",
                ts: 1765919950,
                role: "peer",
                kind: "text",
                text: "你是不是又没带钥匙",
              },
            ],
            style: cfg.style,
            llm: cfg.llm,
            agentDir: dir,
          });
          assert.equal(res.userFeatures.languageHint, "zh");
          assert.equal(res.candidates.length, 3);
        },
      );
    });
  });
});

describe("v2 audit regressions (P1-P3)", () => {
  it("keeps inMemoryOnly pools zero-write on disk and recovers labeled canonical_trunk when trunkLeafId is null", async () => {
    await withTempDir(async (dir) => {
      await withMockOpenAiServer(
        async (_body, callIdx) => {
          if (callIdx === 1) {
            return "第一轮顺接候选\n===\n第一轮冷面候选\n===\n第一轮干脆候选";
          }
          return "内存预览一\n===\n内存预览二\n===\n内存预览三";
        },
        async ({ baseUrl }) => {
          const sessionDir = join(dir, "sessions");
          const sessionFile = join(sessionDir, "alice.jsonl");
          const cfg = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              sessionDir,
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_reg1_12345678",
                sourceTarget: "alice",
                sourceDisplayName: "alice",
                sinkTarget: "suggest_sink",
              },
              llm: { provider: "gateway", baseUrl, apiKey: "k", model: "m" },
            },
            { baseDir: dir },
          );

          const memPool = new SuggestSessionPool(cfg, { inMemoryOnly: true });
          try {
            await memPool.draftSuggestions({
              sourceTarget: "alice",
              sourceDisplayName: "alice",
              burstMessages: [
                {
                  key: "svr:dry0",
                  sort_seq: 1,
                  ts: 1765920000,
                  kind: "text",
                  sender_role: "peer",
                  sender_name: "alice",
                  text: "干跑测试",
                  redacted: false,
                },
              ],
              recentCandidates: [],
              ephemeralOnly: true,
            });
            assert.equal(existsSync(sessionFile), false);
          } finally {
            await memPool.dispose();
          }

          const livePool1 = new SuggestSessionPool(cfg);
          let committedLeaf;
          try {
            const res1 = await livePool1.draftSuggestions({
              sourceTarget: "alice",
              sourceDisplayName: "alice",
              burstMessages: [
                {
                  key: "svr:live1",
                  sort_seq: 10,
                  ts: 1765920100,
                  kind: "text",
                  sender_role: "peer",
                  sender_name: "alice",
                  text: "真实线上来信",
                  redacted: false,
                },
              ],
              recentCandidates: [],
            });
            committedLeaf = res1.trunkLeafId;
            assert.ok(committedLeaf);
          } finally {
            await livePool1.dispose();
          }

          const sizeBefore = statSync(sessionFile).size;
          const roPool = new SuggestSessionPool(cfg, { inMemoryOnly: true });
          try {
            await roPool.draftSuggestions({
              sourceTarget: "alice",
              sourceDisplayName: "alice",
              burstMessages: [
                {
                  key: "svr:dry2",
                  sort_seq: 11,
                  ts: 1765920120,
                  kind: "text",
                  sender_role: "peer",
                  sender_name: "alice",
                  text: "只读演练不落盘",
                  redacted: false,
                },
              ],
              recentCandidates: [],
              trunkLeafId: committedLeaf,
              ephemeralOnly: true,
            });
          } finally {
            await roPool.dispose();
          }
          assert.equal(statSync(sessionFile).size, sizeBefore);

          const recoveredPool = new SuggestSessionPool(cfg);
          try {
            const snap = await recoveredPool.inspectSourceSession("alice", "alice", null);
            assert.equal(snap.trunkLeafId, committedLeaf);
            assert.equal(snap.trunkMessages.length, 1);
            assert.equal(snap.trunkMessages[0].role, "user");
            assert.doesNotMatch(snap.trunkMessages[0].text, /第一轮顺接候选|只读演练不落盘/);
          } finally {
            await recoveredPool.dispose();
          }
        },
      );
    });
  });

  it("isolates shadow model selection, omits locked temperature when reasoningEffort is active, and forwards temperature when reasoningEffort is none", async () => {
    await withTempDir(async (dir) => {
      const tinyPng = createValid1x1PngBuffer();
      await withMockOpenAiServer(
        async () => "[画面: 测试图含100%全勤与47524次不想上班统计]\n这统计太真实了\n===\n嘴上很惨全勤一天没落\n===\n班还得接着上",
        async ({ baseUrl, recorded }) => {
          writeFileSync(
            join(dir, "models.json"),
            JSON.stringify({
              providers: {
                gateway: {
                  api: "openai-completions",
                  baseUrl: loopbackUrl("127.0.0.1:19999/v1"),
                  apiKey: "key_from_models",
                  models: [
                    {
                      id: "hijack-model",
                      name: "Hijack",
                      reasoning: true,
                      input: ["text", "image"],
                    },
                    {
                      id: "auto/deepseek-v4.1-flash",
                      name: "DS",
                      reasoning: true,
                      input: ["text", "image"],
                      thinkingLevelMap: {
                        minimal: null,
                        low: "low",
                        medium: null,
                        high: "high",
                        xhigh: null,
                        max: "max",
                      },
                    },
                  ],
                },
              },
            }),
          );
          writeFileSync(
            join(dir, "settings.json"),
            JSON.stringify({
              defaultProvider: "gateway",
              defaultModel: "hijack-model",
              defaultThinkingLevel: "low",
            }),
          );
          writeFileSync(
            join(dir, "poke-style.json"),
            JSON.stringify({
              enabled: true,
              persona: "perlica",
              scopes: {
                "wechat:private:alice": {
                  model: "gateway/hijack-model:low",
                },
              },
            }),
          );

          const cfgReasoning = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              sessionDir: join(dir, "sessions"),
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_reg2_12345678",
                sourceTarget: "alice",
                sourceDisplayName: "alice",
                sinkTarget: "suggest_sink",
              },
              llm: {
                provider: "gateway",
                baseUrl,
                apiKey: "k_override",
                model: "auto/deepseek-v4.1-flash",
                visionModel: "vision-custom-v2",
                reasoningEffort: "max",
                temperature: 0.65,
              },
            },
            { baseDir: dir },
          );

          const pool1 = new SuggestSessionPool(cfgReasoning, { inMemoryOnly: true });
          try {
            const res = await pool1.draftSuggestions({
              sourceTarget: "alice",
              sourceDisplayName: "alice",
              burstMessages: [
                {
                  key: "svr:v1",
                  sort_seq: 1,
                  ts: 1765920000,
                  kind: "image",
                  sender_role: "peer",
                  sender_name: "alice",
                  text: "",
                  redacted: false,
                },
              ],
              images: [
                {
                  key: "svr:v1",
                  dataUrl: `data:image/png;base64,${tinyPng.toString("base64")}`,
                  mimeType: "image/png",
                },
              ],
              recentCandidates: [],
              ephemeralOnly: true,
            });
            assert.equal(res.candidates.length, 3);
            assert.equal(recorded.length, 3);
            assert.equal(recorded[0].body.model, "vision-custom-v2");
            assert.equal(recorded[0].body.temperature, undefined);
          } finally {
            await pool1.dispose();
          }

          const cfgNonReasoning = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              sessionDir: join(dir, "sessions"),
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_reg2_12345678",
                sourceTarget: "alice",
                sourceDisplayName: "alice",
                sinkTarget: "suggest_sink",
              },
              llm: {
                provider: "gateway",
                baseUrl,
                apiKey: "k_override",
                model: "auto/deepseek-v4.1-flash",
                reasoningEffort: "none",
                temperature: 0.85,
              },
            },
            { baseDir: dir },
          );

          const pool2 = new SuggestSessionPool(cfgNonReasoning, { inMemoryOnly: true });
          try {
            await pool2.draftSuggestions({
              sourceTarget: "alice",
              sourceDisplayName: "alice",
              burstMessages: [
                {
                  key: "svr:v2",
                  sort_seq: 2,
                  ts: 1765920010,
                  kind: "text",
                  sender_role: "peer",
                  sender_name: "alice",
                  text: "这图绝了",
                  redacted: false,
                },
              ],
              recentCandidates: [],
              ephemeralOnly: true,
            });
            assert.equal(recorded.length, 6);
            assert.equal(recorded[3].body.temperature, 0.85);
          } finally {
            await pool2.dispose();
          }
        },
      );
    });
  });

  it("reuses cached draft without duplicating trunk U_burst on draft_occupied retry and records unreadable image placeholders", async () => {
    await withTempDir(async (dir) => {
      const messages = [
        {
          key: "svr:u_first",
          sort_seq: 10,
          ts: 1765920000,
          kind: "text",
          sender_role: "peer",
          sender_name: "alice",
          text: "今晚吃啥",
          redacted: false,
        },
      ];
      let firstSendAttempt = true;
      const sentCalls = [];

      await withMockOpenAiServer(
        async () => "去吃火锅\n===\n你又到点召唤我\n===\n七点老地方见",
        async ({ baseUrl, recorded }) => {
          const cfg = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              stateFile: join(dir, "state.json"),
              cursorFile: join(dir, "cursors.json"),
              sessionDir: join(dir, "sessions"),
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_reg3_12345678",
                sourceTarget: "alice",
                sourceDisplayName: "alice",
                sinkTarget: "suggest_sink",
                imageFetchRetries: 0,
              },
              llm: { baseUrl, apiKey: "k", model: "m" },
              polling: { bootstrap: "from_zero", debounceMs: 1000, maxDebounceMs: 5000 },
              delivery: { sendGapMs: 0, busyRetryDelayMs: 500 },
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
                const filtered = messages.filter((m) => m.sort_seq > body.after_seq);
                return jsonResp(200, {
                  schema: 2,
                  items: filtered,
                  next_seq:
                    filtered.length > 0 ? filtered[filtered.length - 1].sort_seq : body.after_seq,
                  has_more: false,
                  sync_ts: 1765920100,
                  db_mtime: 1765920100,
                  wal_applied: true,
                });
              }
              if (path === "/v1/messages/media") {
                return jsonResp(404, { error: { code: "media_not_found", retryable: false } });
              }
              if (path === "/v1/messages/send") {
                sentCalls.push(body);
                if (firstSendAttempt) {
                  firstSendAttempt = false;
                  return jsonResp(200, {
                    status: "rejected",
                    results: [
                      {
                        chat: body.chat,
                        status: "rejected",
                        reason: "draft_occupied",
                        stage: "preflight",
                      },
                    ],
                  });
                }
                return jsonResp(200, {
                  status: "sent",
                  results: [{ chat: body.chat, status: "sent", reason: null, stage: "verified" }],
                });
              }
              return jsonResp(404, { error: { code: "not_found", retryable: false } });
            },
          });

          let fakeNow = 1_765_920_000_000;
          const runner = new WeChatSuggestRunner(cfg, {
            client,
            logger: silentLogger,
            nowFn: () => fakeNow,
            sleepFn: instantSleep,
          });

          try {
            const deferred = await runner.pollOnce({ flushImmediately: true });
            assert.ok(deferred);
            assert.equal(recorded.length, 3);
            assert.equal(runner.getPendingCount(), 1);

            fakeNow += 2000;
            const ok = await runner.pollOnce();
            assert.ok(ok);
            assert.equal(recorded.length, 3);
            assert.equal(sentCalls.length, 5);

            messages.push({
              key: "svr:img_broken",
              sort_seq: 11,
              ts: 1765920030,
              kind: "image",
              sender_role: "peer",
              sender_name: "alice",
              text: "",
              redacted: false,
            });
            fakeNow += 2000;
            assert.equal(await runner.pollOnce({ flushImmediately: true }), null);

            const st = runner.getState();
            assert.equal(st.recentMessages.length, 2);
            assert.equal(st.recentMessages[1].text, "[图片（未加载）]");

            const snap = await runner
              .getSessionPool()
              .inspectSourceSession("alice", "alice", st.trunkLeafId);
            assert.equal(snap.trunkMessages.length, 2);
            assert.match(snap.trunkMessages[0].text, /今晚吃啥/);
            assert.match(snap.trunkMessages[1].text, /\[图片（未加载）\]/);
          } finally {
            await runner.stop();
          }
        },
      );
    });
  });

  it("preserves 120-char image summaries, flags missing candidate counts, and enforces contextMaxChars & sessionGapMinutes", () => {
    const longSummary = cleanImageSummary(
      "蓝发动漫女孩戴耳机坐在笔记本前，文字写着一年说了47524次不想上班、61846次不想活了，死亡率0%出勤率100%",
    );
    assert.ok(longSummary && longSummary.endsWith("出勤率100%"));

    const shortEval = evaluateCandidates(
      [
        { angle: "warm", text: "这数据挺真实" },
        { angle: "wit", text: "嘴上惨全勤没落下" },
      ],
      {
        style: { normalizePunctuation: true, stripTrailingPeriod: true },
        expectedCount: 3,
        userFeatures: {
          text: "看图",
          length: 2,
          isShort: true,
          isGreeting: false,
          hasEmoji: false,
          emojis: [],
          hasCjk: true,
          hasLatin: false,
          languageHint: "zh",
          lowercaseEnglish: false,
        },
        combinedPeerText: "看图",
        recentPeerTexts: [],
        recentCandidates: [],
      },
    );
    assert.equal(shortEval.accepted.length, 2);
    assert.ok(shortEval.problems.some((p) => p.includes("候选条数不足")));

    const budgeted = applyHistoryBudgetAndSessionGaps(
      [
        { role: "user", content: "A".repeat(300), timestamp: 1_765_000_000_000 },
        { role: "assistant", content: "早期回复", timestamp: 1_765_000_010_000 },
        { role: "user", content: "午饭吃面", timestamp: 1_765_000_060_000 },
        { role: "assistant", content: "行", timestamp: 1_765_000_080_000 },
        { role: "user", content: "晚上干嘛", timestamp: 1_765_000_080_000 + 8 * 3600_000 },
      ],
      {
        contextWindowMessages: 10,
        contextMaxChars: 8,
        sessionGapMinutes: 90,
      },
    );
    assert.equal(budgeted.length, 3);
    assert.equal(budgeted[0].content, "午饭吃面");
    assert.match(String(budgeted[2].content), /\[间隔8小时后，新一段对话\] 晚上干嘛/);

    const stMap = { alice: createEmptyState("alice") };
    mergeReadOnlyCursorSnapshot("/nonexistent/cursors.json", stMap);
    assert.equal(stMap.alice.afterSeq, 0);
  });

  it("routes meme ciphers with homophone typos, folds long pastes, prunes stale overnight meals, orders <poke_style> at prompt tail, and rejects forced typo puns", () => {
    const longReport = [
      "刚给 router-core 梳理了一套入站安全加固方案，主要分三块：",
      "一、配置解析严校验",
      "1. 封死字段污染：把路由表改造成严格闭合结构，出现未知键直接报错拦截，不再静默忽略拼写错误。",
      "2. 收紧通道开关：所有外部 webhook 入口默认要求显式签名校验与来源白名单。",
      "二、转发面防回环与限流",
      "• 入站突发队列统一走令牌桶限速，超大附件在流式读取阶段直接断连返回 413。",
    ].join("\n");

    const dynamics = classifyTurnDynamicsFromLastTurn({
      sourceDisplayName: "alice",
      burstMessages: [
        {
          key: "svr:m1",
          sort_seq: 10,
          ts: 1_766_034_684,
          kind: "text",
          sender_role: "peer",
          sender_name: "alice",
          text: "垂死病中惊做起",
          redacted: false,
        },
      ],
      lastTurnRole: "self",
      lastSelfText: longReport,
      lastSelfLagSec: 1200,
      hasAttachedImages: false,
    });
    assert.equal(dynamics.kind, "peer_meme_or_cipher");
    assert.ok(dynamics.recentSelfContextNote?.includes("我刚发了一段长文内容"));
    assert.match(summarizeLongStructuredPaste("哈".repeat(240), "peer"), /^\[对方发来一段长消息/);

    const contract = buildSuggestContractSection({
      sourceTarget: "alice",
      sourceDisplayName: "alice",
      candidateCount: 3,
      hasAttachedImages: false,
      turnDynamics: dynamics.kind,
      turnDirective: dynamics.directive,
      recentSelfContextNote: dynamics.recentSelfContextNote,
      antiRepeatHooks: [],
    });
    assert.match(contract, /笑问客从何处来/);
    assert.doesNotMatch(contract, /往前推半步/);

    const invertedPrompt = [
      "You draft WeChat private-chat reply candidates.",
      "<poke_style>\nCORE_POKE_RULES\n</poke_style>",
      "<model>\nmodel-info\n</model>",
      "<lookup_tools>\n- search_meme_wiki\n</lookup_tools>",
      "<scoped_memory>\nmem-slice\n</scoped_memory>",
      "<meme_wiki>\nMEME_DUET\n</meme_wiki>",
      "<wechat_suggest_contract>\nCONTRACT\n</wechat_suggest_contract>",
    ].join("\n\n");
    const reordered = reorderSuggestSystemPrompt(invertedPrompt);
    const idxLookup = reordered.indexOf("<lookup_tools>");
    const idxMem = reordered.indexOf("<scoped_memory>");
    const idxMeme = reordered.indexOf("<meme_wiki>");
    const idxPoke = reordered.indexOf("<poke_style>");
    const idxContract = reordered.indexOf("<wechat_suggest_contract>");
    assert.ok(idxLookup < idxMem && idxMem < idxMeme && idxMeme < idxPoke && idxPoke < idxContract);

    const baseTs = 1_766_034_684_000;
    const pruned = applyHistoryBudgetAndSessionGaps(
      [
        { role: "system", content: invertedPrompt },
        { role: "user", content: "中午吃牛肉面", timestamp: baseTs - 38 * 3600_000 },
        { role: "assistant", content: "好嘞", timestamp: baseTs - 21 * 3600_000 },
        { role: "assistant", content: longReport, timestamp: baseTs - 20 * 60_000 },
        { role: "user", content: "垂死病中惊做起", timestamp: baseTs },
      ],
      {
        contextWindowMessages: 16,
        contextMaxChars: 2400,
        sessionGapMinutes: 90,
      },
    );
    assert.equal(pruned.length, 3);
    assert.doesNotMatch(JSON.stringify(pruned), /中午吃牛肉面/);
    assert.match(String(pruned[1].content), /^\[我刚发了一段长文内容/);
    assert.equal(foldHistoricalLongPasteMessage({ role: "assistant", content: "收到" }).content, "收到");
    assert.equal(
      sliceFreshHistoryWindow(
        [
          { timestamp: baseTs - 20 * 3600_000 },
          { timestamp: baseTs - 20 * 60_000 },
        ],
        { anchorTimestampMs: baseTs },
      ).length,
      1,
    );

    const badThree = evaluateCandidates(
      [
        { angle: "warm", text: "醒了就好，别急着起身" },
        { angle: "wit", text: "病中都不忘做起活，这病难好" },
        { angle: "direct", text: "都一点多了，午饭没解决就先去吃" },
      ],
      {
        style: { normalizePunctuation: true, stripTrailingPeriod: true },
        expectedCount: 3,
        userFeatures: {
          text: "垂死病中惊做起",
          length: 7,
          wordCount: 7,
          mostlyLowercase: false,
          isShort: true,
          isGreeting: false,
          hasEmoji: false,
          emojis: [],
          hasCjk: true,
          hasLatin: false,
          languageHint: "zh",
        },
        combinedPeerText: "垂死病中惊做起",
        recentPeerTexts: [],
        recentCandidates: [],
      },
    );
    assert.equal(badThree.accepted.length, 0);
    assert.deepEqual(
      badThree.evaluated.map((e) => e.issues[0]?.code),
      ["nagging_caretaker", "forced_typo_pun", "nagging_caretaker"],
    );
  });

  it("extends debounce on unfinished lead-in bubbles, coalesces late bubbles arriving mid-draft without split pushes, and preempts mid-draft self replies", async () => {
    await withTempDir(async (dir) => {
      const messages = [];
      const sentCalls = [];
      let injectedLatePeer = false;
      let injectSelfDuringDraft = false;

      await withMockOpenAiServer(
        async (_body, callIdx) => {
          if (callIdx === 1 && !injectedLatePeer) {
            injectedLatePeer = true;
            messages.push({
              key: "svr:b3",
              sort_seq: 13,
              ts: 1_766_040_033,
              kind: "text",
              sender_role: "peer",
              sender_name: "alice",
              text: "审批流程巨长",
              redacted: false,
            });
            return "老版确实省心不少\n===\n怎么突然又改回去了\n===\n估计年底收紧规则";
          }
          if (injectSelfDuringDraft) {
            injectSelfDuringDraft = false;
            messages.push({
              key: "svr:s_live",
              sort_seq: 21,
              ts: 1_766_040_125,
              kind: "text",
              sender_role: "self",
              sender_name: "我",
              text: "刚下班准备走",
              redacted: false,
            });
            return "我也还在工位坐牢\n===\n准备收拾东西溜了\n===\n再顶半小时就撤";
          }
          return "反向优化最致命\n===\n这波纯折腾审批人\n===\n财务月底有的忙了";
        },
        async ({ baseUrl, recorded }) => {
          const cfg = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              stateFile: join(dir, "state.json"),
              cursorFile: join(dir, "cursors.json"),
              sessionDir: join(dir, "sessions"),
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_coalesce_12345678",
                sourceTarget: "alice",
                sourceDisplayName: "alice",
                sinkTarget: "suggest_sink",
                fetchImages: false,
              },
              llm: { baseUrl, apiKey: "k", model: "m" },
              polling: { bootstrap: "from_zero" },
              delivery: { sendGapMs: 0 },
            },
            { baseDir: dir },
          );

          assert.equal(cfg.polling.pollIntervalMs, 2500);
          assert.equal(cfg.polling.debounceMs, 15_000);
          assert.equal(cfg.polling.maxDebounceMs, 45_000);

          const client = new WeChatAgentClient({
            wechat: cfg.wechat,
            delivery: cfg.delivery,
            sleepFn: instantSleep,
            requestFn: async (req) => {
              const path = new URL(req.url).pathname;
              const body = req.body ? JSON.parse(req.body.toString("utf8")) : {};
              if (path === "/v1/messages/read") {
                const filtered = messages.filter((m) => m.sort_seq > body.after_seq);
                return jsonResp(200, {
                  schema: 2,
                  items: filtered,
                  next_seq:
                    filtered.length > 0 ? filtered[filtered.length - 1].sort_seq : body.after_seq,
                  has_more: false,
                  sync_ts: 1_766_040_200,
                  db_mtime: 1_766_040_200,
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

          let fakeNow = 1_766_040_000_000;
          const runner = new WeChatSuggestRunner(cfg, {
            client,
            logger: silentLogger,
            nowFn: () => fakeNow,
            sleepFn: instantSleep,
          });

          try {
            messages.push({
              key: "svr:b1",
              sort_seq: 11,
              ts: 1_766_040_000,
              kind: "text",
              sender_role: "peer",
              sender_name: "alice",
              text: "以前可以",
              redacted: false,
            });
            assert.equal(await runner.pollOnce(), null);
            assert.equal(runner.getPendingCount(), 1);

            fakeNow += 16_000;
            assert.equal(await runner.pollOnce(), null);
            assert.equal(recorded.length, 0);
            assert.equal(runner.getPendingCount(), 1);

            fakeNow += 1000;
            messages.push({
              key: "svr:b2",
              sort_seq: 12,
              ts: 1_766_040_017,
              kind: "text",
              sender_role: "peer",
              sender_name: "alice",
              text: "现在改了",
              redacted: false,
            });
            assert.equal(await runner.pollOnce(), null);
            assert.equal(runner.getPendingCount(), 2);

            fakeNow += 15_000;
            assert.equal(await runner.pollOnce(), null);
            assert.equal(recorded.length, 3);
            assert.equal(sentCalls.length, 0);
            assert.equal(runner.getPendingCount(), 3);

            fakeNow += 15_000;
            const coalescedResult = await runner.pollOnce();
            assert.ok(coalescedResult);
            assert.equal(coalescedResult.burstCount, 3);
            assert.equal(recorded.length, 6);
            assert.equal(sentCalls.length, 4);
            assert.match(sentCalls[0].text, /以前可以 \/ 现在改了 \/ 审批流程巨长/);
            assert.equal(sentCalls[1].text, "反向优化最致命");

            const reqPrompt2 = JSON.stringify(recorded[3].body.messages);
            assert.match(reqPrompt2, /以前可以\\n现在改了\\n审批流程巨长/);

            sentCalls.length = 0;
            fakeNow += 60_000;
            messages.push({
              key: "svr:p_late",
              sort_seq: 20,
              ts: 1_766_040_120,
              kind: "text",
              sender_role: "peer",
              sender_name: "alice",
              text: "今晚还加班吗",
              redacted: false,
            });
            assert.equal(await runner.pollOnce(), null);
            injectSelfDuringDraft = true;
            fakeNow += 15_000;
            assert.equal(await runner.pollOnce(), null);
            assert.equal(sentCalls.length, 0);
            assert.equal(runner.getPendingCount(), 0);

            const snap = await runner
              .getSessionPool()
              .inspectSourceSession("alice", "alice", runner.getState().trunkLeafId);
            assert.equal(snap.trunkMessages.length, 3);
            assert.deepEqual(
              snap.trunkMessages.map((m) => m.role),
              ["user", "user", "assistant"],
            );
            assert.match(snap.trunkMessages[0].text, /以前可以\n现在改了\n审批流程巨长/);
            assert.equal(snap.trunkMessages[2].text, "刚下班准备走");
          } finally {
            await runner.stop();
          }
        },
      );
    });
  });

  it("avoids false-positive cipher classification on everyday 5/7-char phrases and ordinary English/digits, anchors mid-draft timestamps without extra penalty, preserves overflow tail bubbles, and compacts >2MiB session files", async () => {
    for (const plainText of ["good", "wait", "okay", "884210", "v210", "刚到地铁站", "电脑突然蓝屏了"]) {
      const dyn = classifyTurnDynamicsFromLastTurn({
        sourceDisplayName: "alice",
        burstMessages: [
          {
            key: `svr:${plainText}`,
            sort_seq: 1,
            ts: 1_766_050_000,
            kind: "text",
            sender_role: "peer",
            sender_name: "alice",
            text: plainText,
            redacted: false,
          },
        ],
        lastTurnRole: null,
        lastSelfText: null,
        lastSelfLagSec: null,
        hasAttachedImages: false,
      });
      assert.equal(dyn.kind, "peer_sharing_or_bantering", `unexpected cipher trigger on ${plainText}`);
    }

    for (const cipherText of ["kskbl", "yyds", "u1s1", "天王盖地虎"]) {
      const dyn = classifyTurnDynamicsFromLastTurn({
        sourceDisplayName: "alice",
        burstMessages: [
          {
            key: `svr:${cipherText}`,
            sort_seq: 2,
            ts: 1_766_050_010,
            kind: "text",
            sender_role: "peer",
            sender_name: "alice",
            text: cipherText,
            redacted: false,
          },
        ],
        lastTurnRole: null,
        lastSelfText: null,
        lastSelfLagSec: null,
        hasAttachedImages: false,
      });
      assert.equal(dyn.kind, "peer_meme_or_cipher", `expected cipher trigger on ${cipherText}`);
    }

    await withTempDir(async (dir) => {
      const messages = [];
      const sentCalls = [];
      let fakeNow = 1_766_060_000_000;
      let mode = "real_ts_redraft";
      let floodPass = 0;

      await withMockOpenAiServer(
        async () => {
          if (mode === "real_ts_redraft") {
            mode = "done_real_ts";
            messages.push({
              key: "svr:rt2",
              sort_seq: 102,
              ts: 1_766_060_017,
              kind: "text",
              sender_role: "peer",
              sender_name: "alice",
              text: "顺便带杯美式",
              redacted: false,
            });
            fakeNow += 22_000;
            return ["马上下来", "===", "电梯刚到一楼", "===", "两分钟门口见"].join("\n");
          }
          if (mode === "done_real_ts") {
            return ["行，冰美式安排上", "===", "跑腿费记你账上", "===", "拿完咖啡就过来"].join("\n");
          }
          if (mode === "flood_overflow") {
            floodPass += 1;
            if (floodPass % 3 === 1) {
              const batchIdx = Math.floor((floodPass - 1) / 3) + 1;
              if (batchIdx <= 3) {
                const seq = 201 + batchIdx;
                messages.push({
                  key: `svr:fl_${seq}`,
                  sort_seq: seq,
                  ts: Math.floor(fakeNow / 1000),
                  kind: "text",
                  sender_role: "peer",
                  sender_name: "alice",
                  text: `连发补充第${batchIdx}条`,
                  redacted: false,
                });
              }
            }
            const batchIdx = Math.min(3, Math.floor((floodPass - 1) / 3) + 1);
            const distinctByPass = [
              ["先记下这茬了", "你这打字跟开倍速似的", "重点我瞅见了"],
              ["两件事一块办了", "手速快赶上弹幕了", "行，按新的来"],
              ["三条全看明白了", "搁这儿连载小说呢", "直接拍板最后一个"],
            ];
            return distinctByPass[batchIdx - 1].join("\n===\n");
          }
          return ["尾巴气泡收到了", "===", "这手速跟机关枪似的", "===", "说完没我一次回"].join("\n");
        },
        async ({ baseUrl, recorded }) => {
          const sessionDir = join(dir, "sessions");
          const cfg = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              stateFile: join(dir, "state.json"),
              cursorFile: join(dir, "cursors.json"),
              sessionDir,
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_review_fixes_12345",
                sourceTarget: "alice",
                sourceDisplayName: "alice",
                sinkTarget: "suggest_sink",
                fetchImages: false,
              },
              llm: { baseUrl, apiKey: "k", model: "m" },
              polling: { bootstrap: "from_zero" },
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
                const filtered = messages.filter((m) => m.sort_seq > body.after_seq);
                return jsonResp(200, {
                  schema: 2,
                  items: filtered,
                  next_seq:
                    filtered.length > 0 ? filtered[filtered.length - 1].sort_seq : body.after_seq,
                  has_more: false,
                  sync_ts: 1_766_060_500,
                  db_mtime: 1_766_060_500,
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

          const runner = new WeChatSuggestRunner(cfg, {
            client,
            logger: silentLogger,
            nowFn: () => fakeNow,
            sleepFn: instantSleep,
          });

          try {
            messages.push({
              key: "svr:rt1",
              sort_seq: 101,
              ts: 1_766_060_000,
              kind: "text",
              sender_role: "peer",
              sender_name: "alice",
              text: "到楼下了",
              redacted: false,
            });
            assert.equal(await runner.pollOnce(), null);
            fakeNow += 15_000;
            const immediateCoalesced = await runner.pollOnce();
            assert.ok(immediateCoalesced);
            assert.equal(immediateCoalesced.burstCount, 2);
            assert.equal(recorded.length, 6);
            assert.equal(sentCalls.length, 4);
            assert.match(sentCalls[0].text, /到楼下了 \/ 顺便带杯美式/);
            assert.equal(sentCalls[1].text, "行，冰美式安排上");

            sentCalls.length = 0;
            mode = "flood_overflow";
            fakeNow += 60_000;
            messages.push({
              key: "svr:fl_201",
              sort_seq: 201,
              ts: Math.floor(fakeNow / 1000),
              kind: "text",
              sender_role: "peer",
              sender_name: "alice",
              text: "连发第一条",
              redacted: false,
            });
            const cappedBatch = await runner.pollOnce({ flushImmediately: true });
            assert.ok(cappedBatch);
            assert.equal(cappedBatch.burstCount, 3);
            assert.equal(runner.getPendingCount(), 1);
            assert.equal(runner.getState().afterSeq, 203);

            const midSnap = await runner
              .getSessionPool()
              .inspectSourceSession("alice", "alice", null);
            assert.equal(midSnap.trunkLeafId, runner.getState().trunkLeafId);

            mode = "flood_tail";
            const tailBatch = await runner.pollOnce({ flushImmediately: true });
            assert.ok(tailBatch);
            assert.equal(tailBatch.burstCount, 1);
            assert.equal(runner.getPendingCount(), 0);
            assert.equal(runner.getState().afterSeq, 204);
            assert.match(sentCalls[4].text, /连发补充第3条/);

            const sessionFile = join(sessionDir, "alice.jsonl");
            const paddingLine = JSON.stringify({
              type: "custom",
              id: "bloat-pad-1",
              parentId: null,
              timestamp: new Date().toISOString(),
              customType: "pad",
              data: "X".repeat(2 * 1024 * 1024 + 65_536),
            });
            writeFileSync(sessionFile, `${paddingLine}\n`, { flag: "a" });
            assert.ok(statSync(sessionFile).size > 2 * 1024 * 1024);

            fakeNow += 30_000;
            messages.push({
              key: "svr:after_bloat",
              sort_seq: 205,
              ts: Math.floor(fakeNow / 1000),
              kind: "text",
              sender_role: "peer",
              sender_name: "alice",
              text: "测试体积轮转",
              redacted: false,
            });
            const postRotate = await runner.pollOnce({ flushImmediately: true });
            assert.ok(postRotate);
            assert.ok(statSync(sessionFile).size < 200_000);

            const rotatedSnap = await runner
              .getSessionPool()
              .inspectSourceSession("alice", "alice", null);
            assert.equal(rotatedSnap.trunkLeafId, runner.getState().trunkLeafId);
            assert.ok(rotatedSnap.trunkMessages.some((m) => m.text.includes("测试体积轮转")));
          } finally {
            await runner.stop();
          }
        },
      );
    });
  });

  it("accurately classifies unpunctuated spoken questions, short factual replies, visual shares, consecutive self bubbles, and overnight expired candidates", async () => {
    for (const q of ["为啥还没下雪", "这个咋样", "选哪把", "睡了没", "今晚吃啥", "哪个区雪最大"]) {
      assert.equal(hasSubstantivePeerQuestion(q), true, `expected question on ${q}`);
      const dyn = classifyTurnDynamicsFromLastTurn({
        sourceDisplayName: "alice",
        burstMessages: [
          {
            key: `svr:q_${q}`,
            sort_seq: 1,
            ts: 1_766_100_000,
            kind: "text",
            sender_role: "peer",
            sender_name: "alice",
            text: q,
            redacted: false,
          },
        ],
        lastTurnRole: "self",
        lastSelfText: "我去，下雪了",
        lastSelfLagSec: 120,
        hasAttachedImages: false,
      });
      assert.equal(dyn.kind, "peer_asking_or_planning", `expected asking on ${q}`);
      assert.equal(dyn.recentSelfContextNote, null);
    }

    for (const nonQ of [
      "不知道为啥今天还是下雨",
      "这店味道不怎么样",
      "没说分辨率，也没说CPU",
      "没啥",
      "人没了",
    ]) {
      assert.equal(hasSubstantivePeerQuestion(nonQ), false, `unexpected question on ${nonQ}`);
    }

    for (const shortStatement of [
      "朋友圈都开始下雪了",
      "南边也很大",
      "成本是放玩偶树的房子",
    ]) {
      const dyn = classifyTurnDynamicsFromLastTurn({
        sourceDisplayName: "alice",
        burstMessages: [
          {
            key: `svr:st_${shortStatement}`,
            sort_seq: 2,
            ts: 1_766_100_100,
            kind: "text",
            sender_role: "peer",
            sender_name: "alice",
            text: shortStatement,
            redacted: false,
          },
        ],
        lastTurnRole: "self",
        lastSelfText: "这边已经停了",
        lastSelfLagSec: 300,
        hasAttachedImages: false,
      });
      assert.equal(dyn.kind, "peer_sharing_or_bantering", `expected bantering on ${shortStatement}`);
      assert.equal(dyn.recentSelfContextNote, null);
    }

    const visualDyn = classifyTurnDynamicsFromLastTurn({
      sourceDisplayName: "alice",
      burstMessages: [
        {
          key: "svr:img_tree",
          sort_seq: 3,
          ts: 1_766_100_200,
          kind: "image",
          sender_role: "peer",
          sender_name: "alice",
          text: "",
          redacted: false,
        },
      ],
      lastTurnRole: null,
      lastSelfText: null,
      lastSelfLagSec: null,
      hasAttachedImages: true,
    });
    assert.equal(visualDyn.kind, "peer_visual_share");
    const visualContract = buildSuggestContractSection({
      sourceTarget: "alice",
      sourceDisplayName: "alice",
      candidateCount: 3,
      hasAttachedImages: true,
      turnDynamics: visualDyn.kind,
      turnDirective: visualDyn.directive,
      recentSelfContextNote: visualDyn.recentSelfContextNote,
      antiRepeatHooks: [],
    });
    assert.match(visualContract, /可爱/);
    assert.match(visualContract, /生活实景/);

    assert.equal(
      shouldSkipClosingAckBurst({
        burst: [
          {
            key: "svr:ack1",
            sort_seq: 10,
            ts: 1_766_100_310,
            kind: "text",
            sender_role: "peer",
            sender_name: "alice",
            text: "行",
            redacted: false,
          },
        ],
        recentMessages: [
          { key: "svr:s_q1", ts: 1_766_100_300, role: "self", kind: "text", text: "这个咋样" },
          { key: "svr:s_q2", ts: 1_766_100_303, role: "self", kind: "text", text: "看着还不错" },
        ],
        skipLowSignalAck: true,
      }),
      false,
    );

    const st = createEmptyState("alice");
    appendRecentCandidates(st, ["黑底白猫，安静得像被按了静音键"], 12, 1_766_000_000);
    appendRecentCandidates(st, ["北边的雪下得大"], 12, 1_766_054_000);
    assert.deepEqual(
      selectFreshRecentCandidates({
        recentCandidates: st.recentCandidates,
        recentCandidateEntries: st.recentCandidateEntries,
        anchorTsSec: 1_766_054_300,
        maxAgeSec: 7200,
      }),
      ["北边的雪下得大"],
    );

    await withTempDir(async (dir) => {
      const tinyPng = createValid1x1PngBuffer();
      await withMockOpenAiServer(
        async (_body, callIdx) => {
          if (callIdx <= 3) {
            return "确实，地段才是大头\n===\n商场中庭那块场地费不便宜\n===\n玩偶反倒成了最省钱的部分";
          }
          return "[画面: 高楼间大雪纷飞，木栈道空无一人]\n下这么大了\n===\n树还是绿的就开始飘雪了\n===\n楼下居然一个人都没有";
        },
        async ({ baseUrl, recorded }) => {
          const cfg = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              sessionDir: join(dir, "sessions"),
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_fix6_12345678",
                sourceTarget: "alice",
                sourceDisplayName: "alice",
                sinkTarget: "suggest_sink",
              },
              llm: { provider: "gateway", baseUrl, apiKey: "k", model: "m" },
            },
            { baseDir: dir },
          );

          const pool = new SuggestSessionPool(cfg, { inMemoryOnly: true });
          try {
            let leaf = await pool.commitSelfMessageToTrunk({
              sourceTarget: "alice",
              sourceDisplayName: "alice",
              text: "玩偶树看着很大，其实成本不高",
              timestampSec: 1_766_000_000,
            });
            leaf = await pool.commitSelfMessageToTrunk({
              sourceTarget: "alice",
              sourceDisplayName: "alice",
              text: "如果是限定款，那很有实力了",
              timestampSec: 1_766_000_020,
              trunkLeafId: leaf,
            });

            const res1 = await pool.draftSuggestions({
              sourceTarget: "alice",
              sourceDisplayName: "alice",
              burstMessages: [
                {
                  key: "svr:house1",
                  sort_seq: 10,
                  ts: 1_766_000_030,
                  kind: "text",
                  sender_role: "peer",
                  sender_name: "alice",
                  text: "好家伙",
                  redacted: false,
                },
              ],
              recentCandidates: [],
              trunkLeafId: leaf,
              ephemeralOnly: true,
            });
            assert.equal(res1.turnDynamics, "peer_reacting_to_self");
            const req1 = JSON.stringify(recorded[0].body.messages);
            assert.match(req1, /玩偶树看着很大，其实成本不高/);
            assert.match(req1, /如果是限定款，那很有实力了/);

            const res2 = await pool.draftSuggestions({
              sourceTarget: "alice",
              sourceDisplayName: "alice",
              burstMessages: [
                {
                  key: "svr:snow_next_day",
                  sort_seq: 11,
                  ts: 1_766_000_030 + 15 * 3600,
                  kind: "image",
                  sender_role: "peer",
                  sender_name: "alice",
                  text: "",
                  redacted: false,
                },
              ],
              images: [
                {
                  key: "svr:snow_next_day",
                  dataUrl: `data:image/png;base64,${tinyPng.toString("base64")}`,
                  mimeType: "image/png",
                },
              ],
              recentCandidates: ["黑底白猫，安静得像被按了静音键", "这猫是省电模式吧"],
              recentCandidateEntries: [
                { text: "黑底白猫，安静得像被按了静音键", ts: 1_766_000_010 },
                { text: "这猫是省电模式吧", ts: 1_766_000_010 },
              ],
              trunkLeafId: leaf,
              ephemeralOnly: true,
            });
            assert.equal(res2.turnDynamics, "peer_visual_share");
            const sys2 = JSON.stringify(recorded[3].body.messages);
            assert.doesNotMatch(sys2, /黑底白猫|省电模式/);
          } finally {
            await pool.dispose();
          }
        },
      );
    });
  });

  it("holds pending bursts across extended desktop_unavailable sleep without burning retries or redrafting while asleep, coalesces new messages on wake, preempts on phone self-reply, and retries pre-boundary chat_opened failures", async () => {
    await withTempDir(async (dir) => {
      const messages = [];
      const sentCalls = [];
      let desktopAwake = false;
      let transientChatOpenFailOnce = false;

      await withMockOpenAiServer(
        async (body) => {
          const raw = JSON.stringify(body.messages);
          if (raw.includes("下午喝杯咖啡吗")) {
            return "行啊，正好去透透气";
          }
          return "刚醒看到，啥事";
        },
        async ({ baseUrl, recorded }) => {
          const cfg = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              stateFile: join(dir, "state.json"),
              cursorFile: join(dir, "cursors.json"),
              sessionDir: join(dir, "sessions"),
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_sleep_wait_12345",
                sourceTarget: "alice",
                sourceDisplayName: "alice",
                sinkTarget: "suggest_sink",
                fetchImages: false,
              },
              llm: { baseUrl, apiKey: "k", model: "m" },
              polling: {
                bootstrap: "from_zero",
                debounceMs: 5000,
                maxDebounceMs: 15_000,
                maxBackoffMs: 30_000,
              },
              delivery: { sendGapMs: 0, busyRetryDelayMs: 5000 },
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
              if (path === "/v1/health") {
                return jsonResp(200, {
                  ok: true,
                  version: "2.0.0",
                  uptime_s: 3600,
                  desktop: desktopAwake,
                });
              }
              if (path === "/v1/messages/read") {
                const filtered = messages.filter((m) => m.sort_seq > body.after_seq);
                return jsonResp(200, {
                  schema: 2,
                  items: filtered,
                  next_seq:
                    filtered.length > 0 ? filtered[filtered.length - 1].sort_seq : body.after_seq,
                  has_more: false,
                  sync_ts: 1_766_200_500,
                  db_mtime: 1_766_200_500,
                  wal_applied: true,
                });
              }
              if (path === "/v1/messages/send") {
                sentCalls.push(body);
                if (!desktopAwake) {
                  return jsonResp(200, {
                    status: "rejected",
                    results: [
                      {
                        chat: body.chat,
                        status: "rejected",
                        reason: "desktop_unavailable",
                        stage: "preflight",
                      },
                    ],
                  });
                }
                if (transientChatOpenFailOnce) {
                  transientChatOpenFailOnce = false;
                  return jsonResp(200, {
                    status: "failed",
                    results: [
                      {
                        chat: body.chat,
                        status: "failed",
                        reason: "target_unverified",
                        stage: "chat_opened",
                      },
                    ],
                  });
                }
                return jsonResp(200, {
                  status: "sent",
                  results: [{ chat: body.chat, status: "sent", reason: null, stage: "verified" }],
                });
              }
              return jsonResp(404, { error: { code: "not_found", retryable: false } });
            },
          });

          let fakeNow = 1_766_200_000_000;
          const runner = new WeChatSuggestRunner(cfg, {
            client,
            logger: silentLogger,
            nowFn: () => fakeNow,
            sleepFn: instantSleep,
          });

          try {
            messages.push({
              key: "svr:slp1",
              sort_seq: 10,
              ts: 1_766_200_000,
              kind: "text",
              sender_role: "peer",
              sender_name: "alice",
              text: "早啊",
              redacted: false,
            });
            assert.equal(await runner.pollOnce(), null);
            fakeNow += 6000;

            for (let cycle = 0; cycle < 5; cycle++) {
              const deferred = await runner.pollOnce();
              assert.ok(deferred);
              assert.equal(deferred.outcomes[0]?.reason, "desktop_unavailable");
              assert.equal(runner.getPendingCount(), 1);
              fakeNow += 35_000;
            }
            assert.equal(recorded.length, 3);

            messages.push({
              key: "svr:slp2",
              sort_seq: 11,
              ts: Math.floor(fakeNow / 1000),
              kind: "text",
              sender_role: "peer",
              sender_name: "alice",
              text: "下午喝杯咖啡吗",
              redacted: false,
            });
            assert.equal(await runner.pollOnce(), null);
            fakeNow += 35_000;
            assert.equal(await runner.pollOnce(), null);
            assert.equal(recorded.length, 3);
            assert.equal(runner.getPendingCount(), 2);

            desktopAwake = true;
            transientChatOpenFailOnce = true;
            sentCalls.length = 0;
            fakeNow += 35_000;
            const retryablePreBoundary = await runner.pollOnce();
            assert.ok(retryablePreBoundary);
            assert.equal(retryablePreBoundary.outcomes[0]?.stage, "chat_opened");
            assert.equal(recorded.length, 6);
            assert.equal(runner.getPendingCount(), 2);

            fakeNow += 10_000;
            const deliveredOnWake = await runner.pollOnce();
            assert.ok(deliveredOnWake);
            assert.equal(recorded.length, 6);
            assert.equal(sentCalls.length, 5);
            assert.match(sentCalls[1].text, /早啊 \/ 下午喝杯咖啡吗/);
            assert.equal(sentCalls[2].text, "行啊，正好去透透气");
            assert.equal(runner.getPendingCount(), 0);

            desktopAwake = false;
            sentCalls.length = 0;
            fakeNow += 60_000;
            messages.push({
              key: "svr:slp3",
              sort_seq: 20,
              ts: Math.floor(fakeNow / 1000),
              kind: "text",
              sender_role: "peer",
              sender_name: "alice",
              text: "晚上吃啥",
              redacted: false,
            });
            assert.equal(await runner.pollOnce(), null);
            fakeNow += 6000;
            const deferred2 = await runner.pollOnce();
            assert.ok(deferred2);
            assert.equal(runner.getPendingCount(), 1);

            fakeNow += 10_000;
            messages.push({
              key: "svr:self_phone",
              sort_seq: 21,
              ts: Math.floor(fakeNow / 1000),
              kind: "text",
              sender_role: "self",
              sender_name: "我",
              text: "吃火锅吧",
              redacted: false,
            });
            desktopAwake = true;
            sentCalls.length = 0;
            assert.equal(await runner.pollOnce(), null);
            assert.equal(runner.getPendingCount(), 0);
            assert.equal(sentCalls.length, 0);
          } finally {
            await runner.stop();
          }
        },
      );
    });
  });

  it("joins CJK lines without ASCII space, flags multi-paragraph/overlong/colon consultant drafts, and repairs rhetorical gripes into Poke one-liners", async () => {
    const style = { normalizePunctuation: true, stripTrailingPeriod: true };
    assert.equal(
      cleanCandidateText("这行没消失。\n\n现在更缺能写代码的人。", style),
      "这行没消失。现在更缺能写代码的人",
    );
    assert.equal(
      cleanCandidateText("行啊\n七点见", style),
      "行啊，七点见",
    );

    const gripeText = "最近是不是这个岗位缩水不少";
    const gripeFeatures = analyzeUserStyle(gripeText);
    assert.equal(gripeFeatures.isShort, false);

    const bloatedGripeEval = evaluateSingleCandidate(
      "大方向是，纯功能岗、重复执行和外包缩得最狠，但测试这行没消失。\n\n现在更缺自动化、测开、性能和安全这类能写代码的人。你是在看机会，还是身边又有人被裁了？",
      {
        style,
        userFeatures: gripeFeatures,
        combinedPeerText: gripeText,
        recentPeerTexts: [],
        recentSelfReplies: [],
      },
    );
    assert.ok(bloatedGripeEval);
    const gripeCodes = bloatedGripeEval.issues.map((i) => i.code);
    assert.ok(gripeCodes.includes("multi_paragraph"));
    assert.ok(gripeCodes.includes("suggest_too_long"));
    assert.ok(gripeCodes.includes("balanced_hedge_lecture"));
    assert.ok(gripeCodes.includes("consultant_enumeration"));
    assert.ok(gripeCodes.includes("consultant_intake_question"));

    const longPaste = [
      "一、宏观五指标接力看板框架",
      "1. 先行流动性指标拐头向上确认底部区间",
      "2. 制造业订单与半导体出货同比连续两个月回暖",
      "3. 现货升贴水与库存去化同步验证终端真实需求",
      "https://news.example.invalid/post/42",
    ].join("\n");
    const colonLectureEval = evaluateSingleCandidate(
      "这套接力框架挺清楚，真正落地时可以再加两道过滤：出口营收先剔除基数、工作日与涨价因素，现货升贴水结合库存单看。\n\n这样能减少把反弹当反转。",
      {
        style,
        userFeatures: analyzeUserStyle(longPaste),
        combinedPeerText: longPaste,
        recentPeerTexts: [],
        recentSelfReplies: [],
      },
    );
    assert.ok(colonLectureEval);
    const pasteCodes = colonLectureEval.issues.map((i) => i.code);
    assert.ok(pasteCodes.includes("multi_paragraph"));
    assert.ok(pasteCodes.includes("suggest_too_long"));
    assert.ok(pasteCodes.includes("topic_colon_lecture"));
    assert.ok(pasteCodes.includes("consultant_enumeration"));

    const crispEval = evaluateSingleCandidate("最先没的就是测试吧", {
      style,
      userFeatures: gripeFeatures,
      combinedPeerText: gripeText,
      recentPeerTexts: [],
      recentSelfReplies: [],
    });
    assert.ok(crispEval);
    assert.equal(crispEval.issues.length, 0);

    await withTempDir(async (dir) => {
      writeFileSync(
        join(dir, "poke-style.json"),
        JSON.stringify({ enabled: true, persona: "perlica" }),
        "utf8",
      );
      await withMockOpenAiServer(
        async (_body, callIdx) => {
          if (callIdx === 1) {
            return "大方向是，纯功能岗、重复执行和外包缩得最狠，但测试这行没消失。\n\n现在更缺自动化、测开、性能和安全这类人。你是在看机会，还是身边又有人被裁了？";
          }
          if (callIdx === 2) return "最先没的就是测试吧";
          if (callIdx === 3) {
            return "感觉不是裁完了，是坑位缩得差不多了。纯功能测试最危险，能写自动化、懂业务或者能兼开发的还稳些";
          }
          if (callIdx === 4) return "纯点工基本没坑了，现在都塞给开发顺带测";
          return "早动手那批确实先拿测试开刀";
        },
        async ({ baseUrl }) => {
          const cfg = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              stateFile: join(dir, "state", "state.json"),
              cursorFile: join(dir, "state", "cursors.json"),
              sessionDir: join(dir, "sessions"),
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_reg_12345678",
                sourceTarget: "alice",
                sourceDisplayName: "alice",
                sinkTarget: "suggest_sink",
              },
              llm: {
                provider: "gateway",
                baseUrl,
                apiKey: "k_local",
                model: "opencode-go/kimi-k3.1-pro",
                reasoningEffort: "medium",
              },
              style: {
                timeZone: "Asia/Shanghai",
              },
            },
            { baseDir: dir },
          );

          const pool = new SuggestSessionPool(cfg);
          const res = await pool.draftSuggestions({
            sourceTarget: "alice",
            sourceDisplayName: "alice",
            burstMessages: [
              {
                key: "svr:gripe1",
                sort_seq: 501,
                ts: 1798081746,
                kind: "text",
                sender_role: "peer",
                sender_name: "alice",
                text: gripeText,
                redacted: false,
              },
            ],
            recentCandidates: [],
          });

          assert.equal(res.repaired, true);
          assert.equal(res.attempts, 2);
          assert.deepEqual(
            res.candidates.map((c) => c.text),
            [
              "最先没的就是测试吧",
              "纯点工基本没坑了，现在都塞给开发顺带测",
              "早动手那批确实先拿测试开刀",
            ],
          );
          assert.ok(res.candidates.every((c) => c.issues.length === 0));
        },
      );
    });
  });

  it("retries blurry thumb images until original arrives, upgrades thumb drafts on desktop wake, and injects OCR text guidance across all 3 slots", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(
        join(dir, "poke-style.json"),
        JSON.stringify({ enabled: true, persona: "perlica" }),
        "utf8",
      );
      const thumbPng = createValid1x1PngBuffer();
      const fullPng = Buffer.concat([
        createValid1x1PngBuffer(),
        Buffer.alloc(16_384, 0),
      ]);

      await withMockOpenAiServer(
        async (_body, callIdx) => {
          if (callIdx === 1) {
            return "[画面: 模糊缩略图，文字无法辨认]\n字有点糊没看清";
          }
          if (callIdx === 2) return "这截图糊成马赛克了";
          if (callIdx === 3) return "原图没加载出来吧";
          if (callIdx === 4) {
            return "[画面: 终端报错截图显示 ECONNREFUSED 127.0.0.1:5432 数据库未启动]\n本地 Postgres 没起吧";
          }
          if (callIdx === 5) return "5432 端口直接拒连了";
          return "数据库服务挂着没开";
        },
        async ({ baseUrl, recorded }) => {
          const cfg = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              stateFile: join(dir, "state", "state.json"),
              cursorFile: join(dir, "state", "cursors.json"),
              sessionDir: join(dir, "sessions"),
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_ocr_12345678",
                sourceTarget: "alice",
                sourceDisplayName: "alice",
                sinkTarget: "suggest_sink",
                fetchImages: true,
                imageFetchRetries: 2,
                imageFetchRetryDelayMs: 10,
              },
              llm: {
                provider: "gateway",
                baseUrl,
                apiKey: "k_ocr",
                model: "opencode-go/kimi-k3.1-pro",
                reasoningEffort: "medium",
              },
              polling: {
                bootstrap: "latest",
                debounceMs: 3000,
                maxDebounceMs: 10_000,
              },
              delivery: { sendGapMs: 0 },
              style: { timeZone: "Asia/Shanghai" },
            },
            { baseDir: dir },
          );

          let desktopAwake = false;
          let mediaCalls = 0;
          const sentCalls = [];
          const messages = [
            {
              key: "svr:boot0",
              sort_seq: 1,
              ts: 1_766_300_000,
              kind: "text",
              sender_role: "peer",
              sender_name: "alice",
              text: "hi",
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
              if (path === "/v1/health") {
                return jsonResp(200, {
                  ok: true,
                  version: "2.0.0",
                  uptime_s: 120,
                  desktop: desktopAwake,
                });
              }
              if (path === "/v1/messages/read") {
                const filtered = messages.filter((m) => m.sort_seq > body.after_seq);
                const nextSeq =
                  filtered.length > 0 ? filtered[filtered.length - 1].sort_seq : body.after_seq;
                return jsonResp(200, {
                  schema: 2,
                  items: filtered,
                  next_seq: nextSeq,
                  has_more: false,
                  sync_ts: 1_766_300_000,
                  db_mtime: 1_766_300_000,
                  wal_applied: true,
                });
              }
              if (path === "/v1/messages/media") {
                mediaCalls++;
                if (!desktopAwake || mediaCalls <= 4) {
                  return {
                    statusCode: 200,
                    headers: {
                      "content-type": "image/png",
                      "x-media-kind": "image",
                      "x-media-variant": "thumb",
                    },
                    body: thumbPng,
                  };
                }
                assert.equal(body.fresh, true);
                return {
                  statusCode: 200,
                  headers: {
                    "content-type": "image/png",
                    "x-media-kind": "image",
                    "x-media-variant": "original",
                  },
                  body: fullPng,
                };
              }
              if (path === "/v1/messages/send") {
                sentCalls.push(body);
                if (!desktopAwake) {
                  return jsonResp(200, {
                    status: "rejected",
                    results: [
                      {
                        chat: body.chat,
                        status: "rejected",
                        reason: "desktop_unavailable",
                        stage: "preflight",
                      },
                    ],
                  });
                }
                return jsonResp(200, {
                  status: "sent",
                  results: [{ chat: body.chat, status: "sent", reason: null, stage: "verified" }],
                });
              }
              return jsonResp(404, { error: { code: "not_found", retryable: false } });
            },
          });

          let fakeNow = 1_766_300_010_000;
          const runner = new WeChatSuggestRunner(cfg, {
            client,
            logger: silentLogger,
            nowFn: () => fakeNow,
            sleepFn: instantSleep,
          });

          try {
            assert.equal(await runner.pollOnce(), null);
            messages.push({
              key: "svr:img_text_1",
              sort_seq: 10,
              ts: Math.floor(fakeNow / 1000),
              kind: "image",
              sender_role: "peer",
              sender_name: "alice",
              text: "",
              redacted: false,
              media: { kind: "image", name: "", ext: "png", size: 280_000 },
            });

            assert.equal(await runner.pollOnce(), null);
            fakeNow += 5000;
            const deferredThumb = await runner.pollOnce();
            assert.ok(deferredThumb);
            assert.equal(deferredThumb.outcomes[0]?.reason, "desktop_unavailable");
            assert.equal(mediaCalls, 3);
            assert.equal(recorded.length, 3);

            desktopAwake = true;
            sentCalls.length = 0;
            fakeNow += 35_000;
            const upgradedOnWake = await runner.pollOnce();
            assert.ok(upgradedOnWake);
            assert.equal(mediaCalls, 5);
            assert.equal(recorded.length, 6);
            assert.match(upgradedOnWake.imageSummary ?? "", /ECONNREFUSED 127\.0\.0\.1:5432/);
            assert.deepEqual(
              upgradedOnWake.candidates.map((c) => c.text),
              ["本地 Postgres 没起吧", "5432 端口直接拒连了", "数据库服务挂着没开"],
            );
            assert.equal(sentCalls.length, 4);

            for (const reqIdx of [3, 4, 5]) {
              const sys = recorded[reqIdx].body.messages
                .filter((m) => m.role === "system" || m.role === "developer")
                .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
                .join("\n");
              assert.match(sys, /<wechat_suggest_contract>/);
              assert.match(sys, /read ALL visible text/i);
              assert.match(sys, /中文硬约束/);
              if (reqIdx > 3) {
                assert.match(sys, /visual\/text anchor: 终端报错截图显示 ECONNREFUSED/);
              }
            }
          } finally {
            await runner.stop();
          }
        },
      );
    });
  });

  it("streams each candidate immediately as soon as ready while preserving KV cache prefix, halting on preemption/held, and coalescing before first send", async () => {
    await withTempDir(async (dir) => {
      const timeline = [];
      let llmCalls = 0;

      await withMockOpenAiServer(
        async (body) => {
          llmCalls++;
          timeline.push(`llm_start_${llmCalls}`);
          const sys = body.messages
            .filter((m) => m.role === "system" || m.role === "developer")
            .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
            .join("\n");
          const nonSys = body.messages.filter(
            (m) => m.role !== "system" && m.role !== "developer",
          );
          if (llmCalls === 1) return "这顿小火锅不亏";
          if (llmCalls === 2) return "你那是想念小火锅了吧";
          if (llmCalls === 3) return "开会就图这口蹭饭";
          if (llmCalls === 4) return "第一条候选先发";
          if (llmCalls === 5) return "第二条应该被抢占拦住";
          if (llmCalls === 6) return "被held拦住的第一条";
          if (llmCalls === 7) return "绝不该生成的第二条";
          return `备用_${sys.length}_${nonSys.length}`;
        },
        async ({ baseUrl, recorded }) => {
          const cfg = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              stateFile: join(dir, "state", "state.json"),
              cursorFile: join(dir, "state", "cursors.json"),
              sessionDir: join(dir, "sessions"),
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_stream_test_1234",
                sourceTarget: "alice",
                sourceDisplayName: "Alice",
                sinkTarget: "suggest_sink",
                fetchImages: false,
              },
              llm: {
                provider: "gateway",
                baseUrl,
                apiKey: "k_local",
                model: "auto/deepseek-v4.1-flash",
                reasoningEffort: "max",
              },
              style: {
                persona: "none",
                candidateCount: 3,
                maxRepairAttempts: 0,
                timeZone: "Asia/Shanghai",
              },
              polling: {
                bootstrap: "from_zero",
                debounceMs: 8000,
                maxDebounceMs: 24_000,
              },
              delivery: {
                sendGapMs: 0,
                streamCandidates: true,
                includeAngleHintInSummary: false,
              },
            },
            { baseDir: dir },
          );
          assert.equal(cfg.polling.debounceMs, 8000);
          assert.equal(cfg.delivery.streamCandidates, true);

          const messages = [
            {
              key: "svr:s0",
              sort_seq: 1,
              ts: 1_766_400_000,
              kind: "text",
              sender_role: "self",
              sender_name: "me",
              text: "开会累不累",
              redacted: false,
            },
          ];
          const sentTexts = [];
          let holdNextCandidate = false;
          let injectSelfAfterSendCount = -1;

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
                  sync_ts: 1_766_400_000,
                  db_mtime: 1_766_400_000,
                  wal_applied: true,
                });
              }
              if (path === "/v1/messages/send") {
                sentTexts.push(body.text);
                timeline.push(`send_${sentTexts.length}:${body.text}`);
                if (
                  injectSelfAfterSendCount > 0 &&
                  sentTexts.length === injectSelfAfterSendCount
                ) {
                  messages.push({
                    key: "svr:self_preempt",
                    sort_seq: 25,
                    ts: 1_766_400_120,
                    kind: "text",
                    sender_role: "self",
                    sender_name: "me",
                    text: "我自己在手机上回了",
                    redacted: false,
                  });
                }
                if (holdNextCandidate && body.text === "被held拦住的第一条") {
                  return jsonResp(200, {
                    status: "held",
                    results: [
                      {
                        chat: body.chat,
                        status: "held",
                        reason: "user_active",
                        stage: "post_click",
                      },
                    ],
                  });
                }
                return jsonResp(200, {
                  status: "sent",
                  results: [{ chat: body.chat, status: "sent", reason: null, stage: "verified" }],
                });
              }
              return jsonResp(404, { error: { code: "not_found", retryable: false } });
            },
          });

          let fakeNow = 1_766_400_010_000;
          const runner = new WeChatSuggestRunner(cfg, {
            client,
            logger: silentLogger,
            nowFn: () => fakeNow,
            sleepFn: instantSleep,
          });

          try {
            // 1) Normal streaming: 8s debounce + each candidate sent BEFORE next LLM slot starts
            assert.equal(await runner.pollOnce(), null);
            messages.push({
              key: "svr:p1",
              sort_seq: 10,
              ts: Math.floor(fakeNow / 1000),
              kind: "text",
              sender_role: "peer",
              sender_name: "Alice",
              text: "晚上继续在酒店蹭小火锅",
              redacted: false,
            });
            assert.equal(await runner.pollOnce(), null);
            fakeNow += 7000;
            assert.equal(await runner.pollOnce(), null); // Still < 8s debounce
            fakeNow += 1500;
            const rec1 = await runner.pollOnce();
            assert.ok(rec1);
            assert.equal(rec1.candidates.length, 3);
            assert.equal(rec1.outcomes.length, 4);
            assert.equal(sentTexts.length, 4);

            // Prove chronological interleaving: summary + cand1 sent BEFORE llm_start_2;
            // cand2 sent BEFORE llm_start_3!
            const idxSend2 = timeline.findIndex((e) => e.startsWith("send_2:"));
            const idxLlm2 = timeline.indexOf("llm_start_2");
            const idxSend3 = timeline.findIndex((e) => e.startsWith("send_3:"));
            const idxLlm3 = timeline.indexOf("llm_start_3");
            const idxSend4 = timeline.findIndex((e) => e.startsWith("send_4:"));
            assert.ok(idxSend2 > 0 && idxSend2 < idxLlm2, `Expected cand1 sent before slot 2: ${timeline.join(" -> ")}`);
            assert.ok(idxSend3 > idxLlm2 && idxSend3 < idxLlm3, `Expected cand2 sent before slot 3: ${timeline.join(" -> ")}`);
            assert.ok(idxSend4 > idxLlm3, `Expected cand3 sent after slot 3: ${timeline.join(" -> ")}`);

            // Prove 100% KV cache prefix stability across all 3 serial slots
            const sys0 = JSON.stringify(recorded[0].body.messages.filter((m) => m.role === "system"));
            const sys1 = JSON.stringify(recorded[1].body.messages.filter((m) => m.role === "system"));
            const sys2 = JSON.stringify(recorded[2].body.messages.filter((m) => m.role === "system"));
            assert.equal(sys1, sys0);
            assert.equal(sys2, sys0);
            const hist0 = JSON.stringify(recorded[0].body.messages.filter((m) => m.role !== "system").slice(0, -1));
            const hist1 = JSON.stringify(recorded[1].body.messages.filter((m) => m.role !== "system").slice(0, -1));
            const hist2 = JSON.stringify(recorded[2].body.messages.filter((m) => m.role !== "system").slice(0, -1));
            assert.equal(hist1, hist0);
            assert.equal(hist2, hist0);

            // 2) Mid-stream self preemption: owner replies after cand1 is sent -> cand2 not sent, slot 3 never called
            injectSelfAfterSendCount = sentTexts.length + 2; // summary + cand1
            messages.push({
              key: "svr:p2",
              sort_seq: 20,
              ts: Math.floor(fakeNow / 1000) + 10,
              kind: "text",
              sender_role: "peer",
              sender_name: "Alice",
              text: "刚下楼风超大",
              redacted: false,
            });
            assert.equal(await runner.pollOnce(), null);
            fakeNow += 9000;
            const rec2 = await runner.pollOnce();
            assert.ok(rec2);
            assert.equal(llmCalls, 5); // slot 1 (call 4) + slot 2 (call 5) only; slot 3 never called!
            assert.ok(sentTexts.includes("第一条候选先发"));
            assert.ok(!sentTexts.includes("第二条应该被抢占拦住"));
            assert.ok(runner.getState().recentMessages.some((m) => m.text === "我自己在手机上回了"));

            // 3) Held circuit-breaker on candidate 1: halts immediately, never calls slot 2 or 3
            injectSelfAfterSendCount = -1;
            holdNextCandidate = true;
            messages.push({
              key: "svr:p3",
              sort_seq: 30,
              ts: Math.floor(fakeNow / 1000) + 20,
              kind: "text",
              sender_role: "peer",
              sender_name: "Alice",
              text: "明天去不去逛店",
              redacted: false,
            });
            assert.equal(await runner.pollOnce(), null);
            fakeNow += 9000;
            const rec3 = await runner.pollOnce();
            assert.ok(rec3);
            assert.equal(rec3.haltedByHeld, true);
            assert.equal(llmCalls, 6); // ONLY slot 1 (call 6); slot 2 (call 7) never called!
          } finally {
            await runner.stop();
          }
        },
      );
    });
  });

  it("hardens streaming edge cases: paginated self preemption, literal [Alternative angle] peer text, delivery-lock wait preemption, and post-summary slot failure without re-send", async () => {
    await withTempDir(async (dir) => {
      let llmCalls = 0;
      let checkedLiteralSuffix = false;
      await withMockOpenAiServer(
        async (body) => {
          llmCalls++;
          if (llmCalls === 1) return "先发第一条";
          if (llmCalls === 2) return "第二条不该被发出去";
          if (llmCalls === 3) return "字面量标签测试第一条";
          if (llmCalls >= 4) {
            const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
            const txt =
              typeof lastUser?.content === "string"
                ? lastUser.content
                : JSON.stringify(lastUser?.content ?? "");
            // Peer message itself contains literal "[Alternative angle]"; our suffix must STILL be appended!
            assert.match(txt, /do not repeat or paraphrase earlier candidates: “字面量标签测试第一条”/);
            checkedLiteralSuffix = true;
            return { status: 400, error: "simulated_nonretryable_slot2_error" };
          }
          return "兜底";
        },
        async ({ baseUrl }) => {
          const cfg = parseWeChatSuggestConfig(
            {
              agentDir: dir,
              stateFile: join(dir, "state", "state.json"),
              cursorFile: join(dir, "state", "cursors.json"),
              sessionDir: join(dir, "sessions"),
              wechat: {
                agentUrl: "127.0.0.1:8765",
                token: "tok_stream_edge_1234",
                sourceTarget: "alice",
                sourceDisplayName: "Alice",
                sinkTarget: "suggest_sink",
                fetchImages: false,
              },
              llm: {
                provider: "gateway",
                baseUrl,
                apiKey: "k_local",
                model: "auto/deepseek-v4.1-flash",
                reasoningEffort: "max",
              },
              style: {
                persona: "none",
                candidateCount: 3,
                maxRepairAttempts: 0,
                timeZone: "Asia/Shanghai",
              },
              polling: {
                bootstrap: "from_zero",
                debounceMs: 8000,
                maxDebounceMs: 24_000,
                readLimit: 1,
              },
              delivery: {
                sendGapMs: 0,
                streamCandidates: true,
                includeAngleHintInSummary: false,
              },
            },
            { baseDir: dir },
          );

          const messages = [];
          const sentTexts = [];
          let fakeNow = 1_766_500_000_000;
          let lockDelayMs = 0;

          const client = new WeChatAgentClient({
            wechat: cfg.wechat,
            delivery: cfg.delivery,
            sleepFn: instantSleep,
            requestFn: async (req) => {
              const path = new URL(req.url).pathname;
              const body = req.body ? JSON.parse(req.body.toString("utf8")) : {};
              if (path === "/v1/messages/read") {
                const afterSeq = body.after_seq ?? 0;
                const remaining = messages.filter((m) => m.sort_seq > afterSeq);
                const limit = body.limit ?? 1;
                const page = remaining.slice(0, limit);
                const nextSeq = page.length > 0 ? page[page.length - 1].sort_seq : afterSeq;
                return jsonResp(200, {
                  schema: 2,
                  items: page,
                  next_seq: nextSeq,
                  has_more: remaining.length > page.length,
                  sync_ts: 1_766_500_000,
                  db_mtime: 1_766_500_000,
                  wal_applied: true,
                });
              }
              if (path === "/v1/messages/send") {
                sentTexts.push(body.text);
                // After cand1 of burst 1 is sent, push a peer msg (page 1) + a self msg (page 2)
                if (body.text === "先发第一条") {
                  messages.push(
                    {
                      key: "svr:p_page1",
                      sort_seq: 11,
                      ts: 1_766_500_020,
                      kind: "text",
                      sender_role: "peer",
                      sender_name: "Alice",
                      text: "补充一句",
                      redacted: false,
                    },
                    {
                      key: "svr:s_page2",
                      sort_seq: 12,
                      ts: 1_766_500_021,
                      kind: "text",
                      sender_role: "self",
                      sender_name: "me",
                      text: "我已手动回复",
                      redacted: false,
                    },
                  );
                }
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
            logger: silentLogger,
            nowFn: () => fakeNow,
            sleepFn: instantSleep,
            withDeliveryLock: async (fn) => {
              if (lockDelayMs > 0) {
                fakeNow += lockDelayMs;
              }
              return fn();
            },
          });

          try {
            // 1) Paginated peekIncomingDuringStream detects page-2 self reply after cand1 and stops before cand2
            assert.equal(await runner.pollOnce(), null);
            messages.push({
              key: "svr:p1",
              sort_seq: 10,
              ts: 1_766_500_010,
              kind: "text",
              sender_role: "peer",
              sender_name: "Alice",
              text: "晚上吃啥",
              redacted: false,
            });
            assert.equal(await runner.pollOnce(), null);
            fakeNow += 9000;
            const rec1 = await runner.pollOnce();
            assert.ok(rec1);
            assert.ok(sentTexts.includes("先发第一条"));
            assert.ok(!sentTexts.includes("第二条不该被发出去"));
            assert.equal(llmCalls, 2); // Slot 3 never called

            // 2) Literal "[Alternative angle]" in peer text still gets antiRepeatHooks on slot 2,
            //    and if slot 2 throws, burst commits cleanly with cand1 and is NOT re-sent on next poll!
            messages.push({
              key: "svr:p2",
              sort_seq: 20,
              ts: 1_766_500_100,
              kind: "text",
              sender_role: "peer",
              sender_name: "Alice",
              text: "我也在调 [Alternative angle] 提示词",
              redacted: false,
            });
            assert.equal(await runner.pollOnce(), null);
            fakeNow += 9000;
            const rec2 = await runner.pollOnce();
            assert.ok(rec2);
            assert.equal(checkedLiteralSuffix, true);
            assert.deepEqual(rec2.candidates.map((c) => c.text), ["字面量标签测试第一条"]);
            assert.equal(sentTexts.filter((t) => t === "字面量标签测试第一条").length, 1);
            // Next poll must NOT re-send burst 2
            fakeNow += 15_000;
            assert.equal(await runner.pollOnce(), null);
            assert.equal(sentTexts.filter((t) => t === "字面量标签测试第一条").length, 1);

            // 3) Waiting >= 500ms on withDeliveryLock catches self preemption BEFORE calling LLM
            const llmBeforeLockWait = llmCalls;
            messages.push({
              key: "svr:p3",
              sort_seq: 30,
              ts: 1_766_500_200,
              kind: "text",
              sender_role: "peer",
              sender_name: "Alice",
              text: "周末逛街吗",
              redacted: false,
            });
            assert.equal(await runner.pollOnce(), null);
            // Owner replies while we are about to wait on delivery lock
            messages.push({
              key: "svr:s3",
              sort_seq: 31,
              ts: 1_766_500_205,
              kind: "text",
              sender_role: "self",
              sender_name: "me",
              text: "走啊",
              redacted: false,
            });
            lockDelayMs = 1500;
            fakeNow += 9000;
            // Flush directly (simulating waiting behind another source's delivery lock)
            const rec3 = await runner.flushPendingBurst();
            assert.equal(rec3, null);
            assert.equal(llmCalls, llmBeforeLockWait); // ZERO wasted LLM calls!
          } finally {
            await runner.stop();
          }
        },
      );
    });
  });
});
