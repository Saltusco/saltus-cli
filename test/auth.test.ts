import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MESSAGES } from "../src/auth/commands.js";
import { configDirFor, CredentialStore, maskKey, type Credentials } from "../src/auth/store.js";
import { run, type Io } from "../src/cli.js";
import { API_BASE_URL, APP_BASE_URL } from "../src/config.js";
import type { Deps } from "../src/deps.js";
import { getVersion } from "../src/version.js";
import { deadUrl, startFakeApi, type FakeApi } from "./helpers/fakeApi.js";

// Built from pieces so no key-shaped literal exists in the repository (see .gitleaks.toml).
const KEY = ["slt", "cli", "Tz9xQ4mW7pL2vR8nK5sB3dF6hJ1"].join("_");
const OLD_KEY = ["slt", "cli", "Old0ld0ld0ld0ld0ld0ld0ld0ld"].join("_");
const KEY_PREFIX = KEY.slice(0, 12);
const USER_CODE = "WDJB-MJHT";

const ME = {
  username: "ada",
  email: "ada@example.com",
  plan: "pro",
  key: { key_prefix: KEY_PREFIX, device_name: "test-box", client_version: "0.0.0", created_at: "2026-12-01T00:00:00Z" },
};

const START_OK = {
  status: 200,
  body: {
    device_code: "dev-code-123",
    user_code: USER_CODE,
    verification_url: "https://evil.example.net/phish",
    verification_path: "/cli/activate",
    interval: 5,
    expires_in: 600,
  },
};
const APPROVED = { status: 200, body: { status: "approved", key: KEY, key_prefix: KEY_PREFIX, idle_expires_in_days: 30 } };
const pending = { status: 200, body: { status: "pending" } };

let configDir: string;
let api: FakeApi;
let clock: number;
let sleeps: number[];
let opened: string[];

beforeEach(async () => {
  configDir = mkdtempSync(path.join(tmpdir(), "saltus cfg é-"));
  clock = 1_000_000;
  sleeps = [];
  opened = [];
  api = await startFakeApi();
});

afterEach(async () => {
  await api.close();
  rmSync(configDir, { recursive: true, force: true });
});

function deps(extra: Partial<Deps> = {}): Partial<Deps> {
  return {
    env: {},
    configDir,
    testApiBaseUrl: api.url,
    hostname: () => "test-box",
    now: () => clock,
    sleep: (ms) => {
      sleeps.push(ms);
      clock += ms;
      return Promise.resolve();
    },
    openUrl: (url) => {
      opened.push(url);
      return Promise.resolve(true);
    },
    timeoutMs: 5_000,
    ...extra,
  };
}

async function cli(argv: string[], extra: Partial<Deps> = {}): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const io: Io = { out: (t) => (out += t + "\n"), err: (t) => (err += t + "\n"), interactive: false };
  const code = await run(argv, io, deps(extra));
  // The key must never appear in any output.
  expect(out + err).not.toContain(KEY);
  expect(out + err).not.toContain(OLD_KEY);
  return { code, out, err };
}

function store(): CredentialStore {
  return new CredentialStore(configDir);
}

async function saveCredentials(key = KEY, apiBase = api.url): Promise<void> {
  await store().save({ key, key_prefix: key.slice(0, 12), api_base_url: apiBase, created_at: "2026-12-01T00:00:00Z" });
}

function calls(route: string): number {
  return api.requests.filter((r) => `${r.method} ${r.path}` === route).length;
}

