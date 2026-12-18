// saltus notes / stats / tools against a local fake API, with a temporary config folder.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CredentialStore } from "../src/auth/store.js";
import { run, type Io } from "../src/cli.js";
import type { Deps } from "../src/deps.js";
import { CLI_NOT_COUNTED, localDay, NOT_AVAILABLE, parseDay, parseNotesArgs, parseStatsArgs, safeUrl } from "../src/info.js";
import { emptyState, StateStore } from "../src/sync/state.js";
import { deadUrl, startFakeApi, type FakeApi } from "./helpers/fakeApi.js";

// Built from pieces so no key-shaped literal exists in the repository (see .gitleaks.toml).
const KEY = ["slt", "cli", "Inf0T3stK3yAbCdEfGhIjKlMn"].join("_");
const KEY_PREFIX = KEY.slice(0, 12);
const NOW = Date.parse("2026-12-01T12:00:00Z");
const API = "/api/v1/cli";

let configDir: string;
let api: FakeApi;

beforeEach(async () => {
  configDir = mkdtempSync(path.join(tmpdir(), "saltus cfg é-"));
  api = await startFakeApi();
  await new CredentialStore(configDir).save({ key: KEY, key_prefix: KEY_PREFIX, api_base_url: api.url, created_at: "x" });
});

afterEach(async () => {
  await api.close();
  rmSync(configDir, { recursive: true, force: true });
});

async function cli(argv: string[], extra: Partial<Deps> = {}) {
  let out = "";
  let err = "";
  const io: Io = { out: (t) => (out += t + "\n"), err: (t) => (err += t + "\n"), interactive: false };
  const code = await run(argv, io, {
    env: {},
    configDir,
    testApiBaseUrl: api.url,
    now: () => NOW,
    timeoutMs: 5_000,
    openUrl: () => Promise.resolve(false),
    ...extra,
  });
  // No part of the key is ever printed.
  expect(out + err).not.toContain(KEY_PREFIX);
  return { code, out, err };
}

function gets(): string[] {
  return api.requests.filter((r) => r.method === "GET").map((r) => r.path);
}

async function withCliRepo(): Promise<void> {
  const st = emptyState(api.url);
  st.repos.push({
    repo_key: "k".repeat(22),
    label: "alpha",
    path: configDir,
    host: "none",
    private: false,
    import_from: "2026-10-02",
    sent: [],
    skipped: [],
    rejected: {},
  });
  await new StateStore(configDir).save(st);
}

