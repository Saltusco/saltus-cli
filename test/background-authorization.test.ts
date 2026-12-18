import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { CredentialStore, defaultConfigDir, loadSyncCredential } from "../src/auth/store.js";
import { run, type Io } from "../src/cli.js";
import { readSchedule } from "../src/sync/schedule.js";
import { StateStore } from "../src/sync/state.js";
import { startFakeApi } from "./helpers/fakeApi.js";

it("keeps only scoped sync permission at logout and uses it to send queued work", async () => {
  const prefix = "/api/v1/cli";
  const foreground = ["slt", "cli", "foreground-fixture"].join("_");
  const background = ["slt", "sync", "background-fixture"].join("_");
  const account = "account-a";
  const configDir = defaultConfigDir();
  const api = await startFakeApi({
    [`POST ${prefix}/sync/authorization`]: { status: 200, body: { key: background, account_id: account } },
    [`POST ${prefix}/logout`]: { status: 200, body: { revoked: true, background_sync_retained: true } },
    [`POST ${prefix}/journal`]: { status: 201, body: {} },
    [`DELETE ${prefix}/sync/authorization`]: { status: 200, body: {} },
  });
  const output: string[] = [];
  const io: Io = { interactive: false, out: (line) => output.push(line), err: (line) => output.push(line) };
  const now = Date.UTC(2026, 11, 16);
  const home = path.join(configDir, "mock-home");
  const deps = {
    configDir, homeDir: home, testApiBaseUrl: api.url, now: () => now,
    env: {}, platform: "darwin" as const, nodePath: process.execPath,
    cliPath: fileURLToPath(import.meta.url),
    runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),
  };
  const store = new CredentialStore(configDir);
  const state = new StateStore(configDir);
  try {
    await store.save({
      key: foreground, key_prefix: "fixture", api_base_url: api.url,
      created_at: new Date(now).toISOString(), account_id: account,
    });
    expect(await run(["sync", "--schedule", "on"], io, deps)).toBe(0);
    expect((await loadSyncCredential(configDir, api.url))?.account_id).toBe(account);
    api.routes.set("POST " + prefix + "/journal", {status:503,body:{}});
    await run(["journal", "Work recorded while offline"], io, deps);
    api.requests.length = 0;
    api.routes.set("POST " + prefix + "/journal", {status:201,body:{}});
    expect(await run(["logout"], io, deps)).toBe(0);
    expect(await store.load()).toBeNull();
    expect(await readSchedule(configDir)).not.toBeNull();
    expect(output.join(" ")).toContain("Logged out.");
    expect(await run(["whoami"], io, deps)).toBe(1);

    expect(await run(["journal", "Work recorded while signed out"], io, deps)).toBe(1);
    expect((await state.read())?.journal_queue).toHaveLength(1);
    expect(api.requests.some((r) => r.path === `${prefix}/journal`)).toBe(false);
    expect(await run(["sync", "--quiet"], io, deps)).toBe(0);
    expect(api.requests.find((r) => r.path === `${prefix}/journal`)?.headers.authorization).toBe(`Bearer ${background}`);
    expect((await state.read())?.journal_queue).toEqual([]);
    expect(await run(["sync", "--schedule", "off"], io, deps)).toBe(0);
    expect(await readSchedule(configDir)).toBeNull();
    expect(await loadSyncCredential(configDir, api.url)).toBeNull();
    expect(output.join(" ")).not.toContain(background);
  } finally {
    await api.close();
  }
});
