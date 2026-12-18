// `saltus wrapped` end to end: real throwaway git repos and a local fake API. No real network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MESSAGES } from "../src/auth/commands.js";
import { CredentialStore } from "../src/auth/store.js";
import { run, type Io } from "../src/cli.js";
import type { Deps } from "../src/deps.js";
import { NEEDS_TTY_MESSAGE } from "../src/wrapped/command.js";
import type { WrappedUpload } from "../src/wrapped/payload.js";
import { WRAPPED_MESSAGES } from "../src/wrapped/upload.js";
import { deadUrl, startFakeApi, type FakeApi } from "./helpers/fakeApi.js";
import { commit, createSandbox, git, initRepo, merge, type Sandbox } from "./helpers/fixture.js";

// Built from pieces so no key-shaped literal exists in the repository (see .gitleaks.toml).
const KEY = ["slt", "cli", "Wr4pP3dT3stK3yAbCdEfGhIjKl"].join("_");
const ME = "me@example.com";
const OTHER = "other@example.com";
const SHARE = "https://product.saltusco.com/wrapped/AbCdEfGhIjKlMnOpQrStUv";
const WRAPPED = "/api/v1/cli/wrapped";
const ME_ROUTE = "GET /api/v1/cli/me";
const ME_BODY = { username: "ada", email: ME, plan: "pro", key: { device_name: "test-box" } };

let box: Sandbox;
let alpha: string;
let beta: string;

/** The exact upload the fixture must produce (see the commits below). */
function expectedUpload(): WrappedUpload {
  const daily = new Array<number>(365).fill(0);
  daily[60] = 1; // 2026-03-02, 23:30 -05:00 (UTC: 03-03)
  daily[61] = 2; // 2026-03-03, 00:15 +09:00 (UTC: 03-02) and the Markdown-only commit
  daily[63] = 1; // 2026-03-05, the feature-branch commit (the merge on 03-06 is skipped)
  daily[65] = 1; // 2026-03-07, only in beta
  const grid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  const cells: [number, number][] = [
    [0, 23], // Monday 23:00
    [1, 0], // Tuesday 00:00
    [1, 10], // Tuesday 10:00
    [3, 12], // Thursday 12:00
    [5, 9], // Saturday 09:00
  ];
  for (const [day, hour] of cells) grid[day]?.splice(hour, 1, 1);
  return {
    schema_version: 1,
    year: 2026,
    daily,
    hour_grid: grid,
    repos: 2,
    lines_added: 8,
    lines_removed: 0,
    languages: [
      { name: "TypeScript", files: 2 },
      { name: "Python", files: 1 },
      { name: "Dockerfile", files: 1 },
    ],
    top_words: [
      { word: "login", count: 3 },
      { word: "add", count: 1 },
      { word: "bug", count: 1 },
    ],
  };
}

beforeAll(() => {
  box = createSandbox();
  alpha = initRepo(path.join(box.root, "code", "alpha"));
  git(alpha, ["config", "user.email", ME]); // pre-ticked from the repo's local config
  commit(alpha, {
    email: ME,
    date: "2026-03-02T23:30:00-05:00",
    message: "feat(api): add login endpoint\n",
    files: {
      "src/api.ts": "a\nb\nc\n",
      "package-lock.json": "x\n".repeat(100),
      "node_modules/x/index.js": "y\n".repeat(50),
    },
  });
  commit(alpha, { email: ME, date: "2026-03-03T00:15:00+09:00", message: "fix: login bug\n", files: { Dockerfile: "FROM node\nRUN x\n" } });
  commit(alpha, { email: ME, date: "2026-03-03T10:00:00+00:00", message: "docs: update readme\n", files: { "README.md": "hi\n" } });
  commit(alpha, { email: OTHER, date: "2026-03-04T10:00:00+00:00", message: "fix: deploy script\n", files: { "x.sh": "z\n" } });
  commit(alpha, {
    email: "49699333+dependabot[bot]@users.noreply.github.com",
    name: "dependabot[bot]",
    date: "2026-03-04T11:00:00+00:00",
    message: "chore(deps): bump webpack\n",
    files: { "package.json": "{}\n" },
  });
  commit(alpha, { email: "actions@github.com", name: "github-actions", date: "2026-03-04T12:00:00+00:00", message: "release\n" });
  git(alpha, ["checkout", "-q", "-b", "feature"]);
  commit(alpha, { email: ME, date: "2026-03-05T12:00:00+00:00", message: "refactor: clean up login\n", files: { "src/login.ts": "l\n" } });
  git(alpha, ["checkout", "-q", "main"]);
  merge(alpha, "feature", "2026-03-06T12:00:00+00:00");

  // beta is a clone of alpha (same SHAs, counted once) plus one commit of its own.
  beta = path.join(box.root, "code", "beta");
  git(box.root, ["clone", "-q", alpha, beta]);
  commit(beta, {
    email: ME,
    date: "2026-03-07T09:00:00+01:00",
    message: "chore(deps)!: bump react\n",
    files: { "web/style.min.css": "a{}\n", "app.py": "x\n", "dist/out.js": "y\n" },
  });
}, 120_000);

