import { parseArgs } from "node:util";
import { ApiError, detailText, numberField, stringField, field, type ApiClient } from "../api/client.js";
import { ACTIVATION_URL, APP_BASE_URL } from "../config.js";
import type { Deps } from "../deps.js";
import { safeText, type Io } from "../io.js";
import { removeSchedule, targetFrom } from "../sync/schedule.js";
import { loadSyncCredential, maskKey, type CredentialStore, type Credentials } from "./store.js";
import { StateStore } from "../sync/state.js";

export interface AuthContext {
  readonly io: Io;
  readonly api: ApiClient;
  readonly nonDefaultApi: boolean;
  readonly store: CredentialStore;
  readonly deps: Deps;
  readonly version: string;
}

const SETTINGS_HINT = `You can revoke this computer in Settings → Computers at ${APP_BASE_URL}.`;

export const MESSAGES = {
  rateLimited: "Lots of people are signing in from your network. Please try again in a minute.",
  denied: "Request denied.",
  expired: "The code expired. Run saltus login again.",
  notLoggedIn: "Not logged in. Run saltus login.",
  loginRevoked: "Your login has expired or was revoked. Run saltus login.",
  forbidden: `Your Saltus account can't use the CLI right now (it may be unverified or suspended). Check your account at ${APP_BASE_URL}.`,
  unavailable: "Saltus sign-in from the CLI isn't available yet. Please try again later.",
  badResponse: "Saltus sent an unexpected response. Please try again later.",
  cancelled: "Cancelled.",
  loggedOut: "Logged out.",
} as const;

const PATHS = {
  start: "/api/v1/cli/device/start",
  poll: "/api/v1/cli/device/poll",
  me: "/api/v1/cli/me",
  logout: "/api/v1/cli/logout",
} as const;

const USER_CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const MAX_POLL_FAILURES = 3;

/**
 * A failed response in words. Only server errors (5xx) say "try again later"; for any other
 * 4xx the server's own detail message is shown, because trying again won't change it.
 */
export function httpProblem(status: number, detail = ""): string {
  if (status === 404) return MESSAGES.unavailable;
  if (status >= 500) return `Saltus is having trouble right now (HTTP ${status}). Please try again later.`;
  return detail ? `Saltus refused the request: ${detail}` : `Saltus refused the request (HTTP ${status}).`;
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

/** Runs a network command with Ctrl+C support and friendly errors (never a stack trace). */
async function withCancel(ctx: AuthContext, body: (signal: AbortSignal) => Promise<number>): Promise<number> {
  const controller = new AbortController();
  const onSigint = (): void => controller.abort();
  process.once("SIGINT", onSigint);
  const signal = ctx.deps.signal ? AbortSignal.any([ctx.deps.signal, controller.signal]) : controller.signal;
  try {
    return await body(signal);
  } catch (error) {
    if (signal.aborted || isAbort(error)) {
      ctx.io.out(MESSAGES.cancelled);
      return 130;
    }
    if (error instanceof ApiError) {
      ctx.io.err(error.message);
      return 1;
    }
    throw error;
  } finally {
    process.off("SIGINT", onSigint);
  }
}

/** Saved credentials, but only if they belong to the API in use. */
export async function credentialsForApi(ctx: AuthContext): Promise<Credentials | null> {
  const saved = await ctx.store.load();
  return saved && saved.api_base_url === ctx.api.origin ? saved : null;
}

interface Me {
  readonly username: string;
  readonly email: string;
  readonly plan: string;
  readonly deviceName: string | undefined;
}

type MeResult =
  | { readonly kind: "ok"; readonly me: Me }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "problem"; readonly message: string };

export async function fetchMe(ctx: AuthContext, key: string, signal: AbortSignal): Promise<MeResult> {
  const res = await ctx.api.request("GET", PATHS.me, { key, signal });
  if (res.status === 401) return { kind: "unauthorized" };
  if (res.status === 403) return { kind: "forbidden" };
  if (res.status !== 200) return { kind: "problem", message: httpProblem(res.status, detailText(res.data)) };
  // Server text is printed (whoami, login), so it is made terminal-safe and short here.
  const text = (value: string | undefined, max: number): string => safeText(value ?? "").trim().slice(0, max);
  const username = text(stringField(res.data, "username"), 60);
  if (!username) return { kind: "problem", message: MESSAGES.badResponse };
  const device = stringField(field(res.data, "key"), "device_name");
  return {
    kind: "ok",
    me: {
      username,
      email: text(stringField(res.data, "email"), 254),
      plan: text(stringField(res.data, "plan"), 40),
      deviceName: device === undefined ? undefined : text(device, 100) || undefined,
    },
  };
}

// ---------------------------------------------------------------- login

export interface LoginOptions {
  readonly force: boolean;
  readonly name: string | undefined;
}

