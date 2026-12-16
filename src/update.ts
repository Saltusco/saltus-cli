import { mkdir, readFile, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { readCapped } from "./api/client.js";
import type { Deps } from "./deps.js";
import type { Io } from "./io.js";
import { BACKGROUND_ENV } from "./sync/background.js";

export const PACKAGE_NAME = "@saltusco/cli";
export const REGISTRY_URL = "https://registry.npmjs.org";
const CHECK_TIMEOUT_MS = 5_000;
const NOTICE_TIMEOUT_MS = 2_000;
const NOTICE_INTERVAL_MS = 24 * 60 * 60_000;
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** Compares two semver versions: negative if a < b, 0 if equal, positive if a > b. Null if either is invalid. */
export function compareVersions(a: string, b: string): number | null {
  const pa = SEMVER.exec(a);
  const pb = SEMVER.exec(b);
  if (!pa || !pb) return null;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(pa[i]) - Number(pb[i]);
    if (diff !== 0) return diff;
  }
  const preA = pa[4];
  const preB = pb[4];
  if (preA === preB) return 0;
  if (preA === undefined) return 1; // a release is newer than its pre-releases
  if (preB === undefined) return -1;
  return preA < preB ? -1 : 1;
}

/** The exact command to update a global install. */
export function updateCommandLine(version: string): string {
  return `npm install -g ${PACKAGE_NAME}@${version}`;
}

/** Status and version only. The automatic check sends no account or repository data. */
async function latestRelease(deps: Deps, version: string, timeout: number, userAgent?: string): Promise<string | null> {
  const url = new URL(`/${PACKAGE_NAME.replace("/", "%2F")}/latest`, deps.registryUrl ?? REGISTRY_URL);
  const res = await fetch(url, {
    headers: { Accept: "application/json", ...(userAgent ? { "User-Agent": userAgent } : {}) },
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
  });
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    return res.status === 404 ? version : null;
  }
  const body = await readCapped(res);
  if (body === null) return null;
  const data = JSON.parse(body) as { version?: unknown } | null;
  return typeof data?.version === "string" ? data.version : null;
}

/** Cache attempts too, so an offline terminal does not repeatedly wait for npm. */
export async function notifyAboutUpdate(io: Io, deps: Deps, version: string): Promise<void> {
  if (!io.interactive || deps.env.SALTUS_NO_UPDATE_NOTICE === "1" || deps.env[BACKGROUND_ENV]) return;
  const stamp = path.join(deps.configDir, "update-check");
  const lock = path.join(deps.configDir, "update-check.lock");
  try {
    await mkdir(deps.configDir, { recursive: true, mode: 0o700 });
    try {
      await mkdir(lock);
    } catch {
      // A process may have been closed while writing the timestamp. Recover on the next run.
      const lockInfo = await stat(lock);
      if (Date.now() - lockInfo.mtimeMs > 60_000) await rmdir(lock);
      return;
    }
    try {
      const now = deps.now();
      const last = Number(await readFile(stamp, "utf8").catch(() => "NaN"));
      if (now >= last && now - last < NOTICE_INTERVAL_MS) return;
      await writeFile(stamp, String(now), { mode: 0o600 });
    } finally {
      await rmdir(lock);
    }
    const latest = await latestRelease(deps, version, NOTICE_TIMEOUT_MS);
    if (latest && (compareVersions(latest, version) ?? 0) > 0) {
      io.out(`Saltus update available: ${version} → ${latest}`);
      io.out(`Update with: ${updateCommandLine(latest)}`);
    }
  } catch {
    // Cache, network and registry failures should not interrupt another command.
  }
}

/**
 * `saltus update`: asks the npm registry for the latest published version and, if it is
 * newer, prints the command to update. It never installs anything itself. Offline or on any
 * problem it says so in one line and exits 0. Nothing about you is sent: only the package name.
 */
export async function updateCommand(io: Io, deps: Deps, version: string): Promise<number> {
  const quietly = (): number => {
    io.out("Couldn't check for updates right now. Try again later.");
    return 0;
  };
  let latest: string | null;
  try {
    latest = await latestRelease(deps, version, deps.timeoutMs ?? CHECK_TIMEOUT_MS, `saltus-cli/${version}`);
  } catch {
    return quietly();
  }
  if (latest === null) return quietly();
  const order = compareVersions(latest, version);
  if (order === null) return quietly();
  if (order > 0) {
    io.out(`A newer version is available: ${version} → ${latest}`);
    io.out(`Update with: ${updateCommandLine(latest)}`);
  } else {
    io.out(`You're on the latest version (${version}).`);
  }
  return 0;
}
