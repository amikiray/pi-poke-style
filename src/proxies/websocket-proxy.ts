export type WebSocketCtor = typeof WebSocket;

export type FrameVerdict = "pass" | "consume";

export interface WebSocketSocketBridge {
  readonly url: string;
  sendRaw(data: string): void;
  dispatchInbound(data: string): void;
  getReadyState(): number;
}

export interface WebSocketSessionHooks {
  onOpen?(): void;
  onServerFrame(data: unknown): FrameVerdict;
  onClientFrame(data: string): FrameVerdict;
  onClose?(code: number, reason: string): void;
}

export interface SafeWebSocketProxy {
  install(): void;
  uninstall(): void;
  readonly installed: boolean;
}

interface TaggedWebSocketCtor {
  // Returns `undefined` when still live (stop unwrapping), `null` when inactive with no
  // underlying global `WebSocket`, or the next underlying `WebSocketCtor`.
  __pokeUnwrapInactive?: () => WebSocketCtor | null | undefined;
  __pokeHasTarget?: (candidate: unknown) => boolean;
}

function getOwnWsUnwrap(ctor: WebSocketCtor | undefined): (() => WebSocketCtor | null | undefined) | undefined {
  if (!ctor || !Object.hasOwn(ctor, "__pokeUnwrapInactive")) return undefined;
  const candidate = (ctor as unknown as TaggedWebSocketCtor).__pokeUnwrapInactive;
  return typeof candidate === "function" ? candidate : undefined;
}

function hasOwnWsTarget(ctor: WebSocketCtor | undefined, target: unknown): boolean {
  if (!ctor || !Object.hasOwn(ctor, "__pokeHasTarget")) return false;
  const candidate = (ctor as unknown as TaggedWebSocketCtor).__pokeHasTarget;
  return typeof candidate === "function" ? candidate(target) : false;
}

function unwrapInactiveWsChain(ctor: WebSocketCtor | undefined): WebSocketCtor | null {
  let cur: WebSocketCtor | undefined = ctor;
  while (cur) {
    const unwrap = getOwnWsUnwrap(cur);
    if (!unwrap) return cur;
    const next = unwrap();
    if (next === undefined) return cur;
    if (next === null) return null;
    cur = next;
  }
  return null;
}

function makeCloseEvent(code: number, reason: string, wasClean: boolean): Event {
  if (typeof CloseEvent === "function") {
    return new CloseEvent("close", { code, reason, wasClean });
  }
  return Object.assign(new Event("close"), { code, reason, wasClean });
}

function makeErrorEvent(ev: Event): Event {
  const errEv = ev as Event & { message?: unknown; error?: unknown };
  const message = typeof errEv.message === "string" ? errEv.message : "";
  const error = "error" in errEv ? errEv.error : undefined;
  if (typeof ErrorEvent === "function" && (message || error !== undefined)) {
    try {
      return new ErrorEvent("error", { message, error });
    } catch {}
  }
  const fallback = new Event("error");
  if (message || error !== undefined) {
    try {
      Object.assign(fallback, { ...(message ? { message } : {}), ...(error !== undefined ? { error } : {}) });
    } catch {}
  }
  return fallback;
}

