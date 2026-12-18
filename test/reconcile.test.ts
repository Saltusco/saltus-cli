// The website controls repos and the laptop follows (GET /repos on sync, repos list and status),
// the connect git label check, renaming on the upload screen, and the status Notes row.
// Throwaway git repos, a local fake API and a temporary config folder only.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CredentialStore } from "../src/auth/store.js";
import { run, type Io } from "../src/cli.js";
import type { Deps } from "../src/deps.js";
import { NOTES_EXCLUDE_CLI, NOTES_INCLUDE_CLI, RENAME_OR_UPLOAD } from "../src/sync/commands.js";
import { removedLine } from "../src/sync/reconcile.js";
import { emptyState, StateStore, type RepoState, type SyncState } from "../src/sync/state.js";
import { startFakeApi, type FakeApi, type Route } from "./helpers/fakeApi.js";
import { commit, createSandbox, initRepo, type Sandbox } from "./helpers/fixture.js";

const KEY = ["slt", "cli", "Rec0ncileK3yAbCdEfGhIjKlM"].join("_");
const KEY_PREFIX = KEY.slice(0, 12);
const ME = "me@example.com";
const NOW = Date.parse("2026-12-01T12:00:00Z");
const API = "/api/v1/cli";
const ALPHA_KEY = "a".repeat(22);
const BETA_KEY = "b".repeat(22);

let box: Sandbox;
let alpha: string;
let beta: string;
let fresh: string;
let configDir: string;
let api: FakeApi;

beforeAll(() => {
  box = createSandbox();
  alpha = initRepo(path.join(box.root, "code", "alpha"));
  commit(alpha, { email: ME, date: "2026-11-20T10:00:00+00:00", message: "feat: alpha secret message\n" });
  beta = initRepo(path.join(box.root, "code", "beta"));
  commit(beta, { email: ME, date: "2026-11-21T10:00:00+00:00", message: "feat: beta work\n" });
  fresh = initRepo(path.join(box.root, "fresh", "proj"));
  commit(fresh, { email: ME, date: "2026-11-22T10:00:00+00:00", message: "feat: fresh\n" });
}, 60_000);

afterAll(() => box.cleanup());

function repo(key: string, label: string, dir: string): RepoState {
  return { repo_key: key, label, path: dir, host: "none", private: false, import_from: "2026-10-02", sent: [], skipped: [], rejected: {} };
}

/** GET /repos answering with these server-side repos. */
function serverRepos(list: { repo_key: string; label: string; private?: boolean }[]): Route {
  return { status: 200, body: { repos: list.map((r) => ({ private: false, commit_count: 0, ...r })) } };
}

beforeEach(async () => {
  configDir = mkdtempSync(path.join(tmpdir(), "saltus cfg é-"));
  api = await startFakeApi({
    [`GET ${API}/me`]: { status: 200, body: { username: "ada", email: ME, plan: "pro", key: { device_name: "Work laptop", key_prefix: KEY_PREFIX } } },
    [`POST ${API}/repos`]: (req) => ({ status: 200, body: req.body }),
    [`GET ${API}/emails`]: { status: 200, body: { emails: [{ email: ME, verified: true, source: "account" }] } },
    [`POST ${API}/commits`]: (req) => ({
      status: 200,
      body: { accepted: (req.body as { commits: unknown[] }).commits.length, duplicates: 0, rejected: [] },
    }),
    [`GET ${API}/status`]: {
      status: 200,
      body: { repo_count: 2, commit_count: 0, journal_count: 0, last_upload_at: null, notes_include_cli: false },
    },
  });
  await new CredentialStore(configDir).save({ key: KEY, key_prefix: KEY_PREFIX, api_base_url: api.url, created_at: "x" });
});

afterEach(async () => {
  await api.close();
  rmSync(configDir, { recursive: true, force: true });
});

async function connected(extra: Partial<SyncState> = {}): Promise<void> {
  const st = { ...emptyState(api.url), repos: [repo(ALPHA_KEY, "alpha", alpha), repo(BETA_KEY, "beta", beta)], emails: [ME], ...extra };
  await new StateStore(configDir).save(st);
}

function state(): SyncState {
  return JSON.parse(readFileSync(path.join(configDir, "sync.json"), "utf8")) as SyncState;
}

function posted(route: string): unknown[] {
  return api.requests.filter((r) => `${r.method} ${r.path}` === route).map((r) => r.body);
}

