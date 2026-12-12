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
  __pokeUnwrapInactive?: () => WebSocketCtor | undefined;
  __pokeHasTarget?: (candidate: unknown) => boolean;
}

function unwrapInactiveWsChain(ctor: WebSocketCtor | undefined): WebSocketCtor | undefined {
  let cur = ctor;
  while (cur && typeof (cur as unknown as TaggedWebSocketCtor).__pokeUnwrapInactive === "function") {
    const next = (cur as unknown as TaggedWebSocketCtor).__pokeUnwrapInactive!();
    if (!next) break;
    cur = next;
  }
  return cur;
}

function makeCloseEvent(code: number, reason: string, wasClean: boolean): Event {
  if (typeof CloseEvent === "function") {
    return new CloseEvent("close", { code, reason, wasClean });
  }
  return Object.assign(new Event("close"), { code, reason, wasClean });
}

export function createSafeWebSocketProxy(
  createSession: (bridge: WebSocketSocketBridge) => WebSocketSessionHooks,
  customBase?: WebSocketCtor,
): SafeWebSocketProxy {
  let active = false;
  let previousGlobal: WebSocketCtor | undefined;
  let proxyCtor: (WebSocketCtor & TaggedWebSocketCtor) | undefined;

  const buildProxyCtor = (): WebSocketCtor & TaggedWebSocketCtor => {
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
      #propHandlers = new Map<
        string,
        { fn: ((ev: any) => unknown) | null; listener: EventListener }
      >();

      constructor(url: string | URL, protocols?: string | string[]) {
        super();
        const Base = customBase ?? previousGlobal ?? globalThis.WebSocket;
        const raw =
          protocols !== undefined ? new Base(url, protocols) : new Base(url);
        this.#raw = raw;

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

        this.#hooks = createSession(bridge);

        raw.addEventListener("open", () => {
          if (active) this.#hooks?.onOpen?.();
          this.dispatchEvent(new Event("open"));
        });

        raw.addEventListener("message", (ev: Event) => {
          const msg = ev as MessageEvent;
          if (active && this.#hooks) {
            const verdict = this.#hooks.onServerFrame(msg.data);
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

        raw.addEventListener("error", () => {
          this.dispatchEvent(new Event("error"));
        });

        raw.addEventListener("close", (ev: Event) => {
          const ce = ev as CloseEvent;
          const code = typeof ce.code === "number" ? ce.code : 1000;
          const reason = typeof ce.reason === "string" ? ce.reason : "";
          const wasClean = typeof ce.wasClean === "boolean" ? ce.wasClean : true;
          if (active) this.#hooks?.onClose?.(code, reason);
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
        if (active && this.#hooks && typeof data === "string") {
          const verdict = this.#hooks.onClientFrame(data);
          if (verdict === "consume") return;
        }
        this.#raw.send(data as never);
      }

      close(code?: number, reason?: string): void {
        this.#raw.close(code, reason);
      }
    }

    const ctor = ProxiedWebSocket as unknown as WebSocketCtor & TaggedWebSocketCtor;
    ctor.__pokeUnwrapInactive = () => {
      if (active) return undefined;
      const next = unwrapInactiveWsChain(previousGlobal);
      previousGlobal = undefined;
      proxyCtor = undefined;
      return next;
    };
    ctor.__pokeHasTarget = (candidate: unknown) => {
      if (candidate === ctor) return true;
      const prev = previousGlobal as unknown as TaggedWebSocketCtor | undefined;
      if (!prev) return false;
      if (prev === candidate) return true;
      return typeof prev.__pokeHasTarget === "function" ? prev.__pokeHasTarget(candidate) : false;
    };
    return ctor;
  };

  return {
    install() {
      if (typeof globalThis.WebSocket !== "function" && !customBase) return;
      if (active && proxyCtor) {
        const current = globalThis.WebSocket as unknown as TaggedWebSocketCtor | undefined;
        if (
          current === proxyCtor ||
          (typeof current?.__pokeHasTarget === "function" && current.__pokeHasTarget(proxyCtor))
        ) {
          return;
        }
      }
      active = true;
      if (proxyCtor && previousGlobal !== undefined) {
        const current = globalThis.WebSocket as unknown as TaggedWebSocketCtor | undefined;
        if (
          current === proxyCtor ||
          (typeof current?.__pokeHasTarget === "function" && current.__pokeHasTarget(proxyCtor))
        ) {
          return;
        }
      }
      previousGlobal = globalThis.WebSocket;
      proxyCtor = buildProxyCtor();
      if (typeof globalThis.WebSocket === "function" || customBase) {
        globalThis.WebSocket = proxyCtor;
      }
    },

    uninstall() {
      if (!active) return;
      active = false;
      if (proxyCtor && globalThis.WebSocket === proxyCtor && previousGlobal) {
        const restored = unwrapInactiveWsChain(previousGlobal) ?? previousGlobal;
        globalThis.WebSocket = restored;
        previousGlobal = undefined;
        proxyCtor = undefined;
      }
    },

    get installed() {
      return active;
    },
  };
}
