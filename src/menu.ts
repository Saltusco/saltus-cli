import { safeText } from "./io.js";
import { writePrivateFile } from "./sync/state.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";

import { credentialsForApi, fetchMe, type AuthContext } from "./auth/commands.js";
import { loadSyncCredential } from "./auth/store.js";
import { APP_BASE_URL } from "./config.js";
import { StateStore } from "./sync/state.js";
import { readSchedule } from "./sync/schedule.js";
import { localTime, withSession } from "./sync/session.js";

type Item = [label: string, action: string];
const wrapped: Item = ["Get your Wrapped", "wrapped"];
const help: Item = ["Help", "help"];
const git: Item = ["Connect Local Git", "connect git"];
const github: Item = ["Connect GitHub", "/settings/integrations"];
const groups: Record<string, Item[]> = {
  loginMenu: [
    ["Sign in with email", "login --email"],
    ["Sign in with Google", "login --google"],
    ["Sign in with GitHub", "login --github"],
  ],
  accountMenu: [
    ["View my account", "whoami"],
    ["Manage subscription", "pro"],
    ["Manage computers and commit emails", "/settings/integrations"],
    ["Disconnect this computer", "disconnect"],
    ["Sign out", "logout"],
  ],
  notesMenu: [
    ["All notes", "notes --browse"],
    ["Weekly", "notes --kind weekly"],
    ["Monthly", "notes --kind monthly"],
    ["Quarterly", "notes --kind quarterly"],
    ["Annual", "notes --kind annual"],
    ["On-demand", "notes --kind on_demand"],
    ["Generate a note", "requestNote"],
  ],
  statsMenu: [
    ["Last 7 days", "stats --week"],
    ["Last 30 days", "stats --month"],
    ["Custom dates", "dates"],
    ["Open full dashboard", "/dashboard"],
  ],
  connectMenu: [github, git],
  reposMenu: [github, git, ["Connected repositories", "accountRepos"], ["My projects", "projects"]],
  syncMenu: [
    ["Upload pending work now", "sync"],
    ["View sync status", "status"],
    ["Turn hourly sync on", "sync --schedule on"],
    ["Turn hourly sync off", "sync --schedule off"],
    ["Disconnect this computer", "disconnect"],
  ],
};

type Repo = { provider: string; id: string; label: string };
async function accountRepos(ctx: AuthContext, key: string): Promise<Repo[] | null> {
  try {
    const res = await ctx.api.request("GET", "/api/v1/cli/projects/sources", {key, signal: AbortSignal.timeout(4000)});
    if (res.status !== 200) return null;
    const data = res.data as { sources: { service_name: string; items: {external_id: string; label: string}[] }[] };
    const repos = new Map<string, Repo>();
    for (const source of data.sources) {
      if (source.service_name !== "github" && source.service_name !== "cli") continue;
      for (const item of source.items ?? []) {
        const id = source.service_name + ":" + item.external_id;
        repos.set(id, {provider: source.service_name === "cli" ? "Local Git" : "GitHub", id, label: item.label});
      }
    }
    return [...repos.values()];
  } catch { return null; }
}

export async function openPro(ctx: AuthContext) {
  const saved = await credentialsForApi(ctx);
  const url = saved ? APP_BASE_URL + "/settings/billing" : "https://saltusco.com/pricing";
  // Matches saltus-landing/components/site/plans.ts and the checkout catalogue.
  ctx.io.out([
    "Saltus Pro",
    "  • Unlimited projects",
    "  • Weekly, monthly, quarterly and annual notes",
    "  • On-demand notes whenever you need them",
    "  • Export to PDF, Word or share cards",
    "",
    "Monthly     ₦3,000   for 1 month",
    "Quarterly   ₦7,000   for 3 months   Save 22%",
    "Annual     ₦24,000   for 12 months  Save 33%",
    "",
    "Savings compared with paying monthly. Pay once and renew when you choose.",
    "",
  ].join("\n"));
  return withSession(ctx, async s => {
    if (!s.canAsk) {
      ctx.io.out(url);
      return 0;
    }
    const prompt = saved ? "Open Billing to choose a plan?" : "Open the pricing page to choose a plan?";
    if (!await s.confirm(prompt + " (y/N) ", false)) return 0;
    if (!await ctx.deps.openUrl(url).catch(() => false)) ctx.io.out(url);
    else if (saved && ctx.deps.persistentMenu) await s.ask("Press Enter to refresh your plan. ");
    return 0;
  });
}

