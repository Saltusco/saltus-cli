import { expect, it } from "vitest";
import path from "node:path";
import { CredentialStore } from "../src/auth/store.js";
import { run } from "../src/cli.js";
import { startFakeApi } from "./helpers/fakeApi.js";
import { createSandbox } from "./helpers/fixture.js";

it("a used free report says so in plain words, with the ways to get another", async () => {
  const box = createSandbox();
  const key = ["slt", "cli", "sample"].join("_");
  let detail: unknown;
  const api = await startFakeApi({
    "GET /api/v1/cli/me": { status: 200, body: { username: "demo", email: "demo@example.com", plan: "free" } },
    "POST /api/v1/cli/projects/request": () => ({ status: 402, body: { detail } }),
  });
  try {
    const configDir = path.join(box.root, "cfg");
    await new CredentialStore(configDir).save({ key, key_prefix: key.slice(0, 12), api_base_url: api.url, created_at: "x" });
    const go = async () => {
      const lines: string[] = [];
      const code = await run(["request"], { interactive: true, out: (l) => lines.push(l), err: (l) => lines.push(l) }, {
        configDir, testApiBaseUrl: api.url, homeDir: configDir, now: () => Date.parse("2026-12-28T12:00:00Z"),
        openUrl: async () => true,
        ask: async (q) => (q.startsWith("Write your report") ? "y" : q.startsWith("Choose 1-5") ? "4" : "1"),
      });
      return { code, text: lines.join("\n") };
    };
    for (detail of ["Your free note for this month is already in use.", { code: "credits_required", historical: false }]) {
      const used = await go();
      expect(used.code).toBe(1);
      expect(used.text).toContain("You've used this month's free report. You get another one next month.\nTo get another now, use credits at https://product.saltusco.com/request or run saltus pro.");
      expect(used.text).not.toContain("allowance");
    }
    detail = { code: "credits_required", historical: true };
    expect((await go()).text).toContain("Free reports cover the last 12 months, and this period starts earlier.");
  } finally {
    await api.close();
    box.cleanup();
  }
}, 60_000);
