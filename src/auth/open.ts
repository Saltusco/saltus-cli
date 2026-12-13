import { spawn } from "node:child_process";
import path from "node:path";
import { APP_BASE_URL } from "../config.js";
import { findExecutable } from "../git/exec.js";

/**
 * Opens a Saltus web app URL in the default browser. Refuses any URL that does
 * not start with APP_BASE_URL. Uses argument arrays, never a shell.
 * Resolves true if the opener started, false otherwise.
 */
export function openInBrowser(url: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (!url.startsWith(`${APP_BASE_URL}/`)) return Promise.resolve(false);

  let command: string;
  let args: string[];
  if (platform === "win32") {
    command = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe");
    args = ["url.dll,FileProtocolHandler", url];
  } else if (platform === "darwin") {
    command = "/usr/bin/open";
    args = [url];
  } else {
    // Absolute PATH entries only, never the current folder.
    const found = findExecutable("xdg-open");
    if (!found) return Promise.resolve(false);
    command = found;
    args = [url];
  }

  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { stdio: "ignore", detached: true, windowsHide: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}
