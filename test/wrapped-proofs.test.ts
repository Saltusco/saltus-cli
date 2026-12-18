// Wrapped verify-before-preview: ticked emails are proven with a code before
// the preview, claimed after sign-in, and only verified emails reach the card.
// Real throwaway git repos and a local fake API. No real network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CredentialStore } from "../src/auth/store.js";
import { run, type Io } from "../src/cli.js";
import type { Deps } from "../src/deps.js";
import { totalCommits, type WrappedUpload } from "../src/wrapped/payload.js";
import { cardChanges, isVerified, noreplyParts, PROOF_MESSAGES, PROOFS_PATH } from "../src/wrapped/proofs.js";
import { startFakeApi, type FakeApi, type RecordedRequest } from "./helpers/fakeApi.js";
import { commit, createSandbox, git, initRepo, type Sandbox } from "./helpers/fixture.js";

const KEY = ["slt", "cli", "Pr00fsT3stK3yAbCdEfGhIjKlM"].join("_");
const ME = "ada@example.com"; // the account email
const WORK = "ada@studio.dev"; // a work address: proven with a code
const NOREPLY = "123+ada@users.noreply.github.com";
const OTHER = "bob@example.com";
const SESSION = "S".repeat(43);
const GOOD = "123456";
const ME_BODY = { username: "ada", email: ME, plan: "free", key: { device_name: "test-box" } };
const SHARE = "https://product.saltusco.com/wrapped/AbCdEfGhIjKlMnOpQrStUv";

let box: Sandbox;
let repo: string;

beforeAll(() => {
  box = createSandbox();
  repo = initRepo(path.join(box.root, "code", "app"));
  git(repo, ["config", "user.email", WORK]); // pre-ticked
  const day = (d: number): string => `2026-04-${String(d).padStart(2, "0")}T10:00:00+00:00`;
  // Counts decide the picker order: OTHER 4, WORK 3, ME 2, NOREPLY 1.
  for (let i = 1; i <= 4; i++) commit(repo, { email: OTHER, date: day(i), message: `fix: other ${i}\n`, files: { [`o${i}.ts`]: "x\n" } });
  for (let i = 5; i <= 7; i++) commit(repo, { email: WORK, date: day(i), message: `feat: work ${i}\n`, files: { [`w${i}.ts`]: "x\n" } });
  for (let i = 8; i <= 9; i++) commit(repo, { email: ME, date: day(i), message: `fix: login ${i}\n`, files: { [`m${i}.ts`]: "x\n" } });
  commit(repo, { email: NOREPLY, date: day(10), message: "fix: noreply\n", files: { "n.ts": "x\n" } });
}, 120_000);

afterAll(() => box.cleanup());

let configDir: string;
let api: FakeApi;
let opened: string[];
let questions: string[];

/** /emails after sign-in: the account email plus whatever the test says the account has verified. */
function emailsRoute(verified: string[]) {
  return { status: 200, body: { emails: [ME, ...verified].map((email) => ({ email, verified: true, source: "x" })) } };
}

beforeEach(async () => {
  configDir = mkdtempSync(path.join(tmpdir(), "saltus proofs-"));
  opened = [];
  questions = [];
  api = await startFakeApi({
    "GET /api/v1/cli/me": { status: 200, body: ME_BODY },
    "POST /api/v1/cli/wrapped": { status: 200, body: { share_url: SHARE, created: true, card: { persona: "Night Owl" } } },
    "POST /api/v1/cli/browser/redeem": { status: 200, body: { status: "approved", key: KEY, key_prefix: KEY.slice(0, 12) } },
    [`POST ${PROOFS_PATH}/start`]: (req: RecordedRequest) => {
      const email = (req.body as { email?: string }).email ?? "";
      if (email.endsWith(".local")) return { status: 400, body: { detail: "This address can't receive email." } };
      return { status: 200, body: { session: SESSION, status: "code_sent", expires_in_minutes: 10 } };
    },
    [`POST ${PROOFS_PATH}/confirm`]: (req: RecordedRequest) =>
      (req.body as { code?: string }).code === GOOD
        ? { status: 200, body: { verified: true } }
        : { status: 400, body: { detail: "Invalid or expired code" } },
    [`POST ${PROOFS_PATH}/claim`]: { status: 200, body: { claimed: [WORK], already: [ME], conflicts: [], over_limit: [] } },
    "GET /api/v1/cli/emails": emailsRoute([WORK]),
  });
});

afterEach(async () => {
  await api.close();
  rmSync(configDir, { recursive: true, force: true });
});

async function login(): Promise<void> {
  await new CredentialStore(configDir).save({ key: KEY, key_prefix: KEY.slice(0, 12), api_base_url: api.url, created_at: "x" });
}

