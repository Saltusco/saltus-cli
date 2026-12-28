import { browserLogin } from "./browser.js";
import { Writable } from "node:stream";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { ApiError, detailText, numberField, stringField, field, type ApiClient } from "../api/client.js";
import { ACTIVATION_URL, APP_BASE_URL } from "../config.js";
import type { Deps } from "../deps.js";
import { safeText, type Io } from "../io.js";
import { removeSchedule, targetFrom } from "../sync/schedule.js";
import { loadSyncCredential, maskKey, type CredentialStore, type Credentials } from "./store.js";
import { inviteCode } from "../invite.js";
import { StateStore } from "../sync/state.js";

export interface AuthContext {
  readonly io: Io;
  readonly api: ApiClient;
  readonly nonDefaultApi: boolean;
  readonly store: CredentialStore;
  readonly deps: Deps;
  readonly version: string;
}

const SETTINGS_HINT = `Review your signed-in computers in Settings → Computers at ${APP_BASE_URL}.`;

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
  readonly renew: boolean;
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
      renew: field(res.data, "renew") === true,
      plan: text(stringField(res.data, "plan"), 40),
      deviceName: device === undefined ? undefined : text(device, 100) || undefined,
    },
  };
}

// ---------------------------------------------------------------- login

export interface LoginOptions {
  readonly force: boolean;
  readonly email?: boolean;
  readonly signup?: boolean;
  readonly provider?: "google" | "github" | undefined;
  readonly name: string | undefined;
  /** From `--invite`: credits the friend who shared it, if this creates an account. */
  readonly invite?: string | undefined;
}

function parseLoginArgs(args: readonly string[]): LoginOptions | null {
  try {
    const { values } = parseArgs({
      args: [...args],
      options: { google: { type: "boolean" }, github: { type: "boolean" }, device: { type: "boolean" }, email: { type: "boolean", default: false }, signup: { type: "boolean", default: false }, force: { type: "boolean", default: false }, name: { type: "string" }, invite: { type: "string" } },
      strict: true,
      allowPositionals: false,
    });
    if ([values.email, values.signup, values.github, values.google, values.device].filter(Boolean).length > 1) return null;
    const invite = values.invite === undefined ? undefined : inviteCode(values.invite);
    if (invite === null) return null;
    return { invite, provider: values.google ? "google" : values.github ? "github" : undefined, force: values.force, name: values.name, email: values.email, signup: values.signup };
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
    ctx.io.err("Usage: saltus login [--email | --google | --github | --signup | --device] [--force] [--name <computer name>]");
    return Promise.resolve(1);
  }
  return withCancel(ctx, async signal => {
    if (!options.signup && !options.email && !options.provider && !args.includes("--device") && ctx.io.interactive) {
      ctx.io.out("1. Sign in with email\n2. Sign in with Google\n3. Sign in with GitHub\n4. Create a free account");
      const choice = (await promptLogin(ctx, "Choose 1–4, or Enter to cancel: ", signal)).trim();
      if (!["1", "2", "3", "4"].includes(choice)) return 0;
      if (choice === "4") return signupMenu(ctx, options, signal);
      return loginFlow(ctx, { ...options, email: choice === "1", provider: choice === "2" ? "google" : choice === "3" ? "github" : undefined }, signal);
    }
    return loginFlow(ctx, options, signal);
  });
}

/** The new-account menu. Google and GitHub sign in if the account already exists, else create it. */
async function signupMenu(ctx: AuthContext, options: LoginOptions, signal: AbortSignal): Promise<number> {
  ctx.io.out("1. Create an account with email\n2. Continue with Google\n3. Continue with GitHub");
  ctx.io.out("Google and GitHub sign you in if you already have an account.");
  const choice = (await promptLogin(ctx, "Choose 1–3, or Enter to cancel: ", signal)).trim();
  if (!["1", "2", "3"].includes(choice)) return 0;
  return loginFlow(ctx, { ...options, signup: choice === "1", provider: choice === "2" ? "google" : choice === "3" ? "github" : undefined }, signal);
}

