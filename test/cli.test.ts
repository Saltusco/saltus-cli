import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { run, type Io } from "../src/cli.js";
import { COMMANDS } from "../src/commands.js";
import { NEEDS_TTY_MESSAGE } from "../src/wrapped/command.js";

async function capture(argv: string[], interactive = false): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const io: Io = {
    out: (t) => (out += t + "\n"),
    err: (t) => (err += t + "\n"),
    interactive,
  };
  const code = await run(argv, io);
  return { code, out, err };
}

const EXPECTED = [
  "help", "pro", "login", "signup", "invite", "logout", "disconnect", "projects", "whoami", "wrapped", "connect git", "repos", "tools",
  "preview", "sync", "pause", "resume", "private", "journal", "request", "notes", "stats",
  "status", "forget", "update",
];
const IMPLEMENTED = new Set([
  "help", "pro", "wrapped", "login", "signup", "invite", "logout", "disconnect", "projects", "whoami", "status",
  "connect git", "repos", "preview", "sync", "pause", "resume", "private", "journal", "forget", "update",
  "request", "notes", "stats", "tools",
]);

describe("help", () => {
  it.each([[[]], [["help"]], [["--help"]], [["-h"]]])("%j lists every command", async (argv) => {
    const { code, out } = await capture(argv);
    expect(code).toBe(0);
    for (const name of EXPECTED) expect(out).toContain(`  ${name} `);
  });

  it("registry matches the planned command list", () => {
    expect(COMMANDS.map((c) => c.name)).toEqual(EXPECTED);
  });

  it.each(EXPECTED)("`help %s` shows a summary and an example", async (name) => {
    const { code, out } = await capture(["help", ...name.split(" ")]);
    expect(code).toBe(0);
    expect(out).toContain(`saltus ${name}:`);
    expect(out).toContain("Example:");
  });

  it("shows subcommands for repos and journal", async () => {
    expect((await capture(["help", "repos"])).out).toMatch(/repos add[\s\S]*repos remove[\s\S]*repos list/);
    expect((await capture(["help", "journal"])).out).toMatch(/journal add[\s\S]*journal list[\s\S]*journal edit[\s\S]*journal rm/);
  });

  it("describes private mode per repository", async () => {
    const { out } = await capture(["help", "private"]);
    expect(out).toContain("Private mode for a repository: only times and counts are sent, never commit messages");
    expect(out).toContain("saltus private on <repo>");
  });

  it("describes forget and tools", async () => {
    expect((await capture(["help", "forget"])).out).toContain(
      "Delete the data the CLI has sent to Saltus (for one repository or everything), and its local settings",
    );
    expect((await capture(["help", "tools"])).out).toContain("Show your connected sources and their status");
  });
});

describe("stubs", () => {
  it("every planned command is implemented", () => {
    expect(EXPECTED.filter((n) => !IMPLEMENTED.has(n))).toEqual([]);
  });
});

describe("wrapped", () => {
  it("exits 1 with a short message when there is no TTY", async () => {
    const { code, out, err } = await capture(["wrapped"], false);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err.trim()).toBe(NEEDS_TTY_MESSAGE);
  });

  it("`wrapped --help` shows help without prompting", async () => {
    const { code, out } = await capture(["wrapped", "--help"], false);
    expect(code).toBe(0);
    expect(out).toContain("saltus wrapped:");
  });
});

describe("unknown commands", () => {
  it.each([[["nope"]], [["connect"]], [["help", "nope"]]])("%j exits 1 with a helpful error", async (argv) => {
    const { code, out, err } = await capture(argv);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toContain("Unknown command");
    expect(err).toContain("saltus help");
  });
});

describe("--version", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

  it.each([["--version"], ["-v"]])("%s prints the package version", async (flag) => {
    const { code, out } = await capture([flag]);
    expect(code).toBe(0);
    expect(out.trim()).toBe(pkg.version);
  });
});
