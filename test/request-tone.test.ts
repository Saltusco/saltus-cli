import { expect, it } from "vitest";
import path from "node:path";
import { CredentialStore } from "../src/auth/store.js";
import { run } from "../src/cli.js";
import { longestImportStart } from "../src/sync/collect.js";
import { startFakeApi } from "./helpers/fakeApi.js";
import { createSandbox } from "./helpers/fixture.js";

it("request sends the tone that fits the reader, and none when Enter is pressed", async () => {
  const box = createSandbox();
  const key = ["slt", "cli", "sample"].join("_");
  const api = await startFakeApi({
    "GET /api/v1/cli/me": { status: 200, body: { username: "demo", email: "demo@example.com", plan: "free" } },
    "POST /api/v1/cli/projects/request": { status: 200, body: { content: "Report", report_id: "r1" } },
  });
  try {
    const configDir = path.join(box.root, "cfg");
    await new CredentialStore(configDir).save({ key, key_prefix: key.slice(0, 12), api_base_url: api.url, created_at: "x" });
    const ask = (reader: string) => async (q: string) => {
      if (q.startsWith("Start date")) return "2026-01-01";
      if (q.startsWith("End date")) return "2026-12-28";
      if (q.startsWith("Who will read it?")) return reader;
      if (q.startsWith("Use your note allowance")) return "y";
      throw Error(q);
    };
    const sent = () => api.requests.filter((r) => r.path.endsWith("/projects/request"));
    for (const [reader, tone] of [["1", "formal"], ["2", "informal"], ["", undefined]] as const) {
      const code = await run(["request"], { interactive: true, out: () => {}, err: () => {} }, {
        configDir, testApiBaseUrl: api.url, homeDir: configDir, now: () => Date.parse("2026-12-28T12:00:00Z"), ask: ask(reader),
      });
      expect(code).toBe(0);
      expect((sent().at(-1)?.body as { tone?: string }).tone).toBe(tone);
    }
    const before = sent().length;
    expect(await run(["request"], { interactive: true, out: () => {}, err: () => {} }, {
      configDir, testApiBaseUrl: api.url, homeDir: configDir, ask: ask("client"),
    })).toBe(1);
    expect(sent()).toHaveLength(before);
  } finally {
    await api.close();
    box.cleanup();
  }
}, 60_000);

it("the longest import reaches back to last January 1 during January only", () => {
  const at = (day: string) => longestImportStart(Date.parse(day + "T12:00:00Z"));
  expect(at("2026-12-28")).toBe("2025-12-29");
  expect(at("2027-01-01")).toBe("2026-01-01");
  expect(at("2027-01-31")).toBe("2026-01-01");
  expect(at("2027-02-01")).toBe("2026-02-02");
});