afterAll(() => box.cleanup());

let configDir: string;
let api: FakeApi;
let opened: string[];
let questions: string[];
let progress: string[];

beforeEach(async () => {
  configDir = mkdtempSync(path.join(tmpdir(), "saltus cfg é-"));
  opened = [];
  questions = [];
  progress = [];
  api = await startFakeApi({
    [ME_ROUTE]: { status: 200, body: ME_BODY },
    [`POST ${WRAPPED}`]: { status: 200, body: { share_url: SHARE, created: true, card: { persona: "Night Owl" } } },
  });
});

afterEach(async () => {
  await api.close();
  rmSync(configDir, { recursive: true, force: true });
});

async function login(): Promise<void> {
  await new CredentialStore(configDir).save({ key: KEY, key_prefix: KEY.slice(0, 12), api_base_url: api.url, created_at: "x" });
}

interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** Runs `saltus wrapped` with scripted answers. A question with no answer left fails the test. */
async function wrapped(args: string[], answers: string[] | null, extra: Partial<Deps> = {}): Promise<Run> {
  let out = "";
  let err = "";
  const io: Io = {
    out: (t) => (out += t + "\n"),
    err: (t) => (err += t + "\n"),
    interactive: answers !== null,
    progress: (t) => progress.push(t),
  };
  const queue = [...(answers ?? [])];
  const deps: Partial<Deps> = {
    env: {},
    configDir,
    testApiBaseUrl: api.url,
    hostname: () => "test-box",
    now: () => 0,
    sleep: () => Promise.resolve(),
    openUrl: (url) => {
      opened.push(url);
      if (url.includes("/cli/signin#")) {
        const params = new URLSearchParams(new URL(url).hash.slice(1));
        const link = "http://127.0.0.1:" + params.get("port") + "/saltus?ticket=" + "a".repeat(43) + "&state=";
        return fetch(link+"invalid").then(async r => {
          expect(r.status).toBe(400);
          return (await fetch(link+params.get("state"))).ok;
        });
      }
      return Promise.resolve(true);
    },
    timeoutMs: 5_000,
    ask: (q) => {
      questions.push(q);
      const a = queue.shift();
      return a === undefined ? Promise.reject(new Error(`Unexpected question: ${q}`)) : Promise.resolve(a);
    },
    ...extra,
  };
  const code = await run(["wrapped", ...args], io, deps);
  expect(out + err).not.toContain(KEY); // the key is never printed
  expect(queue).toEqual([]); // every scripted answer was used
  // The fake API is a non-default API, which the CLI always announces; drop that notice.
  err = err.replace(/^Using a non-default Saltus API: .*\n/m, "");
  return { code, out, err };
}

function posts(): unknown[] {
  return api.requests.filter((r) => r.method === "POST" && r.path === WRAPPED).map((r) => r.body);
}

const folder = (): string => path.join(box.root, "code");

