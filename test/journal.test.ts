// `saltus journal`: saved locally first, sent when possible, queued offline. No real network.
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
import { startProxy, type SwitchableProxy } from "./helpers/switchableProxy.js";

const KEY = ["slt", "cli", "J0urnalT3stK3yAbCdEfGhIjKl"].join("_");
const NOW = Date.parse("2026-12-01T12:00:00Z");
const JOURNAL = "/api/v1/cli/journal";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/;

let box: Sandbox;
let repo: string;
let head: string;
let configDir: string;
let api: FakeApi;
let proxy: SwitchableProxy;

beforeAll(() => {
  box = createSandbox();
  repo = initRepo(path.join(box.root, "work", "app"));
  head = commit(repo, { email: "me@example.com", date: "2026-11-30T10:00:00+00:00", message: "init\n" });
  git(repo, ["checkout", "-q", "-b", "fix/login"]);
}, 60_000);

afterAll(() => box.cleanup());

beforeEach(async () => {
  configDir = mkdtempSync(path.join(tmpdir(), "saltus cfg é-"));
  api = await startFakeApi({
    [`POST ${JOURNAL}`]: (req) => ({
      status: 201,
      body: { id: 42, ...(req.body as object), created_at: "x", updated_at: "x" },
    }),
  });
  proxy = await startProxy(api.url);
  await new CredentialStore(configDir).save({ key: KEY, key_prefix: KEY.slice(0, 12), api_base_url: proxy.url, created_at: "x" });
});

