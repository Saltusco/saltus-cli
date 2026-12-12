import { ApiClient } from "./api/client.js";
import { login, logout, whoami, type AuthContext } from "./auth/commands.js";
import { CredentialStore } from "./auth/store.js";
import { COMMANDS, findCommand, type CommandInfo } from "./commands.js";
import { resolveApiBase, type ApiBase } from "./config.js";
import { defaultDeps, type Deps } from "./deps.js";
import { defaultIo, type Io } from "./io.js";
import {
  connectCommand,
  forgetCommand,
  pauseCommand,
  privateCommand,
  reposCommand,
  statusCommand,
} from "./sync/commands.js";
import { previewCommand, syncCommand } from "./sync/engine.js";
import { journalCommand } from "./sync/journal.js";
import { withSession } from "./sync/session.js";
import { getVersion } from "./version.js";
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

function apiBaseFor(deps: Deps): ApiBase {
  if (deps.testApiBaseUrl !== undefined) return { ok: true, url: new URL(deps.testApiBaseUrl).origin, nonDefault: true };
  return resolveApiBase(deps.env);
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

  const [first, ...rest] = argv;

  if (first === undefined || first === "-h" || first === "--help") {
    io.out(overview());
    return 0;
  }

  if (first === "-v" || first === "--version") {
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

  const version = getVersion();
  const auth = (): AuthContext => ({
    io,
    api: new ApiClient(apiBase.url, version, deps.timeoutMs),
    nonDefaultApi: apiBase.nonDefault,
    store: new CredentialStore(deps.configDir),
    deps,
    version,
  });
  if (cmd.name === "wrapped") return wrappedCommand(auth(), after);
  if (cmd.name === "login") return login(auth(), after);
  if (cmd.name === "logout") return logout(auth());
  if (cmd.name === "whoami") return whoami(auth());
  if (cmd.name === "status") return withSession(auth(), (s) => statusCommand(s));
  if (cmd.name === "connect git") return withSession(auth(), (s) => connectCommand(s, after));
  if (cmd.name === "repos") return withSession(auth(), (s) => reposCommand(s, after));
  if (cmd.name === "preview") return withSession(auth(), (s) => previewCommand(s));
  if (cmd.name === "sync") {
    const quiet = after.length === 1 && after[0] === "--quiet";
    if (after.length > 0 && !quiet) {
      io.err("Usage: saltus sync [--quiet]");
      return 1;
    }
    return withSession(auth(), (s) => syncCommand(s, { quiet }));
  }
  if (cmd.name === "pause") return withSession(auth(), (s) => pauseCommand(s, true));
  if (cmd.name === "resume") return withSession(auth(), (s) => pauseCommand(s, false));
  if (cmd.name === "private") return withSession(auth(), (s) => privateCommand(s, after));
  if (cmd.name === "journal") return withSession(auth(), (s) => journalCommand(s, after));
  if (cmd.name === "forget") return withSession(auth(), (s) => forgetCommand(s, after));

  io.out(`saltus ${cmd.name}: Coming soon.`);
  return 0;
}
