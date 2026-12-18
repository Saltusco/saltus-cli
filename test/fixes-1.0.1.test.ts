// 1.0.1 fixes: the folder prompt (home default, ~, relative to the default, full path in errors),
// git worktrees folded into their main repository, hourly sync offered again after login,
// the login URL without the code, and a cache-busting link after a replaced Wrapped card.
// Temp folders, a fake API and a mocked OS runner only.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROOF_MESSAGES } from "../src/wrapped/proofs.js";
import { CredentialStore } from "../src/auth/store.js";
import { run, type Io } from "../src/cli.js";
import { APP_BASE_URL } from "../src/config.js";
import type { Deps } from "../src/deps.js";
import { expandHome, findRepos, noFolderMessage, resolveArgFolder, resolvePromptFolder } from "../src/git/index.js";
import { HOURLY_ON_MESSAGE, RESTORE_HOURLY_HINT, RESTORE_HOURLY_QUESTION } from "../src/sync/commands.js";
import { readSchedule, type RunResult } from "../src/sync/schedule.js";
import { emptyState, StateStore, type SyncState } from "../src/sync/state.js";
import { WRAPPED_YEAR } from "../src/wrapped/allowlist.js";
import { cacheBusted } from "../src/wrapped/upload.js";
import { startFakeApi, type FakeApi } from "./helpers/fakeApi.js";
import { commit, createSandbox, git, initRepo, type Sandbox } from "./helpers/fixture.js";

const KEY = ["slt", "cli", "F1x3sT3stK3yAbCdEfGhIjKlMn"].join("_");
const KEY_PREFIX = KEY.slice(0, 12);
const ME = "me@example.com";
const API = "/api/v1/cli";
const USER_CODE = "WDJB-MJHT";
const SHARE = `${APP_BASE_URL}/wrapped/abc123`;
const NOW = Date.parse(`${WRAPPED_YEAR}-12-01T12:00:00Z`);

let box: Sandbox;
/** A stand-in home folder: home/code/only is a repo, home/code/only-wt is a worktree of it. */
let home: string;
let main: string;
let worktree: string;

beforeAll(() => {
  box = createSandbox();
  home = path.join(box.root, "home");
  main = initRepo(path.join(home, "code", "only"));
  commit(main, { email: ME, date: `${WRAPPED_YEAR}-03-02T10:00:00+00:00`, message: "feat: add login\n" });
  worktree = path.join(home, "code", "only-wt");
  git(main, ["worktree", "add", "-q", "-b", "feature", worktree]);
  commit(worktree, { email: ME, date: `${WRAPPED_YEAR}-03-03T10:00:00+00:00`, message: "fix: login bug\n" });
}, 60_000);

afterAll(() => box.cleanup());

let configDir: string;
let api: FakeApi;
let opened: string[];
let osCalls: string[][];

beforeEach(async () => {
  configDir = mkdtempSync(path.join(tmpdir(), "saltus cfg é-"));
  opened = [];
  osCalls = [];
  api = await startFakeApi({
    [`POST ${API}/device/start`]: {
      status: 200,
      body: { device_code: "dev-code", user_code: USER_CODE, interval: 1, expires_in: 600, verification_url: "https://evil.example.net/x" },
    },
    [`POST ${API}/device/poll`]: { status: 200, body: { status: "approved", key: KEY, key_prefix: KEY_PREFIX } },
    [`GET ${API}/me`]: { status: 200, body: { username: "ada", email: ME, plan: "pro", key: { device_name: "test-box" } } },
  });
});

afterEach(async () => {
  await api.close();
  rmSync(configDir, { recursive: true, force: true });
});

async function saveLogin(): Promise<void> {
  await new CredentialStore(configDir).save({ key: KEY, key_prefix: KEY_PREFIX, api_base_url: api.url, created_at: "x" });
}

interface Result {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  readonly asked: string[];
}

/**
 * Runs the CLI. `answers` are matched to questions in order; null means no terminal at all.
 * A question with no answer left cancels the command (like Ctrl+C), so a test can stop a flow midway.
 */
