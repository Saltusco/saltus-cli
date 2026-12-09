import { stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import {
  dedupeBySha,
  findRepos,
  listAuthors,
  readCommits,
  runGit,
  yearWindow,
  type AuthorCount,
  type Commit,
  type RepoInfo,
} from "../git/index.js";
import type { Io } from "../io.js";
import { computeWrappedStats, type WrappedStats } from "./stats.js";

export const WRAPPED_YEAR = 2026;
export const NEEDS_TTY_MESSAGE =
  "saltus wrapped asks a few questions, so it needs an interactive terminal. Run it directly, without piped input.";
export const CLOSING_LINE = "Want your full Saltus Wrapped card? Coming soon: sign in to unlock it.";
/** Remote-tracking branches can bring in many other authors; list only the busiest. */
export const MAX_AUTHORS_SHOWN = 15;

/**
 * Parses a selection like "1,3", "2-4" or "1 2" into 0-based indexes.
 * Empty input (or "all") selects everything when `emptyMeansAll` is set.
 * Returns null if the input is invalid.
 */
export function parseSelection(input: string, count: number, emptyMeansAll: boolean): number[] | null {
  const text = input.trim().toLowerCase();
  if (text === "" || text === "all") {
    return emptyMeansAll || text === "all" ? Array.from({ length: count }, (_, i) => i) : null;
  }
  const picked = new Set<number>();
  for (const part of text.split(/[\s,]+/).filter(Boolean)) {
    const range = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!range) return null;
    const from = Number(range[1]);
    const to = Number(range[2] ?? range[1]);
    if (from < 1 || to > count || from > to) return null;
    for (let n = from; n <= to; n++) picked.add(n - 1);
  }
  return picked.size > 0 ? [...picked].sort((a, b) => a - b) : null;
}

/**
 * Parses the "which of these are you?" answer: numbers/ranges from the list and/or
 * typed email addresses. Empty input picks `defaults` (if any). Returns lowercased emails, or null.
 */
export function parseAuthorAnswer(
  input: string,
  shown: readonly string[],
  defaults: readonly string[],
): string[] | null {
  const tokens = input.trim().split(/[\s,]+/).filter(Boolean);
  if (tokens.length === 0) return defaults.length > 0 ? [...defaults] : null;
  const typed = tokens.filter((t) => t.includes("@"));
  if (typed.some((t) => !/^[^@\s]+@[^@\s]+$/.test(t))) return null;
  const numbers = tokens.filter((t) => !t.includes("@"));
  const picked = numbers.length > 0 ? parseSelection(numbers.join(","), shown.length, false) : [];
  if (picked === null) return null;
  const emails = [...picked.map((i) => shown[i] ?? ""), ...typed.map((t) => t.toLowerCase())];
  return [...new Set(emails.filter(Boolean))];
}

/** Emails from each repository's own git config (read only). Used to suggest which authors are you. */
async function configuredEmails(repos: readonly RepoInfo[]): Promise<Set<string>> {
  const emails = new Set<string>();
  for (const repo of repos) {
    try {
      const email = (await runGit(repo.path, ["config", "--get", "user.email"], 10_000)).trim().toLowerCase();
      if (email) emails.add(email);
    } catch {
      // not set: nothing to suggest
    }
  }
  return emails;
}

/** The authors to list: the busiest few, plus any matching your git config. */
export function authorsToShow(authors: readonly AuthorCount[], configured: ReadonlySet<string>): AuthorCount[] {
  const top = authors.slice(0, MAX_AUTHORS_SHOWN);
  const extra = authors.slice(MAX_AUTHORS_SHOWN).filter((a) => configured.has(a.email));
  return [...top, ...extra];
}

