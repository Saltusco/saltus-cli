import path from "node:path";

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
