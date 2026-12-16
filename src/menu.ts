import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";

import { credentialsForApi, fetchMe, type AuthContext } from "./auth/commands.js";
import { loadSyncCredential } from "./auth/store.js";
import { APP_BASE_URL } from "./config.js";
import { StateStore } from "./sync/state.js";
import { readSchedule } from "./sync/schedule.js";
import { localTime } from "./sync/session.js";

type Item = [label: string, action: string];
const wrapped: Item = ["Get your Wrapped", "wrapped"];
const help: Item = ["Help", "help"];
const connect: Item = ["Connect a repo", "connect git"];
const groups: Record<string, Item[]> = {
  notesMenu: [
    ["Latest notes", "notes"],
    ["Weekly", "notes --kind weekly"],
    ["Monthly", "notes --kind monthly"],
    ["Quarterly", "notes --kind quarterly"],
    ["Annual", "notes --kind annual"],
    ["On-demand", "notes --kind on_demand"],
    ["Request a note in your browser", "/request"],
    ["All notes in your browser", "/reports"],
  ],
  statsMenu: [
    ["Last 7 days", "stats --week"],
    ["Last 30 days", "stats --month"],
    ["Custom dates", "dates"],
    ["Open full dashboard", "/dashboard"],
  ],
  reposMenu: [
    connect,
    ["List connected repos", "repos list"],
    ["Manage repos in your browser", "/settings/integrations"],
    ["Open projects in your browser", "/projects"],
  ],
  syncMenu: [
    ["Upload pending work now", "sync"],
    ["View sync status", "status"],
    ["Turn hourly sync on", "sync --schedule on"],
    ["Turn hourly sync off", "sync --schedule off"],
    ["Sign out of the CLI", "logout"],
  ],
};

async function home(ctx: AuthContext): Promise<Item[]> {
  const { deps, io, api } = ctx;
  const saved = await credentialsForApi(ctx);
  const result = saved && await fetchMe(ctx, saved.key, AbortSignal.timeout(2500)).catch(() => null);
  const loaded = await new StateStore(deps.configDir).load(api.origin);
  const state = loaded.kind === "ok" ? loaded.state : null;
  if (!saved || result?.kind === "unauthorized") {
    io.out("Saltus · Signed out");
    if (state?.auto_sync && await readSchedule(deps.configDir) && await loadSyncCredential(deps.configDir, api.origin)) {
      io.out(state.paused ? "Sync paused" : "Hourly sync configured on this computer");
    }
    return [
      wrapped,
      [saved ? "Sign in again" : "Sign in or create a free account", "login"],
      ["Write a journal entry offline", "journal"],
      help,
      ["Status of this computer", "status"],
    ];
  }
  const count = state?.repos.length ?? 0;
  const name = result?.kind === "ok" ? "@" + result.me.username : "Saved login · unable to verify";
  io.out("Saltus · " + name + " · " + count + (count === 1 ? " repo connected" : " repos connected"));
  if (state?.last_sync_at) io.out("Last sync " + localTime(state.last_sync_at));
  if (state?.paused) io.out("Sync paused");
  const items: Item[] = [
    ["Write a journal entry", "journal"],
    ["Notes", "notesMenu"],
    ["Dashboard & stats", "statsMenu"],
    ["Repositories & projects", "reposMenu"],
    ["Sync & connection status", "syncMenu"],
    wrapped,
    help,
  ];
  if (!count) items.unshift(["Connect your first repo", "connect git"]);
  return items;
}

/** A key press as Node's readline reports it. */
export interface Key {
  readonly name?: string | undefined;
  readonly sequence?: string | undefined;
  readonly ctrl?: boolean | undefined;
}

export interface MenuStep {
  readonly selected: number;
  readonly done?: "choose" | "quit";
}

