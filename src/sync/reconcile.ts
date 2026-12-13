import { field, numberField, stringField, type ApiResponse } from "../api/client.js";
import { clean, PATHS, updateState, type Session } from "./session.js";
import type { JournalDraft, SyncState } from "./state.js";

/**
 * The website is where repositories are controlled; this computer follows it.
 * GET /repos is the truth: labels and private mode come from it, and a repo it no
 * longer lists was removed on saltusco.com, so it is dropped here and never
 * registered again on its own.
 */

export function removedLine(label: string): string {
  return `${label} was removed on saltusco.com, so it's no longer synced. Run saltus connect git to add it again.`;
}

export interface ServerRepo {
  readonly label?: string;
  readonly private?: boolean;
  readonly commitCount?: number;
}

/** GET /repos as repo_key → what the server says; null if the answer isn't a usable list. */
export function parseServerRepos(res: ApiResponse): Map<string, ServerRepo> | null {
  if (res.status !== 200) return null;
  const list = field(res.data, "repos");
  if (!Array.isArray(list)) return null;
  const out = new Map<string, ServerRepo>();
  for (const r of list) {
    const key = stringField(r, "repo_key");
    if (!key) continue;
    const label = clean(stringField(r, "label") ?? "", 60);
    const priv = field(r, "private");
    const count = numberField(r, "commit_count");
    out.set(key, {
      ...(label ? { label } : {}),
      ...(typeof priv === "boolean" ? { private: priv } : {}),
      ...(count !== undefined ? { commitCount: count } : {}),
    });
  }
  return out;
}

/** The draft without its removed repo. If that repo was private, its branch goes too. */
function withoutRepo(d: JournalDraft, wasPrivate: boolean): JournalDraft {
  return {
    client_id: d.client_id,
    text: d.text,
    written_at: d.written_at,
    ...(d.branch && !wasPrivate ? { branch: d.branch } : {}),
    ...(d.last_sha ? { last_sha: d.last_sha } : {}),
    tags: d.tags,
    private: d.private,
  };
}

/**
 * Applies the server's list to the local state: labels and private mode follow it, and repos
 * it doesn't have are removed here. Their notice is saved, to be shown once by printRemoved.
 * Returns the labels removed.
 */
export async function applyServerRepos(s: Session, server: ReadonlyMap<string, ServerRepo>): Promise<string[]> {
  let removed: string[] = [];
  await updateState(s, (st) => {
    for (const repo of st.repos) {
      const srv = server.get(repo.repo_key);
      if (!srv) continue;
      if (srv.label !== undefined) repo.label = srv.label;
      if (srv.private !== undefined) repo.private = srv.private;
    }
    removed = dropRepos(st, new Set(st.repos.filter((r) => !server.has(r.repo_key)).map((r) => r.repo_key)));
  });
  return removed;
}

/**
 * Drops repos that Saltus no longer has (removed on saltusco.com) from the local state and
 * saves their one-time notice. Returns the labels dropped.
 */
function dropRepos(st: SyncState, gone: ReadonlySet<string>): string[] {
  const removed = st.repos.filter((r) => gone.has(r.repo_key)).map((r) => r.label);
  if (removed.length === 0) return removed;
  const privateGone = new Set(st.repos.filter((r) => gone.has(r.repo_key) && r.private).map((r) => r.repo_key));
  st.repos = st.repos.filter((r) => !gone.has(r.repo_key));
  // Offline journal entries keep their text, but no longer point at a removed repo.
  st.journal_queue = st.journal_queue.map((d) =>
    d.repo_key && gone.has(d.repo_key) ? withoutRepo(d, privateGone.has(d.repo_key)) : d,
  );
  st.removed_notices = [...st.removed_notices, ...removed];
  return removed;
}

/** One repo turned out to be removed on saltusco.com (a 404 for it): drop it here, like the reconcile does. */
export async function markRemoved(s: Session, repoKey: string): Promise<void> {
  await updateState(s, (st) => {
    dropRepos(st, new Set([repoKey]));
  });
}

/** GET /repos and apply it. The response is returned so callers can report failures; null repos if unusable. */
export async function reconcileRepos(
  s: Session,
  key: string,
): Promise<{ res: ApiResponse; repos: Map<string, ServerRepo> | null }> {
  const res = await s.ctx.api.request("GET", PATHS.repos, { key, signal: s.signal });
  const repos = parseServerRepos(res);
  if (repos) await applyServerRepos(s, repos);
  return { res, repos };
}

/** Prints each saved "was removed on saltusco.com" notice once, then forgets it. */
export async function printRemoved(s: Session): Promise<void> {
  const st = await s.states.read();
  if (!st || st.api_base_url !== s.ctx.api.origin || st.removed_notices.length === 0) return;
  const shown = st.removed_notices;
  for (const label of shown) s.ctx.io.err(removedLine(label));
  await updateState(s, (next) => {
    next.removed_notices = next.removed_notices.slice(shown.length);
  });
}
