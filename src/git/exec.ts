import { execFile } from "node:child_process";

/**
 * Read-only safety settings applied to every git call, so a repository's own
 * config cannot change our output format or start extra programs.
 */
const SAFE_ARGS: readonly string[] = [
  "--no-pager",
  "--no-optional-locks",
  "-c", "core.fsmonitor=false",
  "-c", "core.pager=cat",
  "-c", "log.showSignature=false",
  "-c", "color.ui=false",
  "-c", "i18n.logOutputEncoding=UTF-8",
];

/** Environment variables that would point git at a different repository than the one we ask for. */
const REDIRECTING_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
];

export const DEFAULT_GIT_TIMEOUT_MS = 60_000;

/** A git failure. The message never includes paths, emails or commit text. */
export class GitError extends Error {
  constructor(
    message: string,
    readonly code: "not-found" | "timeout" | "failed",
  ) {
    super(message);
    this.name = "GitError";
  }
}

function gitEnv(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  // Compare upper-cased: environment variable names are case-insensitive on Windows.
  const kept = Object.entries(process.env).filter(([key]) => !REDIRECTING_ENV.includes(key.toUpperCase()));
  return { ...Object.fromEntries(kept), ...extra, GIT_TERMINAL_PROMPT: "0" };
}

/**
 * Runs git with an argument array (never through a shell) in `cwd` and returns stdout.
 * Callers must only pass read-only git commands (the one exception is `git fetch` in sync/collect.ts).
 * `extraEnv` adds variables; it can never turn git's password prompt back on.
 */
export function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs: number = DEFAULT_GIT_TIMEOUT_MS,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...SAFE_ARGS, ...args],
      {
        cwd,
        env: gitEnv(extraEnv),
        timeout: timeoutMs,
        maxBuffer: 512 * 1024 * 1024,
        windowsHide: true,
        encoding: "utf8",
      },
      (error, stdout) => {
        if (!error) {
          resolve(stdout);
          return;
        }
        const err = error as NodeJS.ErrnoException & { killed?: boolean };
        const sub = args.find((a) => !a.startsWith("-")) ?? "command";
        if (err.code === "ENOENT") {
          reject(new GitError("git was not found. Install git and make sure it is on your PATH.", "not-found"));
        } else if (err.killed) {
          reject(new GitError(`git ${sub} timed out.`, "timeout"));
        } else {
          reject(new GitError(`git ${sub} failed.`, "failed"));
        }
      },
    );
  });
}
