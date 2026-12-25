import http from "node:http";
import https from "node:https";
import type {
  WeChatSuggestDeliveryConfig,
  WeChatSuggestWeChatConfig,
} from "./config.ts";
import { loadPiWeChatModules, type PiWeChatModules } from "./runtime-loader.ts";

export type WeChatMessageKind =
  | "text"
  | "quote"
  | "app"
  | "system"
  | "image"
  | "voice"
  | "video"
  | "file"
  | "emoji"
  | "other";

export type WeChatSenderRole = "self" | "peer" | "member" | "system";

export interface WeChatMediaSummary {
  kind: "image" | "file";
  name: string;
  ext: string;
  size: number;
}

export interface WeChatMessageItem {
  key: string;
  sort_seq: number;
  ts: number;
  kind: WeChatMessageKind;
  sender_role: WeChatSenderRole;
  sender_name: string;
  is_self?: boolean;
  text: string;
  redacted: boolean;
  media?: WeChatMediaSummary;
}

export interface WeChatHealthResponse {
  ok: boolean;
  version: string;
  uptime_s: number;
  desktop: boolean;
}

export interface WeChatStatusResponse {
  version: string;
  platform: string;
  send: { enabled: boolean; ok: boolean; checks: Record<string, boolean> };
  read: { enabled: boolean; ok: boolean; wal_ready: boolean };
  media: { enabled: boolean; ok: boolean };
}

export interface WeChatReadResponse {
  schema: number;
  items: WeChatMessageItem[];
  next_seq: number;
  has_more: boolean;
  sync_ts: number;
  db_mtime: number;
  wal_applied: boolean;
}

export type WeChatSendStatus = "sent" | "rejected" | "failed" | "held";

export interface WeChatSendOutcome {
  chat: string;
  status: WeChatSendStatus;
  reason: string | null;
  stage: string | null;
  uncertainDelivery: boolean;
  attempts: number;
}

export interface WeChatMediaBinary {
  bytes: Buffer;
  contentType: string;
  variant?: string;
  sha256?: string;
}

export interface RawHttpRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: Buffer;
  timeoutMs: number;
  maxResponseBytes: number;
}

export interface RawHttpResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export type HttpRequestFn = (req: RawHttpRequest) => Promise<RawHttpResponse>;

export interface WeChatAgentClientOptions {
  agentDir?: string;
  wechat: Pick<
    WeChatSuggestWeChatConfig,
    | "agentUrl"
    | "token"
    | "healthTimeoutMs"
    | "statusTimeoutMs"
    | "readTimeoutMs"
    | "mediaTimeoutMs"
    | "sendTimeoutMs"
    | "maxImageBytes"
  >;
  delivery: Pick<WeChatSuggestDeliveryConfig, "maxBusyRetries" | "busyRetryDelayMs">;
  requestFn?: HttpRequestFn;
  sleepFn?: (ms: number) => Promise<void>;
  keepAlive?: boolean;
  maxSockets?: number;
  createConnection?: http.Agent["createConnection"];
}

const PRE_CONNECT_ERR_CODES = new Set([
  "ECONNREFUSED",
  "EPERM",
  "EACCES",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "ERR_INVALID_URL",
]);

export function redactSecret(text: string, secret?: string): string {
  let out = text;
  if (secret && secret.length >= 4) {
    out = out.split(secret).join("[REDACTED]");
  }
  return out.replace(/Bearer\s+[\x21-\x7e]+/gi, "Bearer [REDACTED]");
}

export class WeChatAgentHttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly retryable: boolean;

  constructor(opts: {
    statusCode: number;
    code: string;
    retryable?: boolean;
    message?: string;
  }) {
    super(opts.message ?? `wechat-agent HTTP ${opts.statusCode} (${opts.code})`);
    this.name = "WeChatAgentHttpError";
    this.statusCode = opts.statusCode;
    this.code = opts.code;
    this.retryable = Boolean(opts.retryable);
  }
}

function makeMediaTooLargePayload(limitBytes: number): {
  statusCode: number;
  headers: Record<string, string>;
  bodyText: string;
  bodyBytes: Buffer;
} {
  const bodyText = JSON.stringify({
    error: {
      code: "media_too_large",
      retryable: false,
      detail: `exceeds limit ${limitBytes}`,
    },
  });
  return {
    statusCode: 413,
    headers: { "content-type": "application/json" },
    bodyText,
    bodyBytes: Buffer.from(bodyText, "utf8"),
  };
}

