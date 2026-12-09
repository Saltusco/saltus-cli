import path from "node:path";
import { runGit } from "./exec.js";
import { gitDateArgs, inWindow, type DateWindow } from "./window.js";

export interface CoAuthor {
  readonly name: string;
  readonly email: string;
}

export interface Commit {
  readonly sha: string;
  /** Repository folder name only, never a full path. */
  readonly repo: string;
  readonly authorEmail: string;
  /** Strict ISO 8601 with the author's own offset, e.g. 2026-06-12T23:30:00+01:00. */
  readonly authorDate: string;
  readonly subject: string;
  readonly coAuthors: readonly CoAuthor[];
  readonly filesChanged: number;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  /** Lowercased extension of each changed file, without the dot ("" if none). */
  readonly extensions: readonly string[];
  /** Whether this commit is yours: as the author, as a co-author, or not at all. */
  readonly mine: "author" | "co-author" | null;
}

export interface AuthorCount {
  readonly email: string;
  readonly commits: number;
}

// Each commit starts with a marker token; fields are NUL-separated so newlines,
// CRLF and unicode in messages cannot break parsing (commit text cannot contain NUL).
const MARKER = "\x1eSALTUS";
const FORMAT =
  "--format=%x1eSALTUS%x00%H%x00%ae%x00%aI%x00%s%x00" +
  "%(trailers:key=Co-authored-by,valueonly,unfold,separator=%x1f)%x00";
const FIELD_COUNT = 5;

const BASE_LOG_ARGS = ["log", "--branches", "--remotes", "--no-merges", "-z", FORMAT];
const NUMSTAT_ARGS = ["--numstat", "--no-renames", "--no-ext-diff", "--no-textconv"];

interface RawCommit {
  sha: string;
  authorEmail: string;
  authorDate: string;
  subject: string;
  coAuthors: CoAuthor[];
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
  extensions: string[];
}

function parseCoAuthor(value: string): CoAuthor | null {
  const match = /^(.*?)\s*<([^<>]+)>\s*$/.exec(value.trim());
  if (!match) return null;
  return { name: (match[1] ?? "").trim(), email: (match[2] ?? "").trim().toLowerCase() };
}

function extensionOf(file: string): string {
  return path.posix.extname(file).slice(1).toLowerCase();
}

/** Parses `git log -z` output made with FORMAT (and optionally --numstat). Exported for tests. */
export function parseLog(output: string): RawCommit[] {
  const tokens = output.split("\0");
  const commits: RawCommit[] = [];
  let current: RawCommit | null = null;
  let i = 0;
  while (i < tokens.length) {
    const token = (tokens[i] ?? "").replace(/^\n+/, "");
    if (token === MARKER) {
      const field = (n: number): string => tokens[i + n] ?? "";
      current = {
        sha: field(1),
        authorEmail: field(2).trim().toLowerCase(),
        authorDate: field(3).trim(),
        subject: field(4).replace(/\r/g, "").trim(),
        coAuthors: field(5)
          .split("\x1f")
          .map(parseCoAuthor)
          .filter((c): c is CoAuthor => c !== null),
        filesChanged: 0,
        linesAdded: 0,
        linesRemoved: 0,
        extensions: [],
      };
      commits.push(current);
      i += FIELD_COUNT + 1;
      continue;
    }
    // numstat entry: "<added>\t<removed>\t<path>"; binary files show "-" for both counts.
    const stat = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(token);
    if (current && stat) {
      current.filesChanged += 1;
      current.linesAdded += stat[1] === "-" ? 0 : Number(stat[1]);
      current.linesRemoved += stat[2] === "-" ? 0 : Number(stat[2]);
      current.extensions.push(extensionOf(stat[3] ?? ""));
    }
    i += 1;
  }
  return commits;
}

async function readRaw(repo: string, window: DateWindow, numstat: boolean): Promise<RawCommit[]> {
  const args = [...BASE_LOG_ARGS, ...(numstat ? NUMSTAT_ARGS : []), ...gitDateArgs(window), "--"];
  const out = await runGit(repo, args);
  return parseLog(out).filter((c) => inWindow(c.authorDate, window));
}

/**
 * Distinct author emails (lowercased) with commit counts, for "which of these are you?".
 * Commits shared by several clones are counted once.
 */
export async function listAuthors(
  repos: string | readonly string[],
  window: DateWindow,
): Promise<AuthorCount[]> {
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  for (const repo of typeof repos === "string" ? [repos] : repos) {
    for (const c of await readRaw(repo, window, false)) {
      if (seen.has(c.sha)) continue;
      seen.add(c.sha);
      counts.set(c.authorEmail, (counts.get(c.authorEmail) ?? 0) + 1);
    }
  }
  return [...counts]
    .map(([email, commits]) => ({ email, commits }))
    .sort((a, b) => b.commits - a.commits || a.email.localeCompare(b.email));
}

/**
 * Reads non-merge commits from local and remote-tracking branches whose AUTHOR date
 * is in the window, and marks which are yours.
 */
export async function readCommits(
  repo: string,
  window: DateWindow,
  myEmails: Iterable<string>,
): Promise<Commit[]> {
  const mine = new Set([...myEmails].map((e) => e.toLowerCase()));
  const label = path.basename(path.resolve(repo));
  return (await readRaw(repo, window, true)).map((c) => ({
    ...c,
    repo: label,
    mine: mine.has(c.authorEmail)
      ? "author"
      : c.coAuthors.some((a) => mine.has(a.email))
        ? "co-author"
        : null,
  }));
}

/** Keeps the first commit for each SHA, so the same repository cloned twice is counted once. */
export function dedupeBySha<T extends { readonly sha: string }>(commits: readonly T[]): T[] {
  const seen = new Set<string>();
  return commits.filter((c) => (seen.has(c.sha) ? false : (seen.add(c.sha), true)));
}
