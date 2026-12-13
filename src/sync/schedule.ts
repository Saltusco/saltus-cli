/**
 * The hourly sync schedule: a per-user Task Scheduler task on Windows, a LaunchAgent on
 * macOS, a systemd user timer on Linux (or one marked crontab line when there is no
 * systemd user session). Every OS program is run with an argument array, never a shell.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findExecutable } from "../git/exec.js";
import { writePrivateFile } from "./state.js";

export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a program with arguments and optional stdin. There is deliberately no way to ask for a shell. */
export type Runner = (
  file: string,
  args: readonly string[],
  options?: { readonly input?: string; readonly timeoutMs?: number },
) => Promise<RunResult>;

export const TASK_NAME = "Saltus sync";
export const LAUNCH_LABEL = "com.saltusco.sync";
export const SYSTEMD_UNIT = "saltus-sync";
export const CRON_MARKER = "# saltus-sync";
export const SCHEDULE_FILE = "schedule.json";
export const LAUNCHER_FILE = "saltus-sync.js";
const TASK_XML_FILE = "saltus-sync-task.xml";
const COMMAND_TIMEOUT_MS = 30_000;

/** The options every OS command is started with. `shell` is never set, so it is always false. */
export function runOptions(timeoutMs: number): { timeout: number; windowsHide: true; encoding: "utf8"; maxBuffer: number } {
  return { timeout: timeoutMs, windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 };
}

/**
 * The real runner: execFile with an argument array. A bare program name (systemctl, crontab) is
 * looked up in the absolute PATH entries only, never in the current folder.
 */
