import { parseArgs } from "node:util";
import { ApiClient } from "./api/client.js";
import { credentialsForApi, login, logout, signup, whoami, type AuthContext } from "./auth/commands.js";
import { CredentialStore } from "./auth/store.js";
import { COMMANDS, findCommand, type CommandInfo } from "./commands.js";
import { resolveApiBase, type ApiBase } from "./config.js";
import { defaultDeps, type Deps } from "./deps.js";
import { defaultIo, type Io } from "./io.js";
import {
  connectCommand,
  forgetCommand,
  offerHourlySync,
  pauseCommand,
  privateCommand,
  reposCommand,
  scheduleCommand,
  statusCommand,
} from "./sync/commands.js";
import { previewCommand, syncCommand } from "./sync/engine.js";
import { journalCommand } from "./sync/journal.js";
import { requireKey, withSession } from "./sync/session.js";
import { projectsCommand, disconnect, requestNote } from "./projects.js";
import { inviteCommand } from "./invite.js";
import { openPro, runMenu } from "./menu.js";
import { notifyAboutUpdate, updateCommand } from "./update.js";
import { getVersion } from "./version.js";
import { notesCommand, statsCommand, toolsCommand } from "./info.js";
import { wrappedCommand } from "./wrapped/command.js";

export type { Io } from "./io.js";

