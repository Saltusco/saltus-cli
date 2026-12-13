// Commit sync end to end: real throwaway git repos, a local fake API behind a proxy that
// can go offline, a temporary config folder and scripted answers. No real network.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CredentialStore, defaultConfigDir } from "../src/auth/store.js";
import { run, type Io } from "../src/cli.js";
import type { Deps } from "../src/deps.js";
import { BACKGROUND_ENV, backgroundSyncDue, maybeStartBackgroundSync } from "../src/sync/background.js";
import { extensionCounts, hostFromUrl } from "../src/sync/collect.js";
import { HOURLY_ON_MESSAGE } from "../src/sync/commands.js";
import { batches, MAX_BATCH } from "../src/sync/engine.js";
import { emptyState, StateStore, type SyncState } from "../src/sync/state.js";
import { startFakeApi, type FakeApi, type RecordedRequest } from "./helpers/fakeApi.js";
import { commit, createSandbox, git, initRepo, merge, type Sandbox } from "./helpers/fixture.js";
import { startProxy, type SwitchableProxy } from "./helpers/switchableProxy.js";

// Built from pieces so no key-shaped literal exists in the repository (see .gitleaks.toml).
const KEY = ["slt", "cli", "Sync7estK3yAbCdEfGhIjKlMnOp"].join("_");
const ME = "me@example.com";
const UNVERIFIED = "me2@example.com";
const OTHER = "other@example.com";
const NOW = Date.parse("2026-12-01T12:00:00Z");
const API = "/api/v1/cli";
const REPO_KEY = /^[A-Za-z0-9_-]{22}$/;

let box: Sandbox;
let alpha: string;
let beta: string;
let configDir: string;
let api: FakeApi;
let proxy: SwitchableProxy;
const sha: Record<string, string> = {};
const osCalls: string[][] = [];

/** Answers keyed by a piece of the question; each answer is used once, in order. */
type Script = [RegExp, string][];

interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  readonly asked: string[];
}