function parseLoginArgs(args: readonly string[]): LoginOptions | null {
  try {
    const { values } = parseArgs({
      args: [...args],
      options: { force: { type: "boolean", default: false }, name: { type: "string" } },
      strict: true,
      allowPositionals: false,
    });
    return { force: values.force, name: values.name };
  } catch {
    return null;
  }
}

async function revokeQuietly(ctx: AuthContext, key: string, signal: AbortSignal): Promise<void> {
  try {
    await ctx.api.request("POST", PATHS.logout, { key, signal });
  } catch {
    // best effort: the old key also expires on its own when unused
  }
}

export function login(ctx: AuthContext, args: readonly string[]): Promise<number> {
  const options = parseLoginArgs(args);
  if (!options) {
    ctx.io.err("Usage: saltus login [--force] [--name <computer name>]");
    return Promise.resolve(1);
  }
  return withCancel(ctx, (signal) => loginFlow(ctx, options, signal));
}

export async function loginFlow(ctx: AuthContext, options: LoginOptions, signal: AbortSignal): Promise<number> {
  const { io, api, deps, store } = ctx;
  const syncKey = await loadSyncCredential(deps.configDir, api.origin);
  const state = await new StateStore(deps.configDir).read();
  const owner = state?.api_base_url === api.origin ? state.account_id : undefined;

  const existing = await credentialsForApi(ctx);
  if (existing && !options.force) {
    const result = await fetchMe(ctx, existing.key, signal).catch((error: unknown) => {
      if (error instanceof ApiError) return null; // offline: still logged in locally
      throw error;
    });
    if (result?.kind === "unauthorized") {
      await store.clear();
      io.out("Your saved login has expired or was revoked. Starting a new login.");
    } else {
      const who = result?.kind === "ok" ? ` as ${result.me.username} on ${result.me.deviceName ?? "this computer"}` : "";
      io.out(`Already logged in${who} (key ${maskKey(existing)}).`);
      io.out("To log in again, run saltus login --force.");
      return 0;
    }
  }

  const deviceName = (options.name ?? deps.hostname()).trim().slice(0, 100) || "Unnamed computer";
  const start = await api.request("POST", PATHS.start, {
    body: { device_name: deviceName, client_version: ctx.version.slice(0, 40) },
    signal,
  });
  if (start.status === 429) {
    io.err(MESSAGES.rateLimited);
    return 1;
  }
  if (start.status !== 200 && start.status !== 201) {
    io.err(httpProblem(start.status, detailText(start.data)));
    return 1;
  }
  const deviceCode = stringField(start.data, "device_code");
  const userCode = stringField(start.data, "user_code");
  if (!deviceCode || !userCode || !USER_CODE.test(userCode)) {
    io.err(MESSAGES.badResponse);
    return 1;
  }
  const interval = Math.min(Math.max(numberField(start.data, "interval") ?? 5, 1), 60);
  const expiresIn = Math.min(Math.max(numberField(start.data, "expires_in") ?? 600, 30), 1800);

  // SECURITY: the URL is fixed and built locally; verification_url from the server is ignored.
  // The code is never put in the URL: you type it on the page.
  const url = ACTIVATION_URL;
  io.out("To log in, open this page and enter the code below:");
  io.out("");
  io.out(`  ${url}`);
  io.out("");
  io.out(`    Your code: ${userCode}`);
  io.out("");
  const opened = await deps.openUrl(url);
  io.out(opened ? "Opened your browser. If it did not open, use the link above." : "Open the link above in your browser.");
  io.out("Waiting for approval... (press Ctrl+C to cancel)");

  let waitMs = interval * 1000;
  const deadline = deps.now() + expiresIn * 1000;
  let failures = 0;
  for (;;) {
    await deps.sleep(waitMs, signal);
    if (deps.now() >= deadline) {
      io.err(MESSAGES.expired);
      return 1;
    }

    let res;
    try {
      res = await api.request("POST", PATHS.poll, {
        body: { device_code: deviceCode, ...(syncKey ? { resume_sync_key: syncKey.key } : {}) }, signal,
      });
    } catch (error) {
      if (error instanceof ApiError && error.kind !== "redirect" && ++failures < MAX_POLL_FAILURES) continue;
      throw error;
    }
    if (res.status === 429) {
      waitMs += 5000;
      continue;
    }
    if (res.status >= 500 && ++failures < MAX_POLL_FAILURES) continue;
    if (res.status !== 200) {
      io.err(httpProblem(res.status, detailText(res.data)));
      return 1;
    }
    failures = 0;

    const status = stringField(res.data, "status");
    if (status === "pending") continue;
    if (status === "slow_down") {
      waitMs += 5000;
      continue;
    }
    if (status === "denied") {
      io.err(MESSAGES.denied);
      return 1;
    }
    if (status === "expired") {
      io.err(MESSAGES.expired);
      return 1;
    }
    if (status !== "approved") {
      io.err(MESSAGES.badResponse);
      return 1;
    }

    const key = stringField(res.data, "key");
    if (!key) {
      io.err(MESSAGES.badResponse);
      return 1;
    }
    const accountId = stringField(res.data, "account_id");
    if ((owner && owner !== accountId) ||
        (syncKey && (syncKey.account_id !== accountId || field(res.data, "sync_resumed") !== true))) {
      // On a server that did not resume this device, revoke the newly minted interactive key.
      if (field(res.data, "sync_resumed") !== true) await revokeQuietly(ctx, key, signal);
      io.err("This CLI profile has work saved for a different Saltus account. Sign in to that account, or use a separate OS user for a different account.");
      return 1;
    }
    const credentials: Credentials = {
      key,
      key_prefix: stringField(res.data, "key_prefix") ?? "",
      api_base_url: api.origin,
      created_at: new Date().toISOString(),
      ...(accountId ? { account_id: accountId } : {}),
      ...(field(res.data, "background_sync_available") === true ? { background_sync_available: true } : {}),
    };
    const saved = await store.save(credentials);
    if (existing && existing.key !== key) await revokeQuietly(ctx, existing.key, signal);

    const me = await fetchMe(ctx, key, signal).catch((error: unknown) => {
      if (error instanceof ApiError) return null;
      throw error;
    });
    if (me?.kind === "ok") io.out(`Logged in as ${me.me.username} on ${me.me.deviceName ?? deviceName}.`);
    else io.out(`Logged in on ${deviceName}.`);
    if (saved.warning) io.err(saved.warning);
    return 0;
  }
}

