import { stat } from "node:fs/promises";
import path from "node:path";
import type { Io } from "../io.js";
import { DEFAULT_REPO_SEARCH_DEPTH, findReposInFolders, type RepoInfo } from "./repos.js";

function pathFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

/** Expands "~" and "~/…" (also "~\…" on Windows) to the home folder. Anything else is returned unchanged. */
export function expandHome(input: string, home: string, platform: NodeJS.Platform = process.platform): string {
  if (input === "~") return home;
  const separators = platform === "win32" ? ["/", "\\"] : ["/"];
  if (input.startsWith("~") && separators.includes(input.charAt(1))) return pathFor(platform).join(home, input.slice(2));
  return input;
}

/**
 * The absolute folder for an answer typed at a "Folder to scan [default]" prompt.
 * Empty means the default; "~" and "~/…" mean the home folder; any other relative path is
 * taken relative to the default shown (not to the folder the CLI happens to run in).
 * On Windows a single leading "\" or "/" would mean the root of the current drive, which is
 * never what is meant here, so it is also taken relative to the default. "C:\…" and "\\server\share" stay absolute.
 */
export function resolvePromptFolder(
  answer: string,
  defaultFolder: string,
  home: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const p = pathFor(platform);
  const typed = answer.trim();
  if (typed === "") return p.resolve(defaultFolder);
  const expanded = expandHome(typed, home, platform);
  if (expanded !== typed) return p.resolve(expanded);
  if (platform === "win32" && /^[\\/](?![\\/])/.test(typed)) return p.resolve(defaultFolder, typed.replace(/^[\\/]+/, ""));
  return p.resolve(defaultFolder, typed);
}

/** A folder given as a command-line argument: "~" expanded, otherwise relative to the current folder as usual. */
export function resolveArgFolder(arg: string, home: string, platform: NodeJS.Platform = process.platform): string {
  return pathFor(platform).resolve(expandHome(arg, home, platform));
}

/** The line shown when a typed folder doesn't exist: the exact full path that was tried. */
export function noFolderMessage(full: string): string {
  return `There is no folder at ${full}. Try again.`;
}

async function isDirectory(folder: string): Promise<boolean> {
  try {
    return (await stat(folder)).isDirectory();
  } catch {
    return false;
  }
}

interface FolderPrompts {
  ask: (question: string) => Promise<string>;
  confirm: (question: string, defaultYes: boolean) => Promise<boolean>;
  signal: AbortSignal;
}

async function promptFolders(home: string, io: Io, prompts: FolderPrompts): Promise<string[]> {
  const folders: string[] = [];
  do {
    const question = folders.length === 0 ? `Folder to scan [${home}]: ` : "Folder to scan: ";
    for (;;) {
      prompts.signal.throwIfAborted();
      const answer = await prompts.ask(question);
      const typed = answer.trim();
      const here = path.resolve(typed);
      const folder = typed && !path.isAbsolute(typed) && !typed.startsWith("~") && await isDirectory(here)
        ? here : resolvePromptFolder(answer, home, home);
      if ((folders.length === 0 || answer.trim() !== "") && await isDirectory(folder)) {
        folders.push(folder);
        break;
      }
      io.err(answer.trim() === "" && folders.length > 0 ? "Enter a folder to scan." : noFolderMessage(folder));
    }
    prompts.signal.throwIfAborted();
  } while (await prompts.confirm("Add another folder? (y/N): ", false));
  return folders;
}

/** Resolves the folder arguments or prompts, then discovers repositories before either picker. */
export async function discoverRepos(
  args: readonly string[],
  home: string,
  io: Io,
  prompts: FolderPrompts,
): Promise<{ repos: RepoInfo[]; roots: string[]; summary: string } | null> {
  let folders: string[];
  if (args.length === 0) {
    folders = await promptFolders(home, io, prompts);
  } else {
    folders = args.map((folder) => resolveArgFolder(folder, home));
    for (const folder of folders) {
      prompts.signal.throwIfAborted();
      if (!(await isDirectory(folder))) {
        io.err(`Not a folder: ${folder}`);
        return null;
      }
    }
  }
  prompts.signal.throwIfAborted();
  if (args.length === 0 || io.interactive) io.out("Looking for git repositories...");
  const { repos, roots } = await findReposInFolders(folders, DEFAULT_REPO_SEARCH_DEPTH, prompts.signal);
  if (repos.length === 0) {
    const where = roots.length === 1 ? "in the selected folder" : `across ${roots.length} selected folders`;
    io.out(`No git repositories found ${where} (searched ${DEFAULT_REPO_SEARCH_DEPTH} levels down).`);
    return null;
  }
  const count = repos.length === 1 ? "1 repository" : `${repos.length} repositories`;
  const summary = `Found ${count}${roots.length > 1 ? ` across ${roots.length} folders` : ""}`;
  return { repos, roots, summary };
}
