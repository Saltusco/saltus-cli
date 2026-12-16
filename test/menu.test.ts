import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CredentialStore } from "../src/auth/store.js";
import { run } from "../src/cli.js";
import { startFakeApi, type FakeApi } from "./helpers/fakeApi.js";

let api: FakeApi;
let configDir: string;
beforeEach(async () => {
  api = await startFakeApi();
  configDir = mkdtempSync(path.join(tmpdir(), "saltus-menu-"));
  const key = ["slt", "cli", "MenuT3stAbCdEfGhIjKlMnOpQ"].join("_");
  await new CredentialStore(configDir).save({ key, key_prefix: key.slice(0, 12), api_base_url: api.url, created_at: "x" });
  api.routes.set("GET /api/v1/cli/me", { status: 200, body: { username: "tester" } });
});

afterEach(async () => {
  await api.close();
  rmSync(configDir, { recursive: true, force: true });
});

async function select(...answers: string[]) {
  const lines: string[] = [];
  const print = (line: string) => { lines.push(line); };
  await run([], { interactive: true, out: print, err: print }, {
    configDir, testApiBaseUrl: api.url,
    ask: async () => answers.shift() ?? "",
    openUrl: async () => false,
  });
  return lines.join("\n");
}

it("prioritises setup, filters monthly notes and hides login", async () => {
  api.routes.set("GET /api/v1/cli/notes?limit=50", { status: 200, body: { notes: [
    { kind: "monthly", title: "My month" }, { kind: "weekly", title: "My week" },
  ] } });
  const result = await select("3", "3");
  expect(result).toContain("Connect your first repo");
  expect(result).not.toContain("Sign in");
  expect(result).toContain("My month");
  expect(result).not.toContain("My week");
});

it("returns from notes to the dashboard menu", async () => {
  expect(await select("3", "9", "4", "4")).toContain("https://product.saltusco.com/dashboard");
});

it("offers a fresh login for a revoked key", async () => {
  api.routes.set("GET /api/v1/cli/me", { status: 401, body: {} });
  expect(await select("4")).toContain("Sign in again");
});