async function home(ctx: AuthContext, account: {plan?: string | undefined; renew?: boolean; repos?: Repo[] | null}): Promise<Item[]> {
  const { deps, io, api } = ctx;
  const saved = await credentialsForApi(ctx);
  const result = saved && await fetchMe(ctx, saved.key, AbortSignal.timeout(2500)).catch(() => null);
  const loaded = await new StateStore(deps.configDir).load(api.origin);
  const state = loaded.kind === "ok" ? loaded.state : null;
  if (!saved || result?.kind === "unauthorized") {
    io.out("Saltus · Signed out");
    const linked = await loadSyncCredential(deps.configDir, api.origin);
    if (linked && state?.auto_sync && await readSchedule(deps.configDir)) {
      io.out(state.paused ? "Sync paused" : "Hourly sync configured on this computer");
    }
    return [
      wrapped,
      [saved ? "Sign in again" : "Sign in", "loginMenu"],
      ["Create a free account", "login --signup"],
      ["Explore Pro", "pro"],
      help,
      ...(linked ? [["Status of this computer", "status"] as Item] : []),
      ...(linked ? [["Disconnect this computer", "disconnect"] as Item] : []),
    ];
  }
  const file = "account-summary.json";
  const owner = saved.account_id;
  const repos = account.repos = await accountRepos(ctx, saved.key);
  let cached: {count?: number; name?: string; plan?: string} = {};
  try {
    const record = JSON.parse(await readFile(path.join(deps.configDir, file), "utf8"));
    if (owner && record.owner === owner && record.origin === api.origin) cached = record;
  } catch { /* first use */ }
  const count = repos?.length ?? cached.count;
  const username = result?.kind === "ok" ? result.me.username : cached.name;
  account.plan = result?.kind === "ok" ? result.me.plan : cached.plan;
  account.renew = result?.kind === "ok" && result.me.renew;
  if (owner && (repos || result?.kind === "ok")) {
    await writePrivateFile(deps.configDir, file, JSON.stringify({owner, origin: api.origin, name: username, count, plan: account.plan})).catch(() => {});
  }
  io.out("Saltus" + (username ? " · @" + username : "") + (count === undefined ? "" : " · " + count + (count === 1 ? " repo connected" : " repos connected")));
  if (account.plan) io.out("Plan · " + account.plan);
  if (state?.auto_sync && await readSchedule(deps.configDir)) io.out("Hourly sync scheduled");
  if (state?.last_sync_at) io.out("Last sync " + localTime(state.last_sync_at));
  if (state?.paused) io.out("Sync paused");
  const items: Item[] = [
    ["Write a journal entry", "journal"],
    ["Notes", "notesMenu"],
    ["Dashboard & stats", "statsMenu"],
    ["Repositories & projects", "reposMenu"],
    ["Sync & connection status", "syncMenu"],
    wrapped,
    ["Account & settings", "accountMenu"],
    help,
  ];
  if (count === 0 && repos && !state?.repos.length) items.unshift(["Connect your first repo", "connectMenu"]);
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
    const account: {plan?: string | undefined; renew?: boolean; repos?: Repo[] | null} = {};
    const main = await home(ctx, account);
    let action = await choose(main);
    while (action) {
      const group = groups[action];
      if (!group) break;
      const choices = group.map(([label, value]): Item => [value !== "pro" ? label : account.renew ? "Renew Pro" : account.plan === "free" ? "Upgrade to Pro" : label, value]);
      action = await choose([...choices, ["Back", "back"]]);
      if (action === "back") action = await choose(main);
    }
    if (!action) return null;
    if (action === "pro" && (account.renew || account.plan === "pro")) action = "/settings/billing";
    if (action.startsWith("/")) {
      const url = APP_BASE_URL + action;
      if (!await deps.openUrl(url).catch(() => false)) io.out(url);
      else if (action === "/settings/billing") await ask("Press Enter to refresh your plan. ");
      else if (action === "/settings/integrations") {
        await ask("Press Enter after connecting GitHub to refresh repositories. ");
        const saved = await credentialsForApi(ctx);
        const updated = saved && await accountRepos(ctx, saved.key);
        if (!updated) io.err("Couldn’t refresh repositories. Try again.");
        else for (const repo of updated) {
          if (repo.provider === "GitHub" && !account.repos?.some(r => r.id === repo.id)) io.out("Connected GitHub · " + safeText(repo.label));
        }
      }
      return deps.persistentMenu ? ["menuBack"] : null;
    }
    if (action === "accountRepos") {
      if (!account.repos) io.err("Couldn't load your repositories. Try again.");
      else if (!account.repos.length) io.out("No repositories connected yet.");
      else for (const repo of account.repos) io.out(repo.provider + " · " + safeText(repo.label));
      return ["menuBack"];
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
