import { randomUUID } from "node:crypto";
import { realpath } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readCommits, runGit, type Commit } from "../git/index.js";
import { gitDateArgs, type DateWindow } from "../git/window.js";
import { isBot } from "../wrapped/authors.js";
import type { Host, RepoState, SyncState } from "./state.js";

/** Days of history imported when a repo is connected. */
export const IMPORT_DAYS = 365;

/**
 * The first day of the longest import: 365 days back, or in January the start of last year, so a
 * report on the year that just ended has all of it.
 */
export function longestImportStart(now: number): string {
  const rolling = isoDay(now, 1 - IMPORT_DAYS);
  const today = isoDay(now);
  const lastYear = `${Number(today.slice(0, 4)) - 1}-01-01`;
  return today.slice(5, 7) === "01" && lastYear < rolling ? lastYear : rolling;
}
export const FETCH_TIMEOUT_MS = 30_000;
export const MAX_MESSAGE_CHARS = 2000;
export const MAX_EXTENSIONS = 30;
export const MAX_COAUTHORS = 10;
const SHA1 = /^[0-9a-f]{40}$/;

/** One commit exactly as `POST /commits` receives it. No paths, names or URLs. */
export interface CommitPayload {
  readonly sha: string;
  readonly authored_at: string;
  readonly author_email: string;
  readonly message?: string;
  readonly files_changed: number;
  readonly lines_added: number;
  readonly lines_removed: number;
  readonly extensions: Readonly<Record<string, number>>;
  readonly coauthor_emails: readonly string[];
}

export interface RepoPending {
  readonly repo: RepoState;
  readonly commits: CommitPayload[];
  /** The repo's folder is gone or git could not read it. */
  readonly unreadable: boolean;
  /** Skipped because the repo uses SHA-256 object names, which Saltus does not accept. */
  readonly unsupported: number;
}

/** YYYY-MM-DD in UTC, `days` from `ms`. */
export function isoDay(ms: number, days = 0): string {
  return new Date(ms + days * 86_400_000).toISOString().slice(0, 10);
}

/** The host family from a remote URL, worked out here. The URL itself is never stored or sent. */
export function hostFromUrl(url: string): Host {
  let host = "";
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)/.exec(url); // git@github.com:owner/repo.git
  try {
    host = new URL(url).hostname;
  } catch {
    host = scp?.[1] ?? "";
  }
  host = host.toLowerCase();
  if (!host) return "other";
  const is = (domain: string): boolean => host === domain || host.endsWith(`.${domain}`);
  if (is("github.com")) return "github";
  if (is("gitlab.com") || host.startsWith("gitlab.")) return "gitlab";
  if (is("bitbucket.org") || host.startsWith("bitbucket.")) return "bitbucket";
  if (is("dev.azure.com") || is("visualstudio.com") || is("azure.com")) return "azure";
  return "other";
}

/** Detects the host from the repo's remote ("origin" first). */
export async function detectHost(repoPath: string): Promise<Host> {
  try {
    const remotes = (await runGit(repoPath, ["remote"], 10_000)).split(/\r?\n/).map((r) => r.trim()).filter(Boolean);
    if (remotes.length === 0) return "none";
    const name = remotes.includes("origin") ? "origin" : (remotes[0] ?? "origin");
    return hostFromUrl((await runGit(repoPath, ["remote", "get-url", "--", name], 10_000)).trim());
  } catch {
    return "none";
  }
}

/**
 * Repository-level settings that make `git fetch` start a program, change where it connects,
 * or rewrite the remote URL. A repository can carry its own .git/config (a downloaded archive, a
 * shared folder), so when any of these is set there (or in a file it includes) we don't fetch.
 * The same settings in your own global or system config are yours, and are kept.
 */
export function isRiskyRepoSetting(name: string): boolean {
  const n = name.toLowerCase();
  if (["core.sshcommand", "core.gitproxy", "core.askpass", "core.hookspath", "core.alternaterefscommand"].includes(n)) return true;
  if (n.startsWith("protocol.") || n.startsWith("url.") || n.startsWith("credential.")) return true;
  return n.startsWith("remote.") && [".uploadpack", ".receivepack", ".vcs"].some((s) => n.endsWith(s));
}

