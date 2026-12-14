import { stat } from "node:fs/promises";
import os from "node:os";
import { safeText } from "../io.js";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { ApiError } from "../api/client.js";
import { credentialsForApi, fetchMe, MESSAGES, type AuthContext } from "../auth/commands.js";
import type { Deps } from "../deps.js";
import {
  findRepos,
  noFolderMessage,
  readCommits,
  resolveArgFolder,
  resolvePromptFolder,
  runGit,
  yearWindow,
  type Commit,
  type RepoInfo,
} from "../git/index.js";
import type { Io } from "../io.js";
import { WRAPPED_YEAR } from "./allowlist.js";
import { countAuthors, EMAIL_PATTERN, isBot, parseSelection, parseToggleAnswer, pickerQuestion, type AuthorCount } from "./authors.js";
import { buildUpload, totalCommits, type PayloadCommit } from "./payload.js";
import { formatTeaser, plural } from "./summary.js";
import { deleteFlow, uploadFlow, type Session } from "./upload.js";

export { WRAPPED_YEAR };
export const USAGE = [
  "saltus wrapped [folders...] [--email <address>]... [--yes]",
  "saltus wrapped --delete [--yes]",
] as const;
export const NEEDS_TTY_MESSAGE =
  "Without an interactive terminal, pass the folders to scan and your commit email, for example: " +
  "saltus wrapped ~/code --email you@example.com";
/** Remote-tracking branches can bring in many other authors; list only the busiest. */
export const MAX_AUTHORS_SHOWN = 15;

export interface WrappedArgs {
  readonly folders: readonly string[];
  readonly emails: readonly string[];
  readonly yes: boolean;
  readonly delete: boolean;
}

/** Parses `saltus wrapped` arguments; null if invalid. */
export function parseWrappedArgs(args: readonly string[]): WrappedArgs | null {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      options: {
        email: { type: "string", multiple: true },
        yes: { type: "boolean", short: "y", default: false },
        delete: { type: "boolean", default: false },
      },
      strict: true,
      allowPositionals: true,
    });
    const emails = (values.email ?? []).map((e) => e.trim().toLowerCase());
    if (emails.some((e) => !EMAIL_PATTERN.test(e))) return null;
    if (values.delete && (positionals.length > 0 || emails.length > 0)) return null;
    return { folders: positionals, emails: [...new Set(emails)], yes: values.yes, delete: values.delete };
  } catch {
    return null;
  }
}

/** The authors to list: the busiest few, plus any that are pre-ticked. */
export function authorsToShow(authors: readonly AuthorCount[], preticked: ReadonlySet<string>): AuthorCount[] {
  const top = authors.slice(0, MAX_AUTHORS_SHOWN);
  const extra = authors.slice(MAX_AUTHORS_SHOWN).filter((a) => preticked.has(a.email));
  return [...top, ...extra];
}

export type Ask = (question: string) => Promise<string>;

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function gitEmail(cwd: string, scope: "--global" | "--local"): Promise<string | null> {
  try {
    return (await runGit(cwd, ["config", scope, "--get", "user.email"], 10_000)).trim().toLowerCase() || null;
  } catch {
    return null; // not set
  }
}

/** Emails to pre-tick: git config user.email (global and each repo's local config) and the Saltus account email. */
export async function pretickedEmails(ctx: AuthContext, repos: readonly RepoInfo[], signal: AbortSignal): Promise<Set<string>> {
  const emails = new Set<string>();
  const first = repos[0];
  if (first) {
    const global = await gitEmail(first.path, "--global");
    if (global) emails.add(global);
  }
  for (const repo of repos) {
    const local = await gitEmail(repo.path, "--local");
    if (local) emails.add(local);
  }
  const credentials = await credentialsForApi(ctx);
  if (credentials) {
    try {
      const me = await fetchMe(ctx, credentials.key, signal);
      if (me.kind === "ok" && EMAIL_PATTERN.test(me.me.email)) emails.add(me.me.email.toLowerCase());
    } catch (error) {
      if (!(error instanceof ApiError)) throw error; // offline: just no suggestion
    }
  }
  return emails;
}

