import { COMMANDS, findCommand, type CommandInfo } from "./commands.js";
import { defaultIo, type Io } from "./io.js";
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

/** Runs the CLI with the given arguments (without `node` and script path). Resolves to the exit code. */
export async function run(argv: readonly string[], io: Io = defaultIo): Promise<number> {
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

  if (cmd.name === "wrapped") return wrappedCommand(io);

  io.out(`saltus ${cmd.name}: Coming soon.`);
  return 0;
}