async function cli(argv: string[], script: Script = [], extra: Partial<Deps> = {}): Promise<Run> {
  let out = "";
  let err = "";
  const asked: string[] = [];
  const queue = [...script];
  const io: Io = { out: (t) => (out += t + "\n"), err: (t) => (err += t + "\n"), interactive: false };
  const deps: Partial<Deps> = {
    env: {},
    configDir,
    testApiBaseUrl: proxy.url,
    now: () => NOW,
    hostname: () => "test-box",
    timeoutMs: 5_000,
    openUrl: () => Promise.resolve(false),
    // The hourly schedule: a mocked macOS LaunchAgent under the temp folder. No real OS command runs.
    platform: "darwin",
    homeDir: configDir,
    nodePath: process.execPath,
    cliPath: path.join(configDir, "credentials.json"), // any existing file stands in for dist/index.js
    runCommand: (file, args) => {
      osCalls.push([file, ...args]);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
    ask: (question) => {
      asked.push(question);
      const i = queue.findIndex(([pattern]) => pattern.test(question));
      if (i < 0) return Promise.reject(new Error(`Unexpected question: ${question}`));
      const [answer] = queue.splice(i, 1);
      return Promise.resolve(answer?.[1] ?? "");
    },
    ...extra,
  };
  const code = await run(argv, io, deps);
  // The key, absolute paths and remote URLs never appear in what is sent, and the key never in output.
  expect(out + err).not.toContain(KEY);
  return { code, out, err, asked };
}

function state(): SyncState {
  return JSON.parse(readFileSync(path.join(configDir, "sync.json"), "utf8")) as SyncState;
}

function sent(route: string): RecordedRequest[] {
  return api.requests.filter((r) => `${r.method} ${r.path}` === route);
}

interface SentCommit {
  sha: string;
  authored_at: string;
  author_email: string;
  message?: string;
  files_changed: number;
  lines_added: number;
  lines_removed: number;
  extensions: Record<string, number>;
  coauthor_emails: string[];
}

function commitsSent(): (SentCommit & { repo_key: string })[] {
  return sent(`POST ${API}/commits`).flatMap((r) => {
    const body = r.body as { repo_key: string; commits: SentCommit[] };
    return body.commits.map((c) => ({ ...c, repo_key: body.repo_key }));
  });
}

beforeAll(async () => {
  box = createSandbox();
  alpha = initRepo(path.join(box.root, "code", "alpha"));
  git(alpha, ["config", "user.email", ME]);
  sha.old = commit(alpha, { email: ME, date: "2026-08-01T10:00:00+00:00", message: "chore: older than 60 days\n" });
  sha.parser = commit(alpha, {
    email: ME,
    date: "2026-11-10T23:30:00-05:00",
    message: "feat: add parser\n\nCo-authored-by: Bob <bob@example.com>\nCo-authored-by: Me <me@example.com>\n",
    files: { "src/a.ts": "a\nb\n", "src/b.ts": "c\n", "README.md": "hi\n" },
  });
  sha.other = commit(alpha, { email: OTHER, date: "2026-11-11T10:00:00+00:00", message: "fix: someone else\n" });
  sha.unverified = commit(alpha, { email: UNVERIFIED, date: "2026-11-12T10:00:00+00:00", message: "fix: from my other email\n" });
  sha.bot = commit(alpha, {
    email: "49699333+dependabot[bot]@users.noreply.github.com",
    name: "dependabot[bot]",
    date: "2026-11-12T11:00:00+00:00",
    message: "chore(deps): bump\n",
  });
  git(alpha, ["checkout", "-q", "-b", "feature"]);
  sha.feature = commit(alpha, { email: ME, date: "2026-11-13T09:15:00+09:00", message: "refactor: tidy parser\n" });
  git(alpha, ["checkout", "-q", "main"]);
  sha.merge = merge(alpha, "feature", "2026-11-14T12:00:00+00:00");

  // beta is a clone of alpha (same SHAs, sent once) plus one commit of its own.
  beta = path.join(box.root, "code", "beta");
  git(box.root, ["clone", "-q", alpha, beta]);
  sha.beta = commit(beta, { email: ME, date: "2026-11-15T09:00:00+01:00", message: "fix: work secret\n", files: { "x.py": "x\n" } });

  configDir = mkdtempSync(path.join(tmpdir(), "saltus cfg é-"));
  api = await startFakeApi({
    [`GET ${API}/me`]: { status: 200, body: { username: "ada", email: ME, plan: "pro", key: { device_name: "test-box" } } },
    [`POST ${API}/repos`]: (req) => ({ status: 200, body: { ...(req.body as object), commit_count: 0 } }),
    [`GET ${API}/emails`]: {
      status: 200,
      body: {
        emails: [
          { email: ME, verified: true, source: "account" },
          { email: UNVERIFIED, verified: false, source: "commit_email" },
        ],
      },
    },
    [`POST ${API}/emails`]: { status: 200, body: { status: "code_sent" } },
    [`POST ${API}/emails/confirm`]: { status: 422, body: { detail: "That code is wrong or expired." } },
    [`POST ${API}/commits`]: (req) => ({
      status: 200,
      body: { accepted: (req.body as { commits: unknown[] }).commits.length, duplicates: 0, rejected: [] },
    }),
    [`GET ${API}/status`]: {
      status: 200,
      body: { repo_count: 2, commit_count: 3, journal_count: 0, last_upload_at: "2026-12-01T12:00:00Z", notes_include_cli: true },
    },
  });
  proxy = await startProxy(api.url);
  await new CredentialStore(configDir).save({ key: KEY, key_prefix: KEY.slice(0, 12), api_base_url: proxy.url, created_at: "x" });
}, 120_000);

afterAll(async () => {
  await proxy.close();
  await api.close();
  rmSync(configDir, { recursive: true, force: true });
  box.cleanup();
});

describe("connect git", () => {
  it("needs a terminal (or scripted answers)", async () => {
    let err = "";
    const io: Io = { out: () => undefined, err: (t) => (err += t), interactive: false };
    const code = await run(["connect", "git"], io, { configDir, testApiBaseUrl: proxy.url, env: {} });
    expect(code).toBe(1);
    expect(err).toContain("interactive terminal");
  });

  it("connects repos, verifies emails, imports the last 60 days and saves the auto-sync choice", async () => {
    const r = await cli(
      ["connect", "git", path.join(box.root, "code")],
      [
        [/Which repositories\?/, ""], // Enter alone: no default, asked again
        [/Which repositories\?/, "all"],
        [/Label for .*alpha/, ""], // default: the folder name
        [/Label for .*beta/, "work"],
        [/Type numbers to tick/, UNVERIFIED], // tick my other email too
        [/Type numbers to tick/, ""],
        [/Code for me2@example.com/, "000000"], // wrong code
        [/Code for me2@example.com/, ""], // skip
        [/Upload them\?/, ""],
      ],
    );
    expect(r.out).toMatch(/Found 2 repositories:\s+1\. alpha\s+2\. beta/);
    expect(r.err).toContain("Type the numbers of the repositories to connect (1 to 2), or all.");
    expect(r.asked.filter((q) => /Which repositories/.test(q))).toHaveLength(2);
    expect(r.asked.some((q) => /every hour/i.test(q))).toBe(false); // hourly sync is not a question
    expect(r.err).toContain("That code is wrong or expired.");
    expect(r.code).toBe(0);

    // The privacy line, once, with no question attached.
    expect(r.out.split("Commit messages are used to write your notes.").length - 1).toBe(1);
    expect(r.out).toContain("Run: saltus private on <repo>");
    expect(r.out).toContain(HOURLY_ON_MESSAGE);
    expect(osCalls.at(-1)?.slice(0, 2)).toEqual(["/bin/launchctl", "bootstrap"]);
    expect(r.out).toContain(`Commits from ${UNVERIFIED} won't be sent (not verified).`);

    // Repos are registered by random key, label and host only.
    const repos = sent(`POST ${API}/repos`).map((q) => q.body as Record<string, unknown>);
    expect(repos).toHaveLength(2);
    expect(repos.map((b) => b.label)).toEqual(["alpha", "work"]);
    expect(repos.map((b) => b.host)).toEqual(["none", "other"]);
    for (const b of repos) {
      expect(b.repo_key).toMatch(REPO_KEY);
      expect(Object.keys(b).sort()).toEqual(["host", "label", "private", "repo_key"]);
    }

    // Email verification was started for the unverified pick only.
    expect(sent(`POST ${API}/emails`).map((q) => q.body)).toEqual([{ email: UNVERIFIED }]);

    // The import: my commits from the last 60 days, merges and bots skipped, a shared SHA sent once.
    const commits = commitsSent();
    expect(commits.map((c) => c.sha).sort()).toEqual([sha.parser, sha.feature, sha.beta].sort());
    expect(commits.every((c) => c.author_email === ME)).toBe(true); // never the unverified email
    const parser = commits.find((c) => c.sha === sha.parser);
    expect(parser).toEqual({
      repo_key: repos[0]?.repo_key,
      sha: sha.parser,
      authored_at: "2026-11-10T23:30:00-05:00", // author date, with its offset
      author_email: ME,
      message: "feat: add parser\n\nCo-authored-by: Bob <bob@example.com>\nCo-authored-by: Me <me@example.com>", // full message
      files_changed: 3,
      lines_added: 4,
      lines_removed: 0,
      extensions: { ".ts": 2, ".md": 1 },
      coauthor_emails: ["bob@example.com"],
    });
    expect(commits.find((c) => c.sha === sha.feature)?.authored_at).toBe("2026-11-13T09:15:00+09:00");

    const s = state();
    expect(s.emails).toEqual([ME]);
    expect(s.auto_sync).toBe(true);
    expect(s.repos.map((x) => x.label)).toEqual(["alpha", "work"]);
    expect(s.repos[0]?.import_from).toBe("2026-10-02");
    expect(s.last_sync_at).toBe(new Date(NOW).toISOString());
  });

  it("sends no absolute path, folder name the user didn't choose, remote URL or key in any body", () => {
    const bodies = JSON.stringify(api.requests.map((r) => r.body));
    for (const p of [box.root, box.root.replace(/\\/g, "/"), alpha, beta, "file:", "beta"]) expect(bodies).not.toContain(p);
    expect(bodies).not.toContain(KEY);
    for (const r of api.requests) expect(r.headers.authorization).toBe(`Bearer ${KEY}`);
  });
});

describe("sync", () => {
  it("sends nothing when nothing is new", async () => {
    const before = sent(`POST ${API}/commits`).length;
    const r = await cli(["sync"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Nothing new to send.");
    expect(sent(`POST ${API}/commits`)).toHaveLength(before);
  });

  it("tracks by SHA, not by date: a new commit with an older author date is still sent", async () => {
    sha.backdated = commit(alpha, { email: ME, date: "2026-10-20T08:00:00+02:00", message: "fix: backdated\n" });
    const before = commitsSent().length;
    const r = await cli(["sync"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Sent 1 commit.");
    expect(commitsSent().slice(before).map((c) => c.sha)).toEqual([sha.backdated]);
    expect(state().repos[0]?.sent).toContain(sha.backdated);
  });

  it("only sends emails Saltus says are verified, even if picked", async () => {
    api.routes.set(`GET ${API}/emails`, { status: 200, body: { emails: [{ email: ME, verified: false, source: "account" }] } });
    const next = commit(alpha, { email: ME, date: "2026-11-20T08:00:00+00:00", message: "feat: while unverified\n" });
    const before = commitsSent().length;
    await cli(["sync"]);
    expect(commitsSent()).toHaveLength(before);
    api.routes.set(`GET ${API}/emails`, { status: 200, body: { emails: [{ email: ME, verified: true, source: "account" }] } });
    await cli(["sync"]);
    expect(commitsSent().slice(before).map((c) => c.sha)).toEqual([next]);
  });

  it("shows a rejection reason once and never retries that commit", async () => {
    const bad = commit(alpha, { email: ME, date: "2026-11-21T08:00:00+00:00", message: "fix: odd date\n" });
    api.routes.set(`POST ${API}/commits`, { status: 200, body: { accepted: 0, duplicates: 0, rejected: [{ sha: bad, reason: "bad_date" }] } });
    const first = await cli(["sync"]);
    expect(first.err).toContain("1 commit was not accepted: the commit date is before 2005 or in the future.");
    expect(state().repos[0]?.rejected[bad]).toBe("bad_date");
    const before = sent(`POST ${API}/commits`).length;
    const second = await cli(["sync"]);
    expect(second.err).not.toContain("not accepted");
    expect(sent(`POST ${API}/commits`)).toHaveLength(before);
  });

  it("on 429 waits (Retry-After) and keeps the commits for later", async () => {
    const next = commit(alpha, { email: ME, date: "2026-11-22T08:00:00+00:00", message: "feat: later\n" });
    api.routes.set(`POST ${API}/commits`, { status: 429, body: { detail: "slow down" }, headers: { "Retry-After": "120" } });
    const r = await cli(["sync"]);
    expect(r.err).toContain("slow down");
    expect(state().rate_limited_until).toBe(new Date(NOW + 120_000).toISOString());
    const before = api.requests.length;
    const waiting = await cli(["sync"]);
    expect(waiting.out).toContain("Saltus asked the CLI to wait");
    expect(api.requests).toHaveLength(before); // nothing tried while waiting
    api.routes.set(`POST ${API}/commits`, (req) => ({
      status: 200,
      body: { accepted: (req.body as { commits: unknown[] }).commits.length, duplicates: 0, rejected: [] },
    }));
    const later = await cli(["sync"], [], { now: () => NOW + 121_000 });
    expect(later.out).toContain("Sent 1 commit.");
    expect(commitsSent().at(-1)?.sha).toBe(next);
  });

  it("offline: keeps everything for next time", async () => {
    const next = commit(alpha, { email: ME, date: "2026-11-23T08:00:00+00:00", message: "feat: offline\n" });
    proxy.offline = true;
    try {
      const r = await cli(["sync"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("Could not reach Saltus");
    } finally {
      proxy.offline = false;
    }
    expect(state().repos[0]?.sent).not.toContain(next);
    const r = await cli(["sync"]);
    expect(r.out).toContain("Sent 1 commit.");
    expect(state().repos[0]?.sent).toContain(next);
  });

  it("sends the full message (subject and body), line endings normalized, capped at 2000 characters", async () => {
    const multi = commit(alpha, {
      email: ME,
      date: "2026-11-23T09:00:00+00:00",
      message: "fix: login redirect\r\n\r\nThe callback dropped the state param.\r\nNow it is kept.\r\n",
    });
    const long = commit(alpha, { email: ME, date: "2026-11-23T10:00:00+00:00", message: `docs: long\n\n${"é".repeat(2500)}\n` });
    const before = commitsSent().length;
    await cli(["sync"]);
    const sentNow = commitsSent().slice(before);
    expect(sentNow.find((c) => c.sha === multi)?.message).toBe("fix: login redirect\n\nThe callback dropped the state param.\nNow it is kept.");
    const longMessage = sentNow.find((c) => c.sha === long)?.message ?? "";
    expect(Array.from(longMessage)).toHaveLength(2000);
    expect(longMessage.startsWith("docs: long\n\né")).toBe(true);
  });

  it("says once per repo when commits are skipped because the repo uses SHA-256", async () => {
    const repo = path.join(box.root, "code-sha256", "modern");
    mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-q", "--object-format=sha256", "-b", "main"]);
    commit(repo, { email: ME, date: "2026-11-23T11:00:00+00:00", message: "feat: one\n" });
    commit(repo, { email: ME, date: "2026-11-23T12:00:00+00:00", message: "feat: two\n" });
    const store = new StateStore(configDir);
    await store.update(proxy.url, (s) => {
      s.repos.push({ repo_key: "S".repeat(22), label: "modern", path: repo, host: "none", private: false, import_from: "2026-10-02", sent: [], skipped: [], rejected: {} });
    });
    try {
      const line = 'Skipped 2 commits in "modern": it uses SHA-256 commit ids, which Saltus doesn\'t accept yet.';
      const preview = await cli(["preview"]);
      expect(preview.out).toContain(line);
      const first = await cli(["sync"]);
      expect(first.err.split(line).length - 1).toBe(1);
      expect(commitsSent().some((c) => c.repo_key === "S".repeat(22))).toBe(false);
      const second = await cli(["sync"]);
      expect(second.err).not.toContain("SHA-256");
    } finally {
      await store.update(proxy.url, (s) => {
        s.repos = s.repos.filter((r) => r.label !== "modern");
      });
    }
  });

  it("--quiet prints nothing on success", async () => {
    commit(alpha, { email: ME, date: "2026-11-24T08:00:00+00:00", message: "feat: quiet\n" });
    const r = await cli(["sync", "--quiet"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
  });

  it("splits uploads into batches of at most 500 commits", () => {
    const many = Array.from({ length: 1201 }, (_, i) => ({
      sha: i.toString(16).padStart(40, "0"),
      authored_at: "2026-11-01T00:00:00+00:00",
      author_email: ME,
      files_changed: 1,
      lines_added: 1,
      lines_removed: 0,
      extensions: {},
      coauthor_emails: [],
    }));
    const sizes = batches("k".repeat(22), many).map((b) => b.length);
    expect(sizes).toEqual([MAX_BATCH, MAX_BATCH, 201]);
  });
});

describe("pause / resume", () => {
  it("a paused sync does nothing", async () => {
    commit(alpha, { email: ME, date: "2026-11-25T08:00:00+00:00", message: "feat: while paused\n" });
    expect((await cli(["pause"])).out).toContain("Sync paused.");
    const before = api.requests.length;
    const r = await cli(["sync"]);
    expect(r.out).toContain("Sync is paused.");
    expect(api.requests).toHaveLength(before);
    expect((await cli(["resume"])).out).toContain("Sync resumed.");
    expect((await cli(["sync"])).out).toContain("Sent 1 commit.");
  });
});

describe("private mode and preview", () => {
  it("private on warns, PATCHes, and then no messages are sent for that repo", async () => {
    const r = await cli(["private", "on", "work"], [[/Turn on private mode\?/, "y"]]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("the messages Saltus already stored for it will be cleared");
    const key = state().repos[1]?.repo_key ?? "";
    expect(sent(`PATCH ${API}/repos/${key}`).map((q) => q.body)).toEqual([{ private: true }]);
    expect(state().repos[1]?.private).toBe(true);

    commit(beta, { email: ME, date: "2026-11-26T08:00:00+00:00", message: "fix: secret client thing\n" });
    commit(alpha, { email: ME, date: "2026-11-26T09:00:00+00:00", message: "feat: public thing\n" });

    // preview: exactly what the next sync would send, and it sends nothing.
    const before = api.requests.length;
    const p = await cli(["preview"]);
    expect(api.requests).toHaveLength(before);
    expect(p.out).toContain("The next sync would send 2 commits:");
    expect(p.out).toMatch(/alpha\s+1 commit/);
    expect(p.out).toContain("feat: public thing");
    expect(p.out).toMatch(/work\s+1 commit\s+\(private: messages hidden\)/);
    expect(p.out).toContain("messages hidden");
    expect(p.out).not.toContain("secret client thing");

    await cli(["sync"]);
    const last = sent(`POST ${API}/commits`).slice(-2).map((q) => q.body as { repo_key: string; commits: SentCommit[] });
    const work = last.find((b) => b.repo_key === key);
    expect(work?.commits).toHaveLength(1);
    expect(work?.commits[0]).not.toHaveProperty("message");
    expect(JSON.stringify(api.requests.map((q) => q.body))).not.toContain("secret client thing");
  });

  it("private off needs no confirmation", async () => {
    const r = await cli(["private", "off", "work"]);
    expect(r.code).toBe(0);
    expect(state().repos[1]?.private).toBe(false);
  });

  it("without a terminal, private on needs --yes", async () => {
    let err = "";
    const io: Io = { out: () => undefined, err: (t) => (err += t), interactive: false };
    expect(await run(["private", "on", "alpha"], io, { configDir, testApiBaseUrl: proxy.url, env: {}, now: () => NOW })).toBe(1);
    expect(err).toContain("--yes");
  });
});

describe("repos and status", () => {
  it("lists, renames and shows status", async () => {
    // Saltus has the repos connected here (the website controls them; see reconcile.test.ts).
    api.routes.set(`GET ${API}/repos`, () => ({
      status: 200,
      body: { repos: existsSync(path.join(configDir, "sync.json")) ? state().repos.map((r) => ({ repo_key: r.repo_key, label: r.label, private: r.private })) : [] },
    }));
    const list = await cli(["repos", "list"]);
    expect(list.out).toMatch(/alpha[\s\S]*work/);

    api.routes.set(`PATCH ${API}/repos/${state().repos[0]?.repo_key ?? ""}`, { status: 200, body: {} });
    const rn = await cli(["repos", "rename", "alpha", "parser"]);
    expect(rn.code).toBe(0);
    expect(state().repos[0]?.label).toBe("parser");
    expect((await cli(["repos", "rename", "parser", "WORK"])).err).toContain("already used");

    commit(alpha, { email: ME, date: "2026-11-27T08:00:00+00:00", message: "feat: unsent\n" });
    const st = await cli(["status"]);
    expect(st.code).toBe(0);
    expect(st.out).toMatch(/Account\s+ada/);
    expect(st.out).toMatch(/Repos\s+parser, work/);
    expect(st.out).toMatch(/Unsent\s+1 commit/);
    expect(st.out).toMatch(/Sync\s+active/);
    expect(st.out).toMatch(/On Saltus\s+2 repos, 3 commits, 0 journal entries/);
    expect(st.out).toMatch(/CLI version\s+\d+\.\d+\.\d+/);
  });
});

describe("forget and remove", () => {
  it("forget <repo> asks you to type the label; a wrong answer deletes nothing", async () => {
    const r = await cli(["forget", "work"], [[/Type work to confirm/, "wrok"]]);
    expect(r.out).toContain("Nothing was deleted.");
    expect(api.requests.filter((q) => q.method === "DELETE")).toHaveLength(0);
    expect(state().repos).toHaveLength(2);
  });

  it("forget <repo> with the label typed deletes it on Saltus and here", async () => {
    const key = state().repos[1]?.repo_key ?? "";
    api.routes.set(`DELETE ${API}/repos/${key}`, { status: 200, body: { deleted_commits: 3 } });
    const r = await cli(["forget", "work"], [[/Type work to confirm/, "work"]]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Forgot "work" (3 commits deleted).');
    expect(sent(`DELETE ${API}/repos/${key}`)).toHaveLength(1);
    expect(state().repos.map((x) => x.label)).toEqual(["parser"]);
  });

  it("repos remove asks first", async () => {
    const key = state().repos[0]?.repo_key ?? "";
    api.routes.set(`DELETE ${API}/repos/${key}`, { status: 200, body: { deleted_commits: 9 } });
    const no = await cli(["repos", "remove", "parser"], [[/delete its synced commits/, ""]]);
    expect(no.out).toContain("Nothing was removed.");
    expect(sent(`DELETE ${API}/repos/${key}`)).toHaveLength(0);
  });

  it("forget --all needs 'forget all' typed, then deletes everything and clears local state", async () => {
    api.routes.set(`DELETE ${API}/data`, { status: 200, body: { deleted_repos: 1, deleted_commits: 9, deleted_entries: 0 } });
    const wrong = await cli(["forget", "--all"], [[/Type forget all/, "yes"]]);
    expect(wrong.out).toContain("Nothing was deleted.");
    expect(sent(`DELETE ${API}/data`)).toHaveLength(0);

    const r = await cli(["forget", "--all"], [[/Type forget all/, "forget all"]]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Deleted 1 repo, 9 commits and 0 journal entries.");
    expect(sent(`DELETE ${API}/data`)).toHaveLength(1);
    expect(existsSync(path.join(configDir, "sync.json"))).toBe(false);
    expect(existsSync(path.join(configDir, "credentials.json"))).toBe(true); // login kept
    expect(r.out).toContain("Hourly sync removed."); // forget --all also removes the schedule
    expect(existsSync(path.join(configDir, "schedule.json"))).toBe(false);
  });
});

describe("background sync trigger", () => {
  let dir: string;
  const ORIGIN = "https://saltus.example";

  function due(change: (s: SyncState) => void = () => undefined): SyncState {
    const s = emptyState(ORIGIN);
    s.repos.push({
      repo_key: "a".repeat(22),
      label: "x",
      path: "/nowhere",
      host: "none",
      private: false,
      import_from: "2026-10-01",
      sent: [],
      skipped: [],
      rejected: {},
    });
    s.last_sync_at = new Date(NOW - 2 * 3_600_000).toISOString();
    change(s);
    return s;
  }

  async function trigger(s: SyncState | null, argv = ["status"], env: NodeJS.ProcessEnv = {}): Promise<string[]> {
    dir = mkdtempSync(path.join(tmpdir(), "saltus bg é-"));
    try {
      await new CredentialStore(dir).save({ key: KEY, key_prefix: "x", api_base_url: ORIGIN, created_at: "x" });
      if (s) await new StateStore(dir).save(s);
      const started: string[] = [];
      await maybeStartBackgroundSync({
        argv,
        configDir: dir,
        apiOrigin: ORIGIN,
        env,
        now: NOW,
        script: "/cli/index.js",
        start: (script) => started.push(script),
      });
      if (started.length > 0) {
        // The launch is recorded, so the next command does not start another one.
        const after = await new StateStore(dir).read();
        expect(after?.last_attempt_at).toBe(new Date(NOW).toISOString());
      }
      return started;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("starts a detached sync after a command when the last sync was over an hour ago", async () => {
    expect(await trigger(due())).toEqual(["/cli/index.js"]);
    expect(await trigger(due((s) => (s.last_sync_at = null)))).toHaveLength(1);
  });

  it("does not fire when paused, recent, turned off, rate limited, or with nothing connected", async () => {
    expect(await trigger(due((s) => (s.paused = true)))).toEqual([]);
    expect(await trigger(due((s) => (s.last_sync_at = new Date(NOW - 30 * 60_000).toISOString())))).toEqual([]);
    expect(await trigger(due((s) => (s.last_attempt_at = new Date(NOW - 5 * 60_000).toISOString())))).toEqual([]);
    expect(await trigger(due((s) => (s.auto_sync = false)))).toEqual([]);
    expect(await trigger(due((s) => (s.rate_limited_until = new Date(NOW + 60_000).toISOString())))).toEqual([]);
    expect(await trigger(due((s) => (s.repos = []))) ).toEqual([]);
    expect(await trigger(null)).toEqual([]);
  });

  it("does not fire after sync, pause or help, or inside a background sync", async () => {
    for (const argv of [["sync"], ["pause"], ["help"], ["--version"], ["forget", "--all"]]) expect(await trigger(due(), argv)).toEqual([]);
    expect(await trigger(due(), ["status"], { [BACKGROUND_ENV]: "1" })).toEqual([]);
  });

  it("backgroundSyncDue matches the rules", () => {
    expect(backgroundSyncDue(due(), NOW)).toBe(true);
    expect(backgroundSyncDue(due((s) => (s.paused = true)), NOW)).toBe(false);
  });
});

describe("test isolation", () => {
  it("the default config folder is a temporary one, never the real one", () => {
    expect(defaultConfigDir()).toContain("saltus home");
    expect(defaultConfigDir().startsWith(tmpdir())).toBe(true);
  });
});

describe("helpers", () => {
  it("detects the host without keeping the URL", () => {
    expect(hostFromUrl("git@github.com:owner/repo.git")).toBe("github");
    expect(hostFromUrl("https://github.com/owner/repo")).toBe("github");
    expect(hostFromUrl("https://gitlab.example.org/x/y.git")).toBe("gitlab");
    expect(hostFromUrl("ssh://git@bitbucket.org/x/y.git")).toBe("bitbucket");
    expect(hostFromUrl("https://org@dev.azure.com/org/p/_git/r")).toBe("azure");
    expect(hostFromUrl("git@ssh.dev.azure.com:v3/org/p/r")).toBe("azure");
    expect(hostFromUrl("https://git.example.com/x.git")).toBe("other");
    expect(hostFromUrl("/srv/git/x.git")).toBe("other");
  });

  it("counts extensions, lowercased, at most 30", () => {
    expect(extensionCounts([{ path: "a/B.TS" }, { path: "c.ts" }, { path: "Makefile" }, { path: "x.md" }])).toEqual({ ".ts": 2, ".md": 1 });
    const many = Array.from({ length: 40 }, (_, i) => ({ path: `f.e${i}` }));
    expect(Object.keys(extensionCounts(many))).toHaveLength(30);
  });
});
