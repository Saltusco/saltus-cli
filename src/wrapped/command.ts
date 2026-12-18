import { PATHS, withSession } from "../sync/session.js";
import os from "node:os";
import { safeText } from "../io.js";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { ApiError } from "../api/client.js";
import { credentialsForApi, fetchMe, MESSAGES, type AuthContext } from "../auth/commands.js";
import type { Deps } from "../deps.js";
import {
  discoverRepos,
  readCommits,
  runGit,
  yearWindow,
  type Commit,
  type RepoInfo,
} from "../git/index.js";
import type { Io } from "../io.js";
import { WRAPPED_YEAR } from "./allowlist.js";
import { countAuthors, EMAIL_PATTERN, isBot, parseSelection, parseToggleAnswer, pickerQuestion, type AuthorCount } from "./authors.js";
import { buildUpload, totalCommits } from "./payload.js";
import { formatTeaser, plural } from "./summary.js";
import { claimProofs, githubFrom, isVerified, PROOF_MESSAGES, proveEmails, verifiedFrom, type GithubAccount, type Proofs } from "./proofs.js";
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
async function chooseRepos(ask: Ask, s: Session, folders: readonly string[]): Promise<RepoInfo[] | null> {
  const { io, deps } = s.ctx;
  const found = await discoverRepos(folders, homeFolder(deps), io, { ask, confirm: s.confirm, signal: s.signal });
  if (!found) return null;
  const { repos, roots, summary } = found;
  if (folders.length > 0) {
    io.out(`${summary}.`);
    return repos;
  }

  const base = roots.length === 1 ? roots[0] : undefined;
  io.out(base ? `${summary}:` : `${summary}.`);
  repos.forEach((r, i) => {
    const label = base ? path.relative(base, r.path) || r.name : r.path;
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

  const repos = await chooseRepos(ask, s, args.folders);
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
  const commits = scanned.filter((c) => mine.has(c.authorEmail));

  // Prove the ticked emails before the preview (interactive runs only), so
  // the preview counts exactly what the card will count.
  let proofs: Proofs | null = null;
  if (io.interactive && !s.yes) proofs = await proveTicked(ask, s, emails);
  const counted = proofs && !proofs.unavailable ? commits.filter((c) => isVerified(c.authorEmail, proofs.proven)) : commits;
  const upload = buildUpload(counted, WRAPPED_YEAR);
  // Commits from GitHub noreply addresses: counted after a GitHub sign-in.
  const pendingGithub = proofs && !proofs.unavailable
    ? commits.filter((c) => !isVerified(c.authorEmail, proofs.proven) && isVerified(c.authorEmail, proofs.github)).length
    : 0;
  s.pendingGithub = pendingGithub;

  io.out("");
  if (totalCommits(upload) === 0) {
    if (proofs && proofs.github.size > 0 && commits.length > 0) {
      io.out(`${plural(pendingGithub, "commit")} from your GitHub noreply address ${pendingGithub === 1 ? "counts" : "count"} when you sign in with GitHub.`);
    } else if (proofs && commits.length > 0) {
      io.out("None of your emails were confirmed, so there's nothing to count yet. Run saltus wrapped again to try again.");
      return 0;
    } else {
      io.out(`No commits from you in ${WRAPPED_YEAR} in those repositories.`);
      return 0;
    }
  } else {
    io.out(formatTeaser(upload, pendingGithub));
  }
  if (repos.some((r) => r.shallow)) io.out("  Note: some repositories are shallow clones, so their history is incomplete.");

  const rerun = [
    "saltus wrapped",
    ...args.folders.map(quote),
    ...emails.map((e) => `--email ${quote(e)}`),
    "--yes",
  ].join(" ");
  let finalEmails = emails;
  if (io.interactive && !s.yes) {
    s.onPublished = async owner => {
      if (!owner || (await credentialsForApi(s.ctx))?.account_id !== owner) return;
      io.out("Keep a work journal with these repositories? Saltus will sync repository names, commit details and messages for verified emails from the last 365 days, then sync hourly even when signed out. Existing privacy settings stay in place.");
      if (!await s.confirm("Start tracking these repositories? (y/N) ", false)) return;
      s.releaseInput?.();
      const { connectCommand } = await import("../sync/commands.js");
      const result = await withSession(s.ctx, session => connectCommand(session, [], { repos, emails: finalEmails, owner }));
      if (result !== 0) io.err("Your card is ready. To finish setup, run saltus connect git.");
    };
  }
  // After sign-in: claim this run's proofs, then count only emails the
  // account has verified. Author addresses never go into the card request.
  return uploadFlow(s, async key => {
    if (proofs?.session) {
      const claim = await claimProofs({ io, api: s.ctx.api, signal: s.signal }, key, proofs.session);
      for (const email of claim.conflicts) io.err(PROOF_MESSAGES.taken(email));
      for (const email of claim.overLimit) io.err(PROOF_MESSAGES.overLimit(email));
    }
    const me = await fetchMe(s.ctx, key, s.signal);
    if (me.kind !== "ok") {
      io.err("Could not confirm your Saltus account. Nothing uploaded. Check saltus whoami and retry.");
      return null;
    }
    let verified: Set<string> | null = new Set([me.me.email.trim().toLowerCase()]);
    let github: GithubAccount | null = null;
    // Every commit is from the account's own email: nothing else to check.
    if (!commits.every(c => verified?.has(c.authorEmail))) {
      const res = await s.ctx.api.request("GET", PATHS.emails, { key, signal: s.signal });
      verified = verifiedFrom(res);
      github = githubFrom(res);
      if (!verified) {
        io.err("Could not check your verified commit emails. Nothing uploaded. Please retry.");
        return null;
      }
      verified.add(me.me.email.trim().toLowerCase());
    }
    const eligible = commits.filter(c => isVerified(c.authorEmail, verified, github));
    finalEmails = emails.filter(e => isVerified(e, verified, github));
    if (eligible.length === 0) {
      io.err("None of these commits are from emails verified on your account. Nothing uploaded.");
      io.err("Verify your commit emails with saltus wrapped, or connect GitHub for noreply addresses.");
      return null;
    }
    if ((!proofs || proofs.unavailable) && eligible.length !== commits.length) {
      // --email/--yes runs and older servers: the emails must already be verified.
      io.err("Only verified commit emails count toward a public card. Verify additional addresses in Saltus or connect GitHub for noreply addresses.");
      if (s.yes) {
        io.err("Nothing uploaded. Rerun Wrapped with verified emails.");
        return null;
      }
      io.out("The upload preview below excludes unverified commits.");
    } else if (proofs) {
      const github = proofs.github;
      const noreplyCounted = eligible.filter(c => isVerified(c.authorEmail, github)).length;
      if (noreplyCounted > 0) io.out(`Your linked GitHub account confirmed ${plural(noreplyCounted, "more commit")}; they're included below.`);
      else if (pendingGithub > 0) io.out(`${plural(pendingGithub, "commit")} from your GitHub noreply address ${pendingGithub === 1 ? "isn't" : "aren't"} counted: this Saltus account isn't linked to that GitHub account. Connect GitHub at saltusco.com, then run saltus wrapped again.`);
      if (eligible.length - noreplyCounted < counted.length) io.out("Some commits from the preview aren't counted (see above). The upload preview below shows what will be published.");
      else if (eligible.length - noreplyCounted > counted.length) io.out(`Your account confirmed ${plural(eligible.length - noreplyCounted - counted.length, "more commit")}; they're included below.`);
    }
    return buildUpload(eligible, WRAPPED_YEAR);
  }, rerun);
}

/** Proves the ticked emails. Offline or on an older server, every ticked email is kept and checked at sign-in. */
async function proveTicked(ask: Ask, s: Session, emails: readonly string[]): Promise<Proofs> {
  const { io, api } = s.ctx;
  try {
    let already = new Set<string>();
    let linked: GithubAccount | null = null;
    const credentials = await credentialsForApi(s.ctx);
    if (credentials) {
      const me = await fetchMe(s.ctx, credentials.key, s.signal);
      if (me.kind === "ok") already.add(me.me.email.trim().toLowerCase());
      if (emails.some(e => !already.has(e.toLowerCase()))) {
        const res = await api.request("GET", PATHS.emails, { key: credentials.key, signal: s.signal });
        const v = verifiedFrom(res);
        if (v) already = new Set([...already, ...v]);
        linked = githubFrom(res);
      }
    }
    return await proveEmails({ io, api, signal: s.signal, ask }, emails, already, linked);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    io.err("Saltus can't be reached, so your emails will be checked when you publish.");
    return { proven: new Set(emails), github: new Set(), session: undefined, unavailable: true };
  }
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
  const session: Session = { ctx, signal, yes: args.yes, confirm, ask, releaseInput: () => { rl?.off("close", onSigint); rl?.close(); rl = undefined; } };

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
