#!/usr/bin/env node
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  createEmptyState,
  createJsonLogger,
  formatIncomingSummary,
  loadMultiSuggestState,
  loadWeChatSuggestConfig,
  mergeReadOnlyCursorSnapshot,
  MultiSourceSuggestRunner,
  openSyncedCursorStore,
  resolveEffectiveSourcePersona,
  saveMultiSuggestState,
  SuggestSessionPool,
  WeChatAgentClient,
  WeChatAgentHttpError,
} from "../src/wechat-suggest/index.ts";

function detectLocalImageMime(buf) {
  if (
    buf.length >= 8 &&
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buf.length >= 6) {
    const head6 = buf.subarray(0, 6).toString("ascii");
    if (head6 === "GIF87a" || head6 === "GIF89a") return "image/gif";
  }
  throw new Error("Unsupported image format (expected PNG, JPEG, WebP, or GIF)");
}

function addFlagValue(flags, key, val) {
  const prev = flags[key];
  if (prev === undefined) {
    flags[key] = val;
  } else if (Array.isArray(prev)) {
    prev.push(val);
  } else {
    flags[key] = [prev, val];
  }
}

function asStringList(val) {
  if (val === undefined || val === null || typeof val === "boolean") return [];
  return (Array.isArray(val) ? val : [val]).map((x) => String(x).trim()).filter(Boolean);
}

