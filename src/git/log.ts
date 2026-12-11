import { runGit } from "./exec.js";
import { gitDateArgs, inWindow, type DateWindow } from "./window.js";

export interface FileChange {
  /** Path inside the repository. Used locally only; never sent anywhere. */
  readonly path: string;
  readonly added: number;
  readonly removed: number;
}

export interface Commit {
  readonly sha: string;
  readonly authorName: string;
  /** Lowercased. */
  readonly authorEmail: string;
  /** Strict ISO 8601 with the author's own offset, e.g. 2026-06-12T23:30:00+01:00. */
  readonly authorDate: string;
  readonly subject: string;
  readonly files: readonly FileChange[];
}

// Each commit starts with a marker token; fields are NUL-separated so newlines,
// CRLF and unicode in messages cannot break parsing (commit text cannot contain NUL).
const MARKER = "\x1eSALTUS";
const FORMAT = "--format=%x1eSALTUS%x00%H%x00%an%x00%ae%x00%aI%x00%s%x00";
const FIELD_COUNT = 5;

const LOG_ARGS = ["log", "--branches", "--remotes", "--no-merges", "-z", FORMAT];
const NUMSTAT_ARGS = ["--numstat", "--no-renames", "--no-ext-diff", "--no-textconv"];

interface RawCommit {
  sha: string;
  authorName: string;
  authorEmail: string;
  authorDate: string;
  subject: string;
  files: FileChange[];
}

/** Parses `git log -z --numstat` output made with FORMAT. Exported for tests. */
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
        authorName: field(2).trim(),
        authorEmail: field(3).trim().toLowerCase(),
        authorDate: field(4).trim(),
        subject: field(5).replace(/\r/g, "").trim(),
        files: [],
      };
      commits.push(current);
      i += FIELD_COUNT + 1;
      continue;
    }
    // numstat entry: "<added>\t<removed>\t<path>"; binary files show "-" for both counts.
    const stat = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(token);
    if (current && stat) {
      current.files.push({
        path: stat[3] ?? "",
        added: stat[1] === "-" ? 0 : Number(stat[1]),
        removed: stat[2] === "-" ? 0 : Number(stat[2]),
      });
    }
    i += 1;
  }
  return commits;
}

/**
 * Reads non-merge commits from local and remote-tracking branches whose AUTHOR date
 * is in the window, with the files each one changed.
 */
export async function readCommits(repo: string, window: DateWindow): Promise<Commit[]> {
  const out = await runGit(repo, [...LOG_ARGS, ...NUMSTAT_ARGS, ...gitDateArgs(window), "--"]);
  return parseLog(out).filter((c) => inWindow(c.authorDate, window));
}
