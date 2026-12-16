import { mkdirSync, readdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { CredentialStore } from "../src/auth/store.js";
import { run, type Io } from "../src/cli.js";
import { findRepos, resolvePromptFolder } from "../src/git/index.js";
import { findReposInFolders } from "../src/git/repos.js";
import { WRAPPED_YEAR } from "../src/wrapped/allowlist.js";
import { startFakeApi, type FakeApi } from "./helpers/fakeApi.js";
import { commit, createSandbox, git, initRepo, type Sandbox } from "./helpers/fixture.js";

const email = "dev@example.com";
const apiPath = "/api/v1/cli";
const add = /^Add another folder\? \(y\/N\): $/;
const first = /^Folder to scan \[/;
const another = /^Folder to scan: $/;
const picker = /^Which repositories\?/;
const card = /^Get your full card/;
const wrapped = ["wrapped", "--email", email];

let box: Sandbox;
let home: string;
let work: string;
let personal: string;
let empty: string;
let alpha: string;
let beta: string;
let worktree: string;
let depthRoot: string;
let configDir: string;
let api: FakeApi;
const runCommand = vi.fn(() => Promise.resolve({ code: 0, stdout: "", stderr: "" }));
let configCount = 0;

beforeAll(() => {
  box = createSandbox();
  home = path.join(box.root, "home");
  work = path.join(home, "Work Projects");
  personal = path.join(box.root, "Personal Projects");
  empty = path.join(box.root, "empty");
  mkdirSync(empty);
  alpha = initRepo(path.join(work, "alpha"));
  beta = initRepo(path.join(personal, "beta"));
  for (const repo of [alpha, beta]) {
    commit(repo, { email, date: WRAPPED_YEAR + "-11-20T12:00:00Z", message: "feat: local fixture\n" });
  }
  worktree = path.join(box.root, "worktrees", "alpha-linked");
  git(alpha, ["worktree", "add", "-q", "-b", "linked", worktree]);
  git(personal, ["clone", "-q", alpha, path.join(box.root, "independent-clone")]);
  git(alpha, ["remote", "add", "origin", "https://example.invalid/alpha.git"]);
  git(path.join(box.root, "independent-clone"), ["remote", "set-url", "origin", "https://example.invalid/alpha.git"]);

  depthRoot = path.join(box.root, "depth");
  for (const depth of [4, 5, 6, 7, 8, 9]) {
    initRepo(path.join(depthRoot, "branch-" + depth, ...Array<string>(depth - 2).fill("level"), "repo-" + depth));
  }
  initRepo(path.join(depthRoot, ".hidden", "hidden-repo"));
  initRepo(path.join(depthRoot, "node_modules", "dependency"));
  const outer = initRepo(path.join(depthRoot, "outer"));
  initRepo(path.join(outer, "nested"));
  symlinkSync(depthRoot, path.join(depthRoot, "loop"), process.platform === "win32" ? "junction" : "dir");
}, 60_000);

afterAll(() => box.cleanup());

beforeEach(async () => {
  configDir = path.join(box.root, "config-" + String(configCount++));
  runCommand.mockClear();
  api = await startFakeApi({
    ["GET " + apiPath + "/me"]: { status: 200, body: { username: "tester", email, plan: "pro" } },
    ["POST " + apiPath + "/repos"]: (req) => ({ status: 200, body: req.body }),
    ["GET " + apiPath + "/emails"]: { status: 200, body: { emails: [{ email, verified: true }] } },
  });
});

afterEach(async () => {
  await api.close();
});

async function loginFixture() {
  const key = ["slt", "cli", "FixtureKeyABCDEF123456789"].join("_");
  await new CredentialStore(configDir).save({ key, key_prefix: key.slice(0, 12), api_base_url: api.url, created_at: "fixture" });
}

async function cli(
  args: string[],
  replies: [RegExp, string | null][],
  options: { interactive?: boolean; abortOnProgress?: boolean } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const controller = new AbortController();
  const io: Io = {
    out: (line) => {
      out.push(line);
      if (options.abortOnProgress && line === "Looking for git repositories...") controller.abort();
    },
    err: (line) => err.push(line),
    interactive: options.interactive ?? true,
  };
  const queue = [...replies];
  const code = await run(args, io, {
    env: {},
    configDir,
    homeDir: home,
    testApiBaseUrl: api.url,
    now: () => Date.parse(WRAPPED_YEAR + "-12-01T12:00:00Z"),
    openUrl: () => Promise.resolve(false),
    runCommand,
    signal: controller.signal,
    ask: async (question) => {
      asked.push(question);
      const reply = queue.shift();
      expect(reply?.[0].test(question), question).toBe(true);
      if (reply?.[1] === null) {
        controller.abort();
        controller.signal.throwIfAborted();
      }
      return reply?.[1] ?? "";
    },
  });
  expect(queue).toEqual([]);
  return { code, out: out.join("\n"), err: err.join("\n"), asked };
}

it("defaults the first folder to home and Enter finishes folder selection", async () => {
  const result = await cli(wrapped, [[first, ""], [add, ""], [picker, ""], [card, "n"]]);
  expect(result.code).toBe(0);
  expect(result.asked[0]).toBe("Folder to scan [" + home + "]: ");
  expect(result.out).toContain("Found 1 repository:");
  expect(result.out).not.toContain(beta);
});

it("accepts repeated additions, validates confirmations, retries invalid paths and keeps valid folders", async () => {
  const missing = path.join(home, "missing");
  const result = await cli(wrapped, [
    [first, empty], [add, "maybe"], [add, "YES"], [another, missing], [another, "~/Work Projects"],
    [add, "y"], [another, personal], [add, "NO"], [picker, ""], [card, "n"],
  ]);
  expect(result.code).toBe(0);
  expect(result.err).toContain("Please answer y or n.");
  expect(result.err).toContain("There is no folder at " + missing + ". Try again.");
  expect(result.out).toContain("Looking for git repositories...\nFound 2 repositories across 3 folders.");
  expect(result.out).toContain(alpha);
  expect(result.out).toContain(beta);
  expect(result.out).toMatch(/Commits\s+2\b/);
});

it("deduplicates repeated folders entered interactively", async () => {
  const result = await cli(wrapped, [[first, work], [add, "Y"], [another, work], [add, "no"], [picker, ""], [card, "n"]]);
  expect(result.code).toBe(0);
  expect(result.out).toContain("Found 1 repository:");
  expect(result.out).not.toContain("across");
});

it("reports when all selected folders are empty", async () => {
  const other = path.join(empty, "other");
  mkdirSync(other);
  const result = await cli(wrapped, [[first, empty], [add, "yes"], [another, other], [add, "n"]]);
  expect(result.code).toBe(1);
  expect(result.out).toContain("No git repositories found across 2 selected folders (searched 7 levels down).");
  expect(api.requests).toEqual([]);
});

it("finds repositories at depths four through seven and excludes depths eight and nine", async () => {
  expect((await findRepos(depthRoot)).map((repo) => repo.name)).toEqual(["repo-4", "repo-5", "repo-6", "repo-7", "outer"]);
});

it("combines overlapping roots without losing results within the deeper root's budget", async () => {
  const child = path.join(depthRoot, "branch-8");
  const { repos } = await findReposInFolders([depthRoot, child]);
  expect(repos.map((repo) => repo.name)).toEqual(["repo-4", "repo-5", "repo-6", "repo-7", "outer", "repo-8"]);
});

it("folds worktrees across roots and keeps independent clones that share a remote", async () => {
  const clone = path.join(box.root, "independent-clone");
  const { repos } = await findReposInFolders([worktree, work, clone]);
  expect(repos.map((repo) => repo.path)).toEqual([alpha, clone]);
});

it("resolves Windows drive paths, paths with spaces, and home-relative answers", () => {
  const winHome = "C:\\Users\\developer";
  expect(resolvePromptFolder("D:\\Client Work", winHome, winHome, "win32")).toBe("D:\\Client Work");
  expect(resolvePromptFolder("~\\Work Projects", winHome, winHome, "win32")).toBe(winHome + "\\Work Projects");
  expect(resolvePromptFolder("Work Projects", winHome, winHome, "win32")).toBe(winHome + "\\Work Projects");
});

it("folds casing variants of the same folder on Windows", async () => {
  if (process.platform !== "win32") return;
  const { repos, roots } = await findReposInFolders([work, work.toUpperCase()]);
  expect(roots).toEqual([work]);
  expect(repos.map((repo) => repo.path)).toEqual([alpha]);
});

it("Wrapped scans every explicit folder without folder prompts in non-interactive mode", async () => {
  const result = await cli([...wrapped, work, personal], [], { interactive: false });
  expect(result.code).toBe(0);
  expect(result.asked).toEqual([]);
  expect(result.out).toMatch(/Commits\s+2\b/);
});

it.each([["connect", "git"], ["repos", "add"]])("%s %s passes both discovered repositories to the picker", async (...args) => {
  await loginFixture();
  const result = await cli(args, [
    [first, work], [add, "y"], [another, personal], [add, "n"], [picker, "2"],
    [/^Label for .*beta/, ""], [/untick/, ""], [/^Upload them/, "n"],
  ]);
  expect(result.code).toBe(0);
  expect(result.out).toContain("Found 2 repositories across 2 folders.");
  expect(result.out).toContain(alpha);
  expect(result.out).toContain(beta);
  const posts = api.requests.filter((request) => request.method === "POST");
  expect(posts.map((request) => request.path)).toEqual([apiPath + "/repos"]);
  expect(posts[0]?.body).toMatchObject({ label: "beta" });
  expect(JSON.stringify(posts)).not.toContain("Personal Projects");
});

it("Connect with explicit folders goes straight to its existing repository picker", async () => {
  await loginFixture();
  const result = await cli(["connect", "git", work, personal], [[picker, null]]);
  expect(result.code).toBe(130);
  expect(result.asked).toHaveLength(1);
  expect(api.requests).toEqual([]);
});

it("cancels either flow before making changes, including when discovery starts", async () => {
  await loginFixture();
  const previous = readdirSync(configDir);
  const connected = await cli(["connect", "git"], [[first, work], [add, "y"], [another, null]]);
  const cardResult = await cli(wrapped, [[first, work], [add, ""]], { abortOnProgress: true });
  const scanningConnect = await cli(["connect", "git"], [[first, work], [add, ""]], { abortOnProgress: true });
  expect([connected.code, cardResult.code, scanningConnect.code]).toEqual([130, 130, 130]);
  expect(cardResult.out).not.toContain("Found");
  expect(scanningConnect.out).not.toContain("Found");
  expect(api.requests).toEqual([]);
  expect(readdirSync(configDir)).toEqual(previous);
  expect(runCommand).not.toHaveBeenCalled();
});