async function wrapped(answers: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const io: Io = { out: (t) => (out += t + "\n"), err: (t) => (err += t + "\n"), interactive: true, progress: () => undefined };
  const queue = [...answers];
  const deps: Partial<Deps> = {
    env: {},
    configDir,
    testApiBaseUrl: api.url,
    hostname: () => "test-box",
    now: () => 0,
    sleep: () => Promise.resolve(),
    openUrl: (url) => {
      opened.push(url);
      if (url.includes("/cli/signin#")) {
        const params = new URLSearchParams(new URL(url).hash.slice(1));
        return fetch(`http://127.0.0.1:${params.get("port")}/saltus?ticket=${"a".repeat(43)}&state=${params.get("state")}`).then((r) => r.ok);
      }
      return Promise.resolve(true);
    },
    timeoutMs: 5_000,
    ask: (q) => {
      questions.push(q);
      const a = queue.shift();
      return a === undefined ? Promise.reject(new Error(`Unexpected question: ${q}`)) : Promise.resolve(a);
    },
  };
  const code = await run(["wrapped", path.join(box.root, "code")], io, deps);
  expect(out + err).not.toContain(KEY);
  expect(queue).toEqual([]);
  return { code, out, err: err.replace(/^Using a non-default Saltus API: .*\n/m, "") };
}

const calls = (p: string): RecordedRequest[] => api.requests.filter((r) => r.method === "POST" && r.path === p);
const uploads = (): WrappedUpload[] => calls("/api/v1/cli/wrapped").map((r) => r.body as WrappedUpload);

// Picker: OTHER, WORK (pre-ticked), ME, NOREPLY. "3,4" ticks ME and NOREPLY.
const PICK = ["3,4", ""];
const GOOGLE_UPLOAD_NO_OPEN = ["", "3", "", "n"]; // Get card, Google, Upload, don't open

