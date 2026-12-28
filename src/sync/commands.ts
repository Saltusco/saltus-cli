import { randomBytes } from "node:crypto";
import path from "node:path";
import { parseArgs } from "node:util";
import { ApiError, field, numberField, stringField } from "../api/client.js";
import { credentialsForApi, fetchMe, loginFlow, MESSAGES } from "../auth/commands.js";
import { loadSyncCredential, syncCredentialStore } from "../auth/store.js";
import { discoverRepos, readCommits, type Commit, type RepoInfo } from "../git/index.js";
import { countAuthors, EMAIL_PATTERN, isBot, parseSelection } from "../wrapped/authors.js";
import { homeFolder, pickEmails, pretickedEmails } from "../wrapped/command.js";
import { plural } from "../wrapped/summary.js";
import { collectPending, detectHost, IMPORT_DAYS, isoDay, longestImportStart, tryFetch, type RepoPending } from "./collect.js";
import { applyServerRepos, markRemoved, parseServerRepos, printRemoved, reconcileRepos } from "./reconcile.js";
import { installSchedule, METHOD_NAMES, missingPaths, readSchedule, removeSchedule, targetFrom } from "./schedule.js";
import { noteSha256, pendingLines, registerRepo, reportSend, sendPending, totalPending } from "./engine.js";
import {
  clean,
  detailOf,
  loadState,
  localTime,
  PATHS,
  reportFailure,
  requireKey,
  SYNC_MESSAGES,
  updateState,
  type Session,
} from "./session.js";
import { findRepo, type RepoState, type SyncState } from "./state.js";

export const MAX_LABEL = 60;
const CODE_TRIES = 3;

/** A new random repo key: 22 URL-safe characters (128 bits). */
export function newRepoKey(): string {
  return randomBytes(16).toString("base64url");
}

/** A label as typed, or a problem with it. */
export function checkLabel(raw: string, taken: readonly string[]): { label: string } | { problem: string } {
  const label = clean(raw, 1000);
  if (label.length === 0) return { problem: "The label can't be empty." };
  if (Array.from(label).length > MAX_LABEL) return { problem: `Labels can be at most ${MAX_LABEL} characters.` };
  if (taken.some((t) => t.toLowerCase() === label.toLowerCase())) return { problem: `"${label}" is already used. Pick another label.` };
  return { label };
}

function notConnected(s: Session, name: string): number {
  s.ctx.io.err(`No connected repository called "${clean(name, 60)}". Run saltus repos list to see them.`);
  return 1;
}

/** Saved credentials, logging in first if needed. */
async function keyOrLogin(s: Session): Promise<string | null> {
  const existing = await credentialsForApi(s.ctx);
  if (existing) return requireKey(s);
  s.ctx.io.out("First, log in to Saltus.");
  const code = await loginFlow(s.ctx, { force: false, name: undefined, email: true }, s.signal);
  if (code !== 0) return null;
  s.ctx.io.out("");
  return requireKey(s);
}

// ---------------------------------------------------------------- connect git