function createKeepAliveTransportPool(opts: {
  maxImageBytes: number;
  keepAlive: boolean;
  maxSockets: number;
  createConnection?: http.Agent["createConnection"];
  getTransportErrorCtor: () => PiWeChatModules["client"]["WeChatTransportError"];
}) {
  const httpAgent = opts.keepAlive
    ? new http.Agent({
        keepAlive: true,
        maxSockets: opts.maxSockets,
        maxFreeSockets: 1,
        keepAliveMsecs: 8_000,
      })
    : undefined;
  if (httpAgent && opts.createConnection) {
    httpAgent.createConnection = opts.createConnection;
  }
  const httpsAgent = opts.keepAlive
    ? new https.Agent({
        keepAlive: true,
        maxSockets: opts.maxSockets,
        maxFreeSockets: 1,
        keepAliveMsecs: 8_000,
      })
    : undefined;

  const transport: PiWeChatModules["client"]["HttpTransportFn"] = (req) =>
    new Promise((resolve, reject) => {
      const TransportErr = opts.getTransportErrorCtor();
      const isHttps = req.url.protocol === "https:";
      const reqFn = isHttps ? https.request : http.request;
      const isMedia = req.url.pathname === "/v1/messages/media";
      const byteCap = isMedia ? opts.maxImageBytes : 8 * 1024 * 1024;
      let socketReady = false;
      let settled = false;

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onAbort);
        reject(err);
      };

      const finishResolve = (
        res: Awaited<ReturnType<PiWeChatModules["client"]["HttpTransportFn"]>>,
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onAbort);
        resolve(res);
      };

      if (req.signal?.aborted) {
        reject(
          new TransportErr("Request aborted before start", {
            phase: "pre_connect",
            code: "ABORT_ERR",
          }),
        );
        return;
      }

      const headers: Record<string, string> = {
        connection: opts.keepAlive ? "keep-alive" : "close",
        accept: "application/json",
        ...req.headers,
      };
      if (req.body) {
        headers["content-length"] = String(req.body.byteLength);
      }

      const clientReq = reqFn(
        {
          protocol: req.url.protocol,
          hostname: req.url.hostname,
          port: req.url.port || (isHttps ? 443 : 80),
          path: `${req.url.pathname}${req.url.search}`,
          method: req.method,
          headers,
          agent: isHttps ? (httpsAgent ?? false) : (httpAgent ?? false),
        },
        (res) => {
          socketReady = true;
          const clHeader = res.headers["content-length"];
          const clNum = typeof clHeader === "string" ? Number(clHeader) : NaN;
          if (isMedia && Number.isFinite(clNum) && clNum > byteCap) {
            res.destroy();
            clientReq.destroy();
            finishResolve(makeMediaTooLargePayload(byteCap));
            return;
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on("data", (chunk: Buffer) => {
            totalBytes += chunk.byteLength;
            if (totalBytes > byteCap) {
              res.destroy();
              clientReq.destroy();
              if (isMedia) {
                finishResolve(makeMediaTooLargePayload(byteCap));
              } else {
                finishReject(
                  new TransportErr(`Response exceeded ${byteCap} byte limit`, {
                    phase: "post_write",
                    code: "ERR_RESPONSE_TOO_LARGE",
                  }),
                );
              }
              return;
            }
            chunks.push(chunk);
          });

          res.on("end", () => {
            const rawBuf = Buffer.concat(chunks, totalBytes);
            let cachedText: string | undefined;
            finishResolve({
              statusCode: res.statusCode ?? 0,
              headers: res.headers,
              bodyBytes: rawBuf,
              get bodyText() {
                cachedText ??= rawBuf.toString("utf8");
                return cachedText;
              },
            });
          });

          res.on("error", (err: NodeJS.ErrnoException) => {
            finishReject(
              new TransportErr(err.message || "Response stream error", {
                phase: "post_write",
                code: err.code,
              }),
            );
          });

          res.on("close", () => {
            if (!settled && !res.complete) {
              finishReject(
                new TransportErr("Response stream closed prematurely", {
                  phase: "post_write",
                  code: "ECONNRESET",
                }),
              );
            }
          });
        },
      );

      clientReq.on("socket", (socket) => {
        if (socket.connecting === false) {
          socketReady = true;
        } else {
          socket.once("connect", () => {
            socketReady = true;
          });
        }
      });

      const onAbort = () => {
        clientReq.destroy();
        finishReject(
          new TransportErr("Request aborted", {
            phase: socketReady ? "post_write" : "pre_connect",
            code: "ABORT_ERR",
          }),
        );
      };
      req.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        clientReq.destroy();
        finishReject(
          new TransportErr(`Request timed out after ${req.timeoutMs}ms`, {
            phase: socketReady ? "post_write" : "pre_connect",
            timedOut: true,
            code: "ETIMEDOUT",
          }),
        );
      }, req.timeoutMs);
      timer.unref?.();

      clientReq.on("error", (err: NodeJS.ErrnoException) => {
        const code = typeof err.code === "string" ? err.code : undefined;
        const isPreConnect =
          !socketReady && Boolean(code && PRE_CONNECT_ERR_CODES.has(code));
        finishReject(
          new TransportErr(err.message || "Network error", {
            phase: isPreConnect ? "pre_connect" : "post_write",
            code,
          }),
        );
      });

      if (req.body) {
        clientReq.end(req.body);
      } else {
        clientReq.end();
      }
    });

  return {
    transport,
    destroy() {
      httpAgent?.destroy();
      httpsAgent?.destroy();
    },
  };
}

