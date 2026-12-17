import http from "node:http";
import https from "node:https";
import type { WeChatSuggestDeliveryConfig, WeChatSuggestWeChatConfig } from "./config.ts";

export type WeChatSenderRole = "self" | "peer" | "member" | "system";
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
  text: string;
  redacted: boolean;
  media?: WeChatMediaSummary | null;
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

export interface WeChatHealthResponse {
  ok: boolean;
  version?: string;
  uptime_s?: number;
  desktop?: boolean;
}

export interface WeChatStatusResponse {
  version?: string;
  platform?: string;
  send?: { enabled: boolean; ok: boolean; checks?: Record<string, boolean> };
  read?: { enabled: boolean; ok: boolean; wal_ready?: boolean };
  media?: { enabled: boolean; ok: boolean };
}

export type WeChatSendStatus = "sent" | "rejected" | "failed" | "held";

export interface WeChatSendOutcome {
  status: WeChatSendStatus;
  reason: string | null;
  stage?: string | null;
  uncertainDelivery: boolean;
  attempts: number;
}

export interface WeChatMediaBinary {
  bytes: Buffer;
  contentType: string;
  sha256?: string;
  variant?: string;
}

export class WeChatAgentHttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly retryable: boolean;

  constructor(statusCode: number, code: string, retryable: boolean, message?: string) {
    super(message ?? `wechat-agent error ${statusCode} (${code})`);
    this.name = "WeChatAgentHttpError";
    this.statusCode = statusCode;
    this.code = code;
    this.retryable = retryable;
  }
}

export interface RawHttpRequest {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string | number>;
  body?: Buffer;
  timeoutMs: number;
  maxResponseBytes?: number;
}

export interface RawHttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export type HttpRequestFn = (req: RawHttpRequest) => Promise<RawHttpResponse>;

const RETRYABLE_REJECT_REASONS = new Set([
  "idle_active",
  "idle_unavailable",
  "ui_busy",
]);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // Keep awaited retry-backoff timers ref'd so Node cannot exit mid-retry.
    setTimeout(resolve, ms);
  });
}

export function redactSecret(text: string, secret: string): string {
  if (!secret || !text) return text;
  return text.split(secret).join("[REDACTED]");
}

function parseErrorEnvelope(body: Buffer): { code: string; retryable: boolean } | null {
  try {
    const parsed = JSON.parse(body.toString("utf8")) as {
      error?: { code?: unknown; retryable?: unknown };
    };
    if (parsed && typeof parsed === "object" && parsed.error && typeof parsed.error === "object") {
      const code = typeof parsed.error.code === "string" ? parsed.error.code : "unknown_error";
      const retryable = typeof parsed.error.retryable === "boolean" ? parsed.error.retryable : false;
      return { code, retryable };
    }
  } catch {
    // Non-JSON error body handled by caller.
  }
  return null;
}

export interface WeChatAgentClientOptions {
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
  delivery?: Pick<WeChatSuggestDeliveryConfig, "maxBusyRetries" | "busyRetryDelayMs">;
  sleepFn?: (ms: number) => Promise<void>;
  requestFn?: HttpRequestFn;
}

export class WeChatAgentClient {
  private readonly baseUrl: URL;
  private readonly token: string;
  private readonly timeouts: {
    health: number;
    status: number;
    read: number;
    media: number;
    send: number;
  };
  private readonly maxImageBytes: number;
  private readonly maxBusyRetries: number;
  private readonly busyRetryDelayMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly customRequestFn?: HttpRequestFn;

  constructor(options: WeChatAgentClientOptions) {
    this.baseUrl = new URL(options.wechat.agentUrl.replace(/\/+$/, "") + "/");
    this.token = options.wechat.token;
    this.timeouts = {
      health: options.wechat.healthTimeoutMs,
      status: options.wechat.statusTimeoutMs,
      read: options.wechat.readTimeoutMs,
      media: options.wechat.mediaTimeoutMs,
      send: options.wechat.sendTimeoutMs,
    };
    this.maxImageBytes = options.wechat.maxImageBytes;
    this.maxBusyRetries = options.delivery?.maxBusyRetries ?? 4;
    this.busyRetryDelayMs = options.delivery?.busyRetryDelayMs ?? 2000;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.customRequestFn = options.requestFn;
  }