/** `saltus connect git [folders...]`. */
export async function connectCommand(s: Session, argv: readonly string[], wrapped?: {repos: RepoInfo[]; emails: string[]; owner: string}): Promise<number> {
  const { io, deps } = s.ctx;
  if (argv.some((a) => a.startsWith("-"))) {
    io.err("Usage: saltus connect git [folders...]");
    return 1;
  }
  if (!s.canAsk) {
    io.err(SYNC_MESSAGES.needsTty);
    return 1;
  }
  const initial = await loadState(s);
  if (!initial) return 1;
  if (!wrapped) io.out("Connect git: Saltus keeps your commit history from the repositories you pick. Nothing is sent until you confirm.");
  io.out("");
  const key = await keyOrLogin(s);
  if (!key) return 1;
  if (wrapped && (await credentialsForApi(s.ctx))?.account_id !== wrapped.owner) return 1;
  const found = wrapped?.repos ?? await pickRepos(s, argv);
  if (!found) return 1;
  s.signal.throwIfAborted();

  // Repos removed on saltusco.com are dropped first, so they can be connected again here.
  if (initial.repos.length > 0) {
    await reconcileRepos(s, key);
    await printRemoved(s);
  }
  const current = (await loadState(s)) ?? initial;

  // Labels and hosts for the repos that are new.
  const connectedPaths = new Map(current.repos.map((r) => [r.path, r]));
  const fresh: RepoInfo[] = [];
  for (const repo of found) {
    const known = connectedPaths.get(repo.path);
    if (known) io.out(`Already connected: ${repo.path} as "${known.label}".`);
    else fresh.push(repo);
  }
  const taken = current.repos.map((r) => r.label);
  let days = IMPORT_DAYS;
  if (fresh.length && !wrapped) {
    io.out("How much history should Saltus import for new repositories?");
    const longest = longestImportStart(deps.now());
    const label = longest < isoDay(deps.now(), 1 - IMPORT_DAYS) ? `Since ${longest}` : "Last 365 days";
    io.out(`1. Last 30 days\n2. Last 90 days\n3. ${label} (recommended)\n4. From today onwards`);
    for (;;) {
      const answer = (await s.ask("Choose 1–4 [3]: ")).trim() || "3";
      if (/^[1-4]$/.test(answer)) {
        days = [30, 90, 365, 1][Number(answer) - 1] ?? IMPORT_DAYS;
        break;
      }
      io.err("Choose 1, 2, 3 or 4.");
    }
  }
  const importFrom = days === IMPORT_DAYS ? longestImportStart(deps.now()) : isoDay(deps.now(), 1 - days);
  const added: RepoState[] = [];
  for (const repo of fresh) {
    const host = await detectHost(repo.path);
    const automatic = checkLabel(repo.name, taken);
    const label = "label" in automatic ? automatic.label : await askLabel(s, repo, taken);
    taken.push(label);
    const state: RepoState = {
      repo_key: newRepoKey(),
      label,
      path: repo.path,
      host,
      private: false,
      import_from: importFrom,
      sent: [],
      skipped: [],
      rejected: {},
    };
    const failed = await registerRepo(s, key, state);
    if (failed) {
      if (failed.status === 409 && detailOf(failed) === "repo_limit") io.err("You've reached the limit of 50 connected repositories.");
      else await reportFailure(s, failed);
      if (added.length === 0) return 1;
      break;
    }
    await updateState(s, (st) => {
      st.repos.push(state);
    });
    added.push(state);
    io.out(`Connected "${label}"${host === "none" ? "" : ` (${host})`}.`);
  }

  let state = await loadState(s);
  if (!state || state.repos.length === 0) return 1;

  // Which emails are yours? Same picker as Wrapped, bots hidden.
  io.out("");
  const emails = await chooseEmails(s, key, state, found, wrapped?.emails);
  if (!emails) return 1;
  state = await updateState(s, (st) => {
    st.emails = emails;
  });
  io.out("");
  io.out(SYNC_MESSAGES.privacyLine);
  io.out("");

  // Best-effort fetch, so remote-tracking branches are current. Failures are ignored.
  for (const [i, repo] of added.entries()) {
    if (repo.host === "none") continue;
    io.progress?.(`Fetching ${i + 1} of ${added.length}…`);
    await tryFetch(repo.path);
  }
  io.progress?.("");

  // Wrapped consent covers only this selection. Existing connections keep their normal queue.
  if (emails.length === 0) {
    io.out("No verified emails, so no commits will be sent. Run saltus connect git again to verify one.");
  } else {
    const scope = wrapped ? { ...state, repos: added } : state;
    const pending = await collectPending(scope, new Set(emails), deps.now());
    await noteSha256(s, pending);
    const total = totalPending(pending);
    if (total === 0) io.out(`No new commits of yours to import.`);
    else {
      io.out(`Ready to import ${plural(total, "commit")} across connected repositories:`);
      if (wrapped || await confirmUpload(s, key, pending)) {
        const result = await sendPending(s, key, pending);
        reportSend(s, result, false);
        await printRemoved(s);
        if (result.reached) {
          await updateState(s, (st) => {
            st.last_sync_at = new Date(deps.now()).toISOString();
          });
        }
      } else {
        await updateState(s, (st) => {
          for (const p of pending) {
            const target = st.repos.find((r) => r.repo_key === p.repo.repo_key);
            if (target) target.skipped = [...new Set([...target.skipped, ...p.commits.map((c) => c.sha)])];
          }
        });
        io.out("Not imported. Only commits made from now on will be sent.");
      }
    }
  }

  io.out("");
  // Hourly sync is on by default (no question): the same code as `saltus sync --schedule on`.
  // If it can't be installed, scheduleCommand says so and connecting still succeeds.
  await scheduleCommand(s, true, { fromConnect: true, approved: !!wrapped });
  return 0;
}

// ---------------------------------------------------------------- schedule

export const HOURLY_ON_MESSAGE =
  "Hourly sync is on: new commits are sent in the background every hour while your computer is on, so your journal stays up to date. To turn it off: saltus sync --schedule off";

const AUTHORIZATION_PATH = "/api/v1/cli/sync/authorization";

async function disableBackgroundAuthorization(s: Session): Promise<void> {
  const { api, deps, io } = s.ctx;
  const saved = await loadSyncCredential(deps.configDir, api.origin);
  if (!saved) return;
  try {
    const res = await api.request("DELETE", AUTHORIZATION_PATH, { key: saved.key, signal: s.signal });
    if (res.status !== 200 && res.status !== 204 && res.status !== 401) throw new Error("Revocation failed");
  } catch {
    io.err("Background sync was removed here. To disconnect this computer on Saltus, use Settings → Computers.");
  }
  await syncCredentialStore(deps.configDir).clear();
}