export class WeChatAgentClient {
  private readonly opts: WeChatAgentClientOptions;
  private innerPromise: Promise<{
    mods: PiWeChatModules;
    client: InstanceType<PiWeChatModules["client"]["WeChatAgentClient"]>;
    destroyPool: () => void;
  }> | null = null;

  constructor(opts: WeChatAgentClientOptions) {
    this.opts = opts;
  }

  private ensureInner() {
    if (!this.innerPromise) {
      const pending = (async () => {
        const mods = await loadPiWeChatModules(this.opts.agentDir);
        let destroyPool = () => {};
        let transport: PiWeChatModules["client"]["HttpTransportFn"];

        if (this.opts.requestFn) {
          const customFn = this.opts.requestFn;
          transport = async (req) => {
            const isMedia = req.url.pathname === "/v1/messages/media";
            const maxBytes = isMedia ? this.opts.wechat.maxImageBytes : 8 * 1024 * 1024;
            const mappedHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(req.headers)) {
              if (k.toLowerCase() === "authorization") mappedHeaders.Authorization = v;
              else if (k.toLowerCase() === "content-type") mappedHeaders["Content-Type"] = v;
              else if (k.toLowerCase() === "accept") mappedHeaders.Accept = v;
              else mappedHeaders[k] = v;
            }
            if (req.body) {
              mappedHeaders["Content-Length"] = String(req.body.byteLength);
            }
            let rawRes: RawHttpResponse;
            try {
              rawRes = await customFn({
                url: req.url.toString(),
                method: req.method,
                headers: mappedHeaders,
                body: req.body,
                timeoutMs: req.timeoutMs,
                maxResponseBytes: maxBytes,
              });
            } catch (err) {
              const e = err as NodeJS.ErrnoException;
              const code = typeof e?.code === "string" ? e.code : undefined;
              const isPre = Boolean(code && PRE_CONNECT_ERR_CODES.has(code));
              throw new mods.client.WeChatTransportError(
                e instanceof Error ? e.message : String(e),
                { phase: isPre ? "pre_connect" : "post_write", code },
              );
            }
            if (isMedia && rawRes.body.byteLength > maxBytes) {
              return makeMediaTooLargePayload(maxBytes);
            }
            let cachedText: string | undefined;
            return {
              statusCode: rawRes.statusCode,
              headers: rawRes.headers,
              bodyBytes: rawRes.body,
              get bodyText() {
                cachedText ??= rawRes.body.toString("utf8");
                return cachedText;
              },
            };
          };
        } else {
          const pool = createKeepAliveTransportPool({
            maxImageBytes: this.opts.wechat.maxImageBytes,
            keepAlive: this.opts.keepAlive !== false,
            maxSockets: Math.max(1, Math.min(4, this.opts.maxSockets ?? 2)),
            createConnection: this.opts.createConnection,
            getTransportErrorCtor: () => mods.client.WeChatTransportError,
          });
          transport = pool.transport;
          destroyPool = pool.destroy;
        }

        const client = new mods.client.WeChatAgentClient({
          agentUrl: this.opts.wechat.agentUrl,
          token: this.opts.wechat.token,
          healthTimeoutMs: this.opts.wechat.healthTimeoutMs,
          statusTimeoutMs: this.opts.wechat.statusTimeoutMs,
          readTimeoutMs: this.opts.wechat.readTimeoutMs,
          mediaTimeoutMs: this.opts.wechat.mediaTimeoutMs,
          sendTimeoutMs: this.opts.wechat.sendTimeoutMs,
          maxBusyRetries: this.opts.delivery.maxBusyRetries,
          busyRetryDelayMs: this.opts.delivery.busyRetryDelayMs,
          transport,
          sleepFn: this.opts.sleepFn,
        });

        return { mods, client, destroyPool };
      })().catch((err) => {
        if (this.innerPromise === pending) {
          this.innerPromise = null;
        }
        throw err;
      });
      this.innerPromise = pending;
    }
    return this.innerPromise;
  }

  private wrapError(err: unknown, mods: PiWeChatModules): never {
    if (err instanceof WeChatAgentHttpError) throw err;
    if (err instanceof mods.client.WeChatAgentError) {
      throw new WeChatAgentHttpError({
        statusCode: err.statusCode ?? 502,
        code: err.errorCode ?? "agent_error",
        retryable: err.retryable,
        message: redactSecret(err.message, this.opts.wechat.token),
      });
    }
    const msg = redactSecret(
      err instanceof Error ? err.message : String(err),
      this.opts.wechat.token,
    );
    throw new Error(msg);
  }

  async health(): Promise<WeChatHealthResponse> {
    const { mods, client } = await this.ensureInner();
    try {
      return await client.health();
    } catch (err) {
      this.wrapError(err, mods);
    }
  }

  async status(): Promise<WeChatStatusResponse> {
    const { mods, client } = await this.ensureInner();
    try {
      return await client.status();
    } catch (err) {
      this.wrapError(err, mods);
    }
  }

  async readMessages(params: {
    chat: string;
    afterSeq?: number;
    limit?: number;
    fresh?: boolean;
  }): Promise<WeChatReadResponse> {
    const { mods, client } = await this.ensureInner();
    try {
      return await client.readMessages(params);
    } catch (err) {
      this.wrapError(err, mods);
    }
  }

  async readLatestMessages(params: {
    chat: string;
    limit?: number;
    fresh?: boolean;
  }): Promise<WeChatReadResponse> {
    const { mods, client } = await this.ensureInner();
    try {
      return await client.readLatestMessages(params);
    } catch (err) {
      this.wrapError(err, mods);
    }
  }

  async fetchMedia(params: {
    chat: string;
    key: string;
    variant?: "auto" | "original" | "thumb";
    fresh?: boolean;
  }): Promise<WeChatMediaBinary> {
    const { mods, client } = await this.ensureInner();
    try {
      const fetched = await client.fetchMedia(params);
      if (fetched.data.byteLength > this.opts.wechat.maxImageBytes) {
        throw new WeChatAgentHttpError({
          statusCode: 413,
          code: "media_too_large",
          retryable: false,
        });
      }
      return {
        bytes: fetched.data,
        contentType: fetched.mime,
        variant: fetched.variant,
        sha256: fetched.sha256,
      };
    } catch (err) {
      this.wrapError(err, mods);
    }
  }

  async sendText(chat: string, text: string): Promise<WeChatSendOutcome> {
    const { mods, client } = await this.ensureInner();
    try {
      const res = await client.sendText({ chat, text });
      return {
        chat: res.chat,
        status: res.status,
        reason: res.reason,
        stage: res.stage,
        uncertainDelivery: res.uncertainDelivery,
        attempts: res.attempts,
      };
    } catch (err) {
      this.wrapError(err, mods);
    }
  }

  async close(): Promise<void> {
    const pending = this.innerPromise;
    if (!pending) return;
    this.innerPromise = null;
    try {
      const { destroyPool } = await pending;
      destroyPool();
    } catch {}
  }
}