async function cli(argv: string[], answers: [RegExp, string][] | null, extra: Partial<Deps> = {}): Promise<Result> {
  let out = "";
  let err = "";
  const asked: string[] = [];
  const queue = [...(answers ?? [])];
  const controller = new AbortController();
  const io: Io = { out: (t) => (out += t + "\n"), err: (t) => (err += t + "\n"), interactive: answers !== null };
  const fakeNode = path.join(configDir, "node-stand-in");
  writeFileSync(fakeNode, "");
  const deps: Partial<Deps> = {
    env: {},
    configDir,
    testApiBaseUrl: api.url,
    hostname: () => "test-box",
    now: () => NOW,
    sleep: () => Promise.resolve(),
    timeoutMs: 5_000,
    openUrl: (url) => {
      opened.push(url);
      return Promise.resolve(true);
    },
    platform: "darwin",
    homeDir: home,
    nodePath: fakeNode,
    cliPath: fakeNode,
    runCommand: (file, args) => {
      osCalls.push([file, ...args]);
      return Promise.resolve<RunResult>({ code: 0, stdout: "", stderr: "" });
    },
    signal: controller.signal,
    ...(answers === null
      ? {}
      : {
          ask: (question: string) => {
            asked.push(question);
            const next = queue[0];
            if (!next || !next[0].test(question)) {
              controller.abort();
              return Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            }
            queue.shift();
            return Promise.resolve(next[1]);
          },
        }),
    ...extra,
  };
  const code = await run(argv, io, deps);
  expect(out + err).not.toContain(KEY); // the key never appears in output (only its masked prefix may)
  err = err.replace(/^Using a non-default Saltus API: .*\n/m, "");
  return { code, out, err, asked };
}

// ---------------------------------------------------------------- 1. folder prompt

describe("folder prompt: home default, ~, relative to the default", () => {
  it("expands ~ and ~/… everywhere, and ~\\… on Windows only", () => {
    expect(expandHome("~", "/home/ada", "linux")).toBe("/home/ada");
    expect(expandHome("~/code", "/home/ada", "linux")).toBe("/home/ada/code");
    expect(expandHome("~\\code", "/home/ada", "linux")).toBe("~\\code");
    expect(expandHome("~bob/code", "/home/ada", "linux")).toBe("~bob/code");
    expect(expandHome("~\\code", "C:\\Users\\ada", "win32")).toBe("C:\\Users\\ada\\code");
    expect(expandHome("~/code", "C:\\Users\\ada", "win32")).toBe("C:\\Users\\ada\\code");
  });

  it("resolves typed answers against the default shown, not the current folder", () => {
    const linux = (a: string): string => resolvePromptFolder(a, "/home/ada", "/home/ada", "linux");
    expect(linux("")).toBe("/home/ada");
    expect(linux("  ")).toBe("/home/ada");
    expect(linux("code")).toBe("/home/ada/code");
    expect(linux("code/../work")).toBe("/home/ada/work");
    expect(linux("~/code")).toBe("/home/ada/code");
    expect(linux("/srv/repos")).toBe("/srv/repos"); // absolute stays absolute

    const win = (a: string): string => resolvePromptFolder(a, "C:\\Users\\ada", "C:\\Users\\ada", "win32");
    expect(win("")).toBe("C:\\Users\\ada");
    expect(win("saltusco_project")).toBe("C:\\Users\\ada\\saltusco_project");
    expect(win("\\saltusco_project")).toBe("C:\\Users\\ada\\saltusco_project"); // not the drive root
    expect(win("/saltusco_project")).toBe("C:\\Users\\ada\\saltusco_project");
    expect(win("~\\code")).toBe("C:\\Users\\ada\\code");
    expect(win("D:\\work")).toBe("D:\\work");
    expect(win("\\\\server\\share\\code")).toBe("\\\\server\\share\\code");
  });

  it("folder arguments expand ~ and otherwise resolve against the current folder", () => {
    expect(resolveArgFolder("~/code", "/home/ada", "linux")).toBe("/home/ada/code");
    expect(resolveArgFolder("/srv", "/home/ada", "linux")).toBe("/srv");
    expect(resolveArgFolder("code", home)).toBe(path.resolve("code"));
  });

  it("Wrapped: the prompt shows the home folder, says the exact path tried, and resolves relative to home", async () => {
    const r = await cli(
      ["wrapped", "--email", ME],
      [
        [/^Folder to scan/, "nope"],
        [/^Folder to scan/, "code"],
        [/^Add another folder\?/, ""],
        [/^Which repositories/, ""],
        [/^Get your full card/, "n"],
      ],
    );
    expect(r.code).toBe(0);
    expect(r.asked[0]).toBe(`Folder to scan [${home}]: `);
    expect(r.err).toContain(noFolderMessage(path.join(home, "nope")));
    expect(r.out).toContain("Found 1 repository:");
    expect(r.out).toContain(`Your ${WRAPPED_YEAR} in commits`);
  });

  it("Wrapped: ~/… is the home folder (and ~\\… on Windows)", async () => {
    const typed = process.platform === "win32" ? "~\\code" : "~/code";
    const r = await cli(
      ["wrapped", "--email", ME],
      [
        [/^Folder to scan/, typed],
        [/^Add another folder\?/, ""],
        [/^Which repositories/, ""],
        [/^Get your full card/, "n"],
      ],
    );
    expect(r.code).toBe(0);
    // --email now asks for codes too; this fake server has no code endpoints,
    // so the CLI says so once and falls back (approved test edit, 1.1.1).
    expect(r.err).toBe(PROOF_MESSAGES.unavailable + "\n");
    expect(r.out).toContain("Found 1 repository:");
  });

  it("Wrapped: a folder argument that doesn't exist is reported with its full path", async () => {
    const r = await cli(["wrapped", "~/missing", "--email", ME], null);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`Not a folder: ${path.join(home, "missing")}`);
  });

  it("connect git: same prompt, same rules, and the worktree is not listed", async () => {
    await saveLogin();
    const r = await cli(["connect", "git"], [
      [/^Folder to scan/, "missing"],
      [/^Folder to scan/, ""],
      [/^Add another folder\?/, ""],
    ]);
    // After the folder is accepted, the next question (a label) cancels the run.
    expect(r.code).toBe(130);
    expect(r.asked[0]).toBe(`Folder to scan [${home}]: `);
    expect(r.err).toContain(noFolderMessage(path.join(home, "missing")));
    expect(r.out).toContain(`Found 1 repository: ${path.join("code", "only")}`);
    expect(r.out).not.toContain("only-wt");
  });
});

