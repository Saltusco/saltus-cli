import { readCapped } from "./api/client.js";
import type { Deps } from "./deps.js";
import type { Io } from "./io.js";

export const PACKAGE_NAME = "@saltusco/cli";
export const REGISTRY_URL = "https://registry.npmjs.org";
const CHECK_TIMEOUT_MS = 5_000;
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

/**
 * `saltus update`: asks the npm registry for the latest published version and, if it is
 * newer, prints the command to update. It never installs anything itself. Offline or on any
 * problem it says so in one line and exits 0. Nothing about you is sent: only the package name.
 */
export async function updateCommand(io: Io, deps: Deps, version: string): Promise<number> {
  const base = deps.registryUrl ?? REGISTRY_URL;
  const url = new URL(`/${PACKAGE_NAME.replace("/", "%2F")}/latest`, base);
  const quietly = (): number => {
    io.out("Couldn't check for updates right now. Try again later.");
    return 0;
  };
  let latest: string | undefined;
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": `saltus-cli/${version}` },
      redirect: "error",
      signal: AbortSignal.timeout(deps.timeoutMs ?? CHECK_TIMEOUT_MS),
    });
    if (res.status === 404) {
      // Not published yet: there is nothing newer.
      await res.body?.cancel().catch(() => undefined);
      io.out(`You're on the latest version (${version}).`);
      return 0;
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      return quietly();
    }
    const text = await readCapped(res);
    if (text === null) return quietly(); // larger than MAX_RESPONSE_BYTES
    const data = JSON.parse(text) as { version?: unknown } | null;
    latest = typeof data?.version === "string" ? data.version : undefined;
  } catch {
    return quietly();
  }
  const order = latest === undefined ? null : compareVersions(latest, version);
  if (latest === undefined || order === null) return quietly();
  if (order > 0) {
    io.out(`A newer version is available: ${version} → ${latest}`);
    io.out(`Update with: ${updateCommandLine(latest)}`);
  } else {
    io.out(`You're on the latest version (${version}).`);
  }
  return 0;
}
