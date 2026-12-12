// The hourly schedule (per OS, with mocked OS commands), the no-shell guarantee, the sync lock,
// `saltus update`, the no-argument menu and per-command help. No real OS scheduler is touched.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CredentialStore } from "../src/auth/store.js";
import { run, type Io } from "../src/cli.js";
import { COMMANDS } from "../src/commands.js";
import type { Deps } from "../src/deps.js";
import { menuKey } from "../src/menu.js";
import { HOURLY_ON_MESSAGE } from "../src/sync/commands.js";
import {
  CRON_MARKER,
  cronLine,
  execFileRunner,
  installSchedule,
  launchAgentPath,
  LAUNCHER_FILE,
  mergeCrontab,
  readSchedule,
  removeSchedule,
  SCHEDULE_FILE,
  systemdUnitDir,
  TASK_NAME,
  type RunResult,
  type ScheduleTarget,
} from "../src/sync/schedule.js";
import { emptyState, LOCK_FILE, StateStore } from "../src/sync/state.js";
import { compareVersions } from "../src/update.js";
import { deadUrl, startFakeApi, type FakeApi } from "./helpers/fakeApi.js";

// Every child process this file starts goes through these wrappers, so the test can see
// exactly how programs are started (and that no shell is ever asked for).
const calls = vi.hoisted(() => ({ execFile: [] as unknown[][], exec: 0, spawnShell: 0 }));
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    execFile: (...args: Parameters<typeof real.execFile>) => {
      calls.execFile.push(args);
      return (real.execFile as (...a: unknown[]) => ReturnType<typeof real.execFile>)(...args);
    },
    exec: (...args: unknown[]) => {
      calls.exec += 1;
      return (real.exec as (...a: unknown[]) => unknown)(...args);
    },
  };
});

const KEY = ["slt", "cli", "Sch3duleT3stK3yAbCdEfGhIjK"].join("_");
const NOW = Date.parse("2026-12-01T12:34:00Z");

let dir: string;
let home: string;
let nodePath: string;
let cliPath: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "saltus sched é-"));
  home = path.join(dir, "home");
  mkdirSync(home);
  // Stand-ins for node and dist/index.js, in a folder with a space and a non-ASCII character.
  const bin = path.join(dir, "Program Files é");
  mkdirSync(bin);
  nodePath = path.join(bin, "node.exe");
  cliPath = path.join(bin, "index.js");
  writeFileSync(nodePath, "");
  writeFileSync(cliPath, "");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A scripted OS: records every call and answers from `answer`. */
function mockOs(answer: (file: string, args: readonly string[], input?: string) => Partial<RunResult> = () => ({})) {
  const seen: { file: string; args: string[]; input?: string }[] = [];
  const run = (file: string, args: readonly string[], options?: { input?: string }): Promise<RunResult> => {
    // Argument arrays only: the runner type has no shell option, and every argument is a separate string.
    expect(Array.isArray(args)).toBe(true);
    seen.push({ file, args: [...args], ...(options?.input !== undefined ? { input: options.input } : {}) });
    return Promise.resolve({ code: 0, stdout: "", stderr: "", ...answer(file, args, options?.input) });
  };
  return { run, seen };
}

function target(platform: NodeJS.Platform, run: ScheduleTarget["run"], env: NodeJS.ProcessEnv = {}): ScheduleTarget {
  return { platform, home, configDir: path.join(dir, "config"), nodePath, cliPath, run, now: NOW, uid: 501, env };
}

function utf16(file: string): string {
  const raw = readFileSync(file);
  expect([...raw.subarray(0, 2)]).toEqual([0xff, 0xfe]); // UTF-16LE with BOM
  return raw.subarray(2).toString("utf16le");
}