/** `saltus sync --schedule on|off`. First-time users can opt in after connecting. */
export async function scheduleCommand(s: Session, on: boolean, { fromConnect = false, approved = false } = {}): Promise<number> {
  const { io, deps, api, store } = s.ctx;
  const state = await loadState(s);
  if (!state) return 1;
  const target = targetFrom(deps);
  if (on) {
    const foreground = await credentialsForApi(s.ctx);
    if (!foreground) {
      io.err(MESSAGES.notLoggedIn);
      return 1;
    }
    if (state.account_id && foreground.account_id !== state.account_id) {
      io.err("These repositories and queued notes belong to a different Saltus account.");
      return 1;
    }
    const existing = await loadSyncCredential(deps.configDir, api.origin);
    if (existing && (state.account_id !== existing.account_id || foreground.account_id !== existing.account_id)) {
      io.err("This computer is already authorised to sync for a different Saltus account.");
      return 1;
    }
    const shouldAuthorize = !existing && (!fromConnect || foreground.background_sync_available === true);
    if (shouldAuthorize && fromConnect && !approved &&
        !(await s.confirm("Allow this computer to sync hourly, even after you sign out of the CLI? (y/N) ", false))) {
      io.out("Hourly sync stays off. Turn it on later with: saltus sync --schedule on");
      return 0;
    }
    let authorisation: { key: string; accountId: string } | undefined;
    if (shouldAuthorize) {
      try {
        const res = await api.request("POST", AUTHORIZATION_PATH, { key: foreground.key, signal: s.signal });
        if (res.status === 200) {
          const key = stringField(res.data, "key");
          const accountId = stringField(res.data, "account_id");
          if (!key?.startsWith("slt_sync_") || !accountId ||
              (foreground.account_id && foreground.account_id !== accountId)) throw new Error("Invalid authorisation");
          authorisation = { key, accountId };
        } else if (res.status !== 404 || state.account_id || foreground.background_sync_available) {
          throw new Error("Authorization unavailable");
        }
      } catch {
        io.err("Saltus couldn’t authorise background sync. Try again while signed in.");
        return 1;
      }
    }
    if (authorisation) {
      const { key, accountId } = authorisation;
      await store.save({ ...foreground, account_id: accountId, background_sync_available: true });
      await updateState(s, (st) => { st.account_id = accountId; });
      const saved = await syncCredentialStore(deps.configDir).save({
        key, key_prefix: key.slice(0, 13), api_base_url: api.origin,
        created_at: new Date(deps.now()).toISOString(), account_id: accountId,
      });
      if (saved.warning) io.err(saved.warning);
    }
    const result = await installSchedule(target);
    if (!result.ok) {
      if (authorisation) await disableBackgroundAuthorization(s);
      io.err(`Hourly sync could not be turned on: ${result.problem}. Run saltus sync whenever you like, or try again with: saltus sync --schedule on`);
      return 1;
    }
    await updateState(s, (st) => {
      st.auto_sync = true;
    });
    io.out(HOURLY_ON_MESSAGE);
    if (authorisation || existing) io.out("Hourly uploads continue after CLI sign-out. To disconnect this computer, go to Settings → Computers.");
    return 0;
  }
  const result = await removeSchedule(target);
  await updateState(s, (st) => {
    st.auto_sync = false;
  });
  await disableBackgroundAuthorization(s);
  if (result.problem) {
    io.err(`Couldn't fully remove the hourly sync: ${result.problem}.`);
    return 1;
  }
  io.out("Hourly sync is off.");
  return 0;
}

export const RESTORE_HOURLY_QUESTION = "Turn hourly sync back on? (Y/n) ";
export const RESTORE_HOURLY_HINT = "Hourly sync is off. To turn it back on, run: saltus sync --schedule on";

/**
 * After a new `saltus login`: logout removed the hourly sync, so if repos are connected and no
 * schedule is installed, offer to put it back (default yes), installed as connect git does.
 * Nothing happens if hourly sync was turned off on purpose (--schedule off) or no repo is connected.
 * Without a terminal it only prints the command. Never changes the login's exit code.
 */
export async function offerHourlySync(s: Session): Promise<void> {
  const { io, deps } = s.ctx;
  const loaded = await s.states.load(s.ctx.api.origin);
  if (loaded.kind === "other-api") return;
  const state = loaded.state;
  if (state.repos.length === 0 || state.auto_sync === false) return;
  if (await readSchedule(deps.configDir)) return;
  io.out("");
  if (!s.canAsk) {
    io.out(RESTORE_HOURLY_HINT);
    return;
  }
  const canKeepSync = (await credentialsForApi(s.ctx))?.background_sync_available === true;
  const question = canKeepSync
    ? "Turn hourly sync back on, including after CLI sign-out? (y/N) "
    : RESTORE_HOURLY_QUESTION;
  if (await s.confirm(question, !canKeepSync)) await scheduleCommand(s, true);
  else io.out("Hourly sync stays off. To turn it on later, run: saltus sync --schedule on");
}

/** Removes an installed schedule (forget --all, logout). Silent when there is none. */
export async function removeInstalledSchedule(s: Session): Promise<void> {
  const result = await removeSchedule(targetFrom(s.ctx.deps), true);
  if (result.removed) s.ctx.io.out("Hourly sync removed.");
  if (result.problem) s.ctx.io.err(`Couldn't remove the hourly sync: ${result.problem}.`);
}