function hourRange(hour: number): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(hour)}:00–${pad((hour + 1) % 24)}:00`;
}

function plural(n: number, word: string, many = `${word}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? word : many}`;
}

/** The teaser text. Exported for tests. */
export function formatTeaser(stats: WrappedStats): string {
  const rows: [string, string][] = [["Commits", stats.totalCommits.toLocaleString("en-US")]];
  if (stats.longestStreak) {
    const s = stats.longestStreak;
    rows.push(["Longest streak", s.days > 1 ? `${plural(s.days, "day")} (${s.start} to ${s.end})` : "1 day"]);
  }
  if (stats.busiestHour) rows.push(["Busiest hour", hourRange(stats.busiestHour.hour)]);
  if (stats.biggestDay) rows.push(["Biggest day", `${stats.biggestDay.date} (${plural(stats.biggestDay.commits, "commit")})`]);
  const language = stats.topLanguages.find((l) => l.language !== "Other") ?? stats.topLanguages[0];
  if (language) rows.push(["Top language", language.language]);
  rows.push(["Night owl", `${stats.nightOwlPercent}% of commits between 22:00 and 05:00`]);
  const ai = stats.aiCoAuthored;
  const agents = ai.byAgent.map((a) => `${a.agent} ${a.commits}`).join(", ");
  rows.push(["AI co-authored", ai.commits > 0 ? `${plural(ai.commits, "commit")} (${agents})` : "none"]);

  const width = Math.max(...rows.map(([label]) => label.length));
  return [
    `Your ${stats.year} in commits`,
    ...rows.map(([label, value]) => `  ${label.padEnd(width)}  ${value}`),
  ].join("\n");
}

type Ask = (question: string) => Promise<string>;

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function askUntil<T>(ask: Ask, io: Io, question: string, parse: (answer: string) => T | null, hint: string): Promise<T> {
  for (;;) {
    const value = parse(await ask(question));
    if (value !== null) return value;
    io.err(hint);
  }
}

async function flow(ask: Ask, io: Io): Promise<number> {
  const window = yearWindow(WRAPPED_YEAR);
  io.out(`Saltus Wrapped ${WRAPPED_YEAR}: offline preview. Nothing leaves your computer.`);
  io.out("");

  const defaultFolder = path.dirname(process.cwd());
  let folder = "";
  for (;;) {
    const answer = (await ask(`Folder to scan [${defaultFolder}]: `)).trim();
    folder = path.resolve(answer === "" ? defaultFolder : answer);
    if (await isDirectory(folder)) break;
    io.err("That folder does not exist. Try again.");
  }

  io.out("Looking for git repositories...");
  const repos = await findRepos(folder);
  if (repos.length === 0) {
    io.out("No git repositories found there (searched 3 levels down).");
    return 1;
  }
  io.out(`Found ${plural(repos.length, "repository", "repositories")}:`);
  repos.forEach((r, i) => {
    const label = path.relative(folder, r.path) || r.name;
    io.out(`  ${String(i + 1).padStart(2)}. ${label}${r.shallow ? "  (shallow clone: history incomplete)" : ""}`);
  });
  const repoPicks = await askUntil(
    ask, io, "Which repositories? (e.g. 1,3 or 2-4) [all]: ",
    (a) => parseSelection(a, repos.length, true),
    `Enter numbers between 1 and ${repos.length}, or press Enter for all.`,
  );
  const chosen: RepoInfo[] = repoPicks.map((i) => repos[i]).filter((r): r is RepoInfo => r !== undefined);

  io.out("Reading commit authors...");
  const authors = await listAuthors(chosen.map((r) => r.path), window);
  if (authors.length === 0) {
    io.out(`No commits from ${WRAPPED_YEAR} in those repositories.`);
    return 0;
  }
  const configured = await configuredEmails(chosen);
  const shown = authorsToShow(authors, configured);
  const defaults = shown.filter((a) => configured.has(a.email)).map((a) => a.email);
  io.out(`Commit authors in ${WRAPPED_YEAR}:`);
  shown.forEach((a, i) => {
    const yours = configured.has(a.email) ? "  <- your git email" : "";
    io.out(`  ${String(i + 1).padStart(2)}. ${a.email}  (${plural(a.commits, "commit")})${yours}`);
  });
  const hidden = authors.length - shown.length;
  if (hidden > 0) io.out(`  ...and ${plural(hidden, "other author")} with fewer commits. You can type an email instead of a number.`);
  const suggestion = defaults.length > 0 ? ` [${defaults.map((e) => shown.findIndex((a) => a.email === e) + 1).join(",")}]` : "";
  const myEmails = await askUntil(
    ask, io, `Which of these are you? (numbers like 1,3, or an email)${suggestion}: `,
    (a) => parseAuthorAnswer(a, shown.map((x) => x.email), defaults),
    `Enter numbers between 1 and ${shown.length}, or an email address.`,
  );

  io.out("Crunching your year...");
  const all: Commit[] = [];
  for (const repo of chosen) all.push(...(await readCommits(repo.path, window, myEmails)));
  const mine = dedupeBySha(all).filter((c) => c.mine !== null);
  const stats = computeWrappedStats(mine, WRAPPED_YEAR);

  io.out("");
  io.out(stats.totalCommits > 0 ? formatTeaser(stats) : `No commits from you in ${WRAPPED_YEAR} in those repositories.`);
  if (chosen.some((r) => r.shallow)) io.out("  Note: some repositories are shallow clones, so their history is incomplete.");
  io.out("");
  io.out(CLOSING_LINE);
  return 0;
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || (error as { code?: string }).code === "ABORT_ERR");
}

/** `saltus wrapped`: an offline teaser built from local git. Reads only; writes nothing. */
export async function wrappedCommand(io: Io): Promise<number> {
  if (!io.interactive) {
    io.err(NEEDS_TTY_MESSAGE);
    return 1;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const controller = new AbortController();
  rl.on("SIGINT", () => controller.abort()); // Ctrl+C
  rl.on("close", () => controller.abort()); // Ctrl+D / end of input
  const ask: Ask = (question) => rl.question(question, { signal: controller.signal });
  try {
    return await flow(ask, io);
  } catch (error) {
    if (isAbort(error)) {
      io.out("\nCancelled.");
      return 130;
    }
    throw error;
  } finally {
    rl.close();
  }
}