describe("Windows: Task Scheduler", () => {
  const SCHTASKS = "C:\\Windows\\System32\\schtasks.exe";

  it("installs a per-user hourly task that runs a hidden launcher, and re-installs idempotently", async () => {
    let xml = "";
    const os = mockOs((file, args) => {
      if (args[0] === "/Create") xml = utf16(args[4] ?? "");
      return {};
    });
    const t = target("win32", os.run, { SystemRoot: "C:\\Windows" });
    expect(await installSchedule(t)).toEqual({ ok: true, method: "task" });

    const xmlPath = path.join(t.configDir, "saltus-sync-task.xml");
    expect(os.seen).toEqual([{ file: SCHTASKS, args: ["/Create", "/TN", TASK_NAME, "/XML", xmlPath, "/F"] }]);
    expect(existsSync(xmlPath)).toBe(false); // the temporary definition is removed

    // No console window: the task starts wscript.exe (a GUI program) with the launcher.
    expect(xml).toContain("<Command>C:\\Windows\\System32\\wscript.exe</Command>");
    const launcher = path.join(t.configDir, LAUNCHER_FILE);
    expect(xml).toContain(`<Arguments>//B //Nologo &quot;${launcher}&quot;</Arguments>`);
    expect(xml).toContain("<Interval>PT1H</Interval>");
    expect(xml).toContain("<LogonType>InteractiveToken</LogonType>"); // current user, no password, no admin
    expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(xml).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");

    const script = utf16(launcher);
    expect(script).toContain(JSON.stringify(`"${nodePath}" "${cliPath}" sync --quiet`));
    expect(script).toContain(".Run(command, 0, true)"); // 0 = hidden window

    const record = await readSchedule(t.configDir);
    expect(record).toMatchObject({ method: "task", node_path: nodePath, cli_path: cliPath, last_run_at: null });

    // Again: /F replaces the task, so there is still exactly one.
    expect((await installSchedule(t)).ok).toBe(true);
    expect(os.seen.map((c) => c.args[0])).toEqual(["/Create", "/Create"]);
  });

  it("removes the task and launcher; removing twice is fine", async () => {
    let exists = true;
    const os = mockOs((_file, args) => {
      if (args[0] === "/Query") return { code: exists ? 0 : 1 };
      if (args[0] === "/Delete") exists = false;
      return {};
    });
    const t = target("win32", os.run, { SystemRoot: "C:\\Windows" });
    await installSchedule(t);
    os.seen.length = 0;
    expect(await removeSchedule(t)).toEqual({ removed: true });
    expect(os.seen).toEqual([
      { file: SCHTASKS, args: ["/Query", "/TN", TASK_NAME] },
      { file: SCHTASKS, args: ["/Delete", "/TN", TASK_NAME, "/F"] },
    ]);
    expect(existsSync(path.join(t.configDir, LAUNCHER_FILE))).toBe(false);
    expect(existsSync(path.join(t.configDir, SCHEDULE_FILE))).toBe(false);
    os.seen.length = 0;
    expect(await removeSchedule(t)).toEqual({ removed: true });
    expect(os.seen.map((c) => c.args[0])).toEqual(["/Query"]);
  });

  it("reports a failed install without recording it", async () => {
    const os = mockOs(() => ({ code: 1, stderr: "ERROR: Access is denied." }));
    const t = target("win32", os.run, { SystemRoot: "C:\\Windows" });
    expect(await installSchedule(t)).toEqual({ ok: false, problem: "schtasks /Create failed (exit 1): ERROR: Access is denied." });
    expect(await readSchedule(t.configDir)).toBeNull();
  });
});

describe("macOS: LaunchAgent", () => {
  it("writes the plist, loads it for this user only, and removes it", async () => {
    const os = mockOs();
    const t = target("darwin", os.run);
    expect(await installSchedule(t)).toEqual({ ok: true, method: "launchd" });
    const plist = launchAgentPath(home);
    expect(plist).toBe(path.join(home, "Library", "LaunchAgents", "com.saltusco.sync.plist"));
    expect(os.seen).toEqual([
      { file: "/bin/launchctl", args: ["bootout", "gui/501/com.saltusco.sync"] },
      { file: "/bin/launchctl", args: ["bootstrap", "gui/501", plist] },
    ]);
    const text = readFileSync(plist, "utf8");
    expect(text).toContain("<key>StartInterval</key>\n  <integer>3600</integer>");
    expect(text).toContain(`<string>${nodePath}</string>\n    <string>${cliPath}</string>\n    <string>sync</string>\n    <string>--quiet</string>`);

    expect((await installSchedule(t)).ok).toBe(true); // idempotent: bootout + bootstrap again

    os.seen.length = 0;
    expect(await removeSchedule(t)).toEqual({ removed: true });
    expect(os.seen).toEqual([{ file: "/bin/launchctl", args: ["bootout", "gui/501/com.saltusco.sync"] }]);
    expect(existsSync(plist)).toBe(false);
  });
});