export const PICK_REPOS_QUESTION = "Which repositories? (e.g. 1,3 or 2-4, or all): ";

/**
 * Finds repositories (the Wrapped finder) in the given folders, or in folders you type, and
 * lets you pick. With more than one, the numbered list is always shown and there is no default:
 * Enter alone asks again; "all" picks every one. Null after printing why.
 */
async function pickRepos(s: Session, folders: readonly string[]): Promise<RepoInfo[] | null> {
  const { io } = s.ctx;
  const home = homeFolder(s.ctx.deps);
  const found = await discoverRepos(folders, home, io, s);
  if (!found) return null;
  const { repos, roots, summary } = found;
  const base = roots.length === 1 ? roots[0] : folders.length > 0 ? process.cwd() : undefined;
  const multiInteractive = folders.length === 0 && roots.length > 1;
  const name = (r: RepoInfo): string =>
    `${base ? path.relative(base, r.path) || r.name : r.path}${r.shallow ? "  (shallow clone: history incomplete)" : ""}`;
  if (repos.length === 1 && repos[0]) {
    io.out(`${summary}: ${name(repos[0])}`);
    return repos;
  }
  io.out(multiInteractive ? `${summary}.` : `${summary}:`);
  repos.forEach((r, i) => io.out(`  ${String(i + 1).padStart(2)}. ${name(r)}`));
  for (;;) {
    const answer = (await s.ask(PICK_REPOS_QUESTION)).trim();
    const picks = answer === "" ? null : parseSelection(answer, repos.length, false);
    if (picks) return picks.map((i) => repos[i]).filter((r): r is RepoInfo => r !== undefined);
    io.err(`Type the numbers of the repositories to connect (1 to ${repos.length}), or all.`);
  }
}

/** True for answers that look like a reply to a yes/no question rather than a label. */
export function looksLikeYesNo(answer: string): boolean {
  return ["y", "yes", "n", "no"].includes(answer.trim().toLowerCase());
}

/** Asks for a repo's label; the folder name is the default. A bare y/yes/n/no is checked first. */
async function askLabel(s: Session, repo: RepoInfo, taken: readonly string[]): Promise<string> {
  for (;;) {
    const answer = (await s.ask(`Choose a unique Saltus display name for ${repo.name}: `)).trim();
    const checked = checkLabel(answer === "" ? repo.name : answer, taken);
    if (!("label" in checked)) {
      s.ctx.io.err(checked.problem);
      continue;
    }
    if (looksLikeYesNo(answer) && !(await s.confirm(`Use '${checked.label}' as the label for ${repo.name}? (y/N) `, false))) {
      continue;
    }
    return checked.label;
  }
}

/** PATCHes a repo's label on Saltus, then here. False after reporting a failure. */
async function saveLabel(s: Session, key: string, repo: RepoState, label: string): Promise<boolean> {
  const res = await s.ctx.api.request("PATCH", PATHS.repo(repo.repo_key), { key, body: { label }, signal: s.signal });
  if (res.status !== 200) {
    await reportFailure(s, res);
    return false;
  }
  await updateState(s, (st) => {
    const target = st.repos.find((r) => r.repo_key === repo.repo_key);
    if (target) target.label = label;
  });
  repo.label = label;
  return true;
}

export const RENAME_OR_UPLOAD = "Type a repo's number to rename it, or press Enter to upload.";

/**
 * The "Upload them?" screen of connect git: the numbered list, then Y/n. Typing a repo's
 * number renames it first (on Saltus and here) and shows the list again.
 */
async function confirmUpload(s: Session, key: string, pending: readonly RepoPending[]): Promise<boolean> {
  const { io } = s.ctx;
  for (;;) {
    pendingLines(pending).forEach((line, i) => io.out(`  ${String(i + 1).padStart(2)}.${line}`));
    io.out(RENAME_OR_UPLOAD);
    for (;;) {
      const answer = (await s.ask("Upload them? (Y/n) ")).trim().toLowerCase();
      if (answer === "" || answer === "y" || answer === "yes") return true;
      if (answer === "n" || answer === "no") return false;
      const n = /^\d+$/.test(answer) ? Number(answer) : 0;
      const target = pending[n - 1];
      if (target) {
        await renameForUpload(s, key, target.repo, pending);
        break; // show the list again
      }
      io.err(`Type a repo's number (1 to ${pending.length}) to rename it, y to upload or n to skip.`);
    }
  }
}