describe("signed out: prove, preview, sign in, claim, upload", () => {
  it("codes prove WORK and ME; the preview counts them; noreply joins after GitHub is linked", async () => {
    api.routes.set("GET /api/v1/cli/emails", emailsRoute([WORK, "ada@users.noreply.github.com"]));
    const { code, out, err } = await wrapped([...PICK, GOOD, "000000", GOOD, ...GOOGLE_UPLOAD_NO_OPEN]);
    expect(code).toBe(0);
    expect(out).toContain(PROOF_MESSAGES.intro);
    expect(out).toContain(PROOF_MESSAGES.noreply(NOREPLY));
    expect(err).toContain(PROOF_MESSAGES.wrong);
    expect(out).toContain(PROOF_MESSAGES.proven(WORK));
    expect(out).toContain(PROOF_MESSAGES.proven(ME));
    expect(out).toMatch(/Commits\s+5\b/); // preview: WORK 3 + ME 2, not OTHER, not NOREPLY yet
    // No code was ever requested for the noreply address.
    expect(calls(`${PROOFS_PATH}/start`).map((r) => (r.body as { email: string }).email)).toEqual([WORK, ME]);
    // The second start reused the first session.
    expect((calls(`${PROOFS_PATH}/start`)[1]?.body as { session?: string }).session).toBe(SESSION);
    // Claimed once, with the device key, after sign-in.
    const claims = calls(`${PROOFS_PATH}/claim`);
    expect(claims).toHaveLength(1);
    expect(claims[0]?.body).toEqual({ session: SESSION });
    expect(String(claims[0]?.headers.authorization)).toContain("Bearer ");
    expect(out).toContain("Commits         5 (+1 when you sign in with GitHub)");
    expect(out).toContain("4. Sign in with GitHub (also counts your 1 noreply commit)");
    expect(out).toContain("Your card: 6 commits (the preview showed 5).");
    expect(out).toContain("  + 1 from your GitHub noreply address, confirmed by your linked GitHub");
    expect(uploads().map(totalCommits)).toEqual([6]); // + the noreply commit (other form of the same GitHub account)
  });

  it("GitHub id known but no login stored (signed in with GitHub): the noreply still counts", async () => {
    api.routes.set("GET /api/v1/cli/emails", { status: 200, body: { ...emailsRoute([WORK]).body, github: { id: 123, login: null } } });
    const { code, out } = await wrapped([...PICK, GOOD, GOOD, ...GOOGLE_UPLOAD_NO_OPEN]);
    expect(code).toBe(0);
    expect(out).toContain("  + 1 from your GitHub noreply address, confirmed by your linked GitHub");
    expect(uploads().map(totalCommits)).toEqual([6]);
  });

  it("another GitHub id never matches, even with the same login", async () => {
    api.routes.set("GET /api/v1/cli/emails", { status: 200, body: { ...emailsRoute([WORK]).body, github: { id: 999, login: "ada" } } });
    const { code, out } = await wrapped([...PICK, GOOD, GOOD, ...GOOGLE_UPLOAD_NO_OPEN]);
    expect(code).toBe(0);
    expect(out).toContain("1 from your GitHub noreply address not counted");
    expect(uploads().map(totalCommits)).toEqual([5]);
  });

  it("--email typed by hand also asks for codes", async () => {
    let out = "";
    const io: Io = { out: (t) => (out += t + "\n"), err: (t) => (out += t + "\n"), interactive: true, progress: () => undefined };
    const answers = [GOOD, "n"]; // code for WORK, don't get the card
    const code = await run(["wrapped", path.join(box.root, "code"), "--email", WORK], io, {
      env: {}, configDir, testApiBaseUrl: api.url, hostname: () => "test-box", now: () => 0, sleep: () => Promise.resolve(),
      openUrl: () => Promise.resolve(true), timeoutMs: 5_000,
      ask: (q) => { questions.push(q); const a = answers.shift(); return a === undefined ? Promise.reject(new Error(q)) : Promise.resolve(a); },
    });
    expect(code).toBe(0);
    expect(calls(`${PROOFS_PATH}/start`).map((r) => (r.body as { email: string }).email)).toEqual([WORK]);
    expect(out).toContain(PROOF_MESSAGES.proven(WORK));
    expect(out).toMatch(/Commits\s+3\b/);
  });

  it("noreply commits stay out when the account isn't linked to that GitHub, and the user is told why", async () => {
    api.routes.set("GET /api/v1/cli/emails", emailsRoute([WORK]));
    const { code, out } = await wrapped([...PICK, GOOD, GOOD, ...GOOGLE_UPLOAD_NO_OPEN]);
    expect(code).toBe(0);
    expect(out).toContain("Your card: 5 commits, the same as the preview.");
    expect(out).toContain("  1 from your GitHub noreply address not counted: this Saltus account isn't linked to that GitHub.");
    expect(uploads().map(totalCommits)).toEqual([5]);
  });

  it("one email taken while noreply joins: says exactly what moved, never a vague loss", async () => {
    // Preview: WORK 3 + ME 2 = 5. Card: ME is taken (-2), the noreply joins (+1): WORK 3 + noreply 1 = 4.
    git(repo, ["config", "user.email", WORK]);
    api.routes.set(`POST ${PROOFS_PATH}/claim`, { status: 200, body: { claimed: [WORK], already: [], conflicts: [ME], over_limit: [] } });
    api.routes.set("GET /api/v1/cli/me", { status: 200, body: { ...ME_BODY, email: "other@example.com" } });
    api.routes.set("GET /api/v1/cli/emails", { status: 200, body: { emails: [{ email: WORK, verified: true, source: "commit_email" }], github: { id: 123, login: null } } });
    const { code, out, err } = await wrapped([...PICK, GOOD, GOOD, ...GOOGLE_UPLOAD_NO_OPEN]);
    expect(code).toBe(0);
    expect(out).toContain("Your card: 4 commits (the preview showed 5).");
    expect(out).toContain(`  - 2 from ${ME}: already verified on another Saltus account`);
    expect(out).toContain("  + 1 from your GitHub noreply address, confirmed by your linked GitHub");
    expect(out + err).not.toContain("aren't counted (see above)");
    expect(uploads().map(totalCommits)).toEqual([4]);
  });

  it("a skipped email never counts, in the preview or the card", async () => {
    api.routes.set("GET /api/v1/cli/emails", emailsRoute([]));
    const { code, out } = await wrapped([...PICK, "", GOOD, ...GOOGLE_UPLOAD_NO_OPEN]);
    expect(code).toBe(0);
    expect(out).toContain(PROOF_MESSAGES.skipped(WORK));
    expect(out).toMatch(/Commits\s+2\b/);
    expect(uploads().map(totalCommits)).toEqual([2]);
  });

  it("an email taken by another account is dropped and reported, and the card is recounted", async () => {
    api.routes.set(`POST ${PROOFS_PATH}/claim`, { status: 200, body: { claimed: [], already: [ME], conflicts: [WORK], over_limit: [] } });
    api.routes.set("GET /api/v1/cli/emails", emailsRoute([]));
    const { code, out } = await wrapped([...PICK, GOOD, GOOD, ...GOOGLE_UPLOAD_NO_OPEN]);
    expect(code).toBe(0);
    expect(out).toContain("Your card: 2 commits (the preview showed 5).");
    expect(out).toContain(`  - 3 from ${WORK}: already verified on another Saltus account`);
    expect(uploads().map(totalCommits)).toEqual([2]);
  });

  it("nothing proven and no noreply: stops before sign-in, uploads nothing", async () => {
    const { code, out } = await wrapped(["", ""]); // keep WORK only, skip its code
    expect(code).toBe(0);
    expect(out).toContain("None of your emails were confirmed");
    expect(calls(`${PROOFS_PATH}/claim`)).toEqual([]);
    expect(uploads()).toEqual([]);
  });

  it("an address that can't receive mail is skipped with the server's reason", async () => {
    // Type an extra address into the picker; WORK stays pre-ticked.
    const { code, err } = await wrapped(["dev@box.local", "", GOOD, ...GOOGLE_UPLOAD_NO_OPEN]);
    expect(code).toBe(0);
    expect(err).toContain("can't receive email");
    expect(uploads().map(totalCommits)).toEqual([3]);
  });
});