describe("Linux: systemd user timer", () => {
  it("installs a timer when a systemd user session exists, and removes it", async () => {
    const os = mockOs();
    const t = target("linux", os.run);
    expect(await installSchedule(t)).toEqual({ ok: true, method: "systemd" });
    const unitDir = systemdUnitDir(home, {});
    expect(os.seen).toEqual([
      { file: "systemctl", args: ["--user", "show-environment"] },
      { file: "systemctl", args: ["--user", "daemon-reload"] },
      { file: "systemctl", args: ["--user", "enable", "--now", "saltus-sync.timer"] },
    ]);
    const service = readFileSync(path.join(unitDir, "saltus-sync.service"), "utf8");
    expect(service).toContain(`ExecStart="${nodePath.replace(/\\/g, "\\\\")}" "${cliPath.replace(/\\/g, "\\\\")}" sync --quiet`);
    expect(readFileSync(path.join(unitDir, "saltus-sync.timer"), "utf8")).toContain("OnCalendar=hourly");

    os.seen.length = 0;
    expect(await removeSchedule(t)).toEqual({ removed: true });
    expect(os.seen).toEqual([
      { file: "systemctl", args: ["--user", "disable", "--now", "saltus-sync.timer"] },
      { file: "systemctl", args: ["--user", "daemon-reload"] },
    ]);
    expect(existsSync(path.join(unitDir, "saltus-sync.timer"))).toBe(false);
  });
});

describe("Linux: crontab fallback", () => {
  const OTHERS = "MAILTO=me@example.com\n0 1 * * * /usr/local/bin/backup --all   # nightly\n\n# a comment\n";

  function cronOs(initial: string | null) {
    let table = initial;
    const os = mockOs((file, args, input) => {
      if (file === "systemctl") return { code: 1, stderr: "Failed to connect to bus" };
      if (args[0] === "-l") return table === null ? { code: 1, stderr: "no crontab for ada" } : { stdout: table };
      if (args[0] === "-") table = input ?? "";
      return {};
    });
    return { os, table: () => table };
  }

  it("adds one marked line, never touches other lines, re-installs without duplicating, and removes only its line", async () => {
    const { os, table } = cronOs(OTHERS);
    const t = target("linux", os.run);
    expect(await installSchedule(t)).toEqual({ ok: true, method: "cron" });
    const line = `34 * * * * '${nodePath}' '${cliPath}' sync --quiet >/dev/null 2>&1 ${CRON_MARKER}`;
    expect(table()).toBe(OTHERS + line + "\n");
    expect(os.seen.find((c) => c.args[0] === "-")?.file).toBe("crontab");

    await installSchedule(t);
    expect(table()).toBe(OTHERS + line + "\n");

    await removeSchedule(t);
    expect(table()).toBe(OTHERS);
  });

  it("works with no crontab yet", async () => {
    const { os, table } = cronOs(null);
    await installSchedule(target("linux", os.run));
    expect(table()).toBe(cronLine(nodePath, cliPath, NOW) + "\n");
  });

  it("quotes paths for /bin/sh", () => {
    expect(cronLine("/opt/it's here/node", "/x/index.js", NOW)).toContain(`'/opt/it'\\''s here/node' '/x/index.js'`);
    expect(mergeCrontab("a\nb # saltus-sync\nc", null)).toBe("a\nc\n");
  });
});

describe("no shell, ever", () => {
  it("the real runner uses execFile with an argument array and no shell option", async () => {
    calls.execFile.length = 0;
    const r = await execFileRunner(process.execPath, ["-e", "process.stdout.write(require('fs').readFileSync(0,'utf8'))"], { input: "a b; echo c" });
    expect(r).toEqual({ code: 0, stdout: "a b; echo c", stderr: "" }); // stdin is data, never a command
    const [file, args, options] = calls.execFile[0] as [string, string[], Record<string, unknown>];
    expect(file).toBe(process.execPath);
    expect(Array.isArray(args)).toBe(true);
    expect(options.shell).toBeUndefined();
    expect(options.windowsHide).toBe(true);
    expect(calls.exec).toBe(0);
  });

  it("a program that does not exist fails cleanly", async () => {
    const r = await execFileRunner("saltus-no-such-program-xyz", []);
    expect(r.code).toBe(-1);
    expect(r.stderr).toContain("ENOENT");
  });
});

// ---------------------------------------------------------------- through the CLI

let api: FakeApi;

async function cli(argv: string[], extra: Partial<Deps> = {}, interactive = false) {
  let out = "";
  let err = "";
  const io: Io = { out: (t) => (out += t + "\n"), err: (t) => (err += t + "\n"), interactive };
  const code = await run(argv, io, {
    env: {},
    configDir: path.join(dir, "config"),
    testApiBaseUrl: api.url,
    now: () => NOW,
    timeoutMs: 5_000,
    homeDir: home,
    nodePath,
    cliPath,
    ...extra,
  });
  expect(out + err).not.toContain(KEY);
  return { code, out, err };
}

