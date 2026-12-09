// Builds throwaway git repositories for tests. Never touches the developer's own
// repositories or global git config: every git call uses an empty temporary config.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const REDIRECTING_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"];

export interface Sandbox {
  /** Temporary root folder; its name contains a space and a non-ASCII character. */
  readonly root: string;
  cleanup(): void;
}

let savedEnv: Record<string, string | undefined> = {};

/** Creates the temp root and isolates git config for this test process (reader included). */
export function createSandbox(): Sandbox {
  const root = mkdtempSync(path.join(tmpdir(), "saltus test é-"));
  const emptyConfig = path.join(root, "empty.gitconfig");
  writeFileSync(emptyConfig, "");
  const overrides: Record<string, string | undefined> = {
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    ...Object.fromEntries(REDIRECTING_ENV.map((k) => [k, undefined])),
  };
  savedEnv = Object.fromEntries(Object.keys(overrides).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = v;
  }
  return {
    root,
    cleanup() {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) Reflect.deleteProperty(process.env, k);
        else process.env[k] = v;
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

export interface CommitSpec {
  readonly email: string;
  readonly name?: string;
  /** Author date, strict ISO with offset. */
  readonly date: string;
  /** Committer date; defaults to the author date. */
  readonly committerDate?: string;
  readonly message: string;
  readonly files?: Readonly<Record<string, string | Buffer>>;
}

export function git(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
}

function identityEnv(spec: Pick<CommitSpec, "email" | "name" | "date" | "committerDate">): NodeJS.ProcessEnv {
  return {
    GIT_AUTHOR_NAME: spec.name ?? "Test Author",
    GIT_AUTHOR_EMAIL: spec.email,
    GIT_AUTHOR_DATE: spec.date,
    GIT_COMMITTER_NAME: "Test Committer",
    GIT_COMMITTER_EMAIL: "committer@example.com",
    GIT_COMMITTER_DATE: spec.committerDate ?? spec.date,
  };
}

export function initRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  return dir;
}

let messageCounter = 0;

/** Commits the given files with an exact message (kept verbatim, so CRLF survives). Returns the SHA. */
export function commit(repo: string, spec: CommitSpec): string {
  for (const [file, content] of Object.entries(spec.files ?? { [`file-${messageCounter}.txt`]: `${messageCounter}\n` })) {
    const full = path.join(repo, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  const messageFile = path.join(path.dirname(repo), `.msg-${process.pid}-${messageCounter++}`);
  writeFileSync(messageFile, spec.message);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "--allow-empty", "--cleanup=verbatim", "-F", messageFile], identityEnv(spec));
  rmSync(messageFile);
  return git(repo, ["rev-parse", "HEAD"]).trim();
}

export function merge(repo: string, branch: string, date: string): string {
  git(repo, ["merge", "-q", "--no-ff", branch, "-m", `Merge branch ${branch}`], identityEnv({ email: "me@example.com", date }));
  return git(repo, ["rev-parse", "HEAD"]).trim();
}

/** A local file:// URL git accepts on every platform (forward slashes, no percent-encoding). */
export function fileUrl(dir: string): string {
  const slashed = dir.replace(/\\/g, "/");
  return slashed.startsWith("/") ? `file://${slashed}` : `file:///${slashed}`;
}
