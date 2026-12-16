import { ApiError, field, numberField, stringField, type ApiResponse } from "../api/client.js";
import { plural } from "../wrapped/summary.js";
import { credentialsForApi } from "../auth/commands.js";
import { loadSyncCredential, syncCredentialStore } from "../auth/store.js";
import { collectPending, type CommitPayload, type RepoPending } from "./collect.js";
import { BACKGROUND_ENV } from "./background.js";
import { flushJournalQueue } from "./journal.js";
import { printRemoved, reconcileRepos } from "./reconcile.js";
import { recordScheduledRun } from "./schedule.js";
import { clean, loadState, localTime, PATHS, reportFailure, requireKey, SYNC_MESSAGES, updateState, type Session } from "./session.js";
import type { RepoState, SyncState } from "./state.js";

export const MAX_BATCH = 500;
/** The API takes at most 1 MB per request; stay a little under it. */
export const MAX_BATCH_BYTES = 950_000;
/** Wait after a 429 without a Retry-After header. */
export const DEFAULT_RATE_LIMIT_WAIT_S = 15 * 60;

const REASONS: Readonly<Record<string, string>> = {
  unverified_email: "the author email isn't verified on your Saltus account",
  bad_date: "the commit date is before 2005 or in the future",
  bad_sha: "the commit id isn't a 40-character SHA-1",
};

export function reasonText(reason: string): string {
  return REASONS[reason] ?? reason;
}

/** Splits commits into requests of at most 500 commits and under 1 MB each. */
export function batches(repoKey: string, commits: readonly CommitPayload[]): CommitPayload[][] {
  const out: CommitPayload[][] = [];
  const fits = (batch: readonly CommitPayload[]): boolean =>
    Buffer.byteLength(JSON.stringify({ repo_key: repoKey, commits: batch }), "utf8") <= MAX_BATCH_BYTES;
  const place = (batch: CommitPayload[]): void => {
    if (batch.length <= 1 || fits(batch)) {
      out.push(batch);
      return;
    }
    const half = Math.ceil(batch.length / 2);
    place(batch.slice(0, half));
    place(batch.slice(half));
  };
  for (let i = 0; i < commits.length; i += MAX_BATCH) place(commits.slice(i, i + MAX_BATCH));
  return out;
}

export interface SendResult {
  accepted: number;
  duplicates: number;
  /** reason → count, for commits rejected during this run. */
  rejected: Map<string, number>;
  /** Why sending stopped early, if it did. */
  stopped: "offline" | "rate-limited" | "failed" | null;
  /** At least one request reached Saltus and was answered with success. */
  reached: boolean;
}

function repoBody(repo: RepoState): Record<string, unknown> {
  return { repo_key: repo.repo_key, label: repo.label, host: repo.host, private: repo.private };
}

/** POST /repos (an upsert). Returns the failed response, or null on success. */
export async function registerRepo(s: Session, key: string, repo: RepoState): Promise<ApiResponse | null> {
  const res = await s.ctx.api.request("POST", PATHS.repos, { key, body: repoBody(repo), signal: s.signal });
  return res.status === 200 || res.status === 201 ? null : res;
}

function parseRejected(data: unknown): { sha: string; reason: string }[] {
  const list = field(data, "rejected");
  if (!Array.isArray(list)) return [];
  return list
    .map((r) => ({ sha: stringField(r, "sha") ?? "", reason: stringField(r, "reason") ?? "" }))
    .filter((r) => /^[0-9a-f]{40}$/.test(r.sha))
    .map((r) => ({ sha: r.sha, reason: /^[a-z_]{1,40}$/.test(r.reason) ? r.reason : "unknown" }));
}

async function rateLimited(s: Session, res: ApiResponse): Promise<void> {
  const wait = res.retryAfterSeconds ?? DEFAULT_RATE_LIMIT_WAIT_S;
  const until = new Date(s.ctx.deps.now() + wait * 1000).toISOString();
  await updateState(s, (st) => {
    st.rate_limited_until = until;
  });
}

/**
 * Sends the pending commits, batch by batch. Progress is saved after every batch,
 * so an interrupted sync never resends what Saltus already has.
 */