/** "Which commits are yours?": toggle authors by number, then confirm. */
export async function pickEmails(ask: Ask, io: Io, authors: readonly AuthorCount[], preticked: ReadonlySet<string>): Promise<string[]> {
  const shown = authorsToShow(authors, preticked);
  const ticked = new Set(shown.filter((a) => preticked.has(a.email)).map((a) => a.email));
  const hidden = authors.length - shown.length;
  io.out(`Which commits are yours? Only ticked emails count.`);
  for (;;) {
    shown.forEach((a, i) => {
      io.out(`  [${ticked.has(a.email) ? "x" : " "}] ${String(i + 1).padStart(2)}. ${a.email}  (${plural(a.commits, "commit")})`);
    });
    if (hidden > 0) io.out(`  ...and ${plural(hidden, "other author")} with fewer commits. Type an email to add one.`);
    const answer = parseToggleAnswer(
      await ask(pickerQuestion(shown.length, shown[0] !== undefined && ticked.has(shown[0].email))),
      shown.length,
    );
    if (answer.kind === "confirm") {
      if (ticked.size > 0) return [...ticked];
      io.err("Tick at least one email.");
    } else if (answer.kind === "toggle") {
      for (const i of answer.indexes) {
        const email = shown[i]?.email;
        if (email && !ticked.delete(email)) ticked.add(email);
      }
    } else if (answer.kind === "add") {
      for (const email of answer.emails) {
        if (!shown.some((a) => a.email === email)) {
          const found = authors.find((a) => a.email === email);
          shown.push(found ?? { email, commits: 0 });
        }
        ticked.add(email);
      }
    } else {
      io.err(`Enter numbers between 1 and ${shown.length}, an email address, or press Enter.`);
    }
  }
}

async function askUntil<T>(ask: Ask, io: Io, question: string, parse: (answer: string) => T | null, hint: string): Promise<T> {
  for (;;) {
    const value = parse(await ask(question));
    if (value !== null) return value;
    io.err(hint);
  }
}

/** The home folder: the default of every "Folder to scan" prompt, and what "~" means. */
export function homeFolder(deps: Deps): string {
  return deps.homeDir ?? os.homedir();
}

/** Repositories from folder arguments (all of them), or picked interactively. Null after printing why. */
async function chooseRepos(ask: Ask, io: Io, deps: Deps, folders: readonly string[]): Promise<RepoInfo[] | null> {
  const home = homeFolder(deps);
  if (folders.length > 0) {
    const byPath = new Map<string, RepoInfo>();
    for (const folder of folders) {
      const full = resolveArgFolder(folder, home);
      if (!(await isDirectory(full))) {
        io.err(`Not a folder: ${full}`);
        return null;
      }
      for (const repo of await findRepos(full)) byPath.set(repo.path, repo);
    }
    if (byPath.size === 0) {
      io.out("No git repositories found there (searched 3 levels down).");
      return null;
    }
    io.out(`Found ${plural(byPath.size, "repository", "repositories")}.`);
    return [...byPath.values()];
  }

  let folder = "";
  for (;;) {
    folder = resolvePromptFolder(await ask(`Folder to scan [${home}]: `), home, home);
    if (await isDirectory(folder)) break;
    io.err(noFolderMessage(folder));
  }
  io.out("Looking for git repositories...");
  const repos = await findRepos(folder);
  if (repos.length === 0) {
    io.out("No git repositories found there (searched 3 levels down).");
    return null;
  }
  io.out(`Found ${plural(repos.length, "repository", "repositories")}:`);
  repos.forEach((r, i) => {
    const label = path.relative(folder, r.path) || r.name;
    io.out(`  ${String(i + 1).padStart(2)}. ${label}${r.shallow ? "  (shallow clone: history incomplete)" : ""}`);
  });
  const picks = await askUntil(
    ask, io, "Which repositories? (e.g. 1,3 or 2-4) [all]: ",
    (a) => parseSelection(a, repos.length, true),
    `Enter numbers between 1 and ${repos.length}, or press Enter for all.`,
  );
  return picks.map((i) => repos[i]).filter((r): r is RepoInfo => r !== undefined);
}

interface ScannedCommit extends Commit {
  readonly repo: number;
}

/** Reads every repo once, counting each SHA once (first repo wins), with a progress line. */
async function scan(io: Io, repos: readonly RepoInfo[]): Promise<ScannedCommit[]> {
  const window = yearWindow(WRAPPED_YEAR);
  const seen = new Set<string>();
  const all: ScannedCommit[] = [];
  const progress = (i: number): void =>
    io.progress?.(`Scanning repo ${i} of ${repos.length}… ${all.length.toLocaleString("en-US")} commits read`);
  try {
    for (const [i, repo] of repos.entries()) {
      progress(i + 1);
      for (const c of await readCommits(repo.path, window)) {
        if (seen.has(c.sha)) continue;
        seen.add(c.sha);
        all.push({ ...c, repo: i });
      }
      progress(i + 1);
    }
  } finally {
    io.progress?.("");
  }
  return all;
}