async function cli(argv: string[], answers: [RegExp, string][] = [], extra: Partial<Deps> = {}) {
  let out = "";
  let err = "";
  const asked: string[] = [];
  const queue = [...answers];
  const io: Io = { out: (t) => (out += t + "\n"), err: (t) => (err += t + "\n"), interactive: false };
  const fakeNode = path.join(configDir, "node-stand-in");
  writeFileSync(fakeNode, "");
  const code = await run(argv, io, {
    env: {},
    configDir,
    testApiBaseUrl: api.url,
    now: () => NOW,
    timeoutMs: 5_000,
    openUrl: () => Promise.resolve(false),
    platform: "darwin",
    homeDir: configDir,
    nodePath: fakeNode,
    cliPath: fakeNode,
    runCommand: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
    ask: (question) => {
      asked.push(question);
      const i = queue.findIndex(([pattern]) => pattern.test(question));
      if (i < 0) return Promise.reject(new Error(`Unexpected question: ${question}`));
      return Promise.resolve(queue.splice(i, 1)[0]?.[1] ?? "");
    },
    ...extra,
  });
  expect(out + err).not.toContain(KEY_PREFIX);
  expect(queue).toEqual([]); // every scripted answer was used
  return { code, out, err, asked };
}

const count = (text: string, part: string): number => text.split(part).length - 1;

