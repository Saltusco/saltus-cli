// Points git at the repository's .githooks directory. No dependencies.
// Usage: npm run hooks:install
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

if (!existsSync(".git")) {
  console.error("install-hooks: run this from the repository root.");
  process.exit(1);
}

execFileSync("git", ["config", "core.hooksPath", ".githooks"], { stdio: "inherit" });
console.log("Git hooks installed: core.hooksPath = .githooks");