/** True if the repository's own config (local or worktree scope) has a setting fetch must not obey. */
export async function repoConfigIsRisky(repoPath: string): Promise<boolean> {
  const out = await runGit(repoPath, ["config", "--list", "--show-scope", "--name-only"], 10_000);
  return out.split(/\r?\n/).some((line) => {
    const [scope, name] = line.split("\t");
    return (scope === "local" || scope === "worktree") && name !== undefined && isRiskyRepoSetting(name);
  });
}

/**
 * The settings every fetch runs with, which win over any config file: only https and ssh
 * remotes, no hooks (core.hooksPath points at a folder that doesn't exist), no submodules
 * (each has its own config) and no background maintenance afterwards.
 */
export function fetchArgs(): string[] {
  const noHooks = path.join(os.tmpdir(), `saltus-no-hooks-${randomUUID()}`);
  return [
    "-c", "protocol.allow=never",
    "-c", "protocol.https.allow=always",
    "-c", "protocol.ssh.allow=always",
    "-c", `core.hooksPath=${noHooks}`,
    "-c", "credential.interactive=never",
    "fetch", "--quiet", "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-maintenance",
  ];
}

/**
 * `git fetch --quiet`, best effort: 30 s timeout, no password prompt (GIT_TERMINAL_PROMPT=0),
 * no credential-manager window, SSH in batch mode unless you configured your own SSH command.
 * Skipped when the repository's own config could make fetch run a program (see isRiskyRepoSetting).
 * Any failure is ignored: we carry on with what is local.
 */
export async function tryFetch(repoPath: string): Promise<boolean> {
  try {
    if (await repoConfigIsRisky(repoPath)) return false;
  } catch {
    return false; // can't tell: don't fetch
  }
  const env: Record<string, string> = { GCM_INTERACTIVE: "never" };
  if (!process.env.GIT_SSH_COMMAND && !process.env.GIT_SSH) {
    let own = "";
    try {
      own = (await runGit(repoPath, ["config", "--get", "core.sshCommand"], 10_000)).trim();
    } catch {
      // not set
    }
    if (!own) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  }
  try {
    await runGit(repoPath, fetchArgs(), FETCH_TIMEOUT_MS, env);
    return true;
  } catch {
    return false;
  }
}

/** Counts files per extension (".ts": 3), lowercased; at most 30 keys, most common first. */
export function extensionCounts(files: readonly { readonly path: string }[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const f of files) {
    const ext = path.posix.extname(f.path.replace(/\\/g, "/")).toLowerCase();
    if (/^\.[a-z0-9_+-]{1,15}$/.test(ext)) counts.set(ext, (counts.get(ext) ?? 0) + 1);
  }
  const top = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, MAX_EXTENSIONS);
  return Object.fromEntries(top);
}

/** The first `max` characters (whole code points) of a commit message. */
export function clip(text: string, max = MAX_MESSAGE_CHARS): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

const TRAILER_MARKER = "\x1eSALTUSCO";

/** What sync reads per commit on top of the shared (Wrapped) log reader. */
export interface CommitExtras {
  /** The full message (subject and body), CRLF normalized, trailing whitespace removed. */
  readonly message: string;
  readonly coauthors: readonly string[];
}

/** Normalizes a raw commit message (%B): LF line endings, no leading blank lines or trailing whitespace. */
export function normalizeMessage(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").replace(/^\n+/, "").trimEnd();
}

/** The full message and Co-authored-by emails per SHA, for the commits in `window`. */
export async function readExtras(repoPath: string, window: DateWindow): Promise<Map<string, CommitExtras>> {
  const out = await runGit(repoPath, [
    "log", "--branches", "--remotes", "--no-merges", "-z",
    "--format=%x1eSALTUSCO%x00%H%x00%(trailers:key=Co-authored-by,valueonly,separator=%x1f)%x00%B",
    ...gitDateArgs(window), "--",
  ]);
  const tokens = out.split("\0");
  const result = new Map<string, CommitExtras>();
  for (let i = 0; i < tokens.length; i++) {
    if ((tokens[i] ?? "").replace(/^\n+/, "") !== TRAILER_MARKER) continue;
    const sha = tokens[i + 1] ?? "";
    const emails = (tokens[i + 2] ?? "")
      .split("\x1f")
      .map((v) => /<([^<>\s@]+@[^<>\s@]+)>/.exec(v)?.[1]?.toLowerCase())
      .filter((e): e is string => e !== undefined);
    result.set(sha, { message: normalizeMessage(tokens[i + 3] ?? ""), coauthors: [...new Set(emails)] });
    i += 3;
  }
  return result;
}