/** `saltus signup`: the new-account menu (interactive terminals only). */
export function signup(ctx: AuthContext, args: readonly string[]): Promise<number> {
  const at = args.findIndex(a => a === "--invite" || a.startsWith("--invite="));
  const given = at < 0 ? undefined : args[at]?.startsWith("--invite=") ? args[at].slice(9) : args[at + 1];
  if (at >= 0 && inviteCode(given ?? "") === null) {
    ctx.io.err("That invite code isn't right. Copy it again from your friend's invite page.");
    return Promise.resolve(1);
  }
  const options = parseLoginArgs(args.filter(a => a !== "--signup"));
  if (!options || options.email || options.provider || args.includes("--device")) {
    ctx.io.err("Usage: saltus signup [--invite <code>] [--force] [--name <computer name>]");
    return Promise.resolve(1);
  }
  if (!ctx.io.interactive) {
    ctx.io.err("Create your account in an interactive terminal: run saltus signup.");
    return Promise.resolve(1);
  }
  return withCancel(ctx, signal => signupMenu(ctx, options, signal));
}

async function register(ctx: AuthContext, signal: AbortSignal, invite?: string): Promise<string | undefined> {
  const { api, io } = ctx;
  if (!io.interactive || (ctx.nonDefaultApi && !ctx.deps.testApiBaseUrl)) {
    io.err("Create your account in an interactive terminal using the default Saltus API.");
    return;
  }
  io.out("Create a free Saltus account and sign in on this computer.");
  const email = (await promptLogin(ctx, "Email: ", signal)).trim().toLowerCase();
  if (!email) return;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { io.err("Enter a valid email address."); return; }
  const fullname = (await promptLogin(ctx, "Full name: ", signal)).trim();
  const username = (await promptLogin(ctx, "Username (3–50 letters, numbers or underscores): ", signal)).trim();
  if (!fullname || !/^[a-zA-Z0-9_]{3,50}$/.test(username)) {
    io.err("Enter your name and a valid username.");
    return;
  }
  const password = await promptLogin(ctx, "Password (at least 8 characters, hidden): ", signal, true);
  if ([...password].length < 8 || Buffer.byteLength(password) > 72) {
    io.err("Use a password of at least 8 characters and at most 72 bytes.");
    return;
  }
  const ok = await promptLogin(ctx, "Terms https://saltusco.com/terms · Privacy https://saltusco.com/privacy\nCreate account and sign in here? (y/N) ", signal);
  if (!/^y(es)?$/i.test(ok.trim())) return;
  const created = await api.request("POST", "/api/v1/signup", {body:{email, fullname, username, password}, signal, invite});
  if (created.status !== 200 && created.status !== 201) {
    io.err(created.status === 429 ? MESSAGES.rateLimited : created.status === 404 || created.status >= 500 || !created.status ? "Signup is unavailable right now." :
      /username/i.test(detailText(created.data) ?? "") ? "Choose another username." :
      created.status === 422 ? "Check your email, username and password." : "Couldn't create the account. Check your details or sign in.");
    return;
  }
  const otp = (await promptLogin(ctx, "Verification code from your email: ", signal, true)).trim();
  if (!otp) return;
  const verified = await api.request("POST", "/api/v1/signup-confirm", {body:{email, otp}, signal});
  const token = stringField(verified.data, "access_token");
  if (verified.status !== 200 || !token) {
    io.err(verified.status === 429 ? MESSAGES.rateLimited : "Couldn't verify signup. Check your code or retry signup. If already verified, sign in with email.");
    return;
  }
  return token;
}

