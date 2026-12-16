import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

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
  // No remote helper may run a command, whatever the repository's config says.
  "-c", "protocol.ext.allow=never",
];

/**
 * Finds a program on PATH and returns its absolute path, or null. Only absolute PATH entries
 * are searched, so ".", empty or relative entries can never make us run a program that a
 * repository put in its own folder (git runs with the repository as its working folder).
 * On Windows only .exe and .com files count, as for CreateProcess without a shell.
 */
export function findExecutable(
  name: string,
  envPath: string | undefined = process.env.PATH,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const p = platform === "win32" ? path.win32 : path.posix;
  const names = platform === "win32" ? [`${name}.exe`, `${name}.com`] : [name];
  for (const dir of (envPath ?? "").split(p.delimiter)) {
    const clean = dir.trim().replace(/^"(.*)"$/, "$1");
    if (!clean || !p.isAbsolute(clean)) continue;
    for (const file of names) {
      const full = p.join(clean, file);
      try {
        if (!statSync(full).isFile()) continue;
        if (platform !== "win32") accessSync(full, constants.X_OK);
        return full;
      } catch {
        // not here
      }
    }
  }
  return null;
}

let gitPath: string | null | undefined;

/** The absolute path of git, found once per process. */
function gitExecutable(): string | null {
  if (gitPath === undefined) gitPath = findExecutable("git");
  return gitPath;
}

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
  signal?: AbortSignal,
): Promise<string> {
  const git = gitExecutable();
  if (!git) return Promise.reject(new GitError("git was not found. Install git and make sure it is on your PATH.", "not-found"));
  return new Promise((resolve, reject) => {
    execFile(
      git,
      [...SAFE_ARGS, ...args],
      {
        cwd,
        env: gitEnv(extraEnv),
        timeout: timeoutMs,
        signal,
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