describe("teaser and upload (interactive)", () => {
  it("happy path: picker pre-ticks, preview, upload, persona, link, email note, opens browser", async () => {
    await login();
    const { code, out } = await wrapped([folder()], ["", "", "", ""]);
    expect(code).toBe(0);
    expect(questions).toEqual([
      expect.stringContaining("Enter to confirm"),
      "Get your full card? (Y/n) ",
      "Upload? (Y/n) ",
      "Open in your browser? (Y/n) ",
    ]);
    // Authors: bots hidden, other authors listed but not ticked, me pre-ticked.
    expect(out).toMatch(/\[x\] +1\. me@example\.com +\(5 commits\)/);
    expect(out).toMatch(/\[ \] +2\. other@example\.com +\(1 commit\)/);
    expect(out).not.toMatch(/dependabot|github-actions/);
    expect(out).not.toMatch(/AI co-authored/);
    // Preview, privacy line, result.
    expect(out).toContain("Total commits  5");
    expect(out).toContain("Top words      login (3), add (1), bug (1)");
    expect(out).toContain(WRAPPED_MESSAGES.privacy);
    expect(out).toContain("Your 2026 persona: Night Owl");
    expect(out).toContain(`Your card: ${SHARE}`);
    expect(out).toContain("We also emailed you the link.");
    expect(opened).toEqual([SHARE]);

    // The exact payload, and nothing identifying in it.
    expect(posts()).toEqual([expectedUpload()]);
    const sent = JSON.stringify(posts()[0]);
    for (const secret of ["alpha", "beta", "example.com", "src/", ".ts", "endpoint", box.root.replace(/\\/g, "\\\\")]) {
      expect(sent).not.toContain(secret);
    }
    const post = api.requests.find((r) => r.method === "POST");
    expect(post?.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it("shows a progress line per repo", async () => {
    await login();
    await wrapped([folder()], ["", "n"]);
    expect(progress).toContain("Scanning repo 1 of 2… 0 commits read");
    expect(progress.some((p) => /^Scanning repo 2 of 2… [\d,]+ commits read$/.test(p))).toBe(true);
    expect(progress.at(-1)).toBe("");
  });

  it("pre-ticks the account email from /me and lets you toggle by number", async () => {
    await login();
    api.routes.set(ME_ROUTE, { status: 200, body: { ...ME_BODY, email: OTHER } });
    // Untick me (1), keep other (2, pre-ticked from the account), confirm, then decline the card.
    const { code, out } = await wrapped([path.join(folder(), "alpha")], ["1", "", "n"]);
    expect(code).toBe(0);
    expect(out).toMatch(/\[x\] +2\. other@example\.com/);
    expect(out).toContain("Commits         1"); // only other's commit counts
    expect(posts()).toEqual([]);
  });

  it("No at 'Get your full card?' exits without contacting the Wrapped API", async () => {
    await login();
    const { code } = await wrapped([folder()], ["", "n"]);
    expect(code).toBe(0);
    expect(api.requests.some((r) => r.path === WRAPPED)).toBe(false);
  });

  it("No at 'Upload?' does not upload", async () => {
    await login();
    const { code } = await wrapped([folder()], ["", "", "n"]);
    expect(code).toBe(0);
    expect(posts()).toEqual([]);
  });

  it("signed out: Google returns without activation and resumes Wrapped", async () => {
    api.routes.set("POST /api/v1/cli/browser/redeem", { status: 200, body: { status: "approved", key: KEY, key_prefix: KEY.slice(0, 12) } });
    const { code, out } = await wrapped([folder(), "--email", ME], ["", "3", "", "n"]);
    expect(code).toBe(0);
    expect(out).toContain("Sign in with Google");
    expect(out).toContain("Logged in as ada");
    expect(posts()).toEqual([expectedUpload()]);
    expect(opened.filter((u) => u.includes("/cli/signin#provider=google"))).toHaveLength(1);
  });

  it("existing card: warns with both counts; N keeps it", async () => {
    await login();
    api.routes.set(`GET ${WRAPPED}`, { status: 200, body: { share_url: SHARE, card: { stats: { total_commits: 42 } } } });
    const { code, out } = await wrapped([folder(), "--email", ME], ["", ""]);
    expect(code).toBe(0);
    expect(questions).toContain("Continue? (y/N) ");
    expect(out).toContain("You already have a 2026 Wrapped (42 commits). Uploading will replace it with this one (5 commits).");
    expect(posts()).toEqual([]);
  });

  it("existing card: y replaces it; created=false has no email note", async () => {
    await login();
    api.routes.set(`GET ${WRAPPED}`, { status: 200, body: { card: { stats: { total_commits: 42 } } } });
    api.routes.set(`POST ${WRAPPED}`, { status: 200, body: { share_url: SHARE, created: false, card: { persona: "Metronome" } } });
    const { code, out } = await wrapped([folder(), "--email", ME], ["", "y", "", "n"]);
    expect(code).toBe(0);
    expect(posts()).toHaveLength(1);
    expect(out).not.toContain("emailed");
    expect(opened).toEqual([]);
  });

  it("refuses to show or open an unexpected share link", async () => {
    await login();
    api.routes.set(`POST ${WRAPPED}`, { status: 200, body: { share_url: "https://evil.example.net/wrapped/x", created: true, card: { persona: "X" } } });
    const { code, out, err } = await wrapped([folder(), "--email", ME], ["", ""]);
    expect(code).toBe(1);
    expect(out + err).not.toContain("evil.example.net");
    expect(err).toContain(WRAPPED_MESSAGES.badLink);
    expect(opened).toEqual([]);
  });
});

describe("non-interactive", () => {
  it("without folders and --email: explains what to pass", async () => {
    const { code, out, err } = await wrapped([], null);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err.trim()).toBe(NEEDS_TTY_MESSAGE);
  });

  it("without --yes: shows the teaser, uploads nothing, prints how to rerun", async () => {
    await login();
    const { code, out } = await wrapped([folder(), "--email", ME], null);
    expect(code).toBe(0);
    expect(out).toContain("Your 2026 in commits");
    expect(out).toContain("Nothing was uploaded");
    expect(out).toMatch(/saltus wrapped .* --email me@example\.com --yes/);
    expect(api.requests.some((r) => r.path === WRAPPED)).toBe(false);
    expect(progress).toEqual(expect.arrayContaining([""]));
  });

  it("--yes uploads without asking and never opens a browser", async () => {
    await login();
    api.routes.set(`GET ${WRAPPED}`, { status: 200, body: { card: { stats: { total_commits: 3 } } } });
    const { code, out } = await wrapped([folder(), "--email", ME, "--yes"], null);
    expect(code).toBe(0);
    expect(questions).toEqual([]);
    expect(out).toContain("Uploading will replace it");
    expect(posts()).toEqual([expectedUpload()]);
    expect(opened).toEqual([]);
  });
});

describe("errors", () => {
  const cases: [string, number, unknown, string][] = [
    ["401", 401, { detail: "Invalid key" }, MESSAGES.loginRevoked],
    ["404", 404, { detail: "Not Found" }, WRAPPED_MESSAGES.unavailable],
    ["503", 503, { detail: "x" }, WRAPPED_MESSAGES.unavailable],
    ["413", 413, { detail: { code: "body_too_large", message: "x" } }, WRAPPED_MESSAGES.rejected("body_too_large")],
    ["422", 422, { detail: { code: "sum_mismatch", message: "x" } }, WRAPPED_MESSAGES.rejected("sum_mismatch")],
    ["422 odd code", 422, { detail: { code: "<b>evil</b>" } }, WRAPPED_MESSAGES.rejected("unknown")],
    ["429", 429, { detail: "x" }, WRAPPED_MESSAGES.rateLimited],
  ];

  it.each(cases)("POST %s → friendly message", async (_name, status, body, message) => {
    await login();
    api.routes.set(`POST ${WRAPPED}`, { status, body });
    const { code, err } = await wrapped([folder(), "--email", ME, "--yes"], null);
    expect(code).toBe(1);
    expect(err.trim()).toBe(message);
    expect(err).not.toMatch(/\bat \w+ \(/); // no stack trace
    if (status === 401) expect(await new CredentialStore(configDir).load()).toBeNull();
  });

  it("GET 401 stops before the upload and removes the dead login", async () => {
    await login();
    api.routes.set(`GET ${WRAPPED}`, { status: 401, body: {} });
    const { code, err } = await wrapped([folder(), "--email", ME, "--yes"], null);
    expect(code).toBe(1);
    expect(err.trim()).toBe(MESSAGES.loginRevoked);
    expect(posts()).toEqual([]);
  });

  it("network failure → the existing 'Could not reach Saltus' message", async () => {
    await login();
    const url = await deadUrl();
    await new CredentialStore(configDir).save({ key: KEY, key_prefix: "x", api_base_url: url, created_at: "x" });
    const { code, err } = await wrapped([folder(), "--email", ME, "--yes"], null, { testApiBaseUrl: url });
    expect(code).toBe(1);
    expect(err).toContain("Could not reach Saltus");
  });
});

describe("--delete", () => {
  it("confirms, deletes, prints Deleted.", async () => {
    await login();
    api.routes.set(`DELETE ${WRAPPED}`, { status: 204 });
    const { code, out } = await wrapped(["--delete"], ["y"]);
    expect(code).toBe(0);
    expect(questions).toEqual(["Delete your 2026 Wrapped? The link will stop working. (y/N) "]);
    expect(out.trim()).toBe("Deleted.");
  });

  it("defaults to No", async () => {
    await login();
    const { code, out } = await wrapped(["--delete"], [""]);
    expect(code).toBe(0);
    expect(out).toContain("Nothing was deleted.");
    expect(api.requests.some((r) => r.method === "DELETE")).toBe(false);
  });

  it("404 → you don't have one", async () => {
    await login();
    const { code, out } = await wrapped(["--delete", "--yes"], null);
    expect(code).toBe(0);
    expect(out.trim()).toBe("You don't have a 2026 Wrapped.");
  });

  it("non-interactive without --yes refuses", async () => {
    await login();
    const { code, err } = await wrapped(["--delete"], null);
    expect(code).toBe(1);
    expect(err).toContain("saltus wrapped --delete --yes");
    expect(api.requests).toEqual([]);
  });

  it("needs a login", async () => {
    const { code, err } = await wrapped(["--delete", "--yes"], null);
    expect(code).toBe(1);
    expect(err.trim()).toBe(MESSAGES.notLoggedIn);
  });

  it("401 → login expired", async () => {
    await login();
    api.routes.set(`DELETE ${WRAPPED}`, { status: 401, body: {} });
    const { code, err } = await wrapped(["--delete", "--yes"], null);
    expect(code).toBe(1);
    expect(err.trim()).toBe(MESSAGES.loginRevoked);
  });
});
