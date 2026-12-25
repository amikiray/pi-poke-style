export type FetchFn = typeof fetch;

export interface SafeFetchProxy {
  install(): void;
  uninstall(): void;
  readonly installed: boolean;
}

interface TaggedFetchFn extends FetchFn {
  // Returns `undefined` when still active (stop unwrapping), `null` when inactive with no
  // underlying global `fetch`, or the next underlying `FetchFn`.
  __pokeUnwrapInactive?: () => FetchFn | null | undefined;
  __pokeHasTarget?: (candidate: FetchFn) => boolean;
}

function getOwnUnwrap(fn: FetchFn | undefined): (() => FetchFn | null | undefined) | undefined {
  if (!fn || !Object.hasOwn(fn, "__pokeUnwrapInactive")) return undefined;
  const candidate = (fn as TaggedFetchFn).__pokeUnwrapInactive;
  return typeof candidate === "function" ? candidate : undefined;
}

function hasOwnTarget(fn: FetchFn | undefined, target: FetchFn): boolean {
  if (!fn || !Object.hasOwn(fn, "__pokeHasTarget")) return false;
  const candidate = (fn as TaggedFetchFn).__pokeHasTarget;
  return typeof candidate === "function" ? candidate(target) : false;
}

function unwrapInactiveChain(fn: FetchFn | undefined): FetchFn | null {
  let cur: FetchFn | undefined = fn;
  while (cur) {
    const unwrap = getOwnUnwrap(cur);
    if (!unwrap) return cur;
    const next = unwrap();
    if (next === undefined) return cur;
    if (next === null) return null;
    cur = next;
  }
  return null;
}

export function createSafeFetchProxy(
  intercept: (
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    passthrough: FetchFn,
  ) => Promise<Response>,
  customBase?: FetchFn,
): SafeFetchProxy {
  let active = false;
  let hadPreviousGlobal = false;
  let previousGlobal: FetchFn | undefined;
  let proxyFn: TaggedFetchFn | undefined;

  return {
    install() {
      if (proxyFn) {
        const current = globalThis.fetch as TaggedFetchFn | undefined;
        if (current === proxyFn || hasOwnTarget(current, proxyFn)) {
          active = true;
          return;
        }
      }
      active = true;
      const capturedPrev = globalThis.fetch;
      const capturedHadPrev = typeof capturedPrev === "function";
      previousGlobal = capturedPrev;
      hadPreviousGlobal = capturedHadPrev;

      const callUnderlying: FetchFn = customBase
        ? (input, init) => customBase(input, init)
        : (input, init) => {
            if (capturedHadPrev) return capturedPrev.call(globalThis, input, init);
            return Promise.reject(new TypeError("No underlying fetch implementation available"));
          };

      const fn = ((input: RequestInfo | URL, init?: RequestInit) => {
        if (!active || proxyFn !== fn) {
          return callUnderlying(input, init);
        }
        return intercept(input, init, callUnderlying);
      }) as TaggedFetchFn;

      fn.__pokeUnwrapInactive = () => {
        if (active && proxyFn === fn) return undefined;
        if (proxyFn === fn) {
          previousGlobal = undefined;
          hadPreviousGlobal = false;
          proxyFn = undefined;
        }
        return capturedHadPrev ? unwrapInactiveChain(capturedPrev) : null;
      };
      fn.__pokeHasTarget = (candidate: FetchFn) => {
        if (candidate === fn) return true;
        if (!capturedPrev) return false;
        if (capturedPrev === candidate) return true;
        return hasOwnTarget(capturedPrev, candidate);
      };
      proxyFn = fn;
      globalThis.fetch = fn;
    },

    uninstall() {
      if (!active) return;
      active = false;
      if (proxyFn && globalThis.fetch === proxyFn) {
        const restored = hadPreviousGlobal ? unwrapInactiveChain(previousGlobal) : null;
        if (restored) {
          globalThis.fetch = restored;
        } else {
          delete (globalThis as { fetch?: FetchFn }).fetch;
        }
        previousGlobal = undefined;
        hadPreviousGlobal = false;
        proxyFn = undefined;
      }
    },

    get installed() {
      return active;
    },
  };
}