// ---------------------------------------------------------------- whoami

export function whoami(ctx: AuthContext): Promise<number> {
  return withCancel(ctx, async (signal) => {
    const credentials = await credentialsForApi(ctx);
    if (!credentials) {
      ctx.io.err(MESSAGES.notLoggedIn);
      return 1;
    }
    const result = await fetchMe(ctx, credentials.key, signal);
    switch (result.kind) {
      case "unauthorized":
        await ctx.store.clear();
        ctx.io.err(MESSAGES.loginRevoked);
        return 1;
      case "forbidden":
        ctx.io.err(MESSAGES.forbidden);
        return 1;
      case "problem":
        ctx.io.err(result.message);
        return 1;
      case "ok": {
        const rows: [string, string][] = [
          ["Username", result.me.username],
          ["Email", result.me.email],
          ["Plan", result.me.plan],
          ["Computer", result.me.deviceName ?? ""],
          ["Key", maskKey(credentials)],
        ];
        for (const [label, value] of rows) ctx.io.out(`${label.padEnd(9)} ${value}`);
        return 0;
      }
    }
  });
}

// ---------------------------------------------------------------- logout

export function logout(ctx: AuthContext): Promise<number> {
  return withCancel(ctx, async (signal) => {
    const saved = await ctx.store.load();
    if (!saved) {
      await ctx.store.clear();
      ctx.io.out("Not logged in.");
      return 0;
    }

    let problem: string | undefined;
    const syncKey = await loadSyncCredential(ctx.deps.configDir, ctx.api.origin);
    if (saved.api_base_url !== ctx.api.origin) {
      problem = "This login belongs to a different Saltus API, so its key was not revoked on the server.";
    } else {
      try {
        const res = await ctx.api.request("POST", PATHS.logout, { key: saved.key, signal });
        // 401: the key is already invalid, which is what we want.
        if (!(res.status >= 200 && res.status < 300) && res.status !== 401) {
          problem = `Saltus could not revoke the key (HTTP ${res.status}).`;
        }
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        problem = "Could not reach Saltus to revoke the key.";
      }
    }

    // Always remove local credentials, even if the server call failed.
    await ctx.store.clear();
    ctx.io.out(MESSAGES.loggedOut);
    if (syncKey) {
      ctx.io.out("This computer is still connected for hourly sync. Disconnect it under Settings → Computers to stop device access.");
      if (problem) ctx.io.err(`${problem} The interactive login was removed from this computer. ${SETTINGS_HINT}`);
      return 0;
    }
    // Legacy schedules used the interactive key.
    const schedule = await removeSchedule(targetFrom(ctx.deps), true).catch(() => ({ removed: false, problem: undefined }));
    if (schedule.removed) ctx.io.out("Hourly sync removed.");
    if (schedule.problem) ctx.io.err(`Couldn't remove the hourly sync: ${schedule.problem}.`);
    if (problem) ctx.io.err(`${problem} It was removed from this computer. ${SETTINGS_HINT}`);
    return 0;
  });
}