describe("saltus notes", () => {
  it("asks for 10 by default and prints period, kind and title with each link, newest first", async () => {
    api.routes.set(`GET ${API}/notes?limit=10`, {
      status: 200,
      body: {
        notes: [
          { id: 1, kind: "weekly", period_start: "2026-11-16", period_end: "2026-11-22", title: "Older week", created_at: "2026-11-23T08:00:00Z", url: "https://product.saltusco.com/notes/1" },
          { id: 3, kind: "daily", period_start: "2026-11-30", period_end: "2026-11-30", title: "Newest day\u0007", created_at: "2026-12-01T06:00:00Z", url: "https://product.saltusco.com/notes/3" },
          { id: 2, kind: "weekly", period_start: "2026-11-23", period_end: "2026-11-29", title: "Last week", created_at: "2026-11-30T08:00:00Z", url: "javascript:alert(1)" },
        ],
      },
    });
    const r = await cli(["notes"]);
    expect(r.code).toBe(0);
    expect(gets()).toEqual([`${API}/notes?limit=10`]);
    const lines = r.out.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ {2}2026-11-30\s+daily\s+Newest day$/); // a single day; control characters removed
    expect(lines[1]?.trim()).toBe("https://product.saltusco.com/notes/3");
    expect(lines[2]).toMatch(/^ {2}2026-11-23 to 2026-11-29\s+weekly\s+Last week$/);
    expect(lines[3]).toMatch(/^ {2}2026-11-16 to 2026-11-22\s+weekly\s+Older week$/); // no link for a javascript: URL
    expect(lines[4]?.trim()).toBe("https://product.saltusco.com/notes/1");
    expect(r.out).not.toContain("javascript");
    expect(r.out).not.toContain("\u0007");
  });

  it("--limit N asks for N (at most 50); anything else is a usage error with no request", async () => {
    api.routes.set(`GET ${API}/notes?limit=5`, { status: 200, body: { notes: [] } });
    const r = await cli(["notes", "--limit", "5"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("No notes yet.");
    expect(gets()).toEqual([`${API}/notes?limit=5`]);
    for (const bad of [["--limit", "51"], ["--limit", "0"], ["--limit", "x"], ["extra"]]) {
      const b = await cli(["notes", ...bad]);
      expect(b.code).toBe(1);
      expect(b.err).toContain("Usage: saltus notes [--limit N]");
    }
    expect(gets()).toHaveLength(1);
    expect(parseNotesArgs(["--limit", "50"])).toBe(50);
    expect(parseNotesArgs([])).toBe(10);
  });

  it("404 says Not available yet", async () => {
    const r = await cli(["notes"]);
    expect(r.code).toBe(1);
    expect(r.err.trim().split("\n").at(-1)).toBe(NOT_AVAILABLE);
  });

  it("network errors say Saltus can't be reached, like elsewhere", async () => {
    const dead = await deadUrl();
    await new CredentialStore(configDir).save({ key: KEY, key_prefix: KEY_PREFIX, api_base_url: dead, created_at: "x" });
    const r = await cli(["notes"], { testApiBaseUrl: dead });
    expect(r.code).toBe(1);
    expect(r.err).toContain("Could not reach Saltus. Check your internet connection and try again.");
  });

  it("401 removes the dead login and says so", async () => {
    api.routes.set(`GET ${API}/notes?limit=10`, { status: 401, body: { detail: "Could not validate credentials" } });
    const r = await cli(["notes"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Your login has expired or was revoked. Run saltus login.");
    expect(existsSync(path.join(configDir, "credentials.json"))).toBe(false);
  });

  it("not logged in: says so, no request", async () => {
    await new CredentialStore(configDir).clear();
    const r = await cli(["notes"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Not logged in. Run saltus login.");
    expect(api.requests).toHaveLength(0);
  });

  it("only plain http(s) links are printed", () => {
    expect(safeUrl("https://product.saltusco.com/notes/1")).toBe("https://product.saltusco.com/notes/1");
    expect(safeUrl("javascript:alert(1)")).toBeNull();
    expect(safeUrl("https://user:pw@example.com/")).toBeNull();
    expect(safeUrl(42)).toBeNull();
  });
});

describe("saltus stats", () => {
  const today = localDay(NOW);
  const weekAgo = localDay(NOW, -6);
  const body = { from: weekAgo, to: today, commits: 42, pull_requests: 3, active_repos: 4, streak_days: 5, includes_cli: true };

  it("defaults to the last 7 days and prints a small table", async () => {
    api.routes.set(`GET ${API}/stats?from=${weekAgo}&to=${today}`, { status: 200, body });
    const r = await cli(["stats"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Stats from ${weekAgo} to ${today}`);
    expect(r.out).toMatch(/^ {2}Commits\s+42$/m);
    expect(r.out).toMatch(/^ {2}Pull requests\s+3$/m);
    expect(r.out).toMatch(/^ {2}Active repos\s+4$/m);
    expect(r.out).toMatch(/^ {2}Streak\s+5 days$/m);
    const column = new Set(r.out.split("\n").filter((l) => l.startsWith("  ")).map((l) => /^ {2}\S.*?\s{2,}/.exec(l)?.[0].length));
    expect(column.size).toBe(1);
    expect(r.out).not.toContain(CLI_NOT_COUNTED);
  });

  it("--week, --month, --from and --to pick the days asked for", async () => {
    const month = localDay(NOW, -29);
    for (const route of [`${weekAgo}&to=${today}`, `${month}&to=${today}`, `2026-11-01&to=2026-11-30`, `2026-11-24&to=2026-11-30`]) {
      api.routes.set(`GET ${API}/stats?from=${route}`, { status: 200, body: { ...body, includes_cli: true } });
    }
    expect((await cli(["stats", "--week"])).code).toBe(0);
    expect((await cli(["stats", "--month"])).code).toBe(0);
    expect((await cli(["stats", "--from", "2026-11-01", "--to", "2026-11-30"])).code).toBe(0);
    expect((await cli(["stats", "--to", "2026-11-30"])).code).toBe(0);
    expect(gets()).toEqual([
      `${API}/stats?from=${weekAgo}&to=${today}`,
      `${API}/stats?from=${month}&to=${today}`,
      `${API}/stats?from=2026-11-01&to=2026-11-30`,
      `${API}/stats?from=2026-11-24&to=2026-11-30`,
    ]);
  });

  it("refuses bad dates and mixed options without a request", async () => {
    expect((await cli(["stats", "--from", "2026-02-30"])).err).toContain("--from must be a date");
    expect((await cli(["stats", "--to", "tomorrow"])).err).toContain("--to must be a date");
    expect((await cli(["stats", "--from", "2026-12-01", "--to", "2026-11-01"])).err).toContain("--from must be on or before --to");
    expect((await cli(["stats", "--week", "--from", "2026-11-01"])).err).toContain("Usage: saltus stats");
    expect((await cli(["stats", "--week", "--month"])).code).toBe(1);
    expect(api.requests).toHaveLength(0);
    expect(parseDay("2026-02-28")).toBe("2026-02-28");
    expect(parseDay("2026-13-01")).toBeNull();
    expect(parseStatsArgs(["--month"], NOW)).toEqual({ from: localDay(NOW, -29), to: today });
  });

  it("when CLI commits aren't counted and you have CLI repos, says so in one line", async () => {
    api.routes.set(`GET ${API}/stats?from=${weekAgo}&to=${today}`, { status: 200, body: { ...body, includes_cli: false } });
    expect((await cli(["stats"])).out).not.toContain(CLI_NOT_COUNTED); // no CLI repos yet
    await withCliRepo();
    const r = await cli(["stats"]);
    expect(r.out.split(CLI_NOT_COUNTED).length - 1).toBe(1);
  });

  it("404 says Not available yet", async () => {
    const r = await cli(["stats"]);
    expect(r.code).toBe(1);
    expect(r.err.trim().split("\n").at(-1)).toBe(NOT_AVAILABLE);
  });
});

describe("saltus tools", () => {
  it("prints GitHub, the CLI and the computers, never a key", async () => {
    api.routes.set(`GET ${API}/tools`, {
      status: 200,
      body: {
        github: { connected: true, account: "ada", repos: 12 },
        cli: { repos: 2, last_upload_at: "2026-12-01T11:00:00Z" },
        computers: [
          { name: "Work laptop", last_used_at: "2026-12-01T11:30:00Z", this_computer: true, key_prefix: KEY_PREFIX },
          { name: "Home\u0007", last_used_at: null, this_computer: false, key: KEY },
        ],
      },
    });
    const r = await cli(["tools"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^GitHub\s+connected as ada, 12 repos$/m);
    expect(r.out).toMatch(/^Local Git\s+2 repos, last upload \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/m);
    expect(r.out).toContain("Computers:");
    expect(r.out).toMatch(/^ {2}Work laptop\s+last used \d{4}-\d{2}-\d{2} \d{2}:\d{2} {2}\(this computer\)$/m);
    expect(r.out).toMatch(/^ {2}Home\s+last used never$/m);
    expect(r.out).not.toContain(KEY);
    expect(r.out).not.toContain("\u0007");
  });

  it("GitHub not connected, no computers", async () => {
    api.routes.set(`GET ${API}/tools`, {
      status: 200,
      body: { github: { connected: false, account: null, repos: 0 }, cli: { repos: 0, last_upload_at: null }, computers: [] },
    });
    const r = await cli(["tools"]);
    expect(r.out).toMatch(/^GitHub\s+not connected/m);
    expect(r.out).toMatch(/^Local Git\s+0 repos, last upload never$/m);
    expect(r.out).toContain("Computers: none");
  });

  it("404 says Not available yet; extra arguments are a usage error", async () => {
    const r = await cli(["tools"]);
    expect(r.code).toBe(1);
    expect(r.err.trim().split("\n").at(-1)).toBe(NOT_AVAILABLE);
    expect((await cli(["tools", "extra"])).err).toContain("Usage: saltus tools");
  });
});