export function overview(): string {
  const width = Math.max(...COMMANDS.map((c) => c.name.length));
  const lines = COMMANDS.map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`);
  return [
    "Saltus CLI: your commits, journal and stats from the terminal.",
    "",
    "Usage: saltus <command> [options]",
    "",
    "Commands:",
    ...lines,
    "",
    "Options:",
    "  -h, --help     Show this help",
    "  -v, --version  Show the CLI version",
    "",
    "Run `saltus help <command>` for details and an example.",
    "Run `saltus` on its own in a terminal for a menu.",
  ].join("\n");
}

export function commandHelp(cmd: CommandInfo): string {
  return [
    `saltus ${cmd.name}: ${cmd.summary}`,
    "",
    "Usage:",
    ...cmd.usage.map((u) => `  ${u}`),
    "",
    "Example:",
    `  ${cmd.example}`,
  ].join("\n");
}

function unknown(input: string, io: Io): number {
  io.err(`Unknown command: ${input}`);
  io.err("Run `saltus help` to see the available commands.");
  return 1;
}

/** `saltus sync [--quiet]` or `saltus sync --schedule on|off`; null if invalid. */
export function parseSyncArgs(args: readonly string[]): { quiet: boolean; schedule?: "on" | "off" } | null {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      options: { quiet: { type: "boolean", default: false }, schedule: { type: "string" } },
      strict: true,
      allowPositionals: true,
    });
    if (positionals.length > 0) return null;
    if (values.schedule === undefined) return { quiet: values.quiet };
    if (values.schedule !== "on" && values.schedule !== "off") return null;
    return { quiet: values.quiet, schedule: values.schedule };
  } catch {
    return null;
  }
}

function apiBaseFor(deps: Deps): ApiBase {
  if (deps.testApiBaseUrl !== undefined) return { ok: true, url: new URL(deps.testApiBaseUrl).origin, nonDefault: true };
  return resolveApiBase(deps.env);
}

/**
 * `saltus login`. After a new login (not "Already logged in"), offers to turn hourly sync back on,
 * for legacy servers that remove the schedule on logout.
 */
async function loginCommand(ctx: AuthContext, args: readonly string[], run = login): Promise<number> {
  const before = (await credentialsForApi(ctx))?.key;
  const code = await run(ctx, args);
  if (code !== 0) return code;
  const after = await credentialsForApi(ctx);
  if (after && after.key !== before && !after.background_sync_available) {
    await withSession(ctx, async (s) => {
      await offerHourlySync(s);
      return 0;
    });
  }
  return code;
}

/**
 * Runs the CLI with the given arguments (without `node` and script path). Resolves to the exit code.
 * `overrides` exist for tests only; the CLI binary never passes them.
 */
export async function run(argv: readonly string[], io: Io = defaultIo, overrides: Partial<Deps> = {}): Promise<number> {
  const deps: Deps = { ...defaultDeps(), ...overrides };
  const apiBase = apiBaseFor(deps);
  if (!apiBase.ok) {
    io.err(apiBase.error);
    return 1;
  }
  if (apiBase.nonDefault) io.err(`Using a non-default Saltus API: ${apiBase.url}`);

  const version = getVersion();
  const auth = (): AuthContext => ({
    io,
    api: new ApiClient(apiBase.url, version, deps.timeoutMs),
    nonDefaultApi: apiBase.nonDefault,
    store: new CredentialStore(deps.configDir),
    deps,
    version,
  });
  const [first, ...rest] = argv;

  if (first === undefined && io.interactive) {
    // Only the bare interactive entry point repeats after each action.
    for (;;) {
      const chosen = await runMenu(auth());
      if (!chosen) return 0;
      if (chosen[0] === "menuBack") continue;
      const code = chosen[0] === "requestNote"
        ? await withSession(auth(), (session) => requestNote(session))
        : await run(chosen, io, overrides);
      if (!deps.persistentMenu || code === 130) return code;
      io.out("");
    }
  }

  if (first === undefined || first === "-h" || first === "--help") {
    io.out(overview());
    return 0;
  }

  if (first === "-v" || first === "--version" || (first === "version" && rest.length === 0)) {
    io.out(getVersion());
    return 0;
  }

  if (first === "help") {
    if (rest.length === 0) {
      io.out(overview());
      return 0;
    }
    const target = findCommand(rest);
    if (!target) return unknown(rest.join(" "), io);
    io.out(commandHelp(target));
    return 0;
  }

  const cmd = findCommand(argv);
  if (!cmd) return unknown(argv.join(" "), io);

  const after = argv.slice(cmd.name.split(" ").length);
  if (after.includes("-h") || after.includes("--help")) {
    io.out(commandHelp(cmd));
    return 0;
  }

  if (io.interactive && deps.showCommandPreviews && !after.includes("--quiet")) {
    const action = cmd.name === "wrapped"
      ? after.includes("--delete")
        ? "Delete your published Wrapped card after confirmation."
        : "Choose folders, repositories and commit emails. See a local preview, then choose whether to upload a shareable card."
      : cmd.name === "repos" && after[0] === "add"
        ? "Pick Local Git repositories and commit emails, then confirm before importing."
        : cmd.name === "sync" && after.includes("--schedule")
          ? "Change whether Saltus syncs automatically every hour."
          : cmd.summary;
    io.out(action);
    io.out("");
  }
  if (cmd.name === "pro") return openPro(auth());
  if (cmd.name === "wrapped") return wrappedCommand(auth(), after);
  if (cmd.name === "login") return loginCommand(auth(), after);
  if (cmd.name === "signup") return loginCommand(auth(), after, signup);
  if (cmd.name === "invite") return withSession(auth(), inviteCommand);
  if (cmd.name === "request") {
    if (after.some((a) => a !== "--print")) {
      io.err("Usage: saltus request [--print]");
      return 1;
    }
    return withSession(auth(), (session) => requestNote(session, undefined, after.length > 0));
  }
  if (cmd.name === "projects") return withSession(auth(), projectsCommand);
  if (cmd.name === "disconnect") return withSession(auth(), disconnect);
  if (cmd.name === "logout") return logout(auth());
  if (cmd.name === "whoami") return whoami(auth());
  if (cmd.name === "status") return withSession(auth(), (s) => statusCommand(s));
  if (cmd.name === "connect git") return withSession(auth(), (s) => connectCommand(s, after));
  if (cmd.name === "repos") return withSession(auth(), (s) => reposCommand(s, after));
  if (cmd.name === "preview") return withSession(auth(), (s) => previewCommand(s));
  if (cmd.name === "sync") {
    const args = parseSyncArgs(after);
    if (!args) {
      io.err("Usage: saltus sync [--quiet]\n       saltus sync --schedule on|off");
      return 1;
    }
    if (args.schedule !== undefined) {
      const on = args.schedule === "on";
      return withSession(auth(), (s) => scheduleCommand(s, on));
    }
    return withSession(auth(), (s) => syncCommand(s, { quiet: args.quiet }));
  }
  if (cmd.name === "pause") return withSession(auth(), (s) => pauseCommand(s, true));
  if (cmd.name === "resume") return withSession(auth(), (s) => pauseCommand(s, false));
  if (cmd.name === "private") return withSession(auth(), (s) => privateCommand(s, after));
  if (cmd.name === "journal") return withSession(auth(), async (s) => (await requireKey(s)) ? journalCommand(s, after) : 1);
  if (cmd.name === "forget") return withSession(auth(), (s) => forgetCommand(s, after));

  if (cmd.name === "notes") return withSession(auth(), (s) => notesCommand(s, after));
  if (cmd.name === "stats") return withSession(auth(), (s) => statsCommand(s, after));
  if (cmd.name === "tools") return withSession(auth(), (s) => toolsCommand(s, after));
  if (cmd.name === "update") return updateCommand(io, deps, version);

  // Every command in COMMANDS is handled above.
  throw new Error(`No handler for saltus ${cmd.name}.`);
}

/** Runs the command first so a registry check cannot delay its first prompt. */
export async function runInteractiveCli(argv: readonly string[], io: Io = defaultIo, deps = defaultDeps()): Promise<number> {
  const code = await run(argv, io, { ...deps, persistentMenu: true, showCommandPreviews: true });
  if (code === 0 && findCommand(argv) && argv[0] !== "help" && argv[0] !== "update" &&
      !argv.some((arg) => arg === "--quiet" || arg === "--help" || arg === "-h")) {
    await notifyAboutUpdate(io, deps, getVersion());
  }
  return code;
}