function lastStringFlag(val) {
  const list = asStringList(val);
  return list.length > 0 ? list[list.length - 1] : undefined;
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        addFlagValue(flags, arg.slice(2, eq), arg.slice(eq + 1));
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        addFlagValue(flags, arg.slice(2), argv[++i]);
      } else {
        addFlagValue(flags, arg.slice(2), true);
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function usage() {
  return [
    "Usage: node --experimental-strip-types scripts/wechat-suggest.mjs <command> [options]",
    "",
    "Commands:",
    "  run [--config <path>]                                          Run the WeChat reply-suggest watcher daemon",
    "  status [--config <path>]                                       Probe wechat-agent health/status, Pi session sandbox & cursors",
    "  once [--config <path>] [--dry-run]                             Run a single poll+generate cycle across all sources",
    "  dry-run [text] [--image <file>] [--msg-key <svr:...>] [--source <alias>] [--no-context]",
    "                                                                 Generate 3 Poke-style candidates on an ephemeral Pi branch",
    "  reset-cursor [--config <path>] [--source <alias>]              Reset cursor & shadow session DAG for one or all sources",
  ].join("\n");
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  if (!cmd || cmd === "help" || flags.help) {
    console.log(usage());
    return 0;
  }

  const configPath = lastStringFlag(flags.config);
  const config = loadWeChatSuggestConfig(configPath);
  const targets = config.wechat.sources.map((s) => s.target);

  if (cmd === "status") {
    const client = new WeChatAgentClient({
      agentDir: config.agentDir,
      wechat: config.wechat,
      delivery: config.delivery,
    });
    const pool = new SuggestSessionPool(config, { inMemoryOnly: true });
    try {
      const store = loadMultiSuggestState(config.stateFile, targets, {
        contextWindowMessages: config.polling.contextWindowMessages,
        recentCandidatesLimit: config.polling.recentCandidatesLimit,
      });
      mergeReadOnlyCursorSnapshot(config.cursorFile, store.sources);

      let health = null;
      let status = null;
      let agentError = null;
      try {
        health = await client.health();
        status = await client.status();
      } catch (err) {
        agentError = err instanceof Error ? err.message : String(err);
      }

      const primary = config.wechat.sources[0];
      let runtimeInfo = null;
      if (primary) {
        try {
          const snap = await pool.inspectSourceSession(
            primary.target,
            primary.displayName,
            store.sources[primary.target]?.trunkLeafId,
          );
          runtimeInfo = {
            activeTools: snap.activeTools,
            loadedExtensions: snap.loadedExtensions,
          };
        } catch (err) {
          runtimeInfo = { error: err instanceof Error ? err.message : String(err) };
        }
      }

      const sourceStates = {};
      for (const src of config.wechat.sources) {
        const st = store.sources[src.target] ?? createEmptyState(src.target);
        sourceStates[src.target] = {
          displayName: src.displayName,
          persona: resolveEffectiveSourcePersona(config, src.target),
          bootstrapped: st.bootstrapped,
          afterSeq: st.afterSeq,
          trunkLeafId: st.trunkLeafId,
          seenKeysCount: st.seenKeys.length,
          recentMessagesCount: st.recentMessages.length,
          recentCandidatesCount: st.recentCandidates.length,
          lastDeliveredAt: st.lastDeliveredAt,
          lastError: st.lastError,
        };
      }

      console.log(
        JSON.stringify(
          {
            configPath: config.configPath,
            enabled: config.enabled,
            agentDir: config.agentDir,
            sessionDir: config.sessionDir,
            cursorFile: config.cursorFile,
            wechat: {
              agentUrl: config.wechat.agentUrl,
              sources: config.wechat.sources,
              sinkTarget: config.wechat.sinkTarget,
              fetchImages: config.wechat.fetchImages,
              maxImagesPerBurst: config.wechat.maxImagesPerBurst,
            },
            llm: {
              provider: config.llm.provider ?? null,
              baseUrl: config.llm.baseUrl,
              model: config.llm.model,
              visionModel: config.llm.visionModel ?? config.llm.model,
              reasoningEffort: config.llm.reasoningEffort ?? null,
            },
            polling: {
              debounceMs: config.polling.debounceMs,
              maxDebounceMs: config.polling.maxDebounceMs,
              skipLowSignalAck: config.polling.skipLowSignalAck,
              maxSessionEntries: config.polling.maxSessionEntries,
            },
            style: {
              persona: resolveEffectiveSourcePersona(config),
              inheritDefaultPersona: config.style.inheritDefaultPersona !== false,
              allowWebSearch: config.style.allowWebSearch,
              candidateCount: config.style.candidateCount,
            },
            piRuntime: runtimeInfo,
            agent: { health, status, error: agentError },
            state: {
              stateFile: config.stateFile,
              sources: sourceStates,
            },
          },
          null,
          2,
        ),
      );
      return agentError ? 1 : 0;
    } finally {
      await pool.dispose();
      await client.close();
    }
  }

  if (cmd === "reset-cursor") {
    const onlySource = lastStringFlag(flags.source) ?? "";
    const store = loadMultiSuggestState(config.stateFile, targets, {
      contextWindowMessages: config.polling.contextWindowMessages,
      recentCandidatesLimit: config.polling.recentCandidatesLimit,
    });
    const toReset = onlySource ? [onlySource] : targets;
    for (const t of toReset) {
      if (!targets.includes(t)) {
        console.error(`Error: unknown source "${t}". Configured: ${targets.join(", ")}`);
        return 2;
      }
      store.sources[t] = createEmptyState(t);
    }
    await saveMultiSuggestState(config.stateFile, store);

    const cursors = await openSyncedCursorStore({
      cursorFile: config.cursorFile,
      agentDir: config.agentDir,
      states: {},
    }).catch(() => null);
    if (cursors) {
      if (onlySource) {
        await cursors.reset(onlySource);
      } else {
        await cursors.reset("all");
      }
    }

    const pool = new SuggestSessionPool(config);
    try {
      for (const t of toReset) {
        await pool.resetSourceSession(t);
      }
    } finally {
      await pool.dispose();
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          stateFile: config.stateFile,
          cursorFile: config.cursorFile,
          sessionDir: config.sessionDir,
          resetSources: toReset,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (cmd === "dry-run") {
    const sampleText = positional.slice(1).join(" ").trim();
    const imagePaths = asStringList(flags.image);
    const msgKeys = asStringList(flags["msg-key"]);
    if (!sampleText && imagePaths.length === 0 && msgKeys.length === 0) {
      console.error("Error: dry-run requires sample text, --image <path>, or --msg-key <svr:...>");
      return 2;
    }
    const requestedSource = lastStringFlag(flags.source) ?? "";
    const src = requestedSource
      ? config.wechat.sources.find((s) => s.target === requestedSource)
      : config.wechat.sources[0];
    if (!src) {
      console.error(`Error: unknown source "${requestedSource}". Configured: ${targets.join(", ")}`);
      return 2;
    }

    const client = new WeChatAgentClient({
      agentDir: config.agentDir,
      wechat: config.wechat,
      delivery: config.delivery,
    });
    const useContext = !flags["no-context"];
    const dryConfig = useContext
      ? config
      : {
          ...config,
          sessionDir: join(config.sessionDir, ".ephemeral-nocontext"),
        };
    const pool = new SuggestSessionPool(dryConfig, { inMemoryOnly: true });

    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const burstMessages = [];
      const images = [];
      let seqOffset = 0;

      for (const imgPath of imagePaths) {
        const fullPath = resolve(imgPath);
        const bytes = readFileSync(fullPath);
        const mimeType = detectLocalImageMime(bytes);
        const key = `dry:img:${nowSec}:${seqOffset}`;
        burstMessages.push({
          key,
          sort_seq: nowSec * 1000 + seqOffset++,
          ts: nowSec,
          kind: "image",
          sender_role: "peer",
          sender_name: src.displayName,
          text: "",
          redacted: false,
        });
        images.push({
          key,
          dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}`,
          mimeType,
          byteLength: bytes.length,
          variant: "local",
        });
      }

      if (msgKeys.length > 0) {
        for (const mkey of msgKeys) {
          let media;
          try {
            media = await client.fetchMedia({
              chat: src.target,
              key: mkey,
              variant: "auto",
              fresh: false,
            });
          } catch (err) {
            if (err instanceof WeChatAgentHttpError && err.code === "media_too_large") {
              media = await client.fetchMedia({
                chat: src.target,
                key: mkey,
                variant: "thumb",
                fresh: false,
              });
            } else if (
              err instanceof WeChatAgentHttpError &&
              (err.code === "media_not_found" || err.code === "media_decrypt_failed")
            ) {
              media = await client.fetchMedia({
                chat: src.target,
                key: mkey,
                variant: "auto",
                fresh: true,
              });
            } else {
              throw err;
            }
          }
          burstMessages.push({
            key: mkey,
            sort_seq: nowSec * 1000 + seqOffset++,
            ts: nowSec,
            kind: "image",
            sender_role: "peer",
            sender_name: src.displayName,
            text: "",
            redacted: false,
          });
          images.push({
            key: mkey,
            dataUrl: `data:${media.contentType};base64,${media.bytes.toString("base64")}`,
            mimeType: media.contentType,
            byteLength: media.bytes.length,
            variant: media.variant,
          });
        }
      }

      if (sampleText) {
        burstMessages.push({
          key: `dry:txt:${nowSec}:${seqOffset}`,
          sort_seq: nowSec * 1000 + seqOffset++,
          ts: nowSec,
          kind: "text",
          sender_role: "peer",
          sender_name: src.displayName,
          text: sampleText,
          redacted: false,
        });
      }

      const store = useContext
        ? loadMultiSuggestState(config.stateFile, targets, {
            contextWindowMessages: config.polling.contextWindowMessages,
            recentCandidatesLimit: config.polling.recentCandidatesLimit,
          })
        : null;
      const srcState = store?.sources[src.target];
      let trunkLeafId = srcState?.trunkLeafId ?? null;

      if (useContext && srcState && srcState.recentMessages.length > 0) {
        trunkLeafId = await pool.seedHistoryIfEmpty({
          sourceTarget: src.target,
          sourceDisplayName: src.displayName,
          items: srcState.recentMessages,
          trunkLeafId,
        });
      }

      const result = await pool.draftSuggestions({
        sourceTarget: src.target,
        sourceDisplayName: src.displayName,
        burstMessages,
        recentCandidates: srcState?.recentCandidates ?? [],
        recentCandidateEntries: srcState?.recentCandidateEntries,
        images,
        trunkLeafId,
        ephemeralOnly: true,
      });

      const summaryText = formatIncomingSummary({
        sourceDisplayName: src.displayName,
        burstMessages,
        candidates: result.candidates,
        imageSummary: result.imageSummary,
        fetchedImageKeys: new Set(images.map((img) => img.key).filter(Boolean)),
        summaryMaxChars: config.delivery.summaryMaxChars,
        includeAngleHintInSummary: config.delivery.includeAngleHintInSummary,
        timeZone: config.style.timeZone,
      });

      console.log(
        JSON.stringify(
          {
            source: src,
            persona: resolveEffectiveSourcePersona(config, src.target),
            turnDynamics: result.turnDynamics,
            activeTools: result.activeTools,
            imageCount: images.length,
            imageSummary: result.imageSummary,
            attempts: result.attempts,
            repaired: result.repaired,
            messagesToSend: [summaryText, ...result.candidates.map((c) => c.text)],
            candidates: result.candidates,
          },
          null,
          2,
        ),
      );
      return 0;
    } finally {
      if (!useContext) {
        await pool.resetSourceSession(src.target).catch(() => {});
      }
      await pool.dispose();
      await client.close();
    }
  }

  if (cmd === "once") {
    const dryRun = Boolean(flags["dry-run"]);
    const runner = new MultiSourceSuggestRunner(config, {
      logger: createJsonLogger(process.stderr),
      inMemorySessionPool: dryRun,
    });
    try {
      const records = await runner.pollOnce({ flushImmediately: true, dryRun });
      const states = runner.getStates();
      const stateSummary = {};
      for (const [target, st] of Object.entries(states)) {
        stateSummary[target] = {
          bootstrapped: st.bootstrapped,
          afterSeq: st.afterSeq,
          trunkLeafId: st.trunkLeafId,
          pendingCount: runner.getRunner(target)?.getPendingCount() ?? 0,
        };
      }
      console.log(
        JSON.stringify(
          {
            records,
            states: stateSummary,
          },
          null,
          2,
        ),
      );
      return 0;
    } finally {
      await runner.stop();
    }
  }

  if (cmd === "run") {
    const reloadSentinel = join(dirname(config.stateFile), "wechat-suggest.reload");
    if (existsSync(reloadSentinel)) {
      try {
        unlinkSync(reloadSentinel);
      } catch {}
    }
    const runner = new MultiSourceSuggestRunner(config);
    let stopping = false;
    let resolveDone;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      clearInterval(keepAlive);
      await runner.stop();
      resolveDone(0);
    };
    const keepAlive = setInterval(() => {
      if (existsSync(reloadSentinel)) {
        try {
          unlinkSync(reloadSentinel);
        } catch {}
        void shutdown();
      }
    }, 1500);
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    await runner.start();
    return await done;
  }

  console.error(`Unknown command: ${cmd}\n\n${usage()}`);
  return 2;
}

main()
  .then((code) => {
    if (typeof code === "number" && code !== 0) process.exit(code);
  })
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
