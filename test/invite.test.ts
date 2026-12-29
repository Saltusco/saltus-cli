import { expect, it } from "vitest";
import path from "node:path";
import { CredentialStore } from "../src/auth/store.js";
import { run } from "../src/cli.js";
import { INVITE_LINE, inviteCode } from "../src/invite.js";
import { getVersion } from "../src/version.js";
import { startFakeApi, type FakeResponse } from "./helpers/fakeApi.js";
import { createSandbox } from "./helpers/fixture.js";

const code = "0123456789abcdef".repeat(2);
const link = "https://product.saltusco.com/signup?ref=" + code;
const key = ["slt", "cli", "sample"].join("_");

async function setup(signedIn: boolean) {
  const box = createSandbox();
  let invite: FakeResponse = { status: 200, body: { code, joined: 2, paid: 1, months: 1, this_year: 1, limit: 12 } };
  const api = await startFakeApi({
    "GET /api/v1/cli/me": { status: 200, body: { username: "demo", email: "demo@example.com", plan: "free" } },
    "GET /api/v1/cli/invite": () => invite,
    "POST /api/v1/signup": { status: 200, body: {} },
    "POST /api/v1/signup-confirm": { status: 200, body: { access_token: "testjwt" } },
    "POST /api/v1/cli/device/start": { status: 200, body: { device_code: "dev", user_code: "WDJB-MJHT" } },
    "POST /api/v1/cli/device/approve": { status: 200, body: { status: "approved" } },
    "POST /api/v1/cli/device/poll": { status: 200, body: { status: "approved", account_id: "u", key } },
    "POST /api/v1/cli/browser/redeem": { status: 200, body: { status: "approved", account_id: "u", key } },
    "POST /api/v1/cli/projects/request": { status: 200, body: { content: "Done.", report_id: "r1" } },
  });
  const configDir = path.join(box.root, "cfg");
  if (signedIn) await new CredentialStore(configDir).save({ key, key_prefix: key.slice(0, 12), api_base_url: api.url, created_at: "x" });
  const go = async (argv: string[], answers: string[] = []) => {
    const lines: string[] = [];
    const opened: string[] = [];
    const exit = await run(argv, { interactive: true, out: (l) => lines.push(l), err: (l) => lines.push(l) }, {
      configDir, homeDir: configDir, testApiBaseUrl: api.url, env: {}, now: () => Date.parse("2026-12-28T12:00:00Z"), sleep: async () => undefined,
      openUrl: async (url) => {
        opened.push(url);
        const p = new URLSearchParams(new URL(url).hash.slice(1));
        if (p.get("port")) await fetch(`http://127.0.0.1:${p.get("port")}/saltus?ticket=${"a".repeat(43)}&state=${p.get("state")}`);
        return true;
      },
      ask: async () => answers.shift() ?? "",
    });
    return { exit, opened, text: lines.join("\n") };
  };
  return { api, go, answer: (r: FakeResponse) => { invite = r; }, end: async () => { await api.close(); box.cleanup(); } };
}

it("reads a code or our own link, nothing else", () => {
  expect([code, ` ${link} `].map(inviteCode)).toEqual([code, code]);
  for (const bad of ["", "nope", code + "0", code.toUpperCase(), "https://evil.example/signup?ref=" + code, link + "x"]) expect(inviteCode(bad)).toBeNull();
});

it("saltus invite prints one link and the totals", async () => {
  const t = await setup(true);
  try {
    const ok = await t.go(["invite"]);
    expect(ok.exit).toBe(0);
    for (const part of [link, "Joined 2 · Paid 1 · Free months earned 1"]) expect(ok.text).toContain(part);
    expect(ok.text).not.toContain("maximum");
    expect(ok.text).not.toContain("--invite");   // One link for everyone; the page offers the terminal.
    t.answer({ status: 200, body: { code, joined: 12, paid: 12, months: 12, this_year: 12, limit: 12 } });
    expect((await t.go(["invite"])).text).toContain("this year's maximum");
    for (const bad of [{ status: 404 }, { status: 200, body: { code: "\u001b[31m" } }]) {
      t.answer(bad);
      const off = await t.go(["invite"]);
      expect([off.exit, off.text]).toEqual([1, expect.stringContaining("Invites aren't available right now")]);
    }
  } finally { await t.end(); }
});

it("signup --invite sends the code with an email sign-up, and only there", async () => {
  const t = await setup(false);
  try {
    const done = await t.go(["signup", "--invite", link], ["1", "new@example.com", "New User", "newuser", "testonlysecret", "y", "123456"]);
    expect(done.exit, done.text).toBe(0);
    const carrying = t.api.requests.filter((r) => r.headers["x-saltus-invite"] !== undefined);
    expect(carrying.map((r) => [r.path, r.headers["x-saltus-invite"]])).toEqual([["/api/v1/signup", code]]);
  } finally { await t.end(); }
});

it("signup --invite hands the code to the Google and GitHub page", async () => {
  for (const [choice, provider] of [["2", "google"], ["3", "github"]] as const) {
    const t = await setup(false);
    try {
      const done = await t.go(["signup", "--invite", code], [choice]);
      expect(done.exit, done.text).toBe(0);
      const hash = new URLSearchParams(new URL(done.opened[0] ?? "").hash.slice(1));
      expect([hash.get("provider"), hash.get("ref")]).toEqual([provider, code]);
    } finally { await t.end(); }
  }
});

it("a wrong code stops before anything is created", async () => {
  const t = await setup(false);
  try {
    for (const args of [["--invite", "nope"], ["--invite"], ["--invite="]]) {
      const bad = await t.go(["signup", ...args]);
      expect(bad.exit).toBe(1);
      expect(bad.text).toContain("That invite code isn't right");
    }
    expect(t.api.requests).toHaveLength(0);
  } finally { await t.end(); }
});

it("the invite line follows a finished report, not other commands", async () => {
  const t = await setup(true);
  try {
    expect((await t.go(["request"], ["4", "1", "y"])).text).toContain(INVITE_LINE);
    expect((await t.go(["request"], ["4", "1", "n"])).text).not.toContain(INVITE_LINE);
    expect((await t.go(["whoami"])).text).not.toContain(INVITE_LINE);
  } finally { await t.end(); }
});

it("saltus version works like --version", async () => {
  const t = await setup(false);
  try {
    for (const word of ["version", "--version"]) {
      const shown = await t.go([word]);
      expect([shown.exit, shown.text.split("\n").at(-1)]).toEqual([0, getVersion()]);
    }
  } finally { await t.end(); }
});
