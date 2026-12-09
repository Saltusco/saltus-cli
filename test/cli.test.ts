import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { run, type Io } from "../src/cli.js";
import { COMMANDS } from "../src/commands.js";

function capture(argv: string[]): { code: number; out: string; err: string } {
  let out = "";
  let err = "";
  const io: Io = {
    out: (t) => (out += t + "\n"),
    err: (t) => (err += t + "\n"),
  };
  const code = run(argv, io);
  return { code, out, err };
}

const EXPECTED = [
  "help", "login", "logout", "whoami", "wrapped", "connect git", "repos", "tools",
  "preview", "sync", "pause", "resume", "private", "journal", "notes", "stats",
  "status", "forget", "update",
];

describe("help", () => {
  it.each([[[]], [["help"]], [["--help"]], [["-h"]]])("%j lists every command", (argv) => {
    const { code, out } = capture(argv);
    expect(code).toBe(0);
    for (const name of EXPECTED) expect(out).toContain(`  ${name} `);
  });

  it("registry matches the planned command list", () => {
    expect(COMMANDS.map((c) => c.name)).toEqual(EXPECTED);
  });

  it.each(EXPECTED)("`help %s` shows a summary and an example", (name) => {
    const { code, out } = capture(["help", ...name.split(" ")]);
    expect(code).toBe(0);
    expect(out).toContain(`saltus ${name}:`);
    expect(out).toContain("Example:");
  });

  it("shows subcommands for repos and journal", () => {
    expect(capture(["help", "repos"]).out).toMatch(/repos add[\s\S]*repos remove[\s\S]*repos list/);
    expect(capture(["help", "journal"]).out).toMatch(/journal add[\s\S]*journal list[\s\S]*journal edit[\s\S]*journal rm/);
  });
});

describe("stubs", () => {
  it.each(EXPECTED.filter((n) => n !== "help"))("`%s` prints Coming soon and exits 0", (name) => {
    const { code, out } = capture(name.split(" "));
    expect(code).toBe(0);
    expect(out).toContain("Coming soon");
  });
});

describe("unknown commands", () => {
  it.each([[["nope"]], [["connect"]], [["help", "nope"]]])("%j exits 1 with a helpful error", (argv) => {
    const { code, out, err } = capture(argv);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toContain("Unknown command");
    expect(err).toContain("saltus help");
  });
});

describe("--version", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

  it.each([["--version"], ["-v"]])("%s prints the package version", (flag) => {
    const { code, out } = capture([flag]);
    expect(code).toBe(0);
    expect(out.trim()).toBe(pkg.version);
  });
});
