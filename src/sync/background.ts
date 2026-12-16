import { spawn } from "node:child_process";
import { CredentialStore, loadSyncCredential } from "../auth/store.js";
import { StateStore, type SyncState } from "./state.js";

/** A background sync starts when the last one was longer ago than this. */
export const BACKGROUND_INTERVAL_MS = 60 * 60_000;
/** Set in the background process, so it never starts another one. */
export const BACKGROUND_ENV = "SALTUS_BACKGROUND_SYNC";

/** Commands after which no background sync is started (they sync, delete, pause or only print help). */
const SKIP_AFTER = new Set(["sync", "forget", "pause", "logout", "login", "help", "-h", "--help", "-v", "--version"]);

/** True if a background sync is due: repos connected, not paused, not turned off, and none in the last hour. */
export function backgroundSyncDue(state: SyncState | null, now: number): boolean {
  if (!state || (state.repos.length === 0 && state.journal_queue.length === 0)) return false;
  if (state.paused || state.auto_sync === false) return false;
  if (state.rate_limited_until && Date.parse(state.rate_limited_until) > now) return false;
  const last = Math.max(Date.parse(state.last_sync_at ?? "") || 0, Date.parse(state.last_attempt_at ?? "") || 0);
  return now - last > BACKGROUND_INTERVAL_MS;
}

export interface BackgroundOptions {
  readonly argv: readonly string[];
  readonly configDir: string;
  readonly apiOrigin: string;
  readonly env: NodeJS.ProcessEnv;
  readonly now: number;
  /** The CLI script to run (process.argv[1]); without it nothing starts. */
  readonly script: string | undefined;
  /** Starts the detached process. Tests replace it. */
  readonly start?: (script: string) => void;
}

/** Starts `saltus sync --quiet` detached: no output, no waiting, the command exits right away. */
function startDetached(script: string): void {
  const child = spawn(process.execPath, [script, "sync", "--quiet"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env, [BACKGROUND_ENV]: "1" },
  });
  child.on("error", () => undefined);
  child.unref();
}

/**
 * Called after every command. Starts a quiet background sync if one is due.
 * Never throws and never prints: a failure here must not affect the command that just ran.
 * Returns true if a sync was started.
 */
export async function maybeStartBackgroundSync(options: BackgroundOptions): Promise<boolean> {
  try {
    const first = options.argv[0];
    if (first === undefined || SKIP_AFTER.has(first) || options.env[BACKGROUND_ENV] || !options.script) return false;
    const states = new StateStore(options.configDir);
    const state = await states.read();
    if (!state || state.api_base_url !== options.apiOrigin || !backgroundSyncDue(state, options.now)) return false;
    const credentials = state.account_id
      ? await loadSyncCredential(options.configDir, options.apiOrigin)
      : await new CredentialStore(options.configDir).load();
    if (!credentials || credentials.api_base_url !== options.apiOrigin) return false;
    if (state.account_id && credentials.account_id !== state.account_id) return false;
    // Record the launch first, so a burst of commands starts one sync, not many.
    await states.update(options.apiOrigin, (st) => {
      st.last_attempt_at = new Date(options.now).toISOString();
    });
    (options.start ?? startDetached)(options.script);
    return true;
  } catch {
    return false;
  }
}