describe("signed in, and older servers", () => {
  it("signed in: emails the account already verified need no code", async () => {
    await login();
    const { code } = await wrapped(["", "", "", "n"]); // ME and WORK pre-ticked; Get card, Upload, don't open
    expect(code).toBe(0);
    expect(calls(`${PROOFS_PATH}/start`)).toEqual([]);
    expect(calls(`${PROOFS_PATH}/claim`)).toEqual([]);
    expect(uploads().map(totalCommits)).toEqual([5]);
  });

  it("server without proof endpoints: preview as before, checked at sign-in", async () => {
    api.routes.delete(`POST ${PROOFS_PATH}/start`);
    api.routes.set("GET /api/v1/cli/emails", emailsRoute([]));
    const { code, out, err } = await wrapped([...PICK, ...GOOGLE_UPLOAD_NO_OPEN]);
    expect(code).toBe(0);
    expect(err).toContain(PROOF_MESSAGES.unavailable);
    expect(out).toMatch(/Commits\s+6\n/); // old behaviour: every ticked email in the preview
    expect(err).toContain("Only verified commit emails count");
    expect(uploads().map(totalCommits)).toEqual([2]);
  });
});

describe("what changed between preview and card", () => {
  const rep = (email: string, n: number): string[] => Array<string>(n).fill(email);
  it("same total: says so, and lists both moves", () => {
    const preview = [...rep("saltusco01@gmail.com", 392), ...rep("maroelias001@gmail.com", 29)];
    const card = [...rep("saltusco01@gmail.com", 392), ...rep("205373395+saltusco@users.noreply.github.com", 29)];
    expect(cardChanges(preview, card, { conflicts: ["maroelias001@gmail.com"], overLimit: [] }, 29)).toEqual([
      "Your card: 421 commits, the same as the preview.",
      "  - 29 from maroelias001@gmail.com: already verified on another Saltus account",
      "  + 29 from your GitHub noreply address, confirmed by your linked GitHub",
    ]);
  });
  it("nothing changed: nothing printed", () => {
    expect(cardChanges(rep("a@x.dev", 3), rep("a@x.dev", 3), { conflicts: [], overLimit: [] }, 0)).toEqual([]);
  });
  it("over the 10-email limit gets its own reason", () => {
    expect(cardChanges([...rep("a@x.dev", 2), "b@x.dev"], rep("a@x.dev", 2), { conflicts: [], overLimit: ["b@x.dev"] }, 0)[1])
      .toBe("  - 1 from b@x.dev: not added, your account already has 10 verified commit emails");
  });
});

describe("noreply matching", () => {
  it("reads both noreply forms", () => {
    expect(noreplyParts("123+Ada@users.noreply.github.com")).toEqual({ id: "123", login: "ada" });
    expect(noreplyParts("ada@users.noreply.github.com")).toEqual({ id: null, login: "ada" });
    expect(noreplyParts("ada@example.com")).toBeNull();
  });

  it("matches the other form of the same account, never another account", () => {
    expect(isVerified(NOREPLY, new Set(["ada@users.noreply.github.com"]))).toBe(true);
    expect(isVerified("ada@users.noreply.github.com", new Set([NOREPLY]))).toBe(true);
    expect(isVerified(NOREPLY, new Set(["999+ada@users.noreply.github.com"]))).toBe(false); // ids differ
    expect(isVerified(NOREPLY, new Set(["eve@users.noreply.github.com"]))).toBe(false);
    expect(isVerified("ADA@Example.com", new Set([ME]))).toBe(true);
    expect(isVerified(OTHER, new Set([ME]))).toBe(false);
  });
});
