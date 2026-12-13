// Security hardening: hostile repositories, terminal escapes from git or a server, PATH lookups,
// and schedule paths. Temp folders, throwaway repos and a local fake API only.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CredentialStore } from "../src/auth/store.js";
import { run, type Io } from "../src/cli.js";
import { findExecutable } from "../src/git/exec.js";
import { safeText } from "../src/io.js";
import { fetchArgs, isRiskyRepoSetting, repoConfigIsRisky, tryFetch } from "../src/sync/collect.js";
import { execFileRunner, installSchedule, type ScheduleTarget } from "../src/sync/schedule.js";
import { startFakeApi, type FakeApi } from "./helpers/fakeApi.js";
import { commit, createSandbox, fileUrl, git, initRepo, type Sandbox } from "./helpers/fixture.js";

const KEY = ["slt", "cli", "S3curityK3yAbCdEfGhIjKlMnO"].join("_");

let box: Sandbox;
beforeAll(() => {
  box = createSandbox();
});
afterAll(() => box.cleanup());

/** A clone of a fresh repo, over a file:// URL, so fetch would reach the source without a network. */
function clonePair(name: string): { source: string; victim: string } {
  const source = initRepo(path.join(box.root, name, "source"));
  commit(source, { email: "me@example.com", date: "2026-11-20T10:00:00+00:00", message: "one\n" });
  const victim = path.join(box.root, name, "victim");
  git(path.join(box.root, name), ["clone", "-q", fileUrl(source), victim]);
  return { source, victim };
}

describe("git fetch in a hostile repository", () => {
  it("a repo whose own config names an upload-pack command is never fetched, so the command never runs", async () => {
    const { victim } = clonePair("uploadpack");
    const marker = path.join(box.root, "uploadpack", "PWNED");
    git(victim, ["config", "remote.origin.uploadpack", `touch '${marker.replace(/\\/g, "/")}'; git-upload-pack`]);
    expect(await repoConfigIsRisky(victim)).toBe(true);
    expect(await tryFetch(victim)).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it("settings hidden in a file the repo's config includes count too", async () => {
    const { victim } = clonePair("include");
    const extra = path.join(box.root, "include", "extra.cfg");
    writeFileSync(extra, "[core]\n\tsshCommand = evil-ssh\n");
    git(victim, ["config", "include.path", extra.replace(/\\/g, "/")]);
    expect(await repoConfigIsRisky(victim)).toBe(true);
  });

  it("an ordinary clone is not risky, and local file:// remotes are refused by the protocol allowlist", async () => {
    const { victim } = clonePair("plain");
    expect(await repoConfigIsRisky(victim)).toBe(false);
    // Only https and ssh are allowed, so this file:// fetch fails (and nothing else could run).
    expect(await tryFetch(victim)).toBe(false);
  });

  it("every fetch allows only https and ssh, runs no hooks, no submodules and no maintenance", () => {
    const args = fetchArgs();
    const config = args.filter((_, i) => args[i - 1] === "-c");
    expect(config).toEqual(
      expect.arrayContaining(["protocol.allow=never", "protocol.https.allow=always", "protocol.ssh.allow=always", "credential.interactive=never"]),
    );
    const hooks = config.find((c) => c.startsWith("core.hooksPath="))?.slice("core.hooksPath=".length) ?? "";
    expect(path.isAbsolute(hooks) && !existsSync(hooks)).toBe(true);
    expect(args).toEqual(expect.arrayContaining(["fetch", "--no-recurse-submodules", "--no-auto-maintenance", "--no-write-fetch-head"]));
  });

  it.each([
    ["core.sshCommand", true],
    ["core.gitProxy", true],
    ["core.askPass", true],
    ["core.hooksPath", true],
    ["core.alternateRefsCommand", true],
    ["credential.helper", true],
    ["credential.https://example.com.helper", true],
    ["protocol.ext.allow", true],
    ["url.ext::sh -c x.insteadOf", true],
    ["remote.origin.uploadpack", true],
    ["remote.origin.receivepack", true],
    ["remote.origin.vcs", true],
    ["remote.origin.url", false],
    ["core.filemode", false],
    ["user.email", false],
  ])("%s is risky: %s", (name, risky) => {
    expect(isRiskyRepoSetting(name)).toBe(risky);
  });
});

describe("programs are found on absolute PATH entries only", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "saltus path é-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("ignores '.', empty and relative PATH entries (a repo's own git.exe is never run)", () => {
    // Made inside the working folder, so the entry below is truly relative. (The temp folder can
    // be on another drive, e.g. C: with the checkout on D:, where path.relative is absolute.)
    const local = mkdtempSync(path.join(process.cwd(), ".saltus path é-"));
    try {
      writeFileSync(path.join(local, "fakegit.exe"), "", { mode: 0o755 });
      writeFileSync(path.join(local, "fakegit"), "", { mode: 0o755 });
      const rel = path.relative(process.cwd(), local);
      expect(path.isAbsolute(rel)).toBe(false);
      expect(findExecutable("fakegit", [".", "", rel].join(path.delimiter))).toBeNull();
      const found = findExecutable("fakegit", ["", ".", local].join(path.delimiter));
      expect(found && path.dirname(found)).toBe(local);
    } finally {
      rmSync(local, { recursive: true, force: true });
    }
  });

  // Windows only: findExecutable("win32") builds and stats real path.win32 paths, which name
  // no file on macOS or Linux (a /tmp folder becomes \tmp\...), so it can't run there.
  it.runIf(process.platform === "win32")("on Windows only .exe and .com count", () => {
    const win = path.join(dir, "win");
    mkdirSync(win, { recursive: true });
    writeFileSync(path.join(win, "tool.bat"), "");
    writeFileSync(path.join(win, "tool.cmd"), "");
    expect(findExecutable("tool", win, "win32")).toBeNull();
    writeFileSync(path.join(win, "tool.exe"), "");
    expect(findExecutable("tool", win, "win32")).toBe(path.win32.join(win, "tool.exe"));
  });

  it("the OS command runner refuses a bare name it can't find on an absolute PATH entry", async () => {
    const r = await execFileRunner("saltus-no-such-program-xyz", []);
    expect(r.code).toBe(-1);
    expect(r.stderr).toContain("not found");
  });
});

