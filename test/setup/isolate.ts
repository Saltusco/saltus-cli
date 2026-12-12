// Runs before every test file (vitest setupFiles). Points every place the CLI could find a
// config or home folder at a fresh temporary folder, so no test can read or write the real
// Saltus config, and fails the file if the real config folder changed anyway.
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll } from "vitest";
import { configDirFor, defaultConfigDir } from "../../src/auth/store.js";

const ISOLATED_VARS = ["APPDATA", "XDG_CONFIG_HOME", "HOME", "USERPROFILE"] as const;

/** The real config folder, worked out before anything is redirected. */
const realConfigDir = configDirFor(process.platform, { ...process.env }, os.homedir());

/** Every file and folder under `dir` with its size and modification time; null if `dir` is missing. */
function snapshot(dir: string): string | null {
  const lines: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const info = statSync(full);
      lines.push(`${path.relative(dir, full)} ${entry.isDirectory() ? "dir" : `${info.size} ${info.mtimeMs}`}`);
      if (entry.isDirectory()) walk(full);
    }
  };
  try {
    statSync(dir);
  } catch {
    return null;
  }
  walk(dir);
  return lines.sort().join("\n");
}

// Done when this file loads, before the test file's own imports and hooks run.
const saved = Object.fromEntries(ISOLATED_VARS.map((name) => [name, process.env[name]]));
const before = snapshot(realConfigDir);
const fakeHome = mkdtempSync(path.join(tmpdir(), "saltus home é-"));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
process.env.APPDATA = path.join(fakeHome, "AppData", "Roaming");
process.env.XDG_CONFIG_HOME = path.join(fakeHome, ".config");

beforeAll(() => {
  const resolved = defaultConfigDir();
  if (!resolved.startsWith(fakeHome)) {
    throw new Error(`Test isolation failed: the default config folder is still ${resolved}`);
  }
});

afterAll(() => {
  for (const name of ISOLATED_VARS) {
    const value = saved[name];
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
  rmSync(fakeHome, { recursive: true, force: true, maxRetries: 3 });
  if (snapshot(realConfigDir) !== before) {
    throw new Error(`A test changed the real Saltus config folder (${realConfigDir}). Tests must use a temporary folder.`);
  }
});
