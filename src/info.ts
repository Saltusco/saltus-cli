// saltus notes / stats / tools: read-only views of what Saltus has, with this computer's key.
import { parseArgs } from "node:util";
import { field, numberField, stringField } from "./api/client.js";
import { alignRows } from "./sync/commands.js";
import { clean, localTime, reportFailure, requireKey, type Session } from "./sync/session.js";
import { plural } from "./wrapped/summary.js";

export const INFO_PATHS = {
  notes: (limit: number) => `/api/v1/cli/notes?limit=${limit}`,
  stats: (from: string, to: string) => `/api/v1/cli/stats?from=${from}&to=${to}`,
  tools: "/api/v1/cli/tools",
} as const;

export const NOT_AVAILABLE = "Not available yet.";
export const CLI_NOT_COUNTED = "Your CLI commits aren't counted here yet.";
export const DEFAULT_NOTES = 10;
export const MAX_NOTES = 50;

/** GET a read-only route with the saved key. The JSON body, or null after printing why not. */
async function getData(s: Session, path: string): Promise<unknown> {
  const key = await requireKey(s);
  if (!key) return null;
  const res = await s.ctx.api.request("GET", path, { key, signal: s.signal });
  if (res.status === 200) return res.data;
  if (res.status === 404) s.ctx.io.err(NOT_AVAILABLE);
  else await reportFailure(s, res);
  return null;
}

/** A link from the server, printed only if it is a plain http(s) URL. */
export function safeUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    return clean(url.href, 500);
  } catch {
    return null;
  }
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** "2026-12-01" if the text is a real calendar day in that form, else null. */
export function parseDay(text: string): string | null {
  if (!DAY.test(text)) return null;
  const [y, m, d] = text.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? text : null;
}