async function renameForUpload(s: Session, key: string, repo: RepoState, pending: readonly RepoPending[]): Promise<void> {
  const others = pending.map((p) => p.repo).filter((r) => r.repo_key !== repo.repo_key);
  const state = await loadState(s);
  const taken = [...new Set([...others, ...(state?.repos ?? [])].filter((r) => r.repo_key !== repo.repo_key).map((r) => r.label))];
  for (;;) {
    const answer = (await s.ask(`New label for ${repo.label} (press Enter to keep it): `)).trim();
    if (answer === "" || answer === repo.label) return;
    const checked = checkLabel(answer, taken);
    if (!("label" in checked)) {
      s.ctx.io.err(checked.problem);
      continue;
    }
    if (looksLikeYesNo(answer) && !(await s.confirm(`Use '${checked.label}' as the label for ${path.basename(repo.path)}? (y/N) `, false))) {
      continue;
    }
    const old = repo.label;
    if (await saveLabel(s, key, repo, checked.label)) s.ctx.io.out(`Renamed "${old}" to "${checked.label}".`);
    return;
  }
}

/** Picks commit emails and verifies the ones Saltus doesn't know yet. Returns the verified picks. */
async function chooseEmails(s: Session, key: string, state: SyncState, picked: readonly RepoInfo[], selected?: string[]): Promise<string[] | null> {
  const { io, api, deps } = s.ctx;
  const window = { start: longestImportStart(deps.now()), end: isoDay(deps.now(), 2) };
  const bySha = new Map<string, Commit>(); // a commit in two clones counts once
  for (const repo of state.repos) {
    try {
      for (const c of await readCommits(repo.path, window)) if (!bySha.has(c.sha)) bySha.set(c.sha, c);
    } catch {
      // unreadable: no authors from it
    }
  }
  const authors = countAuthors([...bySha.values()].filter((c) => !isBot(c.authorName, c.authorEmail)));
  const preticked = await pretickedEmails(s.ctx, picked, s.signal);
  for (const e of state.emails) preticked.add(e);
  const chosen = selected ? [...new Set([...state.emails, ...selected])] : await pickEmails(s.ask, io, authors, preticked);

  const res = await api.request("GET", PATHS.emails, { key, signal: s.signal });
  if (res.status !== 200) {
    await reportFailure(s, res);
    return null;
  }
  const known = new Map<string, boolean>();
  const list = field(res.data, "emails");
  for (const e of Array.isArray(list) ? list : []) {
    const email = stringField(e, "email");
    if (email) known.set(email.toLowerCase(), field(e, "verified") === true);
  }

  const verified: string[] = [];
  for (const email of chosen) {
    if (known.get(email.toLowerCase()) === true || (!selected && await verifyEmail(s, key, email))) verified.push(email);
    else io.out(`Commits from ${email} won't be sent (not verified).`);
  }
  return verified;
}

export const GITHUB_NOREPLY_MESSAGE =
  "GitHub noreply addresses can't receive a code. They count automatically if that GitHub account is connected to your Saltus account at saltusco.com.";

/** A GitHub noreply address (name@users.noreply.github.com or 123+name@…). */
export function isGithubNoreply(email: string): boolean {
  return email.toLowerCase().endsWith("@users.noreply.github.com");
}

/** POST /emails, then asks for the emailed code. True once verified. */
async function verifyEmail(s: Session, key: string, email: string): Promise<boolean> {
  const { io, api } = s.ctx;
  if (!EMAIL_PATTERN.test(email)) return false;
  if (isGithubNoreply(email)) {
    // No mailbox behind it, so no code can arrive: don't ask Saltus to send one.
    io.out(GITHUB_NOREPLY_MESSAGE);
    return false;
  }
  const start = await api.request("POST", PATHS.emails, { key, body: { email }, signal: s.signal });
  if (start.status !== 200 && start.status !== 201) {
    await reportFailure(s, start);
    return false;
  }
  if (stringField(start.data, "status") === "already_verified") return true;
  io.out(`We emailed a code to ${email} to check it's yours.`);
  for (let attempt = 0; attempt < CODE_TRIES; attempt++) {
    const code = (await s.ask(`Code for ${email} (press Enter to skip): `)).trim();
    if (code === "") return false;
    const res = await api.request("POST", PATHS.emailsConfirm, { key, body: { email, code }, signal: s.signal });
    if (res.status === 200 && field(res.data, "verified") === true) {
      io.out(`${email} verified.`);
      return true;
    }
    if (res.status === 401 || res.status === 429) {
      await reportFailure(s, res);
      return false;
    }
    io.err(detailOf(res) || "That code didn't work.");
  }
  return false;
}

// ---------------------------------------------------------------- repos

export const REPOS_USAGE = [
  "saltus repos list",
  "saltus repos add [folders...]   (same as saltus connect git)",
  "saltus repos rename <repo> <label>",
  "saltus repos remove <repo>",
] as const;

/** `saltus repos [list | add | rename | remove]`. */
export async function reposCommand(s: Session, argv: readonly string[]): Promise<number> {
  const [sub = "list", ...rest] = argv;
  if (sub === "list" && rest.length === 0) return listRepos(s);
  if (sub === "add") return connectCommand(s, rest);
  if (sub === "rename" && rest.length === 2) return renameRepo(s, rest[0] ?? "", rest[1] ?? "");
  if (sub === "remove" && rest.length === 1) return removeRepo(s, rest[0] ?? "");
  s.ctx.io.err(`Usage: ${REPOS_USAGE.join("\n       ")}`);
  return 1;
}