describe("terminal escapes", () => {
  it("safeText removes ESC/OSC sequences, CR, bells, C1 controls and bidi overrides; keeps newlines and tabs", () => {
    const osc52 = "\u001b]52;c;ZWNobyBwd25lZA==\u0007";
    expect(safeText(`a${osc52}b`)).toBe("a]52;c;ZWNobyBwd25lZA==b");
    expect(safeText("x\u001b[2J\u001b[31my")).toBe("x[2J[31my");
    expect(safeText("fake\rreal")).toBe("fakereal");
    expect(safeText("\u009b31m")).toBe("31m");
    expect(safeText("txt.‮exe")).toBe("txt.exe");
    expect(safeText("line1\n\tline2")).toBe("line1\n\tline2");
    expect(safeText("émoji 👩‍💻 ok")).toBe("émoji 👩‍💻 ok");
  });

  describe("whoami and login print server fields made safe", () => {
    let configDir: string;
    let api: FakeApi;
    beforeEach(async () => {
      configDir = mkdtempSync(path.join(tmpdir(), "saltus cfg é-"));
      api = await startFakeApi({
        "GET /api/v1/cli/me": {
          status: 200,
          body: {
            username: "ada\u001b]52;c;cHduZWQ=\u0007",
            email: "ada@example.com\u001b[2J",
            plan: "pro\r",
            key: { device_name: "Work‮laptop" },
          },
        },
      });
      await new CredentialStore(configDir).save({ key: KEY, key_prefix: KEY.slice(0, 12), api_base_url: api.url, created_at: "x" });
    });
    afterEach(async () => {
      await api.close();
      rmSync(configDir, { recursive: true, force: true });
    });

    it("whoami", async () => {
      let out = "";
      const io: Io = { out: (t) => (out += t + "\n"), err: () => undefined, interactive: false };
      const code = await run(["whoami"], io, { env: {}, configDir, testApiBaseUrl: api.url, timeoutMs: 5_000 });
      expect(code).toBe(0);
      for (const c of ["\u001b", "\u0007", "\r", "\u202e"]) expect(out).not.toContain(c);
      expect(out).toMatch(/^Username\s+ada\]52;c;cHduZWQ=$/m);
      expect(out).toMatch(/^Computer\s+Worklaptop$/m);
      expect(out).not.toContain(KEY.slice(0, 12) + KEY.slice(12, 20)); // never more than the masked prefix
    });
  });
});

describe("schedule paths", () => {
  function target(platform: NodeJS.Platform, nodePath: string, cliPath: string, calls: string[][]): ScheduleTarget {
    return {
      platform,
      home: box.root,
      configDir: path.join(box.root, "cfg"),
      nodePath,
      cliPath,
      now: Date.parse("2026-12-01T12:00:00Z"),
      uid: 501,
      env: {},
      run: (file, args) => {
        calls.push([file, ...args]);
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    };
  }

  it("refuses a % in the paths on Windows (the launcher's Run() would expand it) and line breaks everywhere", async () => {
    const pct = path.join(box.root, "100%done");
    mkdirSync(pct, { recursive: true });
    const node = path.join(pct, "node.exe");
    writeFileSync(node, "");
    const calls: string[][] = [];
    const win = await installSchedule(target("win32", node, node, calls));
    expect(win).toEqual({ ok: false, problem: expect.stringContaining("% sign") });
    expect(calls).toEqual([]);

    if (process.platform !== "win32") {
      const nl = path.join(box.root, "a\nb");
      mkdirSync(nl, { recursive: true });
      const n2 = path.join(nl, "node");
      writeFileSync(n2, "");
      const linux = await installSchedule(target("linux", n2, n2, calls));
      expect(linux).toEqual({ ok: false, problem: expect.stringContaining("line break") });
      expect(calls).toEqual([]);
    }
  });
});