/** What one key press does: arrows (or j/k) move, a number picks, Enter chooses, q/Esc/Ctrl+C quits. */
export function menuKey(selected: number, key: Key, count = 5): MenuStep {
  if (key.ctrl && key.name === "c") return { selected, done: "quit" };
  switch (key.name) {
    case "up":
    case "k":
      return { selected: (selected - 1 + count) % count };
    case "down":
    case "j":
    case "tab":
      return { selected: (selected + 1) % count };
    case "return":
    case "enter":
      return { selected, done: "choose" };
    case "escape":
    case "q":
      return { selected, done: "quit" };
  }
  const digit = Number(key.sequence);
  if (Number.isInteger(digit) && digit >= 1 && digit <= count) return { selected: digit - 1, done: "choose" };
  return { selected };
}


function render(items: Item[], selected: number): string[] {
  return items.map(([label], i) =>
    i === selected ? `  \x1b[7m› ${i + 1}. ${label}\x1b[0m` : `    ${i + 1}. ${label}`,
  );
}

/** Arrow-key menu in raw mode. Resolves to the chosen index, or null to quit. */
function pickWithKeys(items: Item[]): Promise<number | null> {
  const stdin = process.stdin;
  const out = process.stdout;
  let selected = 0;
  out.write(`↑/↓ or 1-${items.length} to choose, Enter to run, q to quit.\n${render(items, selected).join("\n")}\n\x1b[?25l`);
  return new Promise((resolve) => {
    const finish = (value: number | null): void => {
      stdin.off("keypress", onKey);
      stdin.setRawMode(false);
      stdin.pause();
      out.write("\x1b[?25h");
      resolve(value);
    };
    const onKey = (_text: string | undefined, key: Key | undefined): void => {
      const step = menuKey(selected, key ?? { sequence: _text }, items.length);
      selected = step.selected;
      if (step.done) {
        finish(step.done === "choose" ? selected : null);
        return;
      }
      out.write(`\x1b[${items.length}A${render(items, selected).map((l) => `\r\x1b[2K${l}`).join("\n")}\n`);
    };
    emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("keypress", onKey);
  });
}

/**
 * The `saltus` (no arguments) menu. Returns the command to run, or null to quit.
 * Uses arrow keys in a terminal; with scripted answers (tests) or without raw mode it asks for a number.
 */
export async function runMenu(ctx: AuthContext): Promise<string[] | null> {
  const { deps, io } = ctx;
  let rl: ReturnType<typeof createInterface> | undefined;
  const ask = async (question: string): Promise<string> => {
    if (deps.ask) return deps.ask(question, deps.signal ?? new AbortController().signal);
    rl ??= createInterface({ input: process.stdin, output: process.stdout });
    return rl.question(question);
  };
  async function choose(items: Item[]): Promise<string | null> {
    if (!deps.ask && process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
      const index = await pickWithKeys(items);
      return index === null ? null : items[index]?.[1] ?? null;
    }
    items.forEach(([label], i) => io.out("  " + (i + 1) + ". " + label));
    const answer = (await ask("Choose 1-" + items.length + " (Enter to quit): ")).trim();
    if (!answer || answer === "q") return null;
    const item = items[Number(answer) - 1];
    if (!item) io.err("Not a menu number. Run saltus help to see every command.");
    return item?.[1] ?? null;
  }
  try {
    const main = await home(ctx);
    let action = await choose(main);
    while (action) {
      const group = groups[action];
      if (!group) break;
      action = await choose([...group, ["Back", "back"]]);
      if (action === "back") action = await choose(main);
    }
    if (!action) return null;
    if (action.startsWith("/")) {
      const url = APP_BASE_URL + action;
      io.out(url);
      await deps.openUrl(url).catch(() => false);
      return null;
    }
    if (action === "dates") {
      const from = (await ask("From (YYYY-MM-DD): ")).trim();
      if (!from) return null;
      const to = (await ask("To (YYYY-MM-DD): ")).trim();
      return to ? ["stats", "--from", from, "--to", to] : null;
    }
    if (action === "journal") {
      const text = (await ask("Journal entry: ")).trim();
      return text ? ["journal", text] : null;
    }
    return action.split(" ");
  } finally {
    rl?.close();
  }
}