/**
 * One commit as sent. `extras` holds the full message and co-authors; without it
 * (if that git call failed) the subject from the shared reader is used.
 */
export function toPayload(c: Commit, isPrivate: boolean, extras: CommitExtras | undefined): CommitPayload {
  const message = extras?.message || c.subject;
  const coauthors = extras?.coauthors ?? [];
  const added = c.files.reduce((n, f) => n + f.added, 0);
  const removed = c.files.reduce((n, f) => n + f.removed, 0);
  return {
    sha: c.sha,
    authored_at: c.authorDate,
    author_email: c.authorEmail,
    ...(isPrivate || !message ? {} : { message: clip(message) }),
    files_changed: c.files.length,
    lines_added: added,
    lines_removed: removed,
    extensions: extensionCounts(c.files),
    coauthor_emails: coauthors.filter((e) => e !== c.authorEmail).slice(0, MAX_COAUTHORS),
  };
}

/**
 * The commits the next sync would send, per repo: non-merge commits on local and
 * remote-tracking branches, authored on or after the repo's import date, by one of
 * `emails`, not yet sent, skipped or rejected. A SHA found in two repos goes with the first.
 */
export async function collectPending(state: SyncState, emails: ReadonlySet<string>, now: number): Promise<RepoPending[]> {
  const handled = new Set<string>();
  for (const r of state.repos) for (const sha of [...r.sent, ...r.skipped, ...Object.keys(r.rejected)]) handled.add(sha);
  const result: RepoPending[] = [];
  for (const repo of state.repos) {
    const window: DateWindow = { start: repo.import_from, end: isoDay(now, 2) };
    let commits: Commit[];
    try {
      commits = await readCommits(repo.path, window);
    } catch {
      result.push({ repo, commits: [], unreadable: true, unsupported: 0 });
      continue;
    }
    const mine = commits.filter((c) => emails.has(c.authorEmail) && !isBot(c.authorName, c.authorEmail) && !handled.has(c.sha));
    const unsupported = mine.filter((c) => !SHA1.test(c.sha)).length;
    const fresh = mine.filter((c) => SHA1.test(c.sha));
    for (const c of fresh) handled.add(c.sha);
    let extras = new Map<string, CommitExtras>();
    if (fresh.length > 0) {
      try {
        extras = await readExtras(repo.path, window);
      } catch {
        // fall back to the subject line and no co-authors
      }
    }
    const payloads = fresh
      .sort((a, b) => Date.parse(a.authorDate) - Date.parse(b.authorDate))
      .map((c) => toPayload(c, repo.private, extras.get(c.sha)));
    result.push({ repo, commits: payloads, unreadable: false, unsupported });
  }
  return result;
}

const realpathNative = promisify(realpath.native);

async function canonical(p: string): Promise<string> {
  let full = path.resolve(p);
  try {
    full = await realpathNative(full);
  } catch {
    // keep the resolved path
  }
  return process.platform === "win32" || process.platform === "darwin" ? full.toLowerCase() : full;
}

export interface Here {
  readonly repo: RepoState;
  readonly branch?: string;
  readonly lastSha?: string;
}

/** The connected repo containing `cwd`, with its current branch and HEAD SHA; null if none. */
export async function repoHere(state: SyncState, cwd: string): Promise<Here | null> {
  if (state.repos.length === 0) return null;
  let top: string;
  try {
    top = await canonical((await runGit(cwd, ["rev-parse", "--show-toplevel"], 10_000)).trim());
  } catch {
    return null;
  }
  let match: RepoState | undefined;
  for (const repo of state.repos) {
    if ((await canonical(repo.path)) === top) {
      match = repo;
      break;
    }
  }
  if (!match) return null;
  const read = async (args: string[]): Promise<string | undefined> => {
    try {
      return (await runGit(cwd, args, 10_000)).trim() || undefined;
    } catch {
      return undefined; // e.g. a repo with no commits yet
    }
  };
  const branch = await read(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const sha = await read(["rev-parse", "--verify", "--quiet", "HEAD"]);
  return {
    repo: match,
    ...(branch ? { branch: branch.slice(0, 200) } : {}),
    ...(sha && SHA1.test(sha) ? { lastSha: sha } : {}),
  };
}