/** This computer's calendar day, `days` from the day of `ms`. */
export function localDay(ms: number, days = 0): string {
  const now = new Date(ms);
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function dayOf(raw: unknown): string {
  const text = typeof raw === "string" ? raw.slice(0, 10) : "";
  return parseDay(text) ?? "";
}

// ---------------------------------------------------------------- notes

export const NOTES_USAGE = `Usage: saltus notes [--limit N]   (N from 1 to ${MAX_NOTES}, default ${DEFAULT_NOTES})`;

export function parseNotesArgs(argv: readonly string[]): number | null {
  try {
    const { values, positionals } = parseArgs({ args: [...argv], options: { limit: { type: "string" } }, strict: true, allowPositionals: true });
    if (positionals.length > 0) return null;
    if (values.limit === undefined) return DEFAULT_NOTES;
    if (!/^\d{1,3}$/.test(values.limit)) return null;
    const n = Number(values.limit);
    return n >= 1 && n <= MAX_NOTES ? n : null;
  } catch {
    return null;
  }
}

interface Note {
  readonly kind: string;
  readonly start: string;
  readonly end: string;
  readonly title: string;
  readonly createdAt: string;
  readonly url: string | null;
}

/** `saltus notes [--limit N]`: your latest notes, newest first, each with its link. */
async function browseNotes(s: Session, kind?: string): Promise<number> {
  const { io, deps } = s.ctx;
  let offset = 0;
  const size = 10;
  for (;;) {
    const data = await getData(s, INFO_PATHS.notes(size+1) + "&offset=" + offset + (kind ? "&kind=" + kind : ""));
    if (!data) return 1;
    const list = field(data, "notes");
    if (!Array.isArray(list) || !list.length) { io.out("No notes yet."); return 0; }
    const page = list.slice(0, size);
    page.forEach((note, i) => io.out((i+1) + ". " + clean(stringField(note, "title") ?? "Note", 120) + " · " + dayOf(field(note, "period_start")) + " – " + dayOf(field(note, "period_end"))));
    if (!s.canAsk) return 0;
    const input = (await s.ask("Choose a note" + (list.length > size ? ", n for next" : "") + (offset ? ", p for previous" : "") + ", Enter to go back: ")).trim();
    if (!input) return 0;
    if (input === "n" && list.length > size) { offset += size; continue; }
    if (input === "p" && offset) { offset -= size; continue; }
    const picked = page[Number(input)-1];
    const id = stringField(picked, "id");
    if (!id || !/^[a-f0-9-]{36}$/i.test(id)) { io.err("Choose a note number."); continue; }
    const action = (await s.ask("1. Read in terminal  2. Open in browser  Enter to go back: ")).trim();
    if (action === "1") {
      const result = await getData(s, "/api/v1/cli/notes/read/" + id);
      const content = stringField(result, "content");
      if (content) for (const line of content.split("\n")) io.out(clean(line, 20000));
    } else if (action === "2") {
      const url = "https://product.saltusco.com/reports/" + id;
      if (!await deps.openUrl(url).catch(() => false)) io.out(url);
    }
  }
}

export async function notesCommand(s: Session, argv: readonly string[]): Promise<number> {
  const { io } = s.ctx;
  const kind = argv[0] === "--kind" ? argv[1] : undefined;
  const filtered = kind && ["weekly", "monthly", "quarterly", "annual", "on_demand"].includes(kind) && argv.length === 2;
  if (argv.length === 1 && argv[0] === "--browse") return browseNotes(s);
  if (filtered && s.canAsk && s.ctx.deps.persistentMenu) return browseNotes(s, kind);
  const limit = filtered ? MAX_NOTES : parseNotesArgs(argv);
  if (limit === null) {
    io.err(NOTES_USAGE);
    return 1;
  }
  const data = await getData(s, INFO_PATHS.notes(limit));
  if (data === null) return 1;
  const list = field(data, "notes");
  const notes: Note[] = (Array.isArray(list) ? list : []).map((n) => ({
    kind: clean(stringField(n, "kind") ?? "", 30),
    start: dayOf(field(n, "period_start")),
    end: dayOf(field(n, "period_end")),
    title: clean(stringField(n, "title") ?? "", 120) || "(untitled)",
    createdAt: stringField(n, "created_at") ?? "",
    url: safeUrl(field(n, "url")),
  }));
  notes.sort((a, b) => b.end.localeCompare(a.end) || b.start.localeCompare(a.start) || b.createdAt.localeCompare(a.createdAt));
  const shown = filtered
    ? notes.filter(n => n.kind === kind || (kind === "on_demand" && n.kind === "custom"))
    : notes.slice(0, limit);
  if (filtered) io.out("Filtered from your latest 50 notes. See all at https://product.saltusco.com/reports");
  if (shown.length === 0) {
    io.out(filtered ? "No matches in recent notes." : "No notes yet.");
    return 0;
  }
  const periods = shown.map((n) => (n.start && n.end && n.start !== n.end ? `${n.start} to ${n.end}` : n.end || n.start || "-"));
  const pw = Math.max(...periods.map((p) => p.length));
  const kw = Math.max(...shown.map((n) => n.kind.length));
  shown.forEach((n, i) => {
    io.out(`  ${(periods[i] ?? "").padEnd(pw)}  ${n.kind.padEnd(kw)}  ${n.title}`);
    if (n.url) io.out(`  ${"".padEnd(pw)}  ${n.url}`);
  });
  return 0;
}

// ---------------------------------------------------------------- stats

export const STATS_USAGE = "Usage: saltus stats [--from YYYY-MM-DD] [--to YYYY-MM-DD]\n       saltus stats --week | --month";

/** The days asked for: --from/--to, --week (the last 7 days, the default) or --month (the last 30). */
export function parseStatsArgs(argv: readonly string[], now: number): { from: string; to: string } | { problem: string } {
  let values: { from?: string | undefined; to?: string | undefined; week?: boolean | undefined; month?: boolean | undefined };
  try {
    const parsed = parseArgs({
      args: [...argv],
      options: { from: { type: "string" }, to: { type: "string" }, week: { type: "boolean" }, month: { type: "boolean" } },
      strict: true,
      allowPositionals: false,
    });
    values = parsed.values;
  } catch {
    return { problem: STATS_USAGE };
  }
  const shortcut = values.week || values.month;
  if ((values.week && values.month) || (shortcut && (values.from !== undefined || values.to !== undefined))) {
    return { problem: STATS_USAGE };
  }
  const today = localDay(now);
  if (values.month) return { from: localDay(now, -29), to: today };
  const to = values.to === undefined ? today : parseDay(values.to);
  if (to === null) return { problem: "--to must be a date like 2026-12-01." };
  let from: string | null;
  if (values.from === undefined) {
    const [y, m, d] = to.split("-").map(Number) as [number, number, number];
    from = localDay(new Date(y, m - 1, d, 12).getTime(), -6);
  } else from = parseDay(values.from);
  if (from === null) return { problem: "--from must be a date like 2026-11-24." };
  if (from > to) return { problem: "--from must be on or before --to." };
  return { from, to };
}

/** `saltus stats`: commits, pull requests, active repos and streak for a range of days. */
export async function statsCommand(s: Session, argv: readonly string[]): Promise<number> {
  const { io, api } = s.ctx;
  const range = parseStatsArgs(argv, s.ctx.deps.now());
  if ("problem" in range) {
    io.err(range.problem);
    return 1;
  }
  const data = await getData(s, INFO_PATHS.stats(range.from, range.to));
  if (data === null) return 1;
  const n = (name: string): number => numberField(data, name) ?? 0;
  const from = dayOf(field(data, "from")) || range.from;
  const to = dayOf(field(data, "to")) || range.to;
  io.out(`Stats from ${from} to ${to}`);
  for (const line of alignRows([
    ["Commits", String(n("commits"))],
    ["Pull requests", String(n("pull_requests"))],
    ["Active repos", String(n("active_repos"))],
    ["Streak", plural(n("streak_days"), "day")],
  ])) {
    io.out(`  ${line}`);
  }
  if (field(data, "includes_cli") === false) {
    const local = await s.states.load(api.origin);
    if (local.kind === "ok" && local.state.repos.length > 0) io.out(CLI_NOT_COUNTED);
  }
  return 0;
}

// ---------------------------------------------------------------- tools

function count(raw: unknown): number | null {
  if (Array.isArray(raw)) return raw.length;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

/** `saltus tools`: GitHub, the CLI and the computers signed in. Never any key. */
export async function toolsCommand(s: Session, argv: readonly string[]): Promise<number> {
  const { io } = s.ctx;
  if (argv.length > 0) {
    io.err("Usage: saltus tools");
    return 1;
  }
  const data = await getData(s, INFO_PATHS.tools);
  if (data === null) return 1;

  const github = field(data, "github");
  let githubText = "not connected (connect it at saltusco.com)";
  if (field(github, "connected") === true) {
    const account = clean(stringField(github, "account") ?? "", 60);
    const repos = count(field(github, "repos"));
    githubText = `connected${account ? ` as ${account}` : ""}${repos === null ? "" : `, ${plural(repos, "repo")}`}`;
  }
  const cli = field(data, "cli");
  const cliRepos = count(field(cli, "repos")) ?? 0;
  const cliText = `${plural(cliRepos, "repo")}, last upload ${localTime(stringField(cli, "last_upload_at") ?? null)}`;
  for (const line of alignRows([
    ["GitHub", githubText],
    ["Local Git", cliText],
  ])) {
    io.out(line);
  }

  const list = field(data, "computers");
  const computers = (Array.isArray(list) ? list : []).map((c) => ({
    name: clean(stringField(c, "name") ?? "", 60) || "(unnamed)",
    lastUsed: localTime(stringField(c, "last_used_at") ?? null),
    here: field(c, "this_computer") === true,
  }));
  if (computers.length === 0) {
    io.out("Computers: none");
    return 0;
  }
  io.out("Computers:");
  const width = Math.max(...computers.map((c) => c.name.length));
  for (const c of computers) io.out(`  ${c.name.padEnd(width)}  last used ${c.lastUsed}${c.here ? "  (this computer)" : ""}`);
  return 0;
}
