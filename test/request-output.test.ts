import { expect, it } from "vitest";
import path from "node:path";
import { CredentialStore } from "../src/auth/store.js";
import { run } from "../src/cli.js";
import { startFakeApi } from "./helpers/fakeApi.js";
import { createSandbox } from "./helpers/fixture.js";

it("request --print shows the report's paragraphs and bullets on their own lines, without control characters", async () => {
  const box = createSandbox();
  const key = ["slt", "cli", "sample"].join("_");
  const api = await startFakeApi({
    "GET /api/v1/cli/me": { status: 200, body: { username: "demo", email: "demo@example.com", plan: "free" } },
    "POST /api/v1/cli/projects/request": { status: 200, body: { content: "## Summary\nFirst.\n\n- One\u001b[31m\n- Two", report_id: "r1" } },
  });
  try {
    const configDir = path.join(box.root, "cfg");
    await new CredentialStore(configDir).save({ key, key_prefix: key.slice(0, 12), api_base_url: api.url, created_at: "x" });
    const lines: string[] = [];
    const code = await run(["request", "--print"], { interactive: true, out: (l) => lines.push(l), err: () => {} }, {
      configDir, testApiBaseUrl: api.url, homeDir: configDir,
      ask: async (q) => (q.startsWith("Write your report") ? "y" : "1"),
    });
    expect(code).toBe(0);
    const from = lines.indexOf("## Summary");
    expect(lines.slice(from, from + 5)).toEqual(["## Summary", "First.", "", "- One [31m", "- Two"]);
  } finally {
    await api.close();
    box.cleanup();
  }
}, 60_000);
