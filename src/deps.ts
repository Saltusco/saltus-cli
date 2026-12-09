import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { openInBrowser } from "./auth/open.js";
import { defaultConfigDir } from "./auth/store.js";

/**
 * Things commands use from the outside world. The CLI binary always uses the
 * defaults; tests replace some of them (see `run` in cli.ts).
 */
export interface Deps {
  readonly env: NodeJS.ProcessEnv;
  readonly configDir: string;
  readonly openUrl: (url: string) => Promise<boolean>;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly now: () => number;
  readonly hostname: () => string;
  readonly timeoutMs?: number;
  /** Extra cancellation signal (tests use it to simulate Ctrl+C). */
  readonly signal?: AbortSignal;
  /**
   * TEST ONLY: an API base URL that bypasses the https-only SALTUS_API_URL check,
   * so tests can use a local fake server. The CLI binary never sets this.
   */
  readonly testApiBaseUrl?: string | undefined;
}

export function defaultDeps(): Deps {
  return {
    env: process.env,
    configDir: defaultConfigDir(),
    openUrl: (url) => openInBrowser(url),
    sleep: (ms, signal) => delay(ms, undefined, { signal }),
    now: () => Date.now(),
    hostname: () => os.hostname(),
  };
}