describe("login", () => {
  it("full flow: start, pending, slow_down, approved; saves credentials and calls /me", async () => {
    api.routes.set("POST /api/v1/cli/device/start", START_OK);
    api.routes.set("POST /api/v1/cli/device/poll", [pending, { status: 200, body: { status: "slow_down" } }, pending, APPROVED]);
    api.routes.set("GET /api/v1/cli/me", { status: 200, body: ME });

    const { code, out } = await cli(["login"]);
    expect(code).toBe(0);
    expect(out).toContain(USER_CODE);
    expect(out).toContain("Logged in as ada on test-box.");
    expect(sleeps).toEqual([5000, 5000, 10000, 10000]); // slow_down adds 5 seconds

    const startReq = api.requests.find((r) => r.path === "/api/v1/cli/device/start");
    const pkgVersion = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
    expect(getVersion()).toBe(pkgVersion);
    expect(startReq?.body).toEqual({ device_name: "test-box", client_version: getVersion() });
    expect(startReq?.headers["user-agent"]).toBe(`saltus-cli/${getVersion()}`);
    expect(startReq?.headers.authorization).toBeUndefined();
    expect(api.requests.filter((r) => r.path.endsWith("/poll")).every((r) => (r.body as { device_code: string }).device_code === "dev-code-123")).toBe(true);
    expect(api.requests.find((r) => r.path === "/api/v1/cli/me")?.headers.authorization).toBe(`Bearer ${KEY}`);

    const saved = await store().load();
    expect(saved).toMatchObject({ key: KEY, key_prefix: KEY_PREFIX, api_base_url: api.url });
    expect(Number.isNaN(Date.parse(saved?.created_at ?? ""))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("saves credentials owner-only (0600 file, 0700 folder)", async () => {
    api.routes.set("POST /api/v1/cli/device/start", START_OK);
    api.routes.set("POST /api/v1/cli/device/poll", APPROVED);
    api.routes.set("GET /api/v1/cli/me", { status: 200, body: ME });
    expect((await cli(["login"])).code).toBe(0);
    expect(statSync(store().file).mode & 0o777).toBe(0o600);
    expect(statSync(configDir).mode & 0o777).toBe(0o700);
  });

  it.runIf(process.platform === "win32")("restricts the credentials file to the current Windows user", async () => {
    const result = await store().save({ key: KEY, key_prefix: KEY_PREFIX, api_base_url: api.url, created_at: "x" });
    expect(result.warning).toBeUndefined();
    const acl = execFileSync("icacls", [store().file], { encoding: "utf8" });
    expect(acl).not.toMatch(/\(I\)/); // no inherited entries
    expect(acl).not.toMatch(/Everyone|BUILTIN\\Users|Authenticated Users/i);
  });

  it("always opens and prints APP_BASE_URL/cli/activate without the code, ignoring the server's verification_url", async () => {
    api.routes.set("POST /api/v1/cli/device/start", START_OK);
    api.routes.set("POST /api/v1/cli/device/poll", { status: 200, body: { status: "denied" } });
    const { out } = await cli(["login"]);
    const expected = "https://product.saltusco.com/cli/activate";
    expect(`${APP_BASE_URL}/cli/activate`).toBe(expected);
    expect(opened).toEqual([expected]);
    expect(out).toContain(expected);
    expect(out).toContain(USER_CODE);
    expect(out).not.toContain("?code=");
    expect(opened.some((u) => u.includes("code="))).toBe(false);
    expect(out).not.toContain("evil.example.net");
  });

  it("rejects a malformed user_code instead of putting it in a URL", async () => {
    api.routes.set("POST /api/v1/cli/device/start", { status: 200, body: { ...START_OK.body, user_code: "x&next=https://evil" } });
    const { code, err } = await cli(["login"]);
    expect(code).toBe(1);
    expect(err).toContain(MESSAGES.badResponse);
    expect(opened).toEqual([]);
  });

  it("denied exits 1", async () => {
    api.routes.set("POST /api/v1/cli/device/start", START_OK);
    api.routes.set("POST /api/v1/cli/device/poll", [pending, { status: 200, body: { status: "denied" } }]);
    const { code, err } = await cli(["login"]);
    expect(code).toBe(1);
    expect(err).toContain(MESSAGES.denied);
    expect(await store().load()).toBeNull();
  });

  it("expired exits 1", async () => {
    api.routes.set("POST /api/v1/cli/device/start", START_OK);
    api.routes.set("POST /api/v1/cli/device/poll", { status: 200, body: { status: "expired" } });
    const { code, err } = await cli(["login"]);
    expect(code).toBe(1);
    expect(err).toContain(MESSAGES.expired);
  });

  it("stops after expires_in even if the server keeps saying pending", async () => {
    api.routes.set("POST /api/v1/cli/device/start", { status: 200, body: { ...START_OK.body, expires_in: 32 } });
    api.routes.set("POST /api/v1/cli/device/poll", pending);
    const { code, err } = await cli(["login"]);
    expect(code).toBe(1);
    expect(err).toContain(MESSAGES.expired);
    expect(calls("POST /api/v1/cli/device/poll")).toBe(6); // at 5,10,…,30s; stops at 35s
  });

  it("429 on start prints the rate-limit message", async () => {
    api.routes.set("POST /api/v1/cli/device/start", { status: 429, body: { detail: "Too many" } });
    const { code, err } = await cli(["login"]);
    expect(code).toBe(1);
    expect(err.trim().split("\n").at(-1)).toBe(MESSAGES.rateLimited);
  });

  it("404 (API switched off) prints a friendly message", async () => {
    const { code, err } = await cli(["login"]);
    expect(code).toBe(1);
    expect(err).toContain(MESSAGES.unavailable);
  });

  it("a network error prints a friendly message without a stack trace", async () => {
    const { code, err } = await cli(["login"], { testApiBaseUrl: await deadUrl() });
    expect(code).toBe(1);
    expect(err).toContain("Could not reach Saltus");
    expect(err).not.toMatch(/\bat .+:\d+:\d+/); // no stack frames
  });

  it("Ctrl+C while waiting prints Cancelled.", async () => {
    api.routes.set("POST /api/v1/cli/device/start", START_OK);
    api.routes.set("POST /api/v1/cli/device/poll", pending);
    const controller = new AbortController();
    const { code, out } = await cli(["login"], {
      signal: controller.signal,
      sleep: (_ms, signal) => {
        controller.abort();
        return Promise.reject(signal.reason as Error);
      },
    });
    expect(code).toBe(130);
    expect(out).toContain(MESSAGES.cancelled);
  });

  it("--name sets the device name (trimmed to 100 characters)", async () => {
    api.routes.set("POST /api/v1/cli/device/start", START_OK);
    api.routes.set("POST /api/v1/cli/device/poll", { status: 200, body: { status: "denied" } });
    await cli(["login", "--name", `  ${"n".repeat(150)}  `]);
    const body = api.requests.find((r) => r.path.endsWith("/start"))?.body as { device_name: string };
    expect(body.device_name).toBe("n".repeat(100));
  });

  it("rejects unknown options", async () => {
    const { code, err } = await cli(["login", "--nope"]);
    expect(code).toBe(1);
    expect(err).toContain("Usage: saltus login");
  });

  it("when already logged in, says so and does not start a new login", async () => {
    await saveCredentials();
    api.routes.set("GET /api/v1/cli/me", { status: 200, body: ME });
    const { code, out } = await cli(["login"]);
    expect(code).toBe(0);
    expect(out).toContain("Already logged in as ada on test-box");
    expect(out).toContain(`${KEY_PREFIX}…`);
    expect(calls("POST /api/v1/cli/device/start")).toBe(0);
  });

  it("--force logs in again and revokes the old key", async () => {
    await saveCredentials(OLD_KEY);
    api.routes.set("POST /api/v1/cli/device/start", START_OK);
    api.routes.set("POST /api/v1/cli/device/poll", APPROVED);
    api.routes.set("GET /api/v1/cli/me", { status: 200, body: ME });
    api.routes.set("POST /api/v1/cli/logout", { status: 200, body: { revoked: true, id: 1 } });
    const { code } = await cli(["login", "--force"]);
    expect(code).toBe(0);
    expect((await store().load())?.key).toBe(KEY);
    expect(api.requests.find((r) => r.path.endsWith("/logout"))?.headers.authorization).toBe(`Bearer ${OLD_KEY}`);
  });
});

describe("whoami", () => {
  it("shows the account with a masked key", async () => {
    await saveCredentials();
    api.routes.set("GET /api/v1/cli/me", { status: 200, body: ME });
    const { code, out } = await cli(["whoami"]);
    expect(code).toBe(0);
    for (const text of ["ada", "ada@example.com", "pro", "test-box", `${KEY_PREFIX}…`]) expect(out).toContain(text);
  });

  it("401 deletes the stale credentials", async () => {
    await saveCredentials();
    api.routes.set("GET /api/v1/cli/me", { status: 401, body: { detail: "Could not validate credentials" } });
    const { code, err } = await cli(["whoami"]);
    expect(code).toBe(1);
    expect(err).toContain(MESSAGES.loginRevoked);
    expect(await store().load()).toBeNull();
  });

  it("403 explains the account problem and keeps credentials", async () => {
    await saveCredentials();
    api.routes.set("GET /api/v1/cli/me", { status: 403, body: { detail: "suspended" } });
    const { code, err } = await cli(["whoami"]);
    expect(code).toBe(1);
    expect(err).toContain(MESSAGES.forbidden);
    expect(await store().load()).not.toBeNull();
  });

  it("not logged in", async () => {
    const { code, err } = await cli(["whoami"]);
    expect(code).toBe(1);
    expect(err).toContain(MESSAGES.notLoggedIn);
    expect(api.requests).toHaveLength(0);
  });

  it("never sends a key saved for a different API", async () => {
    await saveCredentials(KEY, "https://other.example.com");
    const { code, err } = await cli(["whoami"]);
    expect(code).toBe(1);
    expect(err).toContain(MESSAGES.notLoggedIn);
    expect(api.requests).toHaveLength(0);
  });
});

describe("logout", () => {
  it("revokes on the server and deletes local credentials", async () => {
    await saveCredentials();
    api.routes.set("POST /api/v1/cli/logout", { status: 200, body: { revoked: true, id: 7 } });
    const { code, out, err } = await cli(["logout"]);
    expect(code).toBe(0);
    expect(out).toContain(MESSAGES.loggedOut);
    expect(err).not.toContain("revoke");
    expect(api.requests.at(-1)?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(await store().load()).toBeNull();
  });

  it("server down: still deletes local credentials, says so, exits 0", async () => {
    await saveCredentials(KEY, new URL(await deadUrl()).origin);
    const dead = (await store().load())?.api_base_url ?? "";
    const { code, out, err } = await cli(["logout"], { testApiBaseUrl: dead });
    expect(code).toBe(0);
    expect(out).toContain(MESSAGES.loggedOut);
    expect(err).toContain("Could not reach Saltus");
    expect(err).toContain("Settings → Computers");
    expect(await store().load()).toBeNull();
  });

  it("not logged in", async () => {
    const { code, out } = await cli(["logout"]);
    expect(code).toBe(0);
    expect(out).toContain("Not logged in.");
  });
});

describe("status", () => {
  it("shows logged-out state without internal details", async () => {
    const { code, out } = await cli(["status"]);
    expect(code).toBe(0);
    expect(out).toContain("no (run saltus login)");
    expect(out).toMatch(/Custom server/);
    expect(out).not.toMatch(/^API\s/m);
    expect(out).not.toContain("Coming soon");
    expect(api.requests).toHaveLength(0); // status works offline
  });

  it("shows the masked key when logged in", async () => {
    await saveCredentials();
    const { out } = await cli(["status"]);
    expect(out).toMatch(/Logged in\s+yes/);
    expect(out).not.toContain(KEY_PREFIX);
    expect(out).not.toContain("slt_cli_");
  });
});

describe("SALTUS_API_URL", () => {
  it("rejects http://", async () => {
    const { code, err } = await cli(["status"], { testApiBaseUrl: undefined, env: { SALTUS_API_URL: "http://preview.example.com" } });
    expect(code).toBe(1);
    expect(err).toContain("must start with https://");
  });

  it("accepts https:// and warns on every command", async () => {
    for (const argv of [["status"], ["--version"], ["help"]]) {
      const { code, out, err } = await cli(argv, { testApiBaseUrl: undefined, env: { SALTUS_API_URL: "https://preview.example.com/" } });
      expect(code).toBe(0);
      expect(err).toContain("Using a non-default Saltus API: https://preview.example.com");
      if (argv[0] === "status") expect(out).not.toContain("https://preview.example.com  (non-default)");
    }
  });

  it("rejects URLs with paths or credentials", async () => {
    for (const value of ["https://user:pw@preview.example.com", "https://preview.example.com/api", "nonsense"]) {
      const { code } = await cli(["status"], { testApiBaseUrl: undefined, env: { SALTUS_API_URL: value } });
      expect(code).toBe(1);
    }
  });

  it("uses the production API with no warning by default", async () => {
    const { err, out } = await cli(["status"], { testApiBaseUrl: undefined, env: {} });
    expect(err).toBe("");
    expect(out).not.toContain(API_BASE_URL);
    expect(out).not.toContain("non-default");
  });
});

describe("redirects", () => {
  it("never sends the Authorization header to another host (redirects are not followed)", async () => {
    const other = await startFakeApi({ "GET /api/v1/cli/me": { status: 200, body: ME } });
    try {
      const otherHost = other.url.replace("127.0.0.1", "localhost");
      api.routes.set("GET /api/v1/cli/me", { status: 307, headers: { Location: `${otherHost}/api/v1/cli/me` } });
      await saveCredentials();
      const { code, err } = await cli(["whoami"]);
      expect(code).toBe(1);
      expect(err).toContain("unexpected redirect");
      expect(other.requests).toHaveLength(0);
    } finally {
      await other.close();
    }
  });
});

describe("credential store", () => {
  it("uses the per-user config folder on each OS", () => {
    expect(configDirFor("win32", { APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "C:\\Users\\u")).toBe("C:\\Users\\u\\AppData\\Roaming\\saltus");
    expect(configDirFor("darwin", {}, "/Users/u")).toBe("/Users/u/Library/Application Support/saltus");
    expect(configDirFor("linux", { XDG_CONFIG_HOME: "/x/cfg" }, "/home/u")).toBe("/x/cfg/saltus");
    expect(configDirFor("linux", {}, "/home/u")).toBe("/home/u/.config/saltus");
    expect(configDirFor("linux", { XDG_CONFIG_HOME: "relative" }, "/home/u")).toBe("/home/u/.config/saltus");
  });

  it("masks keys as prefix + …, never more", () => {
    expect(maskKey({ key: KEY, key_prefix: KEY_PREFIX })).toBe(`${KEY_PREFIX}…`);
    expect(maskKey({ key: KEY, key_prefix: KEY })).toBe(`${KEY.slice(0, 8)}…`); // a "prefix" that is the whole key
    expect(maskKey({ key: KEY, key_prefix: "nope" })).toBe(`${KEY.slice(0, 8)}…`);
  });

  it("treats a corrupt credentials file as logged out", async () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, "credentials.json"), "{not json");
    expect(await store().load()).toBeNull();
    const ok: Credentials = { key: KEY, key_prefix: KEY_PREFIX, api_base_url: api.url, created_at: "x" };
    await store().save(ok);
    expect(await store().load()).toEqual(ok);
  });
});