export async function sendPending(s: Session, key: string, pending: readonly RepoPending[]): Promise<SendResult> {
  const result: SendResult = { accepted: 0, duplicates: 0, rejected: new Map(), stopped: null, reached: false };
  const { api } = s.ctx;
  try {
    nextRepo: for (const { repo, commits } of pending) {
      for (const batch of batches(repo.repo_key, commits)) {
        const res = await api.request("POST", PATHS.commits, {
          key,
          body: { repo_key: repo.repo_key, commits: batch },
          signal: s.signal,
        });
        if (res.status === 404) {
          // Saltus doesn't know this repo_key. If GET /repos confirms it was removed on
          // saltusco.com, it is dropped here (never registered again on its own) and the
          // other repos carry on. Otherwise commit sync itself is unavailable.
          const { repos } = await reconcileRepos(s, key);
          if (repos && !repos.has(repo.repo_key)) continue nextRepo;
        }
        if (res.status === 429) {
          await rateLimited(s, res);
          result.stopped = "rate-limited";
          return result;
        }
        if (res.status !== 200 && res.status !== 201) {
          await reportFailure(s, res);
          result.stopped = "failed";
          return result;
        }
        result.reached = true;
        result.accepted += numberField(res.data, "accepted") ?? 0;
        result.duplicates += numberField(res.data, "duplicates") ?? 0;
        const rejected = parseRejected(res.data);
        const rejectedShas = new Set(rejected.map((r) => r.sha));
        for (const r of rejected) result.rejected.set(r.reason, (result.rejected.get(r.reason) ?? 0) + 1);
        await updateState(s, (st) => {
          const target = st.repos.find((r) => r.repo_key === repo.repo_key);
          if (!target) return; // removed meanwhile
          const sent = new Set(target.sent);
          for (const c of batch) if (!rejectedShas.has(c.sha)) sent.add(c.sha);
          target.sent = [...sent];
          for (const r of rejected) target.rejected[r.sha] = r.reason;
        });
      }
    }
  } catch (error) {
    if (error instanceof ApiError && error.kind !== "redirect") {
      result.stopped = "offline";
      return result;
    }
    throw error;
  }
  return result;
}

/** The one line shown when a repo's commits are skipped because it uses SHA-256 ids. */
export function sha256Line(label: string, count: number): string {
  return `Skipped ${plural(count, "commit")} in "${label}": it uses SHA-256 commit ids, which Saltus doesn't accept yet.`;
}

/** Prints the SHA-256 line once per repo (ever), and remembers that it did. */
export async function noteSha256(s: Session, pending: readonly RepoPending[]): Promise<void> {
  const fresh = pending.filter((p) => p.unsupported > 0 && !p.repo.sha256_noted);
  if (fresh.length === 0) return;
  for (const p of fresh) s.ctx.io.err(sha256Line(p.repo.label, p.unsupported));
  const keys = new Set(fresh.map((p) => p.repo.repo_key));
  await updateState(s, (st) => {
    for (const r of st.repos) if (keys.has(r.repo_key)) r.sha256_noted = true;
  });
}

/** One line per repo: "  saltus-cli  12 commits". */
export function pendingLines(pending: readonly RepoPending[]): string[] {
  const width = Math.max(0, ...pending.map((p) => p.repo.label.length));
  return pending.map((p) => {
    const what = p.unreadable ? "can't read this folder (moved or deleted?)" : plural(p.commits.length, "commit");
    return `  ${p.repo.label.padEnd(width)}  ${what}${p.repo.private ? "  (private: messages hidden)" : ""}`;
  });
}

export function totalPending(pending: readonly RepoPending[]): number {
  return pending.reduce((n, p) => n + p.commits.length, 0);
}

/** Prints what a send did. Rejected reasons are shown here once; those commits are never retried. */
export function reportSend(s: Session, r: SendResult, quiet: boolean): void {
  const { io } = s.ctx;
  if (!quiet && r.reached) {
    const dup = r.duplicates > 0 ? ` (${r.duplicates} already on Saltus)` : "";
    io.out(`Sent ${plural(r.accepted, "commit")}${dup}.`);
  }
  for (const [reason, count] of r.rejected) {
    io.err(`${plural(count, "commit was", "commits were")} not accepted: ${reasonText(reason)}.`);
  }
  if (r.stopped === "offline") io.err(SYNC_MESSAGES.offline);
  if (r.stopped === "rate-limited") io.err(SYNC_MESSAGES.rateLimited);
}

/** Verified emails from GET /emails; null after reporting a failure. */
export async function verifiedEmails(s: Session, key: string): Promise<Set<string> | null> {
  const res = await s.ctx.api.request("GET", PATHS.emails, { key, signal: s.signal });
  if (res.status !== 200) {
    if (res.status === 429) await rateLimited(s, res);
    await reportFailure(s, res);
    return null;
  }
  const list = field(res.data, "emails");
  const verified = new Set<string>();
  if (Array.isArray(list)) {
    for (const e of list) {
      const email = stringField(e, "email");
      if (email && field(e, "verified") === true) verified.add(email.toLowerCase());
    }
  }
  return verified;
}

export interface SyncOptions {
  readonly quiet: boolean;
}