async function promptLogin(ctx: AuthContext, question: string, signal: AbortSignal, hidden = false): Promise<string> {
  if (ctx.deps.ask) return ctx.deps.ask(question, signal);
  if (!ctx.io.interactive) throw new Error("Email sign-in requires a terminal.");
  if (hidden && !process.stdin.isTTY) throw new Error("Use an interactive terminal for private input.");
  if (hidden) process.stdout.write(question);
  const output = hidden ? new Writable({ write(_chunk, _encoding, done) { done(); } }) : process.stdout;
  const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const stop = new AbortController();
  rl.once("SIGINT", () => stop.abort());
  rl.once("close", () => stop.abort());
  try {
    return await rl.question(hidden ? "" : question, { signal: AbortSignal.any([signal, stop.signal]) });
  } finally {
    rl.close();
    if (hidden) process.stdout.write("\n");
  }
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

  const signupToken = options.signup ? await register(ctx, signal, options.invite) : undefined;
  if (options.signup && !signupToken) return 1;
  const deviceName = (options.name ?? deps.hostname()).trim().slice(0, 100) || "Unnamed computer";
  let email: string | undefined;
  if (options.email) {
    email = (await promptLogin(ctx, "Account email: ", signal)).trim();
    if (!email) return 0;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { io.err("Enter a valid email address."); return 1; }
  }
  const browser = options.provider ? await browserLogin(ctx, options.provider, signal, options.invite) : undefined;
  if (options.provider && !browser) return 1;
  const start = browser ? { status: 200, data: { device_code: browser.ticket } } : await api.request("POST", email ? "/api/v1/cli/email/start" : PATHS.start, {
    body: { device_name: deviceName, client_version: ctx.version.slice(0, 40), email },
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
  if (!deviceCode || (!browser && !email && (!userCode || !USER_CODE.test(userCode)))) {
    io.err(MESSAGES.badResponse);
    return 1;
  }
  const interval = Math.min(Math.max(numberField(start.data, "interval") ?? 5, 1), 60);
  const expiresIn = Math.min(Math.max(numberField(start.data, "expires_in") ?? 600, 30), 1800);

  if (email) {
    io.out("If the email belongs to a verified account, a six-digit code is on its way.");
    const otp = (await promptLogin(ctx, "Sign-in code: ", signal)).trim();
    if (!otp) return 0;
    const result = await api.request("POST", "/api/v1/cli/email/confirm", {
      body: { device_code: deviceCode, otp }, signal,
    });
    if (result.status !== 200) {
      io.err(result.status === 429 ? MESSAGES.rateLimited : "Invalid or expired code. Request a new code.");
      return 1;
    }
  } else if (signupToken) {
    const approval = await api.request("POST", "/api/v1/cli/device/approve", {
      key: signupToken, body: {user_code: userCode}, signal,
    });
    if (approval.status !== 200 || field(approval.data, "status") !== "approved") {
      io.err("Your account is verified. Run saltus login --email to finish signing in.");
      return 1;
    }
  } else if (!browser) {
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

  }
  let waitMs = browser || email || signupToken ? 0 : interval * 1000;
  const deadline = deps.now() + expiresIn * 1000;
  let failures = 0;
  for (;;) {
    await deps.sleep(waitMs, signal);
    if (!waitMs) waitMs = interval * 1000;
    if (deps.now() >= deadline) {
      io.err(MESSAGES.expired);
      return 1;
    }

    let res;
    try {
      res = await api.request("POST", browser ? "/api/v1/cli/browser/redeem" : PATHS.poll, {
        body: { device_code: deviceCode, ...(browser ? {verifier: browser.verifier, device_name: deviceName} : {}), ...(syncKey ? { resume_sync_key: syncKey.key } : {}) }, signal,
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
      problem = "Cannot confirm sign-out on the original Saltus server.";
    } else {
      try {
        const res = await ctx.api.request("POST", PATHS.logout, { key: saved.key, signal });
        // 401: the key is already invalid, which is what we want.
        if (!(res.status >= 200 && res.status < 300) && res.status !== 401) {
          problem = `Saltus could not confirm sign-out (HTTP ${res.status}).`;
        }
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        problem = "Could not reach Saltus to confirm sign-out.";
      }
    }

    // Always remove local credentials, even if the server call failed.
    await ctx.store.clear();
    ctx.io.out(MESSAGES.loggedOut);
    if (syncKey) {
      if (problem) ctx.io.err(`${problem} You are signed out here. ${SETTINGS_HINT}`);
      return 0;
    }
    // Legacy schedules used the interactive key.
    const schedule = await removeSchedule(targetFrom(ctx.deps), true).catch(() => ({ removed: false, problem: undefined }));
    if (schedule.problem) ctx.io.err(`Couldn't remove the hourly sync: ${schedule.problem}.`);
    if (problem) ctx.io.err(`${problem} You are signed out here. ${SETTINGS_HINT}`);
    return 0;
  });
}
