import { createInterface } from "node:readline/promises";
import { safeText } from "../io.js";
import { ApiError, detailText, type ApiResponse } from "../api/client.js";
import { credentialsForApi, httpProblem, MESSAGES, type AuthContext } from "../auth/commands.js";
import type { Ask } from "../wrapped/command.js";
import { StateStore, type SyncState } from "./state.js";

export const PATHS = {
  repos: "/api/v1/cli/repos",
  repo: (key: string) => `/api/v1/cli/repos/${encodeURIComponent(key)}`,
  commits: "/api/v1/cli/commits",
  emails: "/api/v1/cli/emails",
  emailsConfirm: "/api/v1/cli/emails/confirm",
  journal: "/api/v1/cli/journal",
  journalEntry: (id: string) => `/api/v1/cli/journal/${encodeURIComponent(id)}`,
  data: "/api/v1/cli/data",
  status: "/api/v1/cli/status",
} as const;

export const SYNC_MESSAGES = {
  unavailable: "Commit sync isn't available for your account yet.",
  rateLimited: "Saltus asked the CLI to slow down. What's left will be sent on a later sync.",
  offline: "Could not reach Saltus. Nothing was lost: it will be sent on the next sync.",
  noRepos: "No repositories are connected. Run: saltus connect git",
  needsTty: "This command asks questions, so it needs an interactive terminal.",
  otherApi: (origin: string) =>
    `Your connected repositories belong to a different Saltus API (${origin}). Set SALTUS_API_URL to use them.`,
  privacyLine:
    "Commit messages are used to write your notes. Can't share a work repo's messages? Run: saltus private on <repo>",
} as const;

/** Everything a sync command needs. */
export interface Session {
  readonly ctx: AuthContext;
  readonly signal: AbortSignal;
  readonly ask: Ask;
  readonly confirm: (question: string, defaultYes: boolean) => Promise<boolean>;
  readonly states: StateStore;
  /** True if questions can be asked (a terminal, or scripted answers in tests). */
  readonly canAsk: boolean;
}

/** Removes control characters (terminal escapes) from text that came from a server or a repository. */
export function clean(text: string, max = 200): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** A server `detail` message, made safe to print. */
export function detailOf(res: ApiResponse): string {
  return detailText(res.data);
}

/** Prints a friendly message for a failed request. 401 also removes the dead login. */
export async function reportFailure(s: Session, res: ApiResponse): Promise<void> {
  const { io, store } = s.ctx;
  if (res.status === 401) {
    await store.clear();
    io.err(MESSAGES.loginRevoked);
  } else if (res.status === 403) io.err(MESSAGES.forbidden);
  else if (res.status === 429) io.err(SYNC_MESSAGES.rateLimited);
  else if (res.status === 404) io.err(SYNC_MESSAGES.unavailable);
  else io.err(httpProblem(res.status, detailOf(res))); // 4xx: the server's reason; 5xx: try again later
}

/** The saved key for this API, or null after telling the user to log in. */
export async function requireKey(s: Session): Promise<string | null> {
  const credentials = await credentialsForApi(s.ctx);
  if (!credentials) {
    s.ctx.io.err(MESSAGES.notLoggedIn);
    return null;
  }
  const stored = await s.states.read();
  if (stored?.api_base_url === s.ctx.api.origin && stored.account_id && stored.account_id !== credentials.account_id) {
    s.ctx.io.err("This CLI profile has work saved for a different Saltus account. Sign in to the original account.");
    return null;
  }
  return credentials.key;
}

/** The local sync state, or null after explaining why it can't be used. */
export async function loadState(s: Session): Promise<SyncState | null> {
  const loaded = await s.states.load(s.ctx.api.origin);
  if (loaded.kind === "other-api") {
    s.ctx.io.err(SYNC_MESSAGES.otherApi(loaded.apiBaseUrl));
    return null;
  }
  return loaded.state;
}

/** Applies a change to the state file (re-reading it first). */
export function updateState(s: Session, change: (state: SyncState) => void): Promise<SyncState> {
  return s.states.update(s.ctx.api.origin, change);
}

function isAbort(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || (error as { code?: string }).code === "ABORT_ERR")
  );
}

/** Runs a command with questions, Ctrl+C support and friendly network errors (never a stack trace). */
export async function withSession(ctx: AuthContext, body: (s: Session) => Promise<number>): Promise<number> {
  const { io, deps } = ctx;
  const controller = new AbortController();
  const onSigint = (): void => controller.abort();
  process.once("SIGINT", onSigint);
  const signal = deps.signal ? AbortSignal.any([deps.signal, controller.signal]) : controller.signal;

  let rl: ReturnType<typeof createInterface> | undefined;
  let ask: Ask;
  if (deps.ask) {
    const scripted = deps.ask;
    ask = (question) => scripted(question, signal);
  } else {
    ask = (question) => {
      if (!io.interactive) return Promise.reject(new Error("No interactive terminal."));
      if (!rl) {
        rl = createInterface({ input: process.stdin, output: process.stdout });
        rl.on("SIGINT", onSigint);
        rl.on("close", onSigint);
      }
      return rl.question(safeText(question), { signal });
    };
  }
  const confirm = async (question: string, defaultYes: boolean): Promise<boolean> => {
    for (;;) {
      const answer = (await ask(question)).trim().toLowerCase();
      if (answer === "") return defaultYes;
      if (answer === "y" || answer === "yes") return true;
      if (answer === "n" || answer === "no") return false;
      io.err("Please answer y or n.");
    }
  };
  const session: Session = {
    ctx,
    signal,
    ask,
    confirm,
    states: new StateStore(deps.configDir),
    canAsk: io.interactive || deps.ask !== undefined,
  };
  try {
    return await body(session);
  } catch (error) {
    if (signal.aborted || isAbort(error)) {
      io.out(`\n${MESSAGES.cancelled}`);
      return 130;
    }
    if (error instanceof ApiError) {
      io.err(error.message);
      return 1;
    }
    throw error;
  } finally {
    process.off("SIGINT", onSigint);
    rl?.close();
  }
}

/** Formats a timestamp for the terminal, in local time: "2026-12-12 14:05". */
export function localTime(iso: string | null): string {
  if (!iso) return "never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "never";
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** ISO 8601 with this computer's offset, e.g. 2026-12-12T14:05:00+01:00. */
export function isoWithOffset(ms: number): string {
  const d = new Date(ms);
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const pad = (n: number): string => String(Math.floor(Math.abs(n))).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(offset / 60)}:${pad(offset % 60)}`
  );
}