describe("saltus sync --schedule, status, logout", () => {
  beforeEach(async () => {
    api = await startFakeApi({ "POST /api/v1/cli/logout": { status: 200, body: {} } });
    await new CredentialStore(path.join(dir, "config")).save({ key: KEY, key_prefix: "x", api_base_url: api.url, created_at: "x" });
  });
  afterEach(() => api.close());

  it("on, status, broken path, off", async () => {
    const os = mockOs();
    const deps = { platform: "darwin" as const, runCommand: os.run };
    const on = await cli(["sync", "--schedule", "on"], deps);
    expect(on.code).toBe(0);
    expect(on.out).toContain(HOURLY_ON_MESSAGE);
    const state = await new StateStore(path.join(dir, "config")).read();
    expect(state?.auto_sync).toBe(true);

    let st = await cli(["status"], deps);
    expect(st.out).toMatch(/Schedule\s+on, every hour \(LaunchAgent com\.saltusco\.sync\)/);
    expect(st.out).toMatch(/Last run\s+not yet/);

    // A scheduled run (`sync --quiet`) is recorded, and it respects pause.
    await cli(["pause"], deps);
    const before = api.requests.length;
    expect((await cli(["sync", "--quiet"], deps)).code).toBe(0);
    expect(api.requests).toHaveLength(before);
    expect((await readSchedule(path.join(dir, "config")))?.last_run_at).toBe(new Date(NOW).toISOString());

    // After a Node upgrade the stored node path is gone: status says what to do.
    rmSync(nodePath);
    st = await cli(["status"], deps);
    expect(st.out).toContain(`installed, but ${nodePath} no longer exists, so it can't run. Run: saltus sync --schedule on`);
    writeFileSync(nodePath, "");

    const off = await cli(["sync", "--schedule", "off"], deps);
    expect(off.out).toContain("Hourly sync is off.");
    expect(existsSync(launchAgentPath(home))).toBe(false);
    expect((await cli(["status"], deps)).out).toMatch(/Schedule\s+off/);
  });

  it("logout removes the schedule", async () => {
    const os = mockOs();
    const deps = { platform: "darwin" as const, runCommand: os.run };
    await cli(["sync", "--schedule", "on"], deps);
    const out = await cli(["logout"], deps);
    expect(out.out).toContain("Logged out.");
    expect(out.out).toContain("Hourly sync removed.");
    expect(existsSync(launchAgentPath(home))).toBe(false);
  });

  it("refuses bad arguments and needs a login to turn on", async () => {
    expect((await cli(["sync", "--schedule", "maybe"])).code).toBe(1);
    await new CredentialStore(path.join(dir, "config")).clear();
    const r = await cli(["sync", "--schedule", "on"], { platform: "darwin", runCommand: mockOs().run });
    expect(r.code).toBe(1);
    expect(r.err).toContain("Not logged in");
  });

  it("a test that forgets to mock the OS cannot change this computer", async () => {
    await expect(cli(["sync", "--schedule", "on"], { platform: "darwin" })).rejects.toThrow("Tests must mock runCommand");
    expect(existsSync(launchAgentPath(home))).toBe(true); // only the file under the temp home was written
    expect(await readSchedule(path.join(dir, "config"))).toBeNull(); // and nothing was recorded
  });
});

describe("sync lock: two runs never overlap", () => {
  beforeEach(async () => {
    api = await startFakeApi({});
    const config = path.join(dir, "config");
    await new CredentialStore(config).save({ key: KEY, key_prefix: "x", api_base_url: api.url, created_at: "x" });
    const s = emptyState(api.url);
    s.journal_queue.push({ client_id: "c1", text: "x", written_at: "2026-12-01T00:00:00Z", tags: [], private: false });
    await new StateStore(config).save(s);
  });
  afterEach(() => api.close());

  const lockFile = (): string => path.join(dir, "config", LOCK_FILE);

  it("a live, recent lock stops a second run", async () => {
    writeFileSync(lockFile(), String(process.pid)); // this test process is alive
    const r = await cli(["sync"], { now: () => Date.now() });
    expect(r.out).toContain("A sync is already running.");
    expect(api.requests).toHaveLength(0);
    expect(existsSync(lockFile())).toBe(true); // not ours: left alone
  });

  it("a lock from a process that is gone, or an old one, is taken over", async () => {
    writeFileSync(lockFile(), "999999999");
    expect((await cli(["sync"], { now: () => Date.now() })).out).not.toContain("already running");
    writeFileSync(lockFile(), String(process.pid));
    const old = (Date.now() - 31 * 60_000) / 1000;
    utimesSync(lockFile(), old, old);
    expect((await cli(["sync"], { now: () => Date.now() })).out).not.toContain("already running");
    expect(existsSync(lockFile())).toBe(false); // released after the run
  });
});

