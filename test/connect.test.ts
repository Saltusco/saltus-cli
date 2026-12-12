// connect git details: the repo picker, email picker wording, GitHub noreply addresses,
// error messages, hourly sync by default, and the status rows. Temp folders and a fake API only.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { httpProblem } from "../src/auth/commands.js";
import { CredentialStore } from "../src/auth/store.js";
import { run, type Io } from "../src/cli.js";
import type { Deps } from "../src/deps.js";
import { GITHUB_NOREPLY_MESSAGE, HOURLY_ON_MESSAGE, PICK_REPOS_QUESTION } from "../src/sync/commands.js";
import type { RunResult } from "../src/sync/schedule.js";
import { pickerQuestion } from "../src/wrapped/authors.js";
import { startFakeApi, type FakeApi } from "./helpers/fakeApi.js";
import { commit, createSandbox, initRepo, type Sandbox } from "./helpers/fixture.js";

const KEY = ["slt", "cli", "C0nnectT3stK3yAbCdEfGhIjKl"].join("_");
const KEY_PREFIX = KEY.slice(0, 12);
const ME = "me@example.com";
const NOREPLY = "123+ada@users.noreply.github.com";
const NOW = Date.parse("2026-12-01T12:00:00Z");
const API = "/api/v1/cli";

let box: Sandbox;
let multi: string;
let solo: string;
let configDir: string;
let api: FakeApi;
let osCalls: string[][];
let osAnswer: () => Partial<RunResult>;

beforeAll(() => {
  box = createSandbox();
  multi = path.join(box.root, "multi");
  for (const name of ["r1", "r2"]) {
    const repo = initRepo(path.join(multi, name));
    commit(repo, { email: ME, date: "2026-11-20T10:00:00+00:00", message: `feat: ${name}\n` });
  }
  solo = path.join(box.root, "solo");
  const only = initRepo(path.join(solo, "only"));
  commit(only, { email: NOREPLY, name: "ada", date: "2026-11-21T10:00:00+00:00", message: "feat: from github\n" });
}, 60_000);

afterAll(() => box.cleanup());

beforeEach(async () => {
  configDir = mkdtempSync(path.join(tmpdir(), "saltus cfg é-"));
  osCalls = [];
  osAnswer = () => ({});
  api = await startFakeApi({
    [`GET ${API}/me`]: { status: 200, body: { username: "ada", email: ME, plan: "pro", key: { device_name: "Work laptop", key_prefix: KEY_PREFIX } } },
    [`POST ${API}/repos`]: (req) => ({ status: 200, body: req.body }),
    [`GET ${API}/emails`]: { status: 200, body: { emails: [{ email: ME, verified: true, source: "account" }] } },
    [`POST ${API}/emails`]: { status: 200, body: { status: "code_sent" } },
    [`POST ${API}/commits`]: (req) => ({
      status: 200,
      body: { accepted: (req.body as { commits: unknown[] }).commits.length, duplicates: 0, rejected: [] },
    }),
  });
  await new CredentialStore(configDir).save({ key: KEY, key_prefix: KEY_PREFIX, api_base_url: api.url, created_at: "x" });
});

afterEach(async () => {
  await api.close();
  rmSync(configDir, { recursive: true, force: true });
});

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
    runCommand: (file, args) => {
      osCalls.push([file, ...args]);
      return Promise.resolve({ code: 0, stdout: "", stderr: "", ...osAnswer() });
    },
    ask: (question) => {
      asked.push(question);
      const i = queue.findIndex(([pattern]) => pattern.test(question));
      if (i < 0) return Promise.reject(new Error(`Unexpected question: ${question}`));
      return Promise.resolve(queue.splice(i, 1)[0]?.[1] ?? "");
    },
    ...extra,
  });
  // The key, or any part of it, never appears in output.
  expect(out + err).not.toContain(KEY_PREFIX);
  return { code, out, err, asked };
}

function posted(route: string): unknown[] {
  return api.requests.filter((r) => `${r.method} ${r.path}` === route).map((r) => r.body);
}

