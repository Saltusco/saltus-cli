import { readFileSync } from "node:fs";

/** Reads the version from this package's package.json (one level above src/ or dist/). */
export function getVersion(): string {
  const url = new URL("../package.json", import.meta.url);
  const pkg = JSON.parse(readFileSync(url, "utf8")) as { version?: unknown };
  return typeof pkg.version === "string" ? pkg.version : "0.0.0";
}
