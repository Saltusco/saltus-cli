import { readdir, realpath, stat } from "node:fs/promises";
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

  // One entry per repository. A worktree (its .git is a file pointing into another repo's
  // .git/worktrees) shares that repo's commits, so it is folded into the main repository
  // instead of being listed, and counted, a second time.
  const byRepo = new Map<string, RepoInfo>();
  for (const repoPath of found) {
    const info = await describe(repoPath);
    if (!info) continue; // not a usable repository (for example, git refuses it): skip
    // The main working folder, as found, wins over what a worktree of the same repository points to.
    if (!byRepo.has(info.id) || info.isMain) byRepo.set(info.id, info.repo);
  }
  return [...byRepo.values()].sort((a, b) => a.path.localeCompare(b.path));
}

interface Described {
  /** Identifies the repository: the real path of its shared git folder. */
  readonly id: string;
  /** What to list: the main working folder if this is a worktree of a repo that has one. */
  readonly repo: RepoInfo;
  /** True when the folder found is itself the main working folder (not a worktree). */
  readonly isMain: boolean;
}

async function realOrSame(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return path.resolve(p);
  }
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** Asks git what `repoPath` is. Null if git refuses it. */
async function describe(repoPath: string): Promise<Described | null> {
  let lines: string[];
  try {
    const out = await runGit(repoPath, ["rev-parse", "--is-shallow-repository", "--git-dir", "--git-common-dir"], 10_000);
    lines = out.split(/\r?\n/).map((l) => l.trim());
  } catch {
    return null;
  }
  const [shallowLine, gitDirLine, commonDirLine] = lines;
  if (!gitDirLine || !commonDirLine) return null;
  const shallow = shallowLine === "true";
  // git prints these relative to repoPath, or absolute.
  const gitDir = await realOrSame(path.resolve(repoPath, gitDirLine));
  const commonDir = await realOrSame(path.resolve(repoPath, commonDirLine));
  const own: RepoInfo = { path: repoPath, name: path.basename(repoPath), shallow };

  if (gitDir === commonDir) return { id: commonDir, repo: own, isMain: true };

  // A worktree. Its main working folder is the parent of the shared .git folder (none for a bare
  // repository: then the first worktree found stands for it).
  const mainPath = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : null;
  if (mainPath && (await isDir(mainPath))) {
    return { id: commonDir, repo: { path: mainPath, name: path.basename(mainPath), shallow }, isMain: false };
  }
  return { id: commonDir, repo: own, isMain: false };
}
