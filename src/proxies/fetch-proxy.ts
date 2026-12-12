export type FetchFn = typeof fetch;

export interface SafeFetchProxy {
  install(): void;
  uninstall(): void;
  readonly installed: boolean;
}

interface TaggedFetchFn extends FetchFn {
  __pokeUnwrapInactive?: () => FetchFn | undefined;
  __pokeHasTarget?: (candidate: FetchFn) => boolean;
}

function unwrapInactiveChain(fn: FetchFn | undefined): FetchFn | undefined {
  let cur = fn;
  while (cur && typeof (cur as TaggedFetchFn).__pokeUnwrapInactive === "function") {
    const next = (cur as TaggedFetchFn).__pokeUnwrapInactive!();
    if (!next) break;
    cur = next;
  }
  return cur;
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
  let previousGlobal: FetchFn | undefined;
  let proxyFn: TaggedFetchFn | undefined;

  const callUnderlying: FetchFn = (input, init) => {
    if (customBase) return customBase(input, init);
    if (previousGlobal) return previousGlobal.call(globalThis, input, init);
    return globalThis.fetch(input, init);
  };

  return {
    install() {
      if (proxyFn && previousGlobal !== undefined) {
        const current = globalThis.fetch as TaggedFetchFn | undefined;
        if (
          current === proxyFn ||
          (typeof current?.__pokeHasTarget === "function" && current.__pokeHasTarget(proxyFn))
        ) {
          active = true;
          return;
        }
      }
      active = true;
      previousGlobal = globalThis.fetch;
      const fn = ((input: RequestInfo | URL, init?: RequestInit) => {
        if (!active) {
          return callUnderlying(input, init);
        }
        return intercept(input, init, callUnderlying);
      }) as TaggedFetchFn;
      fn.__pokeUnwrapInactive = () => {
        if (active) return undefined;
        const next = unwrapInactiveChain(previousGlobal);
        previousGlobal = undefined;
        proxyFn = undefined;
        return next;
      };
      fn.__pokeHasTarget = (candidate: FetchFn) => {
        if (candidate === fn) return true;
        const prev = previousGlobal as TaggedFetchFn | undefined;
        if (!prev) return false;
        if (prev === candidate) return true;
        return typeof prev.__pokeHasTarget === "function" ? prev.__pokeHasTarget(candidate) : false;
      };
      proxyFn = fn;
      globalThis.fetch = fn;
    },

    uninstall() {
      if (!active) return;
      active = false;
      if (proxyFn && globalThis.fetch === proxyFn && previousGlobal) {
        const restored = unwrapInactiveChain(previousGlobal) ?? previousGlobal;
        globalThis.fetch = restored;
        previousGlobal = undefined;
        proxyFn = undefined;
      }
    },

    get installed() {
      return active;
    },
  };
}
