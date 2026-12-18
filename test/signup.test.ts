// `saltus signup` and the "Create a free account" choice in `saltus login`.
// Local fake API only. No real network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run, type Io } from "../src/cli.js";
import type { Deps } from "../src/deps.js";
import { startFakeApi, type FakeApi } from "./helpers/fakeApi.js";

const KEY = ["slt", "cli", "S1gnupT3stK3yAbCdEfGhIjKlMn"].join("_");
let configDir: string;
let api: FakeApi;
let opened: string[];

beforeEach(async () => {
  configDir = mkdtempSync(path.join(tmpdir(), "saltus signup-"));
  opened = [];
  api = await startFakeApi({
    "POST /api/v1/cli/browser/redeem": { status: 200, body: { status: "approved", key: KEY, key_prefix: KEY.slice(0, 12) } },
    "GET /api/v1/cli/me": { status: 200, body: { username: "ada", email: "ada@example.com", plan: "free", key: { device_name: "test-box" } } },
  });
});

afterEach(async () => {
  await api.close();
  rmSync(configDir, { recursive: true, force: true });
});

async function saltus(argv: string[], answers: string[], interactive = true): Promise<{ code: number; out: string; err: string; asked: string[] }> {
  let out = "";
  let err = "";
  const asked: string[] = [];
  const io: Io = { out: (t) => (out += t + "\n"), err: (t) => (err += t + "\n"), interactive, progress: () => undefined };
  const deps: Partial<Deps> = {
    env: {}, configDir, testApiBaseUrl: api.url, hostname: () => "test-box", now: () => 0, sleep: () => Promise.resolve(), timeoutMs: 5_000,
    openUrl: (url) => {
      opened.push(url);
      const params = new URLSearchParams(new URL(url).hash.slice(1));
      return fetch(`http://127.0.0.1:${params.get("port")}/saltus?ticket=${"a".repeat(43)}&state=${params.get("state")}`).then((r) => r.ok);
    },
    ask: (q) => {
      asked.push(q);
      const a = answers.shift();
      return a === undefined ? Promise.reject(new Error(`Unexpected question: ${q}`)) : Promise.resolve(a);
    },
  };
  const code = await run(argv, io, deps);
  expect(out + err).not.toContain(KEY);
  return { code, out, err, asked };
}

describe("saltus signup", () => {
  it("offers email, Google and GitHub; Google signs in through the browser", async () => {
    const { code, out } = await saltus(["signup"], ["2", "n"]);
    expect(code).toBe(0);
    expect(out).toContain("1. Create an account with email\n2. Continue with Google\n3. Continue with GitHub");
    expect(out).toContain("Google and GitHub sign you in if you already have an account.");
    expect(opened.some((u) => u.includes("/cli/signin#") && u.includes("google"))).toBe(true);
    expect(out).toContain("Logged in as ada");
  });

  it("email starts the create-an-account steps", async () => {
    const { asked } = await saltus(["signup"], ["1", ""]); // choose email, then cancel at the email prompt
    expect(asked).toContain("Email: ");
  });

  it("Enter cancels and changes nothing", async () => {
    const { code } = await saltus(["signup"], [""]);
    expect(code).toBe(0);
    expect(opened).toEqual([]);
  });

  it("needs an interactive terminal", async () => {
    const { code, err } = await saltus(["signup"], [], false);
    expect(code).toBe(1);
    expect(err).toContain("run saltus signup");
  });

  it("rejects sign-in flags", async () => {
    const { code, err } = await saltus(["signup", "--google"], []);
    expect(code).toBe(1);
    expect(err).toContain("Usage: saltus signup");
  });
});

describe("saltus login", () => {
  it("offers Create a free account as choice 4, which opens the new-account menu", async () => {
    const { code, out } = await saltus(["login"], ["4", "3", "n"]);
    expect(code).toBe(0);
    expect(out).toContain("4. Create a free account");
    expect(out).toContain("3. Continue with GitHub");
    expect(opened.some((u) => u.includes("/cli/signin#") && u.includes("github"))).toBe(true);
  });
});
