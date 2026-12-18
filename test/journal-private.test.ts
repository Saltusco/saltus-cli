// `saltus journal` in a private repo: the branch name is never uploaded. No real network.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CredentialStore } from "../src/auth/store.js";
import { run, type Io } from "../src/cli.js";
import type { Deps } from "../src/deps.js";
import { emptyState, StateStore, type SyncState } from "../src/sync/state.js";
import { startFakeApi, type FakeApi, type RecordedRequest } from "./helpers/fakeApi.js";
import { commit, createSandbox, git, initRepo, type Sandbox } from "./helpers/fixture.js";

const KEY = ["slt", "cli", "Pr1vat3Br4nchK3yAbCdEfGhIj"].join("_");
const NOW = Date.parse("2026-12-01T12:00:00Z");
const JOURNAL = "/api/v1/cli/journal";
const REPOS = "/api/v1/cli/repos";
const REPO_KEY = "P".repeat(22);
const BRANCH = "secret/client-acme";

let box: Sandbox;
let repo: string;
let head: string;
let configDir: string;
let api: FakeApi;

beforeAll(() => {
  box = createSandbox();
  repo = initRepo(path.join(box.root, "work", "private-app"));
  head = commit(repo, { email: "me@example.com", date: "2026-11-30T10:00:00+00:00", message: "init\n" });
  git(repo, ["checkout", "-q", "-b", BRANCH]);
}, 60_000);

afterAll(() => box.cleanup());

beforeEach(async () => {
  configDir = mkdtempSync(path.join(tmpdir(), "saltus cfg private-"));
  api = await startFakeApi({
    [`POST ${JOURNAL}`]: (req) => ({ status: 201, body: { id: 7, ...(req.body as object) } }),
  });
  await new CredentialStore(configDir).save({ key: KEY, key_prefix: KEY.slice(0, 12), api_base_url: api.url, created_at: "x" });
});

afterEach(async () => {
  await api.close();
  rmSync(configDir, { recursive: true, force: true });
});

async function cli(argv: string[], extra: Partial<Deps> = {}): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const io: Io = { out: (t) => (out += t + "\n"), err: (t) => (err += t + "\n"), interactive: false };
  const code = await run(argv, io, {
    env: {},
    configDir,
    testApiBaseUrl: api.url,
    now: () => NOW,
    timeoutMs: 5_000,
    cwd: () => repo,
    ...extra,
  });
  expect(out + err).not.toContain(KEY);
  return { code, out, err };
}

function posts(): RecordedRequest[] {
  return api.requests.filter((r) => r.method === "POST" && r.path === JOURNAL);
}

function state(): SyncState {
  return JSON.parse(readFileSync(path.join(configDir, "sync.json"), "utf8")) as SyncState;
}

async function connectRepo(isPrivate: boolean): Promise<void> {
  const s = emptyState(api.url);
  s.repos.push({
    repo_key: REPO_KEY,
    label: "private-app",
    path: repo,
    host: "none",
    private: isPrivate,
    import_from: "2026-10-01",
    sent: [],
    skipped: [],
    rejected: {},
  });
  await new StateStore(configDir).save(s);
}

describe("journal in a private repo", () => {
  it("sends the repo and last SHA, but no branch", async () => {
    await connectRepo(true);
    const r = await cli(["journal", "Talked to the client"]);
    expect(r.code).toBe(0);
    const body = posts()[0]?.body as Record<string, unknown>;
    expect(body).toMatchObject({ repo_key: REPO_KEY, last_sha: head, text: "Talked to the client" });
    expect(body).not.toHaveProperty("branch");
    expect(JSON.stringify(api.requests.map((q) => q.body))).not.toContain(BRANCH);
  });

  it("an offline entry from a private repo is queued without the branch", async () => {
    await connectRepo(true);
    api.routes.set("POST " + JOURNAL, {status:503,body:{}});
    await cli(["journal", "Offline in a private repo"]);
    const queued = state().journal_queue;
    expect(queued).toHaveLength(1);
    expect(queued[0]).not.toHaveProperty("branch");
    expect(JSON.stringify(state())).not.toContain(BRANCH);
  });

  it("an entry queued before the repo was made private is sent without its branch", async () => {
    await connectRepo(false);
    api.routes.set("POST " + JOURNAL, {status:503,body:{}});
    await cli(["journal", "Queued while public"]);
    expect(state().journal_queue[0]?.branch).toBe(BRANCH); // public then: the branch was kept

    api.requests.length = 0;
    api.routes.set("POST " + JOURNAL, {status:201,body:{}});
    // The repo is made private on saltusco.com; the next sync follows that, then sends the queue.
    api.routes.set(`GET ${REPOS}`, { status: 200, body: { repos: [{ repo_key: REPO_KEY, label: "private-app", private: true }] } });
    api.routes.set(`POST /api/v1/cli/commits`, { status: 200, body: { accepted: [], rejected: [] } });
    await new CredentialStore(configDir).save({ key: KEY, key_prefix: KEY.slice(0, 12), api_base_url: api.url, created_at: "x" });
    await cli(["sync"]);

    expect(state().repos[0]?.private).toBe(true);
    const body = posts()[0]?.body as Record<string, unknown>;
    expect(body).toMatchObject({ repo_key: REPO_KEY, text: "Queued while public" });
    expect(body).not.toHaveProperty("branch");
  });

  it("a public repo still sends the branch", async () => {
    await connectRepo(false);
    await cli(["journal", "Public work"]);
    expect((posts()[0]?.body as Record<string, unknown>).branch).toBe(BRANCH);
  });
});
