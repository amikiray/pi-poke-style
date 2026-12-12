export type FetchFn = typeof fetch;

export interface SafeFetchProxy {
  install(): void;
  uninstall(): void;
  readonly installed: boolean;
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
  let proxyFn: FetchFn | undefined;

  const callUnderlying: FetchFn = (input, init) => {
    if (customBase) return customBase(input, init);
    if (previousGlobal) return previousGlobal.call(globalThis, input, init);
    return globalThis.fetch(input, init);
  };

  return {
    install() {
      if (active) return;
      active = true;
      if (proxyFn && globalThis.fetch !== proxyFn && previousGlobal !== undefined) {
        // Another wrapper remained around our proxy while inactive — reuse existing chain.
        return;
      }
      previousGlobal = globalThis.fetch;
      const fn: FetchFn = (input: RequestInfo | URL, init?: RequestInit) => {
        if (!active) {
          return callUnderlying(input, init);
        }
        return intercept(input, init, callUnderlying);
      };
      proxyFn = fn;
      globalThis.fetch = fn;
    },

    uninstall() {
      if (!active) return;
      active = false;
      if (proxyFn && globalThis.fetch === proxyFn && previousGlobal) {
        globalThis.fetch = previousGlobal;
        previousGlobal = undefined;
        proxyFn = undefined;
      }
    },

    get installed() {
      return active;
    },
  };
}