describe("sync follows saltusco.com", () => {
  it("a label changed on the website is used here", async () => {
    await connected();
    api.routes.set(`GET ${API}/repos`, serverRepos([{ repo_key: ALPHA_KEY, label: "Parser\u0007" }, { repo_key: BETA_KEY, label: "beta" }]));
    const r = await cli(["sync"]);
    expect(r.code).toBe(0);
    expect(state().repos.map((x) => x.label)).toEqual(["Parser", "beta"]);
  });

  it("private mode changed on the website: that repo's messages stop being sent", async () => {
    await connected();
    api.routes.set(`GET ${API}/repos`, serverRepos([{ repo_key: ALPHA_KEY, label: "alpha", private: true }, { repo_key: BETA_KEY, label: "beta" }]));
    const r = await cli(["sync"]);
    expect(r.code).toBe(0);
    expect(state().repos.find((x) => x.repo_key === ALPHA_KEY)?.private).toBe(true);
    const bodies = posted(`POST ${API}/commits`) as { repo_key: string; commits: { message?: string }[] }[];
    const sentAlpha = bodies.find((b) => b.repo_key === ALPHA_KEY);
    expect(sentAlpha?.commits).toHaveLength(1);
    expect(sentAlpha?.commits[0]).not.toHaveProperty("message");
    expect(JSON.stringify(bodies)).not.toContain("alpha secret message");
    expect(JSON.stringify(bodies)).toContain("feat: beta work");
  });

  it("private turned off on the website is followed too", async () => {
    await connected({ repos: [{ ...repo(ALPHA_KEY, "alpha", alpha), private: true }] });
    api.routes.set(`GET ${API}/repos`, serverRepos([{ repo_key: ALPHA_KEY, label: "alpha", private: false }]));
    await cli(["sync"]);
    expect(state().repos[0]?.private).toBe(false);
  });

  it("a repo removed on the website stops syncing, is never re-registered, and is mentioned once", async () => {
    await connected({
      journal_queue: [{ client_id: "c1", text: "offline note", written_at: "2026-11-30T10:00:00Z", repo_key: BETA_KEY, tags: [], private: false }],
    });
    api.routes.set(`POST ${API}/journal`, { status: 201, body: { id: 1 } });
    api.routes.set(`GET ${API}/repos`, serverRepos([{ repo_key: ALPHA_KEY, label: "alpha" }]));
    const r = await cli(["sync"]);
    expect(r.code).toBe(0);
    expect(count(r.err, removedLine("beta"))).toBe(1);
    expect(removedLine("beta")).toBe("beta was removed on saltusco.com, so it's no longer synced. Run saltus connect git to add it again.");
    expect(posted(`POST ${API}/repos`)).toEqual([]); // never registered again
    const keys = (posted(`POST ${API}/commits`) as { repo_key: string }[]).map((b) => b.repo_key);
    expect(keys).toEqual([ALPHA_KEY]);
    expect(state().repos.map((x) => x.label)).toEqual(["alpha"]);
    expect(state().removed_notices).toEqual([]);

    const again = await cli(["sync"]);
    expect(again.err).not.toContain("was removed");
    expect(posted(`POST ${API}/repos`)).toEqual([]);
  });

  it("offline journal entries for a removed repo keep their text but lose the repo link", async () => {
    await connected({
      journal_queue: [{ client_id: "c1", text: "offline note", written_at: "2026-11-30T10:00:00Z", repo_key: BETA_KEY, tags: [], private: false }],
    });
    api.routes.set(`GET ${API}/repos`, serverRepos([{ repo_key: ALPHA_KEY, label: "alpha" }]));
    // Journal not enabled yet (404): the entry stays queued, so we can look at it after the reconcile.
    await cli(["sync"]);
    expect(state().journal_queue).toEqual([{ client_id: "c1", text: "offline note", written_at: "2026-11-30T10:00:00Z", tags: [], private: false }]);
  });

  it("a quiet (scheduled) sync prints nothing; the next command that shows repos mentions it once", async () => {
    await connected();
    api.routes.set(`GET ${API}/repos`, serverRepos([{ repo_key: ALPHA_KEY, label: "alpha" }]));
    const quiet = await cli(["sync", "--quiet"]);
    expect(quiet.code).toBe(0);
    expect(quiet.out).toBe("");
    expect(quiet.err).not.toContain("was removed");
    expect(state().repos.map((x) => x.label)).toEqual(["alpha"]);
    expect(state().removed_notices).toEqual(["beta"]);

    const status = await cli(["status"]);
    expect(count(status.err, removedLine("beta"))).toBe(1);
    expect((await cli(["status"])).err).not.toContain("was removed");
  });

  it("a 404 for a repo's commits is checked against GET /repos: removed there, so dropped here, not re-registered", async () => {
    await connected();
    // Listed when the sync starts, gone by the time its commits are sent.
    api.routes.set(`GET ${API}/repos`, [
      serverRepos([{ repo_key: ALPHA_KEY, label: "alpha" }, { repo_key: BETA_KEY, label: "beta" }]) as { status: number },
      serverRepos([{ repo_key: BETA_KEY, label: "beta" }]) as { status: number },
    ]);
    api.routes.set(`POST ${API}/commits`, (req) => {
      const body = req.body as { repo_key: string; commits: unknown[] };
      return body.repo_key === ALPHA_KEY
        ? { status: 404, body: { detail: "Unknown repo" } }
        : { status: 200, body: { accepted: body.commits.length, duplicates: 0, rejected: [] } };
    });
    const r = await cli(["sync"]);
    expect(r.code).toBe(0);
    expect(count(r.err, removedLine("alpha"))).toBe(1);
    expect(r.out).toContain("Sent 1 commit.");
    expect(posted(`POST ${API}/repos`)).toEqual([]);
    expect(state().repos.map((x) => x.label)).toEqual(["beta"]);
  });

  it("a 404 for commits while the repo is still listed: commit sync unavailable, nothing re-registered or dropped", async () => {
    await connected();
    api.routes.set(`GET ${API}/repos`, serverRepos([{ repo_key: ALPHA_KEY, label: "alpha" }, { repo_key: BETA_KEY, label: "beta" }]));
    api.routes.set(`POST ${API}/commits`, { status: 404, body: { detail: "Not Found" } });
    const r = await cli(["sync"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Commit sync isn't available for your account yet.");
    expect(posted(`POST ${API}/repos`)).toEqual([]);
    expect(state().repos).toHaveLength(2);
  });

  it("if GET /repos isn't available (404), nothing is removed", async () => {
    await connected();
    const r = await cli(["sync"]);
    expect(r.code).toBe(0);
    expect(state().repos).toHaveLength(2);
    expect(r.err).not.toContain("was removed");
  });

  it("a revoked login on GET /repos stops the sync before anything is sent", async () => {
    await connected();
    api.routes.set(`GET ${API}/repos`, { status: 401, body: { detail: "Could not validate credentials" } });
    const r = await cli(["sync"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Your login has expired or was revoked.");
    expect(posted(`POST ${API}/commits`)).toEqual([]);
    expect(state().repos).toHaveLength(2);
  });
});

describe("repos list and status follow saltusco.com", () => {
  it("repos list shows the website's labels and private mode, and drops removed repos with one line", async () => {
    await connected();
    api.routes.set(`GET ${API}/repos`, serverRepos([{ repo_key: ALPHA_KEY, label: "parser", private: true }]));
    const r = await cli(["repos", "list"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^ {2}parser\s+0 commits on Saltus\s+\(none, private\)/m);
    expect(r.out).not.toMatch(/^ {2}beta/m);
    expect(count(r.err, removedLine("beta"))).toBe(1);
    expect((await cli(["repos", "list"])).err).not.toContain("was removed");
  });

  it("repos list with every repo removed says none are connected", async () => {
    await connected();
    api.routes.set(`GET ${API}/repos`, serverRepos([]));
    const r = await cli(["repos", "list"]);
    expect(r.out).toContain("No repositories are connected. Run: saltus connect git");
    expect(count(r.err, "was removed on saltusco.com")).toBe(2);
  });

  it("status shows the website's labels", async () => {
    await connected();
    api.routes.set(`GET ${API}/repos`, serverRepos([{ repo_key: ALPHA_KEY, label: "parser" }]));
    const r = await cli(["status"]);
    expect(r.out).toMatch(/^Repos\s+parser$/m);
    expect(count(r.err, removedLine("beta"))).toBe(1);
  });
});

describe("repos rename", () => {
  it("a 404 from Saltus means it was removed on saltusco.com: dropped here, not renamed, mentioned once", async () => {
    await connected({
      journal_queue: [{ client_id: "c1", text: "offline note", written_at: "2026-11-30T10:00:00Z", repo_key: BETA_KEY, tags: [], private: false }],
    });
    // No PATCH route for beta: the fake API answers 404.
    const r = await cli(["repos", "rename", "beta", "work"]);
    expect(r.code).toBe(1);
    expect(count(r.err, removedLine("beta"))).toBe(1);
    expect(r.out).not.toContain("Renamed");
    expect(posted(`PATCH ${API}/repos/${BETA_KEY}`)).toEqual([{ label: "work" }]);
    expect(posted(`POST ${API}/repos`)).toEqual([]); // never registered again
    expect(state().repos.map((x) => x.label)).toEqual(["alpha"]);
    expect(state().removed_notices).toEqual([]);
    expect(state().journal_queue[0]).not.toHaveProperty("repo_key");

    // Shown once: the next command that lists repos doesn't repeat it.
    expect((await cli(["status"])).err).not.toContain("was removed");
  });

  it("a 200 still renames on Saltus and here", async () => {
    await connected();
    api.routes.set(`PATCH ${API}/repos/${BETA_KEY}`, { status: 200, body: {} });
    const r = await cli(["repos", "rename", "beta", "work"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Renamed "beta" to "work".');
    expect(state().repos.map((x) => x.label)).toEqual(["alpha", "work"]);
  });
});

describe("status Notes row", () => {
  it("follows notes_include_cli", async () => {
    api.routes.set(`GET ${API}/status`, {
      status: 200,
      body: { repo_count: 0, commit_count: 0, journal_count: 0, last_upload_at: null, notes_include_cli: true },
    });
    const yes = await cli(["status"]);
    expect(yes.out.split("\n").filter((l) => l.startsWith("Notes"))).toEqual([expect.stringMatching(/^Notes\s+Your CLI commits are in your notes\.$/)]);
    expect(NOTES_INCLUDE_CLI).toBe("Your CLI commits are in your notes.");

    api.routes.set(`GET ${API}/status`, {
      status: 200,
      body: { repo_count: 0, commit_count: 0, journal_count: 0, last_upload_at: null, notes_include_cli: false },
    });
    const no = await cli(["status"]);
    expect(no.out).toMatch(/^Notes\s+CLI commits are excluded from notes\.$/m);
    expect(NOTES_EXCLUDE_CLI).toContain("are excluded from notes");
  });
});

describe("connect git label check", () => {
  beforeEach(async () => { await connected({repos:[repo(ALPHA_KEY, "proj", alpha)]}); });
  const untick = [/Press Enter to confirm, or type 1 to untick/, ""] as [RegExp, string];

  it("a label of just y/yes/n/no is checked; no asks for the label again", async () => {
    const r = await cli(
      ["connect", "git", path.dirname(fresh)],
      [
        [/Choose 1/, ""], [/Choose a unique Saltus display name for .*proj/, "YES"],
        [/^Use 'YES' as the label for proj\? \(y\/N\) $/, "n"],
        [/Choose a unique Saltus display name for .*proj/, "n"],
        [/^Use 'n' as the label for proj\? \(y\/N\) $/, ""], // default is no
        [/Choose a unique Saltus display name for .*proj/, "newname"],
        untick,
        [/Upload them\?/, "n"],
      ],
    );
    expect(r.code).toBe(0);
    expect(r.asked.filter((q) => q.startsWith("Choose a unique Saltus display name for"))).toHaveLength(3);
    expect(posted(`POST ${API}/repos`)).toEqual([expect.objectContaining({ label: "newname" })]);
  });

  it("yes keeps it", async () => {
    const r = await cli(
      ["connect", "git", path.dirname(fresh)],
      [[/Choose 1/, ""], [/Choose a unique Saltus display name for .*proj/, "y"], [/^Use 'y' as the label for proj\?/, "y"], untick, [/Upload them\?/, "n"]],
    );
    expect(r.code).toBe(0);
    expect(posted(`POST ${API}/repos`)).toEqual([expect.objectContaining({ label: "y" })]);
  });

  it("other labels aren't questioned", async () => {
    const r = await cli(["connect", "git", path.dirname(fresh)], [[/Choose 1/, ""], [/Choose a unique Saltus display name for .*proj/, "yesterday"], untick, [/Upload them\?/, "n"]]);
    expect(r.asked.some((q) => q.startsWith("Use '"))).toBe(false);
    expect(posted(`POST ${API}/repos`)).toEqual([expect.objectContaining({ label: "yesterday" })]);
  });
});

describe("connect git upload screen", () => {
  const untick = [/Press Enter to confirm, or type 1 to untick/, ""] as [RegExp, string];

  it("offers renaming by number before Y/n; a rename is saved on Saltus and here, then Enter uploads", async () => {
    // Saltus accepts a label change for the repo once it is registered.
    api.routes.set(`POST ${API}/repos`, (req) => {
      api.routes.set(`PATCH ${API}/repos/${(req.body as { repo_key: string }).repo_key}`, { status: 200, body: {} });
      return { status: 200, body: req.body };
    });
    const r = await cli(
      ["connect", "git", path.dirname(fresh)],
      [
        [/Choose 1/, ""],
        untick,
        [/Upload them\?/, "1"],
        [/^New label for proj \(press Enter to keep it\): $/, "my project"],
        [/Upload them\?/, ""],
      ],
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain(RENAME_OR_UPLOAD);
    expect(RENAME_OR_UPLOAD).toBe("Type a repo's number to rename it, or press Enter to upload.");
    // The list, the offer, then the question; shown again after the rename.
    expect(r.out).toMatch(/ 1\. {2}proj\s+1 commit\nType a repo's number to rename it/);
    expect(r.out).toMatch(/Renamed "proj" to "my project"\.\n\s+1\. {2}my project\s+1 commit/);
    const key = state().repos[0]?.repo_key ?? "";
    expect(posted(`PATCH ${API}/repos/${key}`)).toEqual([{ label: "my project" }]);
    expect(state().repos[0]?.label).toBe("my project");
    expect(r.out).toContain("Sent 1 commit.");
  });

  it("a wrong number asks again; n still skips the import", async () => {
    const r = await cli(["connect", "git", path.dirname(fresh)], [[/Choose 1/, ""], untick, [/Upload them\?/, "7"], [/Upload them\?/, "n"]]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("Type a repo's number (1 to 1) to rename it, y to upload or n to skip.");
    expect(r.out).toContain("Not imported.");
    expect(posted(`POST ${API}/commits`)).toEqual([]);
  });

  it("a failed rename keeps the old label and the screen", async () => {
    api.routes.set(`POST ${API}/repos`, (req) => {
      api.routes.set(`PATCH ${API}/repos/${(req.body as { repo_key: string }).repo_key}`, { status: 400, body: { detail: "That label is taken." } });
      return { status: 200, body: req.body };
    });
    const r = await cli(
      ["connect", "git", path.dirname(fresh)],
      [[/Choose 1/, ""], untick, [/Upload them\?/, "1"], [/New label for proj/, "other"], [/Upload them\?/, "n"]],
    );
    expect(r.code).toBe(0);
    expect(r.err).toContain("Saltus refused the request: That label is taken.");
    expect(state().repos[0]?.label).toBe("proj");
  });
});