async function listRepos(s: Session): Promise<number> {
  const { io, api } = s.ctx;
  const before = await loadState(s);
  if (!before) return 1;
  // Labels, private mode and removals follow saltusco.com; commit counts come from it too.
  // The list still works offline, from what this computer knows.
  const counts = new Map<string, number>();
  const credentials = await credentialsForApi(s.ctx);
  if (credentials && before.repos.length > 0) {
    try {
      const server = parseServerRepos(await api.request("GET", PATHS.repos, { key: credentials.key, signal: s.signal }));
      if (server) {
        await applyServerRepos(s, server);
        for (const [k, r] of server) if (r.commitCount !== undefined) counts.set(k, r.commitCount);
      }
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
    }
  }
  await printRemoved(s);
  const state = (await loadState(s)) ?? before;
  if (state.repos.length === 0) {
    io.out(SYNC_MESSAGES.noRepos);
    return 0;
  }
  const width = Math.max(...state.repos.map((r) => r.label.length));
  for (const r of state.repos) {
    const onSaltus = counts.has(r.repo_key) ? `${plural(counts.get(r.repo_key) ?? 0, "commit")} on Saltus` : `${plural(r.sent.length, "commit")} sent`;
    const flags = [r.host, r.private ? "private" : ""].filter(Boolean).join(", ");
    io.out(`  ${r.label.padEnd(width)}  ${onSaltus}  (${flags})  ${r.path}`);
  }
  return 0;
}

async function renameRepo(s: Session, name: string, newLabel: string): Promise<number> {
  const { io, api } = s.ctx;
  const state = await loadState(s);
  if (!state) return 1;
  const repo = findRepo(state, name);
  if (!repo) return notConnected(s, name);
  const checked = checkLabel(newLabel, state.repos.filter((r) => r !== repo).map((r) => r.label));
  if ("problem" in checked) {
    io.err(checked.problem);
    return 1;
  }
  const key = await requireKey(s);
  if (!key) return 1;
  const res = await api.request("PATCH", PATHS.repo(repo.repo_key), { key, body: { label: checked.label }, signal: s.signal });
  if (res.status === 404) {
    // Saltus doesn't have it: it was removed on saltusco.com. Drop it here; don't rename.
    await markRemoved(s, repo.repo_key);
    await printRemoved(s);
    return 1;
  }
  if (res.status !== 200) {
    await reportFailure(s, res);
    return 1;
  }
  await updateState(s, (st) => {
    const target = st.repos.find((r) => r.repo_key === repo.repo_key);
    if (target) target.label = checked.label;
  });
  io.out(`Renamed "${repo.label}" to "${checked.label}".`);
  return 0;
}

async function deleteRepoEverywhere(s: Session, key: string, repo: RepoState): Promise<number | null> {
  const res = await s.ctx.api.request("DELETE", PATHS.repo(repo.repo_key), { key, signal: s.signal });
  if (res.status !== 200 && res.status !== 204 && res.status !== 404) {
    await reportFailure(s, res);
    return null;
  }
  await updateState(s, (st) => {
    st.repos = st.repos.filter((r) => r.repo_key !== repo.repo_key);
  });
  return res.status === 404 ? 0 : (numberField(res.data, "deleted_commits") ?? 0);
}

async function removeRepo(s: Session, name: string): Promise<number> {
  const { io } = s.ctx;
  const state = await loadState(s);
  if (!state) return 1;
  const repo = findRepo(state, name);
  if (!repo) return notConnected(s, name);
  if (!s.canAsk) {
    io.err(SYNC_MESSAGES.needsTty);
    return 1;
  }
  if (!(await s.confirm(`Remove "${repo.label}" and delete its synced commits from Saltus? (y/N) `, false))) {
    io.out("Nothing was removed.");
    return 0;
  }
  const key = await requireKey(s);
  if (!key) return 1;
  const deleted = await deleteRepoEverywhere(s, key, repo);
  if (deleted === null) return 1;
  io.out(`Removed "${repo.label}" (${plural(deleted, "commit")} deleted from Saltus).`);
  return 0;
}

// ---------------------------------------------------------------- pause / resume

export async function pauseCommand(s: Session, paused: boolean): Promise<number> {
  const state = await loadState(s);
  if (!state) return 1;
  await updateState(s, (st) => {
    st.paused = paused;
  });
  s.ctx.io.out(paused ? "Sync paused. Nothing is sent until you run saltus resume." : "Sync resumed.");
  return 0;
}

// ---------------------------------------------------------------- private

