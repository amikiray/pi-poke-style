import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type PiSdkModule = typeof import("@earendil-works/pi-coding-agent");

export interface PiWeChatHttpTransportRequest {
  url: URL;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: Buffer;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface PiWeChatHttpTransportResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  bodyBytes: Buffer;
  readonly bodyText: string;
}

export type PiWeChatHttpTransportFn = (
  req: PiWeChatHttpTransportRequest,
) => Promise<PiWeChatHttpTransportResponse>;

export interface PiWeChatCursorEntry {
  afterSeq: number;
  recentKeys: string[];
}

export interface PiWeChatModules {
  client: {
    HttpTransportFn: PiWeChatHttpTransportFn;
    WeChatAgentClient: new (opts: Record<string, unknown>) => {
      health(): Promise<any>;
      status(): Promise<any>;
      readMessages(opts: Record<string, unknown>): Promise<any>;
      readLatestMessages(opts: Record<string, unknown>): Promise<any>;
      fetchMedia(opts: Record<string, unknown>): Promise<{
        data: Buffer;
        mime: string;
        variant?: string;
        sha256?: string;
      }>;
      sendText(opts: Record<string, unknown>): Promise<{
        chat: string;
        status: "sent" | "held" | "rejected" | "failed";
        reason: string | null;
        stage: string | null;
        uncertainDelivery: boolean;
        attempts: number;
      }>;
    };
    WeChatAgentError: new (message: string, opts?: Record<string, unknown>) => Error & {
      statusCode?: number;
      errorCode?: string;
      retryable?: boolean;
      uncertainDelivery?: boolean;
    };
    WeChatTransportError: new (
      message: string,
      opts?: { phase?: "pre_connect" | "post_write"; timedOut?: boolean; code?: string },
    ) => Error;
  };
  cursors: {
    WeChatCursorStore: new (opts?: { agentDir?: string; filePath?: string }) => {
      reload(): void;
      get(target: string): PiWeChatCursorEntry | undefined;
      advance(
        target: string,
        afterSeq: number,
        keys?: readonly string[],
      ): Promise<PiWeChatCursorEntry>;
      reset(target: string): Promise<void>;
    };
  };
  poller: Record<string, unknown>;
}

const SELF_PATH = fileURLToPath(import.meta.url);
let cachedPiSdkPromise: Promise<PiSdkModule> | null = null;
const cachedPiWeChatByDir = new Map<string, Promise<PiWeChatModules>>();

function candidateHomeDirs(): string[] {
  const out: string[] = [];
  if (process.env.PI_USER_HOME) out.push(resolve(process.env.PI_USER_HOME));
  out.push(resolve(homedir()));
  const match = /^(\/Users\/[^/]+|\/home\/[^/]+)\//.exec(SELF_PATH);
  if (match?.[1]) {
    out.push(resolve(match[1]));
  }
  return [...new Set(out)];
}

function expandHome(rawPath: string): string {
  const primaryHome = candidateHomeDirs()[0] ?? homedir();
  if (rawPath === "~") return primaryHome;
  if (rawPath.startsWith("~/")) return join(primaryHome, rawPath.slice(2));
  return rawPath;
}

function candidatePiSdkEntryFiles(): string[] {
  const candidates: string[] = [];
  if (process.env.PI_CODING_AGENT_MODULE_DIR) {
    const customDir = resolve(expandHome(process.env.PI_CODING_AGENT_MODULE_DIR));
    candidates.push(join(customDir, "dist", "index.js"), join(customDir, "index.js"));
  }
  const execDirs = new Set<string>([dirname(process.execPath)]);
  try {
    execDirs.add(dirname(realpathSync(process.execPath)));
  } catch {}
  for (const binDir of execDirs) {
    candidates.push(
      join(
        binDir,
        "..",
        "lib",
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "dist",
        "index.js",
      ),
      join(
        binDir,
        "..",
        "..",
        "..",
        "lib",
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "dist",
        "index.js",
      ),
    );
  }
  candidates.push(
    "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js",
    "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js",
  );
  for (const home of candidateHomeDirs()) {
    candidates.push(
      join(
        home,
        ".pi",
        "agent",
        "npm",
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "dist",
        "index.js",
      ),
    );
  }
  return [...new Set(candidates.map((p) => resolve(p)))];
}