/** `saltus sync [--quiet]`. */
export async function syncCommand(s: Session, options: SyncOptions): Promise<number> {
  const { io, deps } = s.ctx;
  const say = (text: string): void => {
    if (!options.quiet) io.out(text);
  };
  const state = await loadState(s);
  if (!state) return 1;
  const background = options.quiet ? await loadSyncCredential(deps.configDir, s.ctx.api.origin) : null;
  if (options.quiet) {
    if (state.account_id && state.auto_sync !== true) return 0;
    if (state.account_id && background?.account_id !== state.account_id) return 0;
    if (!background && !(await credentialsForApi(s.ctx))) return 0;
    if (!deps.env[BACKGROUND_ENV]) await recordScheduledRun(deps.configDir, deps.now());
  }
  if (state.paused) {
    say("Sync is paused. Run saltus resume to start it again.");
    return 0;
  }
  if (state.repos.length === 0 && state.journal_queue.length === 0) {
    say(SYNC_MESSAGES.noRepos);
    return 0;
  }
  const now = deps.now();
  if (state.rate_limited_until && Date.parse(state.rate_limited_until) > now) {
    say(`Saltus asked the CLI to wait. Sync again after ${localTime(state.rate_limited_until)}.`);
    return 0;
  }
  const key = background?.key ?? await requireKey(s);
  if (!key) return 1;
  if (!(await s.states.lock(now))) {
    say("A sync is already running.");
    return 0;
  }
  try {
    await updateState(s, (st) => {
      st.last_attempt_at = new Date(now).toISOString();
      st.rate_limited_until = null;
    });
    const syncSession = background ? { ...s, ctx: { ...s.ctx, store: syncCredentialStore(deps.configDir) } } : s;
    return await syncLocked(syncSession, key, state, options, say);
  } catch (error) {
    if (error instanceof ApiError && error.kind !== "redirect") {
      io.err(SYNC_MESSAGES.offline);
      return 1;
    }
    throw error;
  } finally {
    await s.states.unlock();
  }
}

async function syncLocked(
  s: Session,
  key: string,
  state: SyncState,
  options: SyncOptions,
  say: (text: string) => void,
): Promise<number> {
  const { deps } = s.ctx;
  if (state.repos.length > 0) {
    // The website controls the repos: follow its labels, private mode and removals first,
    // before anything is sent (a repo made private there must not have a journal branch sent).
    const { res } = await reconcileRepos(s, key);
    if (res.status === 401 || res.status === 403 || res.status === 429) {
      if (res.status === 429) await rateLimited(s, res);
      await reportFailure(s, res);
      return 1;
    }
    if (!options.quiet) await printRemoved(s);
    state = (await loadState(s)) ?? state;
  }

  const journal = await flushJournalQueue(s, key);
  if (journal.sent > 0) say(`Sent ${plural(journal.sent, "journal entry", "journal entries")}.`);
  if (journal.stopped === "rate-limited") return 0;
  if (journal.stopped === "failed") return 1;

  let reached = journal.sent > 0;
  if (state.repos.length > 0) {
    const verified = await verifiedEmails(s, key);
    if (!verified) return 1;
    const emails = new Set(state.emails.filter((e) => verified.has(e)));
    const pending = await collectPending(state, emails, deps.now());
    for (const p of pending) if (p.unreadable && !options.quiet) s.ctx.io.err(`Can't read ${p.repo.label}: the folder was moved or deleted.`);
    if (!options.quiet) await noteSha256(s, pending);
    if (totalPending(pending) === 0) say("Nothing new to send.");
    else {
      const result = await sendPending(s, key, pending);
      reportSend(s, result, options.quiet);
      if (!options.quiet) await printRemoved(s);
      if (result.stopped === "failed") return 1;
      if (result.stopped === "offline") return 1;
    }
    reached = true; // GET /emails answered
  }
  if (reached) {
    await updateState(s, (st) => {
      st.last_sync_at = new Date(deps.now()).toISOString();
    });
  }
  return 0;
}

/** `saltus preview`: exactly what the next sync would send. Sends nothing (no network at all). */
export async function previewCommand(s: Session): Promise<number> {
  const { io, deps } = s.ctx;
  const state = await loadState(s);
  if (!state) return 1;
  if (state.repos.length === 0 && state.journal_queue.length === 0) {
    io.out(SYNC_MESSAGES.noRepos);
    return 0;
  }
  const pending = await collectPending(state, new Set(state.emails), deps.now());
  const total = totalPending(pending);
  io.out(total === 0 ? "The next sync would send no commits." : `The next sync would send ${plural(total, "commit")}:`);
  for (const [i, line] of pendingLines(pending).entries()) {
    const p = pending[i];
    if (!p || (total === 0 && !p.unreadable && p.unsupported === 0)) continue;
    io.out(line);
    if (p.unsupported > 0) io.out(`      ${sha256Line(p.repo.label, p.unsupported)}`);
    if (p.commits.length === 0) continue;
    if (p.repo.private) {
      io.out("      messages hidden");
      continue;
    }
    for (const c of p.commits.slice(-5).reverse()) io.out(`      ${clean((c.message ?? "").split("\n")[0] ?? "", 72)}`);
  }
  if (state.emails.length === 0) io.out("No verified commit emails yet, so no commits can be sent. Run: saltus connect git");
  if (state.journal_queue.length > 0) {
    io.out(`It would also send ${plural(state.journal_queue.length, "journal entry", "journal entries")} written offline.`);
  }
  if (state.paused) io.out("Sync is paused, so nothing will be sent until you run saltus resume.");
  io.out("Sent with each commit: its id, author time, your email, the counts of files and lines changed, file extensions, co-author emails and (unless private) its full message, up to 2,000 characters. Never file names, code or folder paths.");
  return 0;
}