export function createSafeWebSocketProxy(
  createSession: (bridge: WebSocketSocketBridge) => WebSocketSessionHooks,
  customBase?: WebSocketCtor,
): SafeWebSocketProxy {
  let active = false;
  let hadPreviousGlobal = false;
  let previousGlobal: WebSocketCtor | undefined;
  let proxyCtor: (WebSocketCtor & TaggedWebSocketCtor) | undefined;

  const buildProxyCtor = (
    capturedPrev: WebSocketCtor | undefined,
  ): WebSocketCtor & TaggedWebSocketCtor => {
    let selfCtor: (WebSocketCtor & TaggedWebSocketCtor) | undefined;
    const isLive = (): boolean => active && proxyCtor === selfCtor;

    class ProxiedWebSocket extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;

      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSING = 2;
      readonly CLOSED = 3;

      #raw: WebSocket;
      #hooks: WebSocketSessionHooks | undefined;
      #closedNotified = false;
      #propHandlers = new Map<
        string,
        { fn: ((ev: any) => unknown) | null; listener: EventListener }
      >();

      constructor(url: string | URL, protocols?: string | string[]) {
        super();
        const liveAtConstruct = isLive();
        const Base = customBase ?? capturedPrev;
        if (typeof Base !== "function") {
          throw new TypeError("No underlying WebSocket implementation available");
        }
        const raw =
          protocols !== undefined ? new Base(url, protocols) : new Base(url);
        this.#raw = raw;

        if (liveAtConstruct) {
          const bridge: WebSocketSocketBridge = {
            url: String(url),
            sendRaw: (data: string) => {
              raw.send(data);
            },
            dispatchInbound: (data: string) => {
              this.dispatchEvent(
                new MessageEvent("message", {
                  data,
                  origin: raw.url || String(url),
                }),
              );
            },
            getReadyState: () => raw.readyState,
          };
          try {
            this.#hooks = createSession(bridge);
          } catch {
            this.#hooks = undefined;
          }
        }

        raw.addEventListener("open", () => {
          if (isLive() && this.#hooks) {
            try {
              this.#hooks.onOpen?.();
            } catch {}
          }
          this.dispatchEvent(new Event("open"));
        });

        raw.addEventListener("message", (ev: Event) => {
          const msg = ev as MessageEvent;
          if (isLive() && this.#hooks) {
            let verdict: FrameVerdict = "pass";
            try {
              verdict = this.#hooks.onServerFrame(msg.data);
            } catch {
              verdict = "pass";
            }
            if (verdict === "consume") return;
          }
          this.dispatchEvent(
            new MessageEvent("message", {
              data: msg.data,
              origin: msg.origin,
              lastEventId: msg.lastEventId,
            }),
          );
        });

        raw.addEventListener("error", (ev: Event) => {
          this.dispatchEvent(makeErrorEvent(ev));
        });

        raw.addEventListener("close", (ev: Event) => {
          const ce = ev as CloseEvent;
          const code = typeof ce.code === "number" ? ce.code : 1000;
          const reason = typeof ce.reason === "string" ? ce.reason : "";
          const wasClean = typeof ce.wasClean === "boolean" ? ce.wasClean : true;
          if (this.#hooks && !this.#closedNotified) {
            this.#closedNotified = true;
            try {
              this.#hooks.onClose?.(code, reason);
            } catch {}
          }
          this.dispatchEvent(makeCloseEvent(code, reason, wasClean));
        });
      }

      #getProp(type: string): ((ev: any) => unknown) | null {
        return this.#propHandlers.get(type)?.fn ?? null;
      }

      #setProp(type: string, next: ((ev: any) => unknown) | null): void {
        const fn = typeof next === "function" ? next : null;
        const existing = this.#propHandlers.get(type);
        if (!fn) {
          if (existing) {
            this.removeEventListener(type, existing.listener);
            this.#propHandlers.delete(type);
          }
          return;
        }
        if (existing) {
          existing.fn = fn;
          return;
        }
        const entry = {
          fn,
          listener: (ev: Event) => {
            entry.fn?.call(this, ev);
          },
        };
        this.#propHandlers.set(type, entry);
        this.addEventListener(type, entry.listener);
      }

      get onopen() {
        return this.#getProp("open");
      }
      set onopen(fn: ((ev: any) => unknown) | null) {
        this.#setProp("open", fn);
      }

      get onmessage() {
        return this.#getProp("message");
      }
      set onmessage(fn: ((ev: any) => unknown) | null) {
        this.#setProp("message", fn);
      }

      get onerror() {
        return this.#getProp("error");
      }
      set onerror(fn: ((ev: any) => unknown) | null) {
        this.#setProp("error", fn);
      }

      get onclose() {
        return this.#getProp("close");
      }
      set onclose(fn: ((ev: any) => unknown) | null) {
        this.#setProp("close", fn);
      }

      get url(): string {
        return this.#raw.url;
      }
      get readyState(): number {
        return this.#raw.readyState;
      }
      get bufferedAmount(): number {
        return this.#raw.bufferedAmount;
      }
      get extensions(): string {
        return this.#raw.extensions;
      }
      get protocol(): string {
        return this.#raw.protocol;
      }
      get binaryType(): BinaryType {
        return this.#raw.binaryType;
      }
      set binaryType(val: BinaryType) {
        this.#raw.binaryType = val;
      }

      send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
        if (isLive() && this.#hooks && typeof data === "string") {
          let verdict: FrameVerdict = "pass";
          try {
            verdict = this.#hooks.onClientFrame(data);
          } catch {
            verdict = "pass";
          }
          if (verdict === "consume") return;
        }
        this.#raw.send(data as never);
      }

      close(code?: number, reason?: string): void {
        this.#raw.close(code, reason);
      }
    }

    const ctor = ProxiedWebSocket as unknown as WebSocketCtor & TaggedWebSocketCtor;
    selfCtor = ctor;
    ctor.__pokeUnwrapInactive = () => {
      if (isLive()) return undefined;
      if (proxyCtor === ctor) {
        previousGlobal = undefined;
        hadPreviousGlobal = false;
        proxyCtor = undefined;
      }
      return typeof capturedPrev === "function" ? unwrapInactiveWsChain(capturedPrev) : null;
    };
    ctor.__pokeHasTarget = (candidate: unknown) => {
      if (candidate === ctor) return true;
      if (!capturedPrev) return false;
      if (capturedPrev === candidate) return true;
      return hasOwnWsTarget(capturedPrev, candidate);
    };
    return ctor;
  };

  return {
    install() {
      if (typeof globalThis.WebSocket !== "function" && !customBase) return;
      if (proxyCtor) {
        const current = globalThis.WebSocket;
        if (current === proxyCtor || hasOwnWsTarget(current, proxyCtor)) {
          active = true;
          return;
        }
      }
      active = true;
      const capturedPrev = globalThis.WebSocket;
      previousGlobal = capturedPrev;
      hadPreviousGlobal = typeof capturedPrev === "function";
      proxyCtor = buildProxyCtor(capturedPrev);
      globalThis.WebSocket = proxyCtor;
    },

    uninstall() {
      if (!active) return;
      active = false;
      if (proxyCtor && globalThis.WebSocket === proxyCtor) {
        const restored = hadPreviousGlobal ? unwrapInactiveWsChain(previousGlobal) : null;
        if (restored) {
          globalThis.WebSocket = restored;
        } else {
          delete (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
        }
        previousGlobal = undefined;
        hadPreviousGlobal = false;
        proxyCtor = undefined;
      }
    },

    get installed() {
      return active;
    },
  };
}