function quote(arg: string): string {
  return /^[\w@./:~+-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`;
}

async function teaserAndUpload(ask: Ask, s: Session, args: WrappedArgs): Promise<number> {
  const { io } = s.ctx;
  io.out(`Saltus Wrapped ${WRAPPED_YEAR}. Your git history is read on this computer; nothing is uploaded unless you say so.`);
  io.out("");

  const repos = await chooseRepos(ask, io, s.ctx.deps, args.folders);
  if (!repos) return 1;

  const scanned = (await scan(io, repos)).filter((c) => !isBot(c.authorName, c.authorEmail));
  const authors = countAuthors(scanned);
  if (authors.length === 0) {
    io.out(`No commits from ${WRAPPED_YEAR} in those repositories.`);
    return 0;
  }

  let emails: string[];
  if (args.emails.length > 0) {
    emails = [...args.emails];
  } else {
    const preticked = await pretickedEmails(s.ctx, repos, s.signal);
    emails = await pickEmails(ask, io, authors, preticked);
  }
  const mine = new Set(emails);
  const commits: PayloadCommit[] = scanned.filter((c) => mine.has(c.authorEmail));
  const upload = buildUpload(commits, WRAPPED_YEAR);

  io.out("");
  if (totalCommits(upload) === 0) {
    io.out(`No commits from you in ${WRAPPED_YEAR} in those repositories.`);
    return 0;
  }
  io.out(formatTeaser(upload));
  if (repos.some((r) => r.shallow)) io.out("  Note: some repositories are shallow clones, so their history is incomplete.");

  const rerun = [
    "saltus wrapped",
    ...args.folders.map(quote),
    ...emails.map((e) => `--email ${quote(e)}`),
    "--yes",
  ].join(" ");
  return uploadFlow(s, upload, rerun);
}

function isAbort(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || (error as { code?: string }).code === "ABORT_ERR")
  );
}

/** `saltus wrapped`: a teaser from local git, then (if you agree) your full card on Saltus. */
export async function wrappedCommand(ctx: AuthContext, argv: readonly string[]): Promise<number> {
  const { io, deps } = ctx;
  const args = parseWrappedArgs(argv);
  if (!args) {
    io.err(`Usage: ${USAGE.join("\n       ")}`);
    return 1;
  }
  if (!args.delete && !io.interactive && (args.folders.length === 0 || args.emails.length === 0)) {
    io.err(NEEDS_TTY_MESSAGE);
    return 1;
  }

  const controller = new AbortController();
  const onSigint = (): void => controller.abort();
  process.once("SIGINT", onSigint);
  const signal = deps.signal ? AbortSignal.any([deps.signal, controller.signal]) : controller.signal;

  let rl: ReturnType<typeof createInterface> | undefined;
  let ask: Ask;
  if (deps.ask) {
    const scripted = deps.ask;
    ask = (question) => scripted(question, signal);
  } else {
    ask = (question) => {
      if (!io.interactive) return Promise.reject(new Error("No interactive terminal."));
      if (!rl) {
        rl = createInterface({ input: process.stdin, output: process.stdout });
        rl.on("SIGINT", onSigint); // Ctrl+C while a question is open
        rl.on("close", onSigint); // Ctrl+D / end of input
      }
      return rl.question(safeText(question), { signal });
    };
  }
  const confirm = async (question: string, defaultYes: boolean): Promise<boolean> => {
    for (;;) {
      const answer = (await ask(question)).trim().toLowerCase();
      if (answer === "") return defaultYes;
      if (answer === "y" || answer === "yes") return true;
      if (answer === "n" || answer === "no") return false;
      io.err("Please answer y or n.");
    }
  };
  const session: Session = { ctx, signal, yes: args.yes, confirm };

  try {
    return args.delete ? await deleteFlow(session) : await teaserAndUpload(ask, session, args);
  } catch (error) {
    if (signal.aborted || isAbort(error)) {
      io.out(`\n${MESSAGES.cancelled}`);
      return 130;
    }
    if (error instanceof ApiError) {
      io.err(error.message);
      return 1;
    }
    throw error;
  } finally {
    process.off("SIGINT", onSigint);
    rl?.close();
  }
}