  private requestRaw(opts: {
    method: "GET" | "POST";
    path: string;
    auth: boolean;
    body?: Buffer;
    contentType?: string;
    timeoutMs: number;
    maxResponseBytes?: number;
  }): Promise<RawHttpResponse> {
    const url = new URL(opts.path.replace(/^\/+/, ""), this.baseUrl);
    const headers: Record<string, string | number> = {
      Accept: "*/*",
      Connection: "close",
    };
    if (opts.auth) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (opts.body !== undefined) {
      headers["Content-Type"] = opts.contentType ?? "application/json; charset=utf-8";
      // wechat-agent v2 rejects chunked request bodies with 400; always pass exact Content-Length.
      headers["Content-Length"] = opts.body.length;
    }

    if (this.customRequestFn) {
      return this.customRequestFn({
        method: opts.method,
        url: url.toString(),
        headers,
        body: opts.body,
        timeoutMs: opts.timeoutMs,
        maxResponseBytes: opts.maxResponseBytes,
      }).catch((err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        error.message = redactSecret(error.message, this.token);
        throw error;
      });
    }

    const transport = url.protocol === "https:" ? https : http;

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err: Error | null, value?: RawHttpResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          err.message = redactSecret(err.message, this.token);
          reject(err);
        } else {
          resolve(value!);
        }
      };

      const req = transport.request(
        url,
        { method: opts.method, headers },
        (res) => {
          const status = res.statusCode ?? 0;
          const limit = opts.maxResponseBytes ?? 8 * 1024 * 1024;
          const clHeader = res.headers["content-length"];
          const declaredLen = Number(Array.isArray(clHeader) ? clHeader[0] : clHeader);
          if (status >= 200 && status < 300 && Number.isFinite(declaredLen) && declaredLen > limit) {
            done(
              new WeChatAgentHttpError(
                413,
                "media_too_large",
                false,
                `response exceeds limit (${declaredLen} > ${limit} bytes)`,
              ),
            );
            res.destroy();
            req.destroy();
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > limit) {
              done(
                new WeChatAgentHttpError(
                  413,
                  "media_too_large",
                  false,
                  `response exceeds limit (${limit} bytes)`,
                ),
              );
              res.destroy();
              req.destroy();
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            done(null, {
              statusCode: status,
              headers: res.headers,
              body: Buffer.concat(chunks, total),
            });
          });
          res.on("error", (err) => done(err));
        },
      );

      const timer = setTimeout(() => {
        req.destroy(new Error(`request timeout after ${opts.timeoutMs}ms`));
      }, opts.timeoutMs);
      timer.unref?.();

      req.on("error", (err) => done(err));
      if (opts.body !== undefined) {
        req.write(opts.body);
      }
      req.end();
    });
  }

  private parseJsonOrThrow<T>(res: RawHttpResponse): T {
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const env = parseErrorEnvelope(res.body);
      throw new WeChatAgentHttpError(
        res.statusCode,
        env?.code ?? `http_${res.statusCode}`,
        env?.retryable ?? res.statusCode >= 500,
      );
    }
    try {
      return JSON.parse(res.body.toString("utf8")) as T;
    } catch {
      throw new WeChatAgentHttpError(res.statusCode, "invalid_json_response", false);
    }
  }

  async health(): Promise<WeChatHealthResponse> {
    const res = await this.requestRaw({
      method: "GET",
      path: "/v1/health",
      auth: false,
      timeoutMs: this.timeouts.health,
    });
    return this.parseJsonOrThrow<WeChatHealthResponse>(res);
  }

  async status(): Promise<WeChatStatusResponse> {
    const res = await this.requestRaw({
      method: "GET",
      path: "/v1/status",
      auth: true,
      timeoutMs: this.timeouts.status,
    });
    return this.parseJsonOrThrow<WeChatStatusResponse>(res);
  }

  async readMessages(params: {
    chat: string;
    afterSeq: number;
    limit: number;
    fresh?: boolean;
  }): Promise<WeChatReadResponse> {
    const payload = Buffer.from(
      JSON.stringify({
        chat: params.chat,
        after_seq: Math.max(0, Math.floor(params.afterSeq)),
        limit: params.limit,
        fresh: Boolean(params.fresh),
      }),
      "utf8",
    );
    const res = await this.requestRaw({
      method: "POST",
      path: "/v1/messages/read",
      auth: true,
      body: payload,
      timeoutMs: this.timeouts.read,
    });
    return this.parseJsonOrThrow<WeChatReadResponse>(res);
  }

  async fetchMedia(params: {
    chat: string;
    key: string;
    variant?: "auto" | "original" | "thumb";
    fresh?: boolean;
  }): Promise<WeChatMediaBinary> {
    const payload = Buffer.from(
      JSON.stringify({
        chat: params.chat,
        key: params.key,
        variant: params.variant ?? "auto",
        encoding: "raw",
        fresh: Boolean(params.fresh),
      }),
      "utf8",
    );
    const res = await this.requestRaw({
      method: "POST",
      path: "/v1/messages/media",
      auth: true,
      body: payload,
      timeoutMs: this.timeouts.media,
      maxResponseBytes: this.maxImageBytes,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const env = parseErrorEnvelope(res.body);
      throw new WeChatAgentHttpError(
        res.statusCode,
        env?.code ?? `http_${res.statusCode}`,
        env?.retryable ?? res.statusCode >= 500,
      );
    }
    const ctHeader = res.headers["content-type"];
    const contentType =
      (Array.isArray(ctHeader) ? ctHeader[0] : ctHeader)?.split(";")[0]?.trim() ||
      "application/octet-stream";
    const shaHeader = res.headers["x-media-sha256"];
    const variantHeader = res.headers["x-media-variant"];
    return {
      bytes: res.body,
      contentType,
      sha256: Array.isArray(shaHeader) ? shaHeader[0] : shaHeader,
      variant: Array.isArray(variantHeader) ? variantHeader[0] : variantHeader,
    };
  }

  /**
   * Send a single text message via POST /v1/messages/send with strict held no-retry discipline.
   *
   * Safety invariant:
   * - Only confirmed-unsent transient states (HTTP 503 busy, or rejected with
   *   idle_active/idle_unavailable/ui_busy) are retried.
   * - Any `held` outcome, socket timeout/error after writing, truncated JSON, or ambiguous 5xx
   *   immediately aborts with `uncertainDelivery: true` and NEVER retries.
   */
  async sendText(chat: string, text: string): Promise<WeChatSendOutcome> {
    const payload = Buffer.from(JSON.stringify({ chat, text }), "utf8");
    const maxAttempts = 1 + this.maxBusyRetries;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let res: RawHttpResponse;
      try {
        res = await this.requestRaw({
          method: "POST",
          path: "/v1/messages/send",
          auth: true,
          body: payload,
          timeoutMs: this.timeouts.send,
        });
      } catch {
        return {
          status: "held",
          reason: "transport_uncertain",
          stage: null,
          uncertainDelivery: true,
          attempts: attempt,
        };
      }

      // Confirmed-unsent 503 busy envelope: safe to back off and retry.
      if (res.statusCode === 503) {
        const env = parseErrorEnvelope(res.body);
        if (env?.code === "busy" && env.retryable) {
          if (attempt < maxAttempts) {
            await this.sleepFn(this.busyRetryDelayMs * attempt);
            continue;
          }
          return {
            status: "rejected",
            reason: "server_busy",
            stage: "preflight",
            uncertainDelivery: false,
            attempts: attempt,
          };
        }
        return {
          status: "held",
          reason: env?.code ?? "http_503_uncertain",
          stage: null,
          uncertainDelivery: true,
          attempts: attempt,
        };
      }

      if (res.statusCode >= 400 && res.statusCode < 500) {
        const env = parseErrorEnvelope(res.body);
        return {
          status: "rejected",
          reason: env?.code ?? `http_${res.statusCode}`,
          stage: "preflight",
          uncertainDelivery: false,
          attempts: attempt,
        };
      }

      if (res.statusCode < 200 || res.statusCode >= 300) {
        const env = parseErrorEnvelope(res.body);
        return {
          status: "held",
          reason: env?.code ?? `http_${res.statusCode}`,
          stage: null,
          uncertainDelivery: true,
          attempts: attempt,
        };
      }

      let body: {
        status?: unknown;
        results?: Array<{
          status?: unknown;
          reason?: unknown;
          stage?: unknown;
        }>;
      };
      try {
        body = JSON.parse(res.body.toString("utf8"));
      } catch {
        return {
          status: "held",
          reason: "invalid_send_response",
          stage: null,
          uncertainDelivery: true,
          attempts: attempt,
        };
      }

      const item = Array.isArray(body.results) && body.results.length > 0 ? body.results[0] : body;
      const status = typeof item?.status === "string" ? item.status : "held";
      const reason = typeof item?.reason === "string" ? item.reason : null;
      const stage = typeof item?.stage === "string" ? item.stage : null;

      if (status === "sent") {
        return {
          status: "sent",
          reason,
          stage,
          uncertainDelivery: false,
          attempts: attempt,
        };
      }

      if (status === "held") {
        return {
          status: "held",
          reason: reason ?? "ambiguous_may_have_sent",
          stage,
          uncertainDelivery: true,
          attempts: attempt,
        };
      }

      if (status === "rejected" && reason && RETRYABLE_REJECT_REASONS.has(reason)) {
        if (attempt < maxAttempts) {
          await this.sleepFn(this.busyRetryDelayMs * attempt);
          continue;
        }
        return {
          status: "rejected",
          reason,
          stage,
          uncertainDelivery: false,
          attempts: attempt,
        };
      }

      if (status === "rejected" || status === "failed") {
        return {
          status,
          reason,
          stage,
          uncertainDelivery: false,
          attempts: attempt,
        };
      }

      return {
        status: "held",
        reason: reason ?? `unknown_status_${status}`,
        stage,
        uncertainDelivery: true,
        attempts: attempt,
      };
    }

    return {
      status: "rejected",
      reason: "server_busy",
      stage: "preflight",
      uncertainDelivery: false,
      attempts: maxAttempts,
    };
  }
}