describe("saltus update", () => {
  afterEach(() => api.close());
  const ROUTE = "GET /@saltusco%2Fcli/latest";

  it("not published yet: you're on the latest version", async () => {
    api = await startFakeApi({});
    const r = await cli(["update"], { registryUrl: api.url });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^You're on the latest version \(\d+\.\d+\.\d+\)\.$/m);
    expect(api.requests.map((q) => q.path)).toEqual(["/@saltusco%2Fcli/latest"]);
  });

  it("newer version: prints the exact command, installs nothing", async () => {
    api = await startFakeApi({ [ROUTE]: { status: 200, body: { name: "@saltusco/cli", version: "99.1.0" } } });
    const r = await cli(["update"], { registryUrl: api.url });
    expect(r.out).toContain("Update with: npm install -g @saltusco/cli@99.1.0");
  });

  it("same or older version: latest", async () => {
    api = await startFakeApi({ [ROUTE]: { status: 200, body: { version: "0.0.0" } } });
    expect((await cli(["update"], { registryUrl: api.url })).out).toContain("You're on the latest version");
  });

  it("offline: one quiet line, exit 0", async () => {
    api = await startFakeApi({});
    const r = await cli(["update"], { registryUrl: await deadUrl() });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Couldn't check for updates right now.");
    expect(r.err).not.toMatch(/error|at .*\.js/i); // no error or stack trace
  });

  it("compares versions", () => {
    expect(compareVersions("1.2.0", "1.10.0")).toBeLessThan(0);
    expect(compareVersions("1.0.0", "1.0.0-beta.1")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("latest", "1.0.0")).toBeNull();
  });
});

describe("saltus (no arguments): menu", () => {
  beforeEach(async () => {
    api = await startFakeApi({});
  });
  afterEach(() => api.close());

  it("keys: arrows wrap, numbers pick, Enter chooses, q and Ctrl+C quit", () => {
    expect(menuKey(0, { name: "up" })).toEqual({ selected: 4 });
    expect(menuKey(4, { name: "down" })).toEqual({ selected: 0 });
    expect(menuKey(1, { name: "return" })).toEqual({ selected: 1, done: "choose" });
    expect(menuKey(0, { sequence: "4" })).toEqual({ selected: 3, done: "choose" });
    expect(menuKey(0, { sequence: "9" })).toEqual({ selected: 0 });
    expect(menuKey(2, { name: "q" })).toEqual({ selected: 2, done: "quit" });
    expect(menuKey(2, { name: "c", ctrl: true })).toEqual({ selected: 2, done: "quit" });
  });

  it("number keys run the chosen command (here: Status)", async () => {
    const r = await cli([], { ask: () => Promise.resolve("5") }, true);
    expect(r.code).toBe(0);
    expect(r.out).toContain("1. Get your Wrapped");
    expect(r.out).toContain("5. Status");
    expect(r.out).toMatch(/Logged in\s+no/);
  });

  it("journal asks for the text, then saves it", async () => {
    const answers = ["3", "Menu entry"];
    const r = await cli([], { ask: () => Promise.resolve(answers.shift() ?? "") }, true);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Saved on this computer");
  });

  it("Enter quits; without a terminal it is plain help", async () => {
    expect((await cli([], { ask: () => Promise.resolve("") }, true)).code).toBe(0);
    const plain = await cli([]);
    expect(plain.out).toContain("Usage: saltus <command> [options]");
    expect(plain.out).not.toContain("what would you like to do");
  });
});

describe("help", () => {
  it.each(COMMANDS.map((c) => c.name))("`help %s`: a short description and exactly one example", async (name) => {
    api = await startFakeApi({});
    try {
      const r = await cli(["help", ...name.split(" ")]);
      const cmd = COMMANDS.find((c) => c.name === name);
      expect(r.out).toContain(`saltus ${name}: ${cmd?.summary ?? ""}`);
      expect((cmd?.summary.length ?? 0) <= 110).toBe(true);
      expect(r.out.split("Example:").length - 1).toBe(1);
      expect(cmd?.example.startsWith("saltus ")).toBe(true);
    } finally {
      await api.close();
    }
  });
});