/** `saltus private on|off <repo> [--yes]`. */
export async function privateCommand(s: Session, argv: readonly string[]): Promise<number> {
  const { io, api } = s.ctx;
  const yes = argv.includes("--yes") || argv.includes("-y");
  const [mode, name, ...extra] = argv.filter((a) => a !== "--yes" && a !== "-y");
  if ((mode !== "on" && mode !== "off") || !name || extra.length > 0) {
    io.err("Usage: saltus private on <repo>\n       saltus private off <repo>");
    return 1;
  }
  const on = mode === "on";
  const state = await loadState(s);
  if (!state) return 1;
  const repo = findRepo(state, name);
  if (!repo) return notConnected(s, name);
  if (repo.private === on) {
    io.out(`Private mode is already ${mode} for "${repo.label}".`);
    return 0;
  }
  if (on) {
    io.out(`Private mode: commit messages from "${repo.label}" will no longer be sent, and the messages Saltus already stored for it will be cleared.`);
    if (!yes) {
      if (!s.canAsk) {
        io.err(`Nothing changed. To turn it on without a question, run: saltus private on ${repo.label} --yes`);
        return 1;
      }
      if (!(await s.confirm("Turn on private mode? (Y/n) ", true))) {
        io.out("Nothing changed.");
        return 0;
      }
    }
  }
  const setLocal = (): Promise<SyncState> =>
    updateState(s, (st) => {
      const target = st.repos.find((r) => r.repo_key === repo.repo_key);
      if (target) target.private = on;
    });
  // Turning it on takes effect locally first, so no message is sent even if the server call fails.
  if (on) await setLocal();
  const key = await requireKey(s);
  if (!key) return 1;
  let res;
  try {
    res = await api.request("PATCH", PATHS.repo(repo.repo_key), { key, body: { private: on }, signal: s.signal });
  } catch (error) {
    if (on && error instanceof ApiError) {
      io.err(`${error.message} Messages won't be sent from this computer; run this again to clear the ones already stored.`);
      return 1;
    }
    throw error;
  }
  if (res.status !== 200 && res.status !== 404) {
    await reportFailure(s, res);
    if (on) io.err("Messages won't be sent from this computer; run this again to clear the ones already stored.");
    return 1;
  }
  if (!on) await setLocal();
  io.out(on ? `Private mode is on for "${repo.label}".` : `Private mode is off for "${repo.label}". New commits will include their message.`);
  return 0;
}

// ---------------------------------------------------------------- status

/** The schedule rows of `saltus status`: installed or not, last run, and broken paths. */
export async function scheduleRows(configDir: string): Promise<[string, string][]> {
  const record = await readSchedule(configDir);
  if (!record) return [["Schedule", "off (turn on: saltus sync --schedule on)"]];
  const missing = await missingPaths(record);
  const rows: [string, string][] = [];
  if (missing.length > 0) {
    rows.push(["Schedule", `installed, but ${missing.join(" and ")} no longer exists, so it can't run. Run: saltus sync --schedule on`]);
  } else {
    rows.push(["Schedule", `on, every hour (${METHOD_NAMES[record.method]})`]);
  }
  rows.push(["Last run", record.last_run_at ? localTime(record.last_run_at) : "not yet"]);
  return rows;
}

/** The Notes row of `saltus status`, from GET /status notes_include_cli. */
export const NOTES_INCLUDE_CLI = "Your CLI commits are in your notes.";
export const NOTES_EXCLUDE_CLI = "CLI commits are excluded from notes.";