describe("repo picker", () => {
  it("with several repos found from a folder argument, always asks; only the picked repo gets a label", async () => {
    const r = await cli(
      ["connect", "git", multi],
      [
        [/Which repositories\?/, "2"],
        [/Label for .*r2/, ""],
        [/Press Enter to confirm, or type 1 to untick/, ""], // one author (pre-ticked)
        [/Upload them\?/, "n"],
      ],
    );
    expect(r.code).toBe(0);
    expect(r.asked).toContain(PICK_REPOS_QUESTION);
    expect(r.out).toMatch(/1\. r1\s+2\. r2/);
    expect(r.asked.filter((q) => q.startsWith("Label for"))).toHaveLength(1);
    expect(posted(`POST ${API}/repos`)).toEqual([expect.objectContaining({ label: "r2" })]);
  });

  it("with one repo, no picker question", async () => {
    const r = await cli(["connect", "git", solo], [[/Label for/, ""], [/type 1 to tick/, "1"], [/type 1 to untick/, ""]]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Found 1 repository: only");
    expect(r.asked.some((q) => q === PICK_REPOS_QUESTION)).toBe(false);
  });
});

describe("email picker wording", () => {
  it("builds the example from the list size", () => {
    expect(pickerQuestion(1, true)).toBe("Press Enter to confirm, or type 1 to untick (or an email to add): ");
    expect(pickerQuestion(1, false)).toBe("Press Enter to confirm, or type 1 to tick (or an email to add): ");
    expect(pickerQuestion(2, true)).toBe("Type numbers to tick or untick (e.g. 2), an email to add, or press Enter to confirm: ");
    expect(pickerQuestion(3, true)).toBe("Type numbers to tick or untick (e.g. 2 or 1,3), an email to add, or press Enter to confirm: ");
  });
});

describe("GitHub noreply addresses", () => {
  it("are never sent a code: no POST /emails, and the explanation is shown", async () => {
    const r = await cli(
      ["connect", "git", solo],
      [
        [/Label for/, ""],
        [/Press Enter to confirm, or type 1 to tick/, "1"], // one author, not ticked yet
        [/Press Enter to confirm, or type 1 to untick/, ""],
      ],
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain(GITHUB_NOREPLY_MESSAGE);
    expect(posted(`POST ${API}/emails`)).toEqual([]);
    expect(posted(`POST ${API}/commits`)).toEqual([]); // still unverified, so nothing is sent
  });
});

describe("error messages", () => {
  it("a 4xx shows the server's reason, never 'try again later'", async () => {
    api.routes.set(`POST ${API}/repos`, { status: 400, body: { detail: "Label must be 1-60 characters." } });
    const r = await cli(["connect", "git", solo], [[/Label for/, ""]]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Saltus refused the request: Label must be 1-60 characters.");
    expect(r.err).not.toMatch(/try again later|HTTP 400/i);
  });

  it("only 5xx says try again later", () => {
    expect(httpProblem(400, "Bad label")).toBe("Saltus refused the request: Bad label");
    expect(httpProblem(400)).toBe("Saltus refused the request (HTTP 400).");
    expect(httpProblem(503)).toContain("Please try again later.");
  });
});

describe("hourly sync by default", () => {
  it("is installed without a question", async () => {
    const r = await cli(["connect", "git", multi], [[/Which repositories/, "all"], [/Label for/, ""], [/Label for/, ""], [/type 1 to untick/, ""], [/Upload them/, "y"]]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(HOURLY_ON_MESSAGE);
    expect(osCalls.at(-1)?.slice(0, 2)).toEqual(["/bin/launchctl", "bootstrap"]);
  });

  it("a failed install is said plainly and connecting still succeeds", async () => {
    osAnswer = () => ({ code: 5, stderr: "Bootstrap failed: 5: Input/output error" });
    const r = await cli(["connect", "git", solo], [[/Label for/, ""], [/type 1 to tick/, "1"], [/type 1 to untick/, ""]]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("Hourly sync could not be turned on: launchctl bootstrap failed (exit 5): Bootstrap failed: 5: Input/output error.");
    expect(r.out).not.toContain(HOURLY_ON_MESSAGE);
  });
});

describe("status", () => {
  it("says which computer you're logged in as, never any part of the key, with one Notes row, aligned", async () => {
    api.routes.set(`GET ${API}/status`, {
      status: 200,
      body: { repo_count: 0, commit_count: 0, journal_count: 0, last_upload_at: null, notes_include_cli: false },
    });
    const r = await cli(["status"]);
    expect(r.out).toMatch(/^Logged in\s+yes, as Work laptop$/m);
    expect(r.out).not.toContain("key");
    const notes = r.out.split("\n").filter((l) => l.startsWith("Notes"));
    expect(notes).toEqual([expect.stringMatching(/^Notes\s+CLI commits aren't in your notes yet\. Coming soon\.$/)]);
    const lines = r.out.trim().split("\n");
    const column = new Set(lines.map((l) => /^\S.*?\s{2,}/.exec(l)?.[0].length));
    expect(column.size).toBe(1); // every value starts in the same column
  });
});

describe("folder checks", () => {
  it("a folder argument that doesn't exist is refused", async () => {
    const missing = path.join(box.root, "nope");
    mkdirSync(path.join(box.root, "exists"), { recursive: true });
    const r = await cli(["connect", "git", missing]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Not a folder:");
  });
});
