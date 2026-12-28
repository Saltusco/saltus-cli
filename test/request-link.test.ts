import { expect, it } from "vitest";
import path from "node:path";
import { CredentialStore } from "../src/auth/store.js";
import { run } from "../src/cli.js";
import { synopsis } from "../src/projects.js";
import { startFakeApi } from "./helpers/fakeApi.js";
import { createSandbox } from "./helpers/fixture.js";

const view = "https://product.saltusco.com/r/" + "a".repeat(43);

it("request shows a short summary, says so, and opens the full report", async () => {
  const box = createSandbox();
  const key = ["slt", "cli", "sample"].join("_");
  let extra: Record<string, unknown> = { view_url: view };
  const api = await startFakeApi({
    "GET /api/v1/cli/me": { status: 200, body: { username: "demo", email: "demo@example.com", plan: "free" } },
    "POST /api/v1/cli/projects/request": () => ({ status: 200, body: { content: "## Summary\nThe opening.\n\n## Completed\n- Only in the full report", report_id: "r1", ...extra } }),
  });
  try {
    const configDir = path.join(box.root, "cfg");
    await new CredentialStore(configDir).save({ key, key_prefix: key.slice(0, 12), api_base_url: api.url, created_at: "x" });
    const go = async (argv: string[]) => {
      const lines: string[] = [];
      const opened: string[] = [];
      const code = await run(argv, { interactive: true, out: (l) => lines.push(l), err: (l) => lines.push(l) }, {
        configDir, testApiBaseUrl: api.url, homeDir: configDir, now: () => Date.parse("2026-12-28T12:00:00Z"),
        openUrl: async (url) => { opened.push(url); return true; },
        ask: async (q) => (q.startsWith("Write your report") ? "y" : q.startsWith("Choose 1-5") ? "4" : "1"),
      });
      return { code, opened, text: lines.join("\n") };
    };
    const normal = await go(["request"]);
    expect(normal.code).toBe(0);
    expect(normal.opened).toEqual([view]);
    expect(normal.text).toContain("Your report is ready: 2026 so far\n\nQuick summary:\nThe opening.\n\nThis is only a short summary. Read the full report here:\n" + view);
    expect(normal.text).not.toContain("Only in the full report");
    const printed = await go(["request", "--print"]);
    expect(printed.text).toContain("- Only in the full report");
    expect(printed.opened).toEqual([]);
    // No link from the server, or one that isn't ours: the ordinary page.
    for (const bad of [null, "https://evil.example/r/" + "a".repeat(43), view + "/../x"]) {
      extra = { view_url: bad };
      expect((await go(["request"])).opened).toEqual(["https://product.saltusco.com/reports/r1"]);
    }
    expect((await go(["request", "--nope"])).code).toBe(1);
  } finally {
    await api.close();
    box.cleanup();
  }
}, 60_000);

it("the summary is the first paragraph, cut at a word", () => {
  expect(synopsis("## Summary\n\n**Done** well.\n- x")).toBe("Done well.");
  expect(synopsis("- One\n- Two")).toBe("One");
  const long = synopsis("word ".repeat(100));
  expect(long.length).toBeLessThanOrEqual(301);
  expect(long.endsWith("word…")).toBe(true);
});