/** `saltus status`: login, API, repos, sync state and (when logged in) the server's totals. */
export async function statusCommand(s: Session): Promise<number> {
  const { io, api, store, deps, version } = s.ctx;
  const saved = await store.load();
  const credentials = saved && saved.api_base_url === api.origin ? saved : null;
  // Never any part of the key: only whether you're logged in, and as which computer.
  let loggedIn = !saved ? "no (run saltus login)" : credentials ? "yes" : "no (the saved login is for a different Saltus API)";
  let account: string | null = null;
  const server: [string, string][] = [];
  let notesIncludeCli: boolean | undefined;
  if (credentials) {
    try {
      const me = await fetchMe(s.ctx, credentials.key, s.signal);
      if (me.kind === "ok") {
        loggedIn = `yes, as ${clean(me.me.deviceName ?? "this computer", 100)}`;
        account = `${clean(me.me.username, 60)}${me.me.email ? ` (${clean(me.me.email, 100)})` : ""}`;
      } else if (me.kind === "unauthorized") {
        loggedIn = "no (your login expired or was revoked: run saltus login)";
      }
      const res = await api.request("GET", PATHS.status, { key: credentials.key, signal: s.signal });
      if (res.status === 200) {
        const n = (name: string): number => numberField(res.data, name) ?? 0;
        server.push([
          "On Saltus",
          `${plural(n("repo_count"), "repo")}, ${plural(n("commit_count"), "commit")}, ${plural(n("journal_count"), "journal entry", "journal entries")}`,
        ]);
        server.push(["Last upload", localTime(stringField(res.data, "last_upload_at") ?? null)]);
        const inclusion = field(res.data, "notes_include_cli");
        if (typeof inclusion === "boolean") notesIncludeCli = inclusion;
      }
      // Repos follow saltusco.com (labels, private mode, removals) before they are shown.
      const local = await s.states.load(api.origin);
      if (local.kind === "ok" && local.state.repos.length > 0) await reconcileRepos(s, credentials.key);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      server.push(["On Saltus", "could not reach Saltus"]);
    }
  }
  await printRemoved(s);
  const rows: [string, string][] = [["Logged in", loggedIn]];
  if (account) rows.push(["Account", account]);
  if (s.ctx.nonDefaultApi) rows.push(["Custom server", api.origin]);

  const loaded = await s.states.load(api.origin);
  if (loaded.kind === "other-api") {
    rows.push(["Repos", SYNC_MESSAGES.otherApi(loaded.apiBaseUrl)]);
  } else {
    const st = loaded.state;
    rows.push(["Repos", st.repos.length === 0 ? "none (run saltus connect git)" : st.repos.map((r) => r.label + (r.private ? " (private)" : "")).join(", ")]);
    if (st.repos.length > 0) {
      const pending = await collectPending(st, new Set(st.emails), deps.now());
      rows.push(["Emails", st.emails.length > 0 ? st.emails.join(", ") : "none verified"]);
      rows.push(["Unsent", plural(totalPending(pending), "commit")]);
    }
    if (st.journal_queue.length > 0) rows.push(["Journal", `${plural(st.journal_queue.length, "entry", "entries")} waiting to be sent`]);
    rows.push(["Last sync", localTime(st.last_sync_at)]);
    rows.push(["Sync", st.paused ? "paused (run saltus resume)" : "active"]);
    rows.push(["Auto sync", st.auto_sync === null ? "not set" : st.auto_sync ? "on" : "off"]);
  }
  rows.push(...(await scheduleRows(deps.configDir)));
  if (notesIncludeCli !== undefined) rows.push(["Notes", notesIncludeCli ? NOTES_INCLUDE_CLI : NOTES_EXCLUDE_CLI]);
  rows.push(...server);
  rows.push(["CLI version", version]);
  for (const line of alignRows(rows)) io.out(line);
  return 0;
}

/** Two columns, the values lined up after the longest label. */
export function alignRows(rows: readonly (readonly [string, string])[]): string[] {
  const width = Math.max(...rows.map(([label]) => label.length));
  return rows.map(([label, value]) => `${label.padEnd(width)}  ${value}`);
}

// ---------------------------------------------------------------- forget

function parseForgetArgs(argv: readonly string[]): { all: boolean; positionals: string[] } | null {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      options: { all: { type: "boolean", default: false } },
      allowPositionals: true,
      strict: true,
    });
    return { all: values.all, positionals };
  } catch {
    return null;
  }
}

/** `saltus forget <repo>` or `saltus forget --all`. Both ask you to type a confirmation. */
export async function forgetCommand(s: Session, argv: readonly string[]): Promise<number> {
  const { io, api } = s.ctx;
  const parsed = parseForgetArgs(argv);
  const all = parsed?.all ?? false;
  const positionals = parsed?.positionals ?? [];
  if (!parsed || (all ? positionals.length !== 0 : positionals.length !== 1)) {
    io.err("Usage: saltus forget <repo>\n       saltus forget --all");
    return 1;
  }
  if (!s.canAsk) {
    io.err(SYNC_MESSAGES.needsTty);
    return 1;
  }
  const state = await loadState(s);
  if (!state) return 1;

  if (!all) {
    const name = positionals[0] ?? "";
    const repo = findRepo(state, name);
    if (!repo) return notConnected(s, name);
    io.out(`This deletes every commit Saltus has from "${repo.label}" and disconnects it here.`);
    if ((await s.ask(`Type ${repo.label} to confirm: `)).trim() !== repo.label) {
      io.out("Nothing was deleted.");
      return 0;
    }
    const key = await requireKey(s);
    if (!key) return 1;
    const deleted = await deleteRepoEverywhere(s, key, repo);
    if (deleted === null) return 1;
    io.out(`Forgot "${repo.label}" (${plural(deleted, "commit")} deleted).`);
    return 0;
  }

  io.out("This deletes all CLI sync data on Saltus (repos, commits and journal entries) and the sync settings on this computer.");
  io.out("Your login and your Wrapped card are kept.");
  if ((await s.ask("Type forget all to confirm: ")).trim().toLowerCase() !== "forget all") {
    io.out("Nothing was deleted.");
    return 0;
  }
  const key = await requireKey(s);
  if (!key) return 1;
  const res = await api.request("DELETE", PATHS.data, { key, signal: s.signal });
  if (res.status !== 200 && res.status !== 204) {
    await reportFailure(s, res);
    return 1;
  }
  await s.states.clear();
  await removeInstalledSchedule(s);
  await disableBackgroundAuthorization(s);
  const n = (name: string): number => numberField(res.data, name) ?? 0;
  io.out(
    `Deleted ${plural(n("deleted_repos"), "repo")}, ${plural(n("deleted_commits"), "commit")} and ` +
      `${plural(n("deleted_entries"), "journal entry", "journal entries")}. Local sync settings cleared.`,
  );
  return 0;
}