afterEach(async () => {
  await proxy.close();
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
    testApiBaseUrl: proxy.url,
    now: () => NOW,
    timeoutMs: 5_000,
    cwd: () => box.root,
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

async function connectRepo(): Promise<string> {
  const s = emptyState(proxy.url);
  s.repos.push({
    repo_key: "R".repeat(22),
    label: "app",
    path: repo,
    host: "none",
    private: false,
    import_from: "2026-10-01",
    sent: [],
    skipped: [],
    rejected: {},
  });
  await new StateStore(configDir).save(s);
  return "R".repeat(22);
}

describe("journal", () => {
  it("inside a connected repo: attaches repo, branch, last SHA, time and a client_id", async () => {
    const key = await connectRepo();
    const r = await cli(["journal", "Fixed the flaky login test", "--tag", "tests", "--tag", "#login", "--private"], {
      cwd: () => path.join(repo),
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Saved (app, fix/login). Id: 42");
    const body = posts()[0]?.body as Record<string, unknown>;
    expect(body.client_id).toMatch(UUID);
    expect(body.written_at).toMatch(ISO_WITH_OFFSET);
    expect(Date.parse(body.written_at as string)).toBe(NOW);
    expect(body).toMatchObject({
      text: "Fixed the flaky login test",
      repo_key: key,
      branch: "fix/login",
      last_sha: head,
      tags: ["tests", "login"],
      private: true,
    });
    expect(JSON.stringify(body)).not.toContain(box.root.replace(/\\/g, "/"));
    expect(state().journal_queue).toEqual([]); // sent, so no longer queued
  });

  it("outside a connected repo: no repo details", async () => {
    await connectRepo();
    await cli(["journal", "add", "Planning day"]);
    const body = posts()[0]?.body as Record<string, unknown>;
    expect(body).not.toHaveProperty("repo_key");
    expect(body).not.toHaveProperty("branch");
    expect(body).not.toHaveProperty("last_sha");
    expect(body.private).toBe(false);
  });

  it("offline: saved locally, then sent (same client_id) on the next sync", async () => {
    proxy.offline = true;
    const r = await cli(["journal", "Wrote this on a plane"]);
    proxy.offline = false;
    expect(r.code).toBe(0);
    expect(r.out).toContain("You're offline, so it will be sent on the next sync.");
    const queued = state().journal_queue;
    expect(queued).toHaveLength(1);
    expect(posts()).toHaveLength(0);

    const list = await cli(["journal", "list"], {});
    expect(list.out).toContain("Wrote this on a plane");
    expect(list.out).toContain("(not sent yet)");

    const sync = await cli(["sync"]);
    expect(sync.code).toBe(0);
    expect(sync.out).toContain("Sent 1 journal entry.");
    expect((posts()[0]?.body as { client_id: string }).client_id).toBe(queued[0]?.client_id);
    expect(state().journal_queue).toEqual([]);
  });

  it("not logged in: saved locally and kept", async () => {
    await new CredentialStore(configDir).clear();
    const r = await cli(["journal", "Offline thought"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("after you log in");
    expect(state().journal_queue).toHaveLength(1);
    expect(api.requests).toHaveLength(0);
  });

  it("a refused entry is removed from the queue with the reason", async () => {
    api.routes.set(`POST ${JOURNAL}`, { status: 422, body: { detail: "text too long" } });
    const r = await cli(["journal", "x"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("text too long");
    expect(state().journal_queue).toEqual([]);
  });

  it("checks the limits before sending", async () => {
    expect((await cli(["journal", "x".repeat(2001)])).err).toContain("at most 2000 characters");
    const tags = ["a", "b", "c", "d", "e", "f"].flatMap((t) => ["--tag", t]);
    expect((await cli(["journal", "hi", ...tags])).err).toContain("At most 5 tags.");
    expect((await cli(["journal", "hi", "--tag", "t".repeat(31)])).err).toContain("1 to 30 characters");
    expect(api.requests).toHaveLength(0);
  });

  it("list, edit and rm", async () => {
    api.routes.set(`GET ${JOURNAL}?limit=20`, {
      status: 200,
      body: {
        entries: [
          { id: 42, text: "Shipped \u001b[31mit", written_at: "2026-11-30T09:00:00+01:00", tags: ["release"], private: false },
        ],
      },
    });
    const list = await cli(["journal", "list"]);
    expect(list.out).toContain("42");
    expect(list.out).toContain("#release");
    expect(list.out).not.toContain("\u001b"); // terminal escapes from the server are removed

    api.routes.set(`PATCH ${JOURNAL}/42`, { status: 200, body: { id: 42 } });
    const edit = await cli(["journal", "edit", "42", "Shipped it", "--tag", "v1"]);
    expect(edit.out).toContain("Updated.");
    expect(api.requests.find((q) => q.method === "PATCH")?.body).toEqual({ text: "Shipped it", tags: ["v1"] });

    expect((await cli(["journal", "rm", "42"])).err).toContain("--yes"); // no terminal: needs --yes
    api.routes.set(`DELETE ${JOURNAL}/42`, { status: 200, body: { deleted: true } });
    const rm = await cli(["journal", "rm", "42", "--yes"]);
    expect(rm.out).toContain("Deleted.");
    expect(api.requests.filter((q) => q.method === "DELETE")).toHaveLength(1);
  });

  it("list shows times in this computer's time zone (here UTC+05:30)", async () => {
    const saved = process.env.TZ;
    process.env.TZ = "Asia/Kolkata";
    try {
      api.routes.set(`GET ${JOURNAL}?limit=20`, {
        status: 200,
        body: { entries: [{ id: 7, text: "Late fix", written_at: "2026-11-30T09:00:00+01:00", tags: [], private: false }] },
      });
      const list = await cli(["journal", "list"]);
      expect(list.out).toMatch(/^7\s+2026-11-30 13:30\s+Late fix$/m); // 08:00 UTC = 13:30 in India
      expect(list.out).not.toContain("09:00");
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, "TZ");
      else process.env.TZ = saved;
    }
  });

  it("edits and removes a queued entry locally", async () => {
    await new CredentialStore(configDir).clear();
    await cli(["journal", "first draft"]);
    const id = `local-${state().journal_queue[0]?.client_id.slice(0, 8) ?? ""}`;
    await cli(["journal", "edit", id, "second draft"]);
    expect(state().journal_queue[0]?.text).toBe("second draft");
    await cli(["journal", "rm", id, "--yes"]);
    expect(state().journal_queue).toEqual([]);
  });
});