// ---------------------------------------------------------------- 2. worktrees

describe("git worktrees are folded into their main repository", () => {
  it("lists the main repository once when both are found", async () => {
    const repos = await findRepos(path.join(home, "code"));
    expect(repos.map((r) => r.path)).toEqual([main]);
    expect(repos[0]?.name).toBe("only");
  });

  it("scanning only the worktree gives its main repository", async () => {
    const repos = await findRepos(worktree);
    expect(repos).toHaveLength(1);
    expect(realpathSync.native(repos[0]?.path ?? "")).toBe(realpathSync.native(main));
  });

  it("ordinary separate clones are still listed separately", async () => {
    const parent = path.join(box.root, "two-clones");
    const a = initRepo(path.join(parent, "a"));
    commit(a, { email: ME, date: `${WRAPPED_YEAR}-04-01T10:00:00+00:00`, message: "feat: a\n" });
    git(parent, ["clone", "-q", a, path.join(parent, "b")]);
    const repos = await findRepos(parent);
    expect(repos.map((r) => r.name)).toEqual(["a", "b"]);
  });

  it("Wrapped counts the worktree's commits once, through the main repository", async () => {
    const r = await cli(["wrapped", path.join(home, "code"), "--email", ME], null);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Found 1 repository.");
    // Both commits (the main branch and the worktree's branch) are in the one repository.
    expect(r.out).toMatch(/Commits\s+2\b/);
  });
});

// ---------------------------------------------------------------- 3. hourly sync after login

async function connectedState(change: (s: SyncState) => void = () => undefined): Promise<void> {
  const state = emptyState(api.url);
  state.repos.push({
    repo_key: "k".repeat(22),
    label: "only",
    path: main,
    host: "none",
    private: false,
    import_from: `${WRAPPED_YEAR}-10-01`,
    sent: [],
    skipped: [],
    rejected: {},
  });
  change(state);
  await new StateStore(configDir).save(state);
}

