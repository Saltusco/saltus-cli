import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { runGit } from "./exec.js";

export interface RepoInfo {
  /** Absolute path to the repository's working folder. */
  readonly path: string;
  /** Folder name only; safe to use as a label. */
  readonly name: string;
  /** True for shallow clones, whose history is incomplete. */
  readonly shallow: boolean;
}

const SKIPPED_DIRS = new Set(["node_modules"]);

async function hasGitEntry(dir: string): Promise<boolean> {
  try {
    // `.git` is a folder in normal clones and a file in worktrees and submodules.
    await stat(path.join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds git repositories under `folder`, looking at most `maxDepth` levels down.
 * Skips node_modules, hidden folders and symlinks, and does not look inside a repository once found.
 */
export async function findRepos(folder: string, maxDepth = 3): Promise<RepoInfo[]> {
  const root = path.resolve(folder);
  const found: string[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (await hasGitEntry(dir)) {
      found.push(dir);
      return;
    }
    if (depth >= maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable folder: skip it
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue; // also skips symlinks, so no loops
      if (entry.name.startsWith(".") || SKIPPED_DIRS.has(entry.name)) continue;
      await walk(path.join(dir, entry.name), depth + 1);
    }
  }

  await walk(root, 0);
  found.sort((a, b) => a.localeCompare(b));

  const repos: RepoInfo[] = [];
  for (const repoPath of found) {
    let shallow: boolean;
    try {
      const out = await runGit(repoPath, ["rev-parse", "--is-shallow-repository"], 10_000);
      shallow = out.trim() === "true";
    } catch {
      continue; // not a usable repository (for example, git refuses it): skip
    }
    repos.push({ path: repoPath, name: path.basename(repoPath), shallow });
  }
  return repos;
}
