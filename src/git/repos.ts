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
export const DEFAULT_REPO_SEARCH_DEPTH = 7;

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
export async function findRepos(folder: string, maxDepth = DEFAULT_REPO_SEARCH_DEPTH): Promise<RepoInfo[]> {
  return (await findReposInFolders([folder], maxDepth)).repos;
}

function pathKey(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/** Searches each selected root with its own depth budget, folding repositories across roots. */
export async function findReposInFolders(
  folders: readonly string[],
  maxDepth = DEFAULT_REPO_SEARCH_DEPTH,
  signal?: AbortSignal,
): Promise<{ repos: RepoInfo[]; roots: string[] }> {
  const roots = new Map<string, string>();
  for (const folder of folders) {
    signal?.throwIfAborted();
    const full = path.resolve(folder);
    const key = pathKey(await realOrSame(full));
    if (!roots.has(key)) roots.set(key, full);
  }

  const visited = roots.size > 1 ? new Map<string, number>() : undefined;
  const byRepo = new Map<string, RepoInfo>();

  async function walk(dir: string, key: string, depth: number, found: string[]): Promise<void> {
    signal?.throwIfAborted();
    const remaining = maxDepth - depth;
    // An explicitly selected descendant can reach farther than its ancestor could.
    const previous = visited?.get(key);
    if (previous !== undefined && previous >= remaining) return;
    if (previous === undefined && await hasGitEntry(dir)) {
      visited?.set(key, Infinity);
      found.push(dir);
      return;
    }
    visited?.set(key, remaining);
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
      await walk(path.join(dir, entry.name), path.join(key, pathKey(entry.name)), depth + 1, found);
    }
  }

  // One entry per repository. A worktree (its .git is a file pointing into another repo's
  // .git/worktrees) shares that repo's commits, so it is folded into the main repository
  // instead of being listed, and counted, a second time.
  for (const [key, root] of roots) {
    const found: string[] = [];
    await walk(root, key, 0, found);
    const byRoot = new Map<string, Described>();
    for (const repoPath of found.sort((a, b) => a.localeCompare(b))) {
      signal?.throwIfAborted();
      const info = await describe(repoPath, signal);
      if (!info) continue;
      if (!byRoot.has(info.id) || info.isMain) byRoot.set(info.id, info);
    }
    // Preserve the order of folder arguments, sorting repositories within each folder.
    for (const info of [...byRoot.values()].sort((a, b) => a.repo.path.localeCompare(b.repo.path))) {
      if (!byRepo.has(info.id) || info.isMain) byRepo.set(info.id, info.repo);
    }
  }
  signal?.throwIfAborted();
  return { repos: [...byRepo.values()], roots: [...roots.values()] };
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
async function describe(repoPath: string, signal?: AbortSignal): Promise<Described | null> {
  let lines: string[];
  try {
    const out = await runGit(repoPath, ["rev-parse", "--is-shallow-repository", "--git-dir", "--git-common-dir"], 10_000, {}, signal);
    lines = out.split(/\r?\n/).map((l) => l.trim());
  } catch {
    signal?.throwIfAborted();
    return null;
  }
  const [shallowLine, gitDirLine, commonDirLine] = lines;
  if (!gitDirLine || !commonDirLine) return null;
  const shallow = shallowLine === "true";
  // git prints these relative to repoPath, or absolute.
  const gitDir = await realOrSame(path.resolve(repoPath, gitDirLine));
  const commonDir = await realOrSame(path.resolve(repoPath, commonDirLine));
  const own: RepoInfo = { path: repoPath, name: path.basename(repoPath), shallow };

  const id = pathKey(commonDir);
  if (pathKey(gitDir) === id) return { id, repo: own, isMain: true };

  // A worktree. Its main working folder is the parent of the shared .git folder (none for a bare
  // repository: then the first worktree found stands for it).
  const mainPath = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : null;
  if (mainPath && (await isDir(mainPath))) {
    return { id, repo: { path: mainPath, name: path.basename(mainPath), shallow }, isMain: false };
  }
  return { id, repo: own, isMain: false };
}