describe("login offers to turn hourly sync back on", () => {
  it("with connected repos and no schedule: asks, Enter installs it as connect git does", async () => {
    await connectedState();
    const r = await cli(["login", "--device"], [[/^Turn hourly sync back on\?/, ""]]);
    expect(r.code).toBe(0);
    expect(r.asked).toEqual([RESTORE_HOURLY_QUESTION]);
    expect(r.out).toContain("Logged in as ada");
    expect(r.out).toContain(HOURLY_ON_MESSAGE);
    expect(osCalls.length).toBeGreaterThan(0);
    expect((await readSchedule(configDir))?.method).toBe("launchd");
  });

  it("n leaves it off and says how to turn it on", async () => {
    await connectedState();
    const r = await cli(["login", "--device"], [[/^Turn hourly sync back on\?/, "n"]]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("saltus sync --schedule on");
    expect(osCalls).toEqual([]);
    expect(await readSchedule(configDir)).toBeNull();
  });

  it("without a terminal: installs nothing and prints the command", async () => {
    await connectedState();
    const r = await cli(["login", "--device"], null);
    expect(r.code).toBe(0);
    expect(r.out).toContain(RESTORE_HOURLY_HINT);
    expect(osCalls).toEqual([]);
    expect(await readSchedule(configDir)).toBeNull();
  });

  it("no connected repos: no question", async () => {
    const r = await cli(["login", "--device"], []);
    expect(r.code).toBe(0);
    expect(r.asked).toEqual([]);
    expect(r.out).not.toContain("hourly");
  });

  it("hourly sync turned off on purpose (--schedule off): no question", async () => {
    await connectedState((s) => {
      s.auto_sync = false;
    });
    const r = await cli(["login", "--device"], []);
    expect(r.code).toBe(0);
    expect(r.asked).toEqual([]);
    expect(osCalls).toEqual([]);
  });

  it("schedule already installed: no question", async () => {
    await connectedState();
    expect((await cli(["login", "--device"], [[/^Turn hourly sync back on\?/, "y"]])).code).toBe(0);
    osCalls = [];
    const again = await cli(["login", "--device", "--force"], []);
    expect(again.code).toBe(0);
    expect(again.asked).toEqual([]);
  });

  it("already logged in: no new login, no question", async () => {
    await connectedState();
    await saveLogin();
    const r = await cli(["login", "--device"], []);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Already logged in");
    expect(r.asked).toEqual([]);
  });

  it("a failed login asks nothing", async () => {
    await connectedState();
    api.routes.set(`POST ${API}/device/poll`, { status: 200, body: { status: "denied" } });
    const r = await cli(["login", "--device"], []);
    expect(r.code).toBe(1);
    expect(r.asked).toEqual([]);
  });
});

// ---------------------------------------------------------------- 4. login URL

describe("login URL", () => {
  it("opens the plain activation page and prints the code on its own line", async () => {
    const r = await cli(["login", "--device"], null);
    expect(r.code).toBe(0);
    expect(opened).toEqual(["https://product.saltusco.com/cli/activate"]);
    expect(r.out).toMatch(new RegExp(`^ +Your code: ${USER_CODE}$`, "m"));
    expect(r.out).not.toContain("code=");
    expect(r.out).not.toContain("evil.example.net");
  });
});

// ---------------------------------------------------------------- 5. cache-busting after a replace

describe("Wrapped: replaced card opens with a cache-busting query", () => {
  beforeEach(async () => {
    await saveLogin();
    api.routes.set(`POST ${API}/wrapped`, { status: 200, body: { share_url: SHARE, created: false, card: { persona: "Metronome" } } });
  });

  it("cacheBusted adds ?v=<time>", () => {
    expect(cacheBusted(SHARE, 1_765_000_000_123)).toBe(`${SHARE}?v=1765000000123`);
  });

  it("after replacing a card, opens SHARE?v=<now> and still prints the plain link", async () => {
    api.routes.set(`GET ${API}/wrapped`, { status: 200, body: { card: { stats: { total_commits: 9 } } } });
    const r = await cli(["wrapped", main, "--email", ME], [
      [/^Get your full card/, ""],
      [/^Continue\?/, "y"],
      [/^Upload\?/, ""],
      [/^Open in your browser\?/, ""],
    ]);
    expect(r.code).toBe(0);
    expect(opened).toEqual([`${SHARE}?v=${NOW}`]);
    expect(r.out).toContain(`Your card: ${SHARE}\n`);
  });

  it("a first card opens the plain link", async () => {
    const r = await cli(["wrapped", main, "--email", ME], [
      [/^Get your full card/, ""],
      [/^Upload\?/, ""],
      [/^Open in your browser\?/, ""],
    ]);
    expect(r.code).toBe(0);
    expect(opened).toEqual([SHARE]);
  });
});
