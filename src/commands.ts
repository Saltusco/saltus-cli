/** A command shown in `saltus help`. Subcommands are listed in `usage`. */
export interface CommandInfo {
  /** The words a user types, e.g. "connect git". */
  readonly name: string;
  readonly summary: string;
  readonly usage: readonly string[];
  readonly example: string;
}

export const COMMANDS: readonly CommandInfo[] = [
  {
    name: "help",
    summary: "Show help for the CLI or a single command",
    usage: ["saltus help [command]"],
    example: "saltus help wrapped",
  },
  {
    name: "pro", summary: "Compare Pro plans and benefits", usage: ["saltus pro"], example: "saltus pro",
  },
  {
    name: "login",
    summary: "Log in to your Saltus account from this computer",
    usage: ["saltus login [--email | --google | --github | --signup | --device] [--force] [--name <computer name>]"],
    example: 'saltus login --name "Work laptop"',
  },
  {
    name: "signup",
    summary: "Create a free Saltus account (email, Google or GitHub) and sign in on this computer",
    usage: ["saltus signup [--invite <code>] [--force] [--name <computer name>]"],
    example: "saltus signup",
  },
  {
    name: "invite",
    summary: "Your invite link: get a free month of Pro when a friend buys their first plan",
    usage: ["saltus invite"],
    example: "saltus invite",
  },
  {
    name: "logout",
    summary: "Sign out of Saltus.",
    usage: ["saltus logout"],
    example: "saltus logout",
  },
  {
    name: "disconnect",
    summary: "Disconnect this computer and stop future uploads.",
    usage: ["saltus disconnect"],
    example: "saltus disconnect",
  },
  {
    name: "projects",
    summary: "Manage shared projects, reports and journal entries",
    usage: ["saltus projects"],
    example: "saltus projects",
  },
  {
    name: "whoami",
    summary: "Show which Saltus account you are signed in as",
    usage: ["saltus whoami"],
    example: "saltus whoami",
  },
  {
    name: "wrapped",
    summary: "Your 2026 in commits from local git, then (if you choose) your shareable Wrapped card",
    usage: [
      "saltus wrapped [folders...] [--email <address>]... [--yes]",
      "saltus wrapped --delete [--yes]",
    ],
    example: "saltus wrapped ~/code",
  },
  {
    name: "connect git",
    summary: "Connect local Git repositories and choose how much history to import (up to 365 days)",
    usage: ["saltus connect git [folders...]"],
    example: "saltus connect git ~/code",
  },
  {
    name: "repos",
    summary: "List, rename or remove your connected repositories",
    usage: [
      "saltus repos add [folders...]   (same as saltus connect git)",
      "saltus repos remove <repo>       (also deletes its synced commits)",
      "saltus repos list",
      "saltus repos rename <repo> <label>",
    ],
    example: "saltus repos rename saltus-cli cli",
  },
  {
    name: "tools",
    summary: "Show your connected sources and their status",
    usage: ["saltus tools   (GitHub, the CLI and the computers signed in to your account)"],
    example: "saltus tools",
  },
  {
    name: "preview",
    summary: "Show exactly what the next sync would send, without sending it",
    usage: ["saltus preview"],
    example: "saltus preview",
  },
  {
    name: "sync",
    summary: "Send new commits from your connected repos (and journal entries written offline) to Saltus",
    usage: ["saltus sync [--quiet]", "saltus sync --schedule on|off   (sync every hour in the background)"],
    example: "saltus sync --schedule on",
  },
  {
    name: "pause",
    summary: "Pause syncing until you resume",
    usage: ["saltus pause"],
    example: "saltus pause",
  },
  {
    name: "resume",
    summary: "Resume syncing after a pause",
    usage: ["saltus resume"],
    example: "saltus resume",
  },
  {
    name: "private",
    summary: "Private mode for a repository: only times and counts are sent, never commit messages",
    usage: ["saltus private on <repo> [--yes]", "saltus private off <repo>"],
    example: "saltus private on saltus-cli",
  },
  {
    name: "journal",
    summary: "Write and manage journal entries (saved locally first, so they work offline)",
    usage: [
      'saltus journal "<text>" [--tag <tag>]... [--private]',
      'saltus journal add "<text>" [--tag <tag>]... [--private]',
      "saltus journal list",
      'saltus journal edit <id> ["<new text>"] [--tag <tag>]... [--private | --public]',
      "saltus journal rm <id> [--yes]",
    ],
    example: 'saltus journal "Shipped the new parser" --tag release',
  },
  {
    name: "request",
    summary: "Write a report on your work for any period",
    usage: ["saltus request", "saltus request --print   (show the whole report in the terminal)"],
    example: "saltus request",
  },
  {
    name: "notes",
    summary: "List notes or browse all notes in the terminal",
    usage: ["saltus notes --browse", "saltus notes [--limit N]   (default 10, at most 50)", "saltus notes --kind weekly|monthly|quarterly|annual|on_demand"],
    example: "saltus notes --limit 5",
  },
  {
    name: "stats",
    summary: "Show your coding stats: commits, pull requests, active repos and streak",
    usage: [
      "saltus stats   (the last 7 days)",
      "saltus stats --week | --month   (the last 7 or 30 days)",
      "saltus stats --from YYYY-MM-DD [--to YYYY-MM-DD]",
    ],
    example: "saltus stats --from 2026-11-01 --to 2026-11-30",
  },
  {
    name: "status",
    summary: "Show login, repos, last sync, unsent commits and the CLI version",
    usage: ["saltus status"],
    example: "saltus status",
  },
  {
    name: "forget",
    summary: "Delete the data the CLI has sent to Saltus (for one repository or everything), and its local settings",
    usage: ["saltus forget <repo>", "saltus forget --all"],
    example: "saltus forget saltus-cli",
  },
  {
    name: "update",
    summary: "Check npm for a newer version of the CLI and show the command to update",
    usage: ["saltus update"],
    example: "saltus update",
  },
];

/**
 * Finds the command matching the start of `args`.
 * Multi-word names (e.g. "connect git") are matched before single words.
 */
export function findCommand(args: readonly string[]): CommandInfo | undefined {
  const sorted = [...COMMANDS].sort((a, b) => b.name.split(" ").length - a.name.split(" ").length);
  return sorted.find((cmd) => {
    const words = cmd.name.split(" ");
    return words.every((word, i) => args[i] === word);
  });
}
