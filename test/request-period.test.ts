import { expect, it } from "vitest";
import path from "node:path";
import { CredentialStore } from "../src/auth/store.js";
import { run } from "../src/cli.js";
import { startFakeApi } from "./helpers/fakeApi.js";
import { createSandbox } from "./helpers/fixture.js";

it("request offers periods by name and sends the right dates and tone", async () => {
  const box = createSandbox();
  const key = ["slt", "cli", "sample"].join("_");
  const api = await startFakeApi({
    "GET /api/v1/cli/me": { status: 200, body: { username: "demo", email: "demo@example.com", plan: "free" } },
    "POST /api/v1/cli/projects/request": { status: 200, body: { content: "Report", report_id: "r1" } },
  });
  try {
    const configDir = path.join(box.root, "cfg");
    await new CredentialStore(configDir).save({ key, key_prefix: key.slice(0, 12), api_base_url: api.url, created_at: "x" });
    const go = async (today: string, answers: string[]) => {
      const before = api.requests.length;
      const lines: string[] = [];
      const left = [...answers];
      const code = await run(["request"], { interactive: true, out: (l) => lines.push(l), err: (l) => lines.push(l) }, {
        configDir, testApiBaseUrl: api.url, homeDir: configDir, now: () => Date.parse(today + "T12:00:00Z"),
        ask: async () => left.shift() ?? "",
      });
      const sent = api.requests.slice(before).find((r) => r.path.endsWith("/projects/request"))?.body as
        { start_date: string; end_date: string; tone?: string } | undefined;
      return { code, text: lines.join("\n"), sent: sent && [sent.start_date, sent.end_date, sent.tone] };
    };
    const dec = "2026-12-28";
    expect((await go(dec, ["1", "1", "y"])).sent).toEqual(["2026-12-22", dec, "formal"]);
    expect((await go(dec, ["2", "2", "y"])).sent).toEqual(["2026-11-29", dec, "informal"]);
    expect((await go(dec, ["3", "1", "y"])).sent).toEqual(["2026-09-30", dec, "formal"]);
    const year = await go(dec, ["4", "1", "y"]);
    expect(year.sent).toEqual(["2026-01-01", dec, "formal"]);
    expect(year.text).toContain("4. 2026 so far");
    expect((await go(dec, ["5", "2026-10-01", "", "1", "y"])).sent).toEqual(["2026-10-01", dec, "formal"]);
    const january = await go("2027-01-05", ["4", "1", "y"]);
    expect(january.text).toContain("4. All of 2026");
    expect(january.sent).toEqual(["2026-01-01", "2026-12-31", "formal"]);
    expect(year.text).toContain("1. Last 7 days\n  2. Last 30 days\n  3. Last 90 days\n  4. 2026 so far\n  5. Custom");
    for (const answers of [["9"], [""], ["5", "1 Oct"], ["4", "x"], ["4", ""]]) {
      const bad = await go(dec, answers);
      expect([bad.code, bad.sent]).toEqual([1, undefined]);
    }
    expect((await go(dec, ["4", "1", "n"])).sent).toBeUndefined();
  } finally {
    await api.close();
    box.cleanup();
  }
}, 60_000);
