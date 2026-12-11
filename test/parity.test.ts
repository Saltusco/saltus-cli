// Checks the CLI's copies of the server allowlists against the server's own file,
// when a checkout of the backend sits next to this repository. Skipped otherwise.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  LANGUAGES,
  MAX_DAILY,
  MAX_LINES,
  MAX_TOP_WORDS,
  MAX_TOTAL_COMMITS,
  SCHEMA_VERSION,
  STOP_WORDS,
  WORDS,
  WRAPPED_YEAR,
} from "../src/wrapped/allowlist.js";

const SERVER_FILE = fileURLToPath(new URL("../../saltus-backend-main/cli_wrapped.py", import.meta.url));
const available = existsSync(SERVER_FILE);

function tripleQuoted(py: string, name: string): string[] {
  const match = new RegExp(`^${name} = \\w+\\("""([\\s\\S]*?)"""`, "m").exec(py);
  if (!match?.[1]) throw new Error(`${name} not found in the server file`);
  return match[1].split(/\s+/).filter(Boolean);
}

function constant(py: string, name: string): number {
  const match = new RegExp(`^${name} = ([\\d_]+)`, "m").exec(py);
  if (!match?.[1]) throw new Error(`${name} not found in the server file`);
  return Number(match[1].replace(/_/g, ""));
}

describe.skipIf(!available)("parity with the server's cli_wrapped.py", () => {
  const py = available ? readFileSync(SERVER_FILE, "utf8") : "";

  it("LANGUAGES match, in order", () => {
    const block = /^LANGUAGES = \(([\s\S]*?)\n\)/m.exec(py)?.[1] ?? "";
    const server = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(server.length).toBeGreaterThan(0);
    expect([...LANGUAGES]).toEqual(server);
  });

  it("WORDS match, in order", () => {
    expect([...WORDS]).toEqual(tripleQuoted(py, "WORDS"));
  });

  it("STOP_WORDS match", () => {
    expect([...STOP_WORDS].sort()).toEqual([...new Set(tripleQuoted(py, "STOP_WORDS"))].sort());
  });

  it("year, schema version and limits match", () => {
    expect(WRAPPED_YEAR).toBe(constant(py, "WRAPPED_YEAR"));
    expect(SCHEMA_VERSION).toBe(constant(py, "SCHEMA_VERSION"));
    expect(MAX_TOTAL_COMMITS).toBe(constant(py, "MAX_TOTAL_COMMITS"));
    expect(MAX_DAILY).toBe(constant(py, "MAX_DAILY"));
    expect(MAX_LINES).toBe(constant(py, "MAX_LINES"));
    expect(MAX_TOP_WORDS).toBe(constant(py, "MAX_TOP_WORDS"));
  });
});