export function loadPiCodingAgentSdk(): Promise<PiSdkModule> {
  if (!cachedPiSdkPromise) {
    cachedPiSdkPromise = (async () => {
      try {
        const specifier = "@earendil-works/pi-coding-agent";
        return (await import(specifier)) as PiSdkModule;
      } catch {}
      for (const entry of candidatePiSdkEntryFiles()) {
        if (existsSync(entry)) {
          return (await import(pathToFileURL(entry).href)) as PiSdkModule;
        }
      }
      throw new Error("Unable to resolve @earendil-works/pi-coding-agent SDK runtime");
    })().catch((err) => {
      cachedPiSdkPromise = null;
      throw err;
    });
  }
  return cachedPiSdkPromise;
}

export function readAgentSettingsPackages(agentDir?: string): string[] {
  if (!agentDir) return [];
  const settingsPath = join(resolve(expandHome(agentDir)), "settings.json");
  if (!existsSync(settingsPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as { packages?: unknown };
    if (!Array.isArray(parsed.packages)) return [];
    return parsed.packages
      .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      .map((p) => p.trim());
  } catch {
    return [];
  }
}

function candidatePiWeChatDirs(agentDir?: string): string[] {
  const dirs: string[] = [];
  if (process.env.PI_WECHAT_PACKAGE_DIR) {
    dirs.push(resolve(expandHome(process.env.PI_WECHAT_PACKAGE_DIR)));
  }
  for (const pkg of readAgentSettingsPackages(agentDir)) {
    if (pkg.startsWith("npm:") || pkg.startsWith("git:")) continue;
    const expanded = expandHome(pkg);
    const full = isAbsolute(expanded)
      ? resolve(expanded)
      : resolve(agentDir ?? process.cwd(), expanded);
    if (/(?:^|\/)pi-wechat$/i.test(full)) {
      dirs.push(full);
    }
  }
  for (const home of candidateHomeDirs()) {
    dirs.push(join(home, ".pi", "packages", "pi-wechat"));
  }
  dirs.push(resolve(join(dirname(SELF_PATH), "..", "..", "..", "pi-wechat")));
  return [...new Set(dirs)];
}

export function loadPiWeChatModules(agentDir?: string): Promise<PiWeChatModules> {
  const cacheKey = agentDir ? resolve(expandHome(agentDir)) : "__default__";
  const hit = cachedPiWeChatByDir.get(cacheKey);
  if (hit) return hit;

  const promise = (async () => {
    try {
      const [client, cursors, poller] = await Promise.all([
        import("pi-wechat/client" as string),
        import("pi-wechat/cursors" as string),
        import("pi-wechat/poller" as string),
      ]);
      return { client, cursors, poller } as PiWeChatModules;
    } catch {}

    for (const dir of candidatePiWeChatDirs(agentDir)) {
      const clientPath = join(dir, "src", "client.ts");
      const cursorsPath = join(dir, "src", "cursors.ts");
      const pollerPath = join(dir, "src", "poller.ts");
      if (existsSync(clientPath) && existsSync(cursorsPath) && existsSync(pollerPath)) {
        const [client, cursors, poller] = await Promise.all([
          import(pathToFileURL(clientPath).href),
          import(pathToFileURL(cursorsPath).href),
          import(pathToFileURL(pollerPath).href),
        ]);
        return { client, cursors, poller } as PiWeChatModules;
      }
    }

    throw new Error("Unable to resolve pi-wechat package modules (client/cursors/poller)");
  })().catch((err) => {
    cachedPiWeChatByDir.delete(cacheKey);
    throw err;
  });

  cachedPiWeChatByDir.set(cacheKey, promise);
  return promise;
}