export const execFileRunner: Runner = (file, args, options = {}) =>
  new Promise((resolve) => {
    const program = path.isAbsolute(file) ? file : findExecutable(file);
    if (!program) {
      resolve({ code: -1, stdout: "", stderr: `ENOENT ${file} not found` });
      return;
    }
    const child = execFile(program, [...args], runOptions(options.timeoutMs ?? COMMAND_TIMEOUT_MS), (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
      // A program that can't start (ENOENT) has no stderr: report the error itself instead.
      resolve({ code, stdout: String(stdout), stderr: String(stderr) || (error ? `${String(error.code ?? "")} ${error.message}` : "") });
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input ?? "");
  });

export type Method = "task" | "launchd" | "systemd" | "cron";

export interface ScheduleRecord {
  readonly method: Method;
  readonly node_path: string;
  readonly cli_path: string;
  readonly installed_at: string;
  readonly last_run_at: string | null;
}

/** Where and how to install, for one computer. */
export interface ScheduleTarget {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly configDir: string;
  readonly nodePath: string;
  readonly cliPath: string;
  readonly run: Runner;
  readonly now: number;
  readonly uid: number;
  readonly env: NodeJS.ProcessEnv;
}

/** dist/index.js next to this file's folder: the CLI entry the schedule runs. */
export function defaultCliPath(): string {
  return fileURLToPath(new URL("../index.js", import.meta.url));
}

export const METHOD_NAMES: Readonly<Record<Method, string>> = {
  task: `Task Scheduler task "${TASK_NAME}"`,
  launchd: `LaunchAgent ${LAUNCH_LABEL}`,
  systemd: `systemd user timer ${SYSTEMD_UNIT}.timer`,
  cron: "crontab line marked # saltus-sync",
};

// ---------------------------------------------------------------- the record

export async function readSchedule(configDir: string): Promise<ScheduleRecord | null> {
  try {
    const v = JSON.parse(await readFile(path.join(configDir, SCHEDULE_FILE), "utf8")) as Record<string, unknown>;
    const method = v.method;
    if (method !== "task" && method !== "launchd" && method !== "systemd" && method !== "cron") return null;
    if (typeof v.node_path !== "string" || typeof v.cli_path !== "string" || typeof v.installed_at !== "string") return null;
    return {
      method,
      node_path: v.node_path,
      cli_path: v.cli_path,
      installed_at: v.installed_at,
      last_run_at: typeof v.last_run_at === "string" ? v.last_run_at : null,
    };
  } catch {
    return null;
  }
}

async function writeSchedule(configDir: string, record: ScheduleRecord, platform: NodeJS.Platform): Promise<void> {
  await writePrivateFile(configDir, SCHEDULE_FILE, JSON.stringify(record, null, 2) + "\n", platform);
}

/** Notes that a scheduled sync started (shown by `saltus status`). Silent if there is no schedule. */
export async function recordScheduledRun(configDir: string, now: number): Promise<void> {
  const record = await readSchedule(configDir);
  if (!record) return;
  try {
    await writeSchedule(configDir, { ...record, last_run_at: new Date(now).toISOString() }, process.platform);
  } catch {
    // only informational
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** The paths of a record that no longer exist (e.g. node after an upgrade). */
export async function missingPaths(record: ScheduleRecord): Promise<string[]> {
  const missing: string[] = [];
  for (const p of [record.node_path, record.cli_path]) if (!(await exists(p))) missing.push(p);
  return missing;
}

// ---------------------------------------------------------------- file contents

function xmlEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** Local time without offset (Task Scheduler's format): 2026-12-12T14:05:00. */
function localStamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function system32(env: NodeJS.ProcessEnv): string {
  return path.win32.join(env.SystemRoot || process.env.SystemRoot || "C:\\Windows", "System32");
}

/**
 * The Windows launcher, run by wscript.exe. wscript is a GUI program, so it opens no
 * console, and Run(command, 0, true) starts node with its window hidden and waits for it.
 * JScript rather than VBScript, because Windows is phasing VBScript out.
 */
export function launcherScript(nodePath: string, cliPath: string): string {
  const command = `"${nodePath}" "${cliPath}" sync --quiet`;
  return [
    "// Saltus hourly sync launcher, created by `saltus sync --schedule on`. Remove it with `saltus sync --schedule off`.",
    "// wscript.exe has no console window, and Run(..., 0, true) starts node hidden and waits for it to finish.",
    `var command = ${JSON.stringify(command)};`,
    'WScript.CreateObject("WScript.Shell").Run(command, 0, true);',
    "",
  ].join("\r\n");
}

/** The Task Scheduler definition: hourly, for the current user only, least privilege, never two at once. */
export function taskXml(wscriptPath: string, launcherPath: string, now: number): string {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Sends new commits to Saltus every hour (saltus sync --quiet). Remove with: saltus sync --schedule off</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <Repetition>
        <Interval>PT1H</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>${localStamp(now)}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT30M</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(wscriptPath)}</Command>
      <Arguments>${xmlEscape(`//B //Nologo "${launcherPath}"`)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

/** UTF-16LE with a byte order mark: what wscript and schtasks read reliably, whatever the path's characters. */
function utf16(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text.replace(/\r?\n/g, "\r\n"), "utf16le")]);
}

export function launchAgentPath(home: string): string {
  return path.join(home, "Library", "LaunchAgents", `${LAUNCH_LABEL}.plist`);
}

export function launchAgentPlist(nodePath: string, cliPath: string): string {
  const args = [nodePath, cliPath, "sync", "--quiet"].map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>StartInterval</key>
  <integer>3600</integer>
  <key>RunAtLoad</key>
  <false/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>/dev/null</string>
</dict>
</plist>
`;
}

export function systemdUnitDir(home: string, env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME;
  return path.join(xdg && path.posix.isAbsolute(xdg) ? xdg : path.join(home, ".config"), "systemd", "user");
}

/** One ExecStart word: double-quoted, with systemd's specials escaped (\\, ", % and $). */
function systemdWord(arg: string): string {
  return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

export function systemdService(nodePath: string, cliPath: string): string {
  return `[Unit]
Description=Saltus sync (sends new commits to Saltus)

[Service]
Type=oneshot
ExecStart=${systemdWord(nodePath)} ${systemdWord(cliPath)} sync --quiet
Nice=10
`;
}

export function systemdTimer(): string {
  return `[Unit]
Description=Run Saltus sync every hour

[Timer]
OnCalendar=hourly
RandomizedDelaySec=300
Persistent=true

[Install]
WantedBy=timers.target
`;
}

/** POSIX single quoting, for the one crontab line (cron runs it with /bin/sh). */
function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function cronLine(nodePath: string, cliPath: string, now: number): string {
  const minute = new Date(now).getUTCMinutes();
  return `${minute} * * * * ${shellQuote(nodePath)} ${shellQuote(cliPath)} sync --quiet >/dev/null 2>&1 ${CRON_MARKER}`;
}

/** The crontab with our line replaced (or removed when `line` is null). Every other line is kept exactly. */
export function mergeCrontab(existing: string, line: string | null): string {
  const lines = existing.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const kept = lines.filter((l) => !l.trimEnd().endsWith(CRON_MARKER));
  if (line) kept.push(line);
  return kept.length > 0 ? kept.join("\n") + "\n" : "";
}

// ---------------------------------------------------------------- install / remove

export type Outcome = { readonly ok: true; readonly method: Method } | { readonly ok: false; readonly problem: string };

function failed(what: string, r: RunResult): { ok: false; problem: string } {
  const detail = (r.stderr || r.stdout).split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return { ok: false, problem: `${what} failed (exit ${r.code})${detail ? `: ${detail.slice(0, 200)}` : ""}` };
}

/**
 * Writes the plist or a systemd unit through a temp file that is created exclusively (never an
 * existing file or link left there by someone else), then renamed into place.
 */
async function writePlain(file: string, content: string | Buffer): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}-${randomUUID()}.tmp`;
  await writeFile(temp, content, { mode: 0o644, flag: "wx" });
  try {
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function hasSystemdUser(t: ScheduleTarget): Promise<boolean> {
  const r = await t.run("systemctl", ["--user", "show-environment"]);
  return r.code === 0;
}

async function readCrontab(t: ScheduleTarget): Promise<{ ok: true; text: string } | { ok: false; problem: string }> {
  const r = await t.run("crontab", ["-l"]);
  if (r.code === 0) return { ok: true, text: r.stdout };
  if (/no crontab/i.test(r.stderr)) return { ok: true, text: "" };
  if (r.code === -1 && /ENOENT|not found/i.test(r.stderr)) return { ok: false, problem: "crontab is not installed" };
  return failed("crontab -l", r);
}

/** Installs (or re-installs: it is idempotent) the hourly schedule and records it. */
export async function installSchedule(t: ScheduleTarget): Promise<Outcome> {
  if (!path.isAbsolute(t.nodePath) || !path.isAbsolute(t.cliPath)) return { ok: false, problem: "node and the CLI need absolute paths" };
  if (!(await exists(t.nodePath))) return { ok: false, problem: `node was not found at ${t.nodePath}` };
  if (!(await exists(t.cliPath))) return { ok: false, problem: `the CLI was not found at ${t.cliPath}` };
  // Each schedule file holds the two paths. A line break would end the line or unit early, and the
  // Windows launcher's Run() expands %VARIABLES%, so neither may appear (they never do in real installs).
  if (/[\r\n]/.test(t.nodePath + t.cliPath)) return { ok: false, problem: "node or the CLI is in a folder whose name has a line break" };
  if (t.platform === "win32" && (t.nodePath + t.cliPath).includes("%")) {
    return { ok: false, problem: "node or the CLI is in a folder whose name has a % sign" };
  }

  let method: Method;
  if (t.platform === "win32") {
    method = "task";
    const launcher = path.join(t.configDir, LAUNCHER_FILE);
    await writePrivateFile(t.configDir, LAUNCHER_FILE, utf16(launcherScript(t.nodePath, t.cliPath)), t.platform);
    const xml = path.join(t.configDir, TASK_XML_FILE);
    await writePrivateFile(t.configDir, TASK_XML_FILE, utf16(taskXml(path.win32.join(system32(t.env), "wscript.exe"), launcher, t.now)), t.platform);
    try {
      const r = await t.run(path.win32.join(system32(t.env), "schtasks.exe"), ["/Create", "/TN", TASK_NAME, "/XML", xml, "/F"]);
      if (r.code !== 0) return failed("schtasks /Create", r);
    } finally {
      await rm(xml, { force: true });
    }
  } else if (t.platform === "darwin") {
    method = "launchd";
    const plist = launchAgentPath(t.home);
    await writePlain(plist, launchAgentPlist(t.nodePath, t.cliPath));
    await t.run("/bin/launchctl", ["bootout", `gui/${t.uid}/${LAUNCH_LABEL}`]); // not loaded yet is fine
    const r = await t.run("/bin/launchctl", ["bootstrap", `gui/${t.uid}`, plist]);
    if (r.code !== 0) return failed("launchctl bootstrap", r);
  } else if (await hasSystemdUser(t)) {
    method = "systemd";
    const dir = systemdUnitDir(t.home, t.env);
    await writePlain(path.join(dir, `${SYSTEMD_UNIT}.service`), systemdService(t.nodePath, t.cliPath));
    await writePlain(path.join(dir, `${SYSTEMD_UNIT}.timer`), systemdTimer());
    const reload = await t.run("systemctl", ["--user", "daemon-reload"]);
    if (reload.code !== 0) return failed("systemctl --user daemon-reload", reload);
    const enable = await t.run("systemctl", ["--user", "enable", "--now", `${SYSTEMD_UNIT}.timer`]);
    if (enable.code !== 0) return failed("systemctl --user enable", enable);
  } else {
    method = "cron";
    if (/[%\n\r]/.test(t.nodePath + t.cliPath)) return { ok: false, problem: "crontab can't run a path containing % or a line break" };
    const current = await readCrontab(t);
    if (!current.ok) return current;
    const r = await t.run("crontab", ["-"], { input: mergeCrontab(current.text, cronLine(t.nodePath, t.cliPath, t.now)) });
    if (r.code !== 0) return failed("crontab -", r);
  }

  const previous = await readSchedule(t.configDir);
  await writeSchedule(
    t.configDir,
    {
      method,
      node_path: t.nodePath,
      cli_path: t.cliPath,
      installed_at: new Date(t.now).toISOString(),
      last_run_at: previous?.last_run_at ?? null,
    },
    t.platform,
  );
  return { ok: true, method };
}

/**
 * Removes the schedule (whatever was installed) and its record. Missing pieces are fine,
 * so it is safe to run twice. With `onlyIfRecorded`, nothing runs unless a schedule was installed here.
 */
export async function removeSchedule(t: ScheduleTarget, onlyIfRecorded = false): Promise<{ removed: boolean; problem?: string }> {
  const record = await readSchedule(t.configDir);
  if (!record && onlyIfRecorded) return { removed: false };
  let problem: string | undefined;

  if (t.platform === "win32") {
    const schtasks = path.win32.join(system32(t.env), "schtasks.exe");
    const query = await t.run(schtasks, ["/Query", "/TN", TASK_NAME]);
    if (query.code === 0) {
      const r = await t.run(schtasks, ["/Delete", "/TN", TASK_NAME, "/F"]);
      if (r.code !== 0) problem = failed("schtasks /Delete", r).problem;
    }
    await rm(path.join(t.configDir, LAUNCHER_FILE), { force: true });
  } else if (t.platform === "darwin") {
    await t.run("/bin/launchctl", ["bootout", `gui/${t.uid}/${LAUNCH_LABEL}`]); // not loaded is fine
    await rm(launchAgentPath(t.home), { force: true });
  } else {
    const dir = systemdUnitDir(t.home, t.env);
    const timer = path.join(dir, `${SYSTEMD_UNIT}.timer`);
    if (record?.method === "systemd" || (await exists(timer))) {
      await t.run("systemctl", ["--user", "disable", "--now", `${SYSTEMD_UNIT}.timer`]);
      await rm(timer, { force: true });
      await rm(path.join(dir, `${SYSTEMD_UNIT}.service`), { force: true });
      await t.run("systemctl", ["--user", "daemon-reload"]);
    }
    if (record?.method !== "systemd") {
      const current = await readCrontab(t);
      if (current.ok && current.text.split("\n").some((l) => l.trimEnd().endsWith(CRON_MARKER))) {
        const r = await t.run("crontab", ["-"], { input: mergeCrontab(current.text, null) });
        if (r.code !== 0) problem = failed("crontab -", r).problem;
      }
    }
  }

  if (!problem) await rm(path.join(t.configDir, SCHEDULE_FILE), { force: true });
  return problem ? { removed: false, problem } : { removed: true };
}

/** Under the test runner, a test that forgot to mock the OS commands fails instead of changing this computer. */
const refuseInTests: Runner = (file) => Promise.reject(new Error(`Tests must mock runCommand (tried to run ${path.basename(file)}).`));

/** The target for this computer, from the CLI's dependencies. */
export function targetFrom(deps: {
  readonly configDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly now: () => number;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly nodePath?: string;
  readonly cliPath?: string;
  readonly runCommand?: Runner;
}): ScheduleTarget {
  return {
    platform: deps.platform ?? process.platform,
    home: deps.homeDir ?? os.homedir(),
    configDir: deps.configDir,
    nodePath: deps.nodePath ?? process.execPath,
    cliPath: deps.cliPath ?? defaultCliPath(),
    run: deps.runCommand ?? (process.env.VITEST ? refuseInTests : execFileRunner),
    now: deps.now(),
    uid: typeof process.getuid === "function" ? process.getuid() : 0,
    env: deps.env,
  };
}
