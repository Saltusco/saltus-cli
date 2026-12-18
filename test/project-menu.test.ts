import { expect, it } from "vitest";
import { run, type Io } from "../src/cli.js";
import { defaultConfigDir, CredentialStore } from "../src/auth/store.js";
import { startFakeApi } from "./helpers/fakeApi.js";

it("returns from email sign-in to projects, reads web-created work and disconnects", async () => {
  const prefix = "/api/v1/cli";
  const key = ["slt", "cli", "menu-account"].join("_");
  const api = await startFakeApi({
    ["POST " + prefix + "/email/start"]: {status: 200, body: { device_code: "test-session" }},
    ["POST " + prefix + "/email/confirm"]: {status: 200, body: {status: "approved"}},
    ["POST " + prefix + "/device/poll"]: {status: 200, body: {
      status: "approved", key, account_id: "one", background_sync_available: true,
    }},
    ["GET " + prefix + "/me"]: {status: 200, body: {username: "test", plan: "pro"}},
    ["GET " + prefix + "/projects"]: {status: 200, body: {projects: [
      {id: "one", name: "Web client", status: "active", sources: [], cadences: ["weekly"]},
    ]}},
    ["GET " + prefix + "/projects/one/activity"]: {status: 200, body: {commits: 5, active_repos: 1, pull_requests: 2}},
    ["DELETE " + prefix + "/computer"]: {status: 200, body: {revoked: true}},
  });
  api.routes.set("GET /api/v1/cli/projects/sources", {status:200,body:{sources:[]}});
  const output: string[] = [];
  const io: Io = { interactive: true, out: line => output.push(line), err: line => output.push(line) };
  const configDir = defaultConfigDir();
  const answers = ["2", "1", "tester@example.com", "123456", "5", "4", "1", "1", "9", "", "8", "4", "y", "q"];
  try {
    const code = await run([], io, {
      persistentMenu: true, configDir, testApiBaseUrl: api.url,
      ask: async () => answers.shift() ?? "q",
      openUrl: async () => { throw new Error("Email login should stay in the terminal"); },
      sleep: async () => undefined,
    });
    expect(code).toBe(0);
    expect(output.join(" ")).toContain("Web client");
    expect(output.join(" ")).toContain("5 commits");
    expect(output.join(" ")).toContain("Computer disconnected");
    expect(output.join(" ")).not.toContain("123456");
    expect(await new CredentialStore(configDir).load()).toBeNull();
  } finally {
    await api.close();
  }
});
