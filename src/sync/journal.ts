import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { ApiError, field, stringField, type ApiResponse } from "../api/client.js";
import { credentialsForApi } from "../auth/commands.js";
import { loadSyncCredential } from "../auth/store.js";
import { repoHere } from "./collect.js";
import { clean, detailOf, isoWithOffset, loadState, localTime, PATHS, reportFailure, requireKey, updateState, type Session } from "./session.js";
import type { JournalDraft } from "./state.js";

export const MAX_TEXT = 2000;
export const MAX_TAGS = 5;
export const MAX_TAG_CHARS = 30;
export const LIST_LIMIT = 20;

export const JOURNAL_USAGE = [
  'saltus journal "<text>" [--tag <tag>]... [--private]',
  'saltus journal add "<text>" [--tag <tag>]... [--private]',
  "saltus journal list",
  'saltus journal edit <id> ["<new text>"] [--tag <tag>]... [--private | --public]',
  "saltus journal rm <id> [--yes]",
] as const;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Queued (unsent) entries are shown with this id prefix. */
const LOCAL_PREFIX = "local-";

/** Checks text and tags against the API's limits. Returns a problem, or null. */
export function checkEntry(text: string, tags: readonly string[]): string | null {
  if (text.trim().length === 0) return "The entry is empty.";
  if (Array.from(text).length > MAX_TEXT) return `An entry can be at most ${MAX_TEXT} characters.`;
  if (tags.length > MAX_TAGS) return `At most ${MAX_TAGS} tags.`;
  if (tags.some((t) => t.length === 0 || Array.from(t).length > MAX_TAG_CHARS)) {
    return `Each tag must be 1 to ${MAX_TAG_CHARS} characters.`;
  }
  return null;
}

function normalizeTags(raw: readonly string[]): string[] {
  return [...new Set(raw.map((t) => t.trim().replace(/^#/, "")).filter((t) => t.length > 0))];
}

/**
 * The POST /journal body. A private repo's branch is never sent. Privacy is checked at send
 * time, so an entry queued before its repo was made private doesn't send the branch either.
 */
function draftBody(d: JournalDraft, privateRepos: ReadonlySet<string>): Record<string, unknown> {
  const hideBranch = d.repo_key !== undefined && privateRepos.has(d.repo_key);
  return {
    client_id: d.client_id,
    text: d.text,
    written_at: d.written_at,
    ...(d.repo_key ? { repo_key: d.repo_key } : {}),
    ...(d.branch && !hideBranch ? { branch: d.branch } : {}),
    ...(d.last_sha ? { last_sha: d.last_sha } : {}),
    tags: d.tags,
    private: d.private,
  };
}

type PostResult = "sent" | "refused" | "unavailable" | "rate-limited" | "failed";

/** POST /journal for one queued entry. Idempotent on client_id, so a retry never duplicates. */
async function postDraft(s: Session, key: string, d: JournalDraft): Promise<{ result: PostResult; res: ApiResponse }> {
  const state = await s.states.read();
  const privateRepos = new Set((state?.repos ?? []).filter((r) => r.private).map((r) => r.repo_key));
  const res = await s.ctx.api.request("POST", PATHS.journal, { key, body: draftBody(d, privateRepos), signal: s.signal });
  if (res.status === 200 || res.status === 201) return { result: "sent", res };
  if (res.status === 422) return { result: "refused", res };
  if (res.status === 404) return { result: "unavailable", res };
  if (res.status === 429) return { result: "rate-limited", res };
  return { result: "failed", res };
}

async function dropDraft(s: Session, clientId: string): Promise<void> {
  await updateState(s, (st) => {
    st.journal_queue = st.journal_queue.filter((d) => d.client_id !== clientId);
  });
}

export interface FlushResult {
  sent: number;
  stopped: "rate-limited" | "failed" | null;
}

/** Sends journal entries written offline. Network errors propagate (the caller reports "offline"). */
export async function flushJournalQueue(s: Session, key: string): Promise<FlushResult> {
  const out: FlushResult = { sent: 0, stopped: null };
  const state = await s.states.read();
  for (const d of state?.journal_queue ?? []) {
    const { result, res } = await postDraft(s, key, d);
    if (result === "sent") {
      out.sent += 1;
      await dropDraft(s, d.client_id);
    } else if (result === "refused") {
      await dropDraft(s, d.client_id);
      s.ctx.io.err(`A journal entry from ${localTime(d.written_at)} was refused and removed: ${detailOf(res) || "invalid entry"}`);
    } else if (result === "unavailable") {
      break; // journal not enabled yet: keep them for later
    } else {
      if (result === "rate-limited") out.stopped = "rate-limited";
      else {
        await reportFailure(s, res);
        out.stopped = "failed";
      }
      break;
    }
  }
  return out;
}

interface EntryArgs {
  readonly positionals: string[];
  readonly tags: string[] | undefined;
  readonly private: boolean | undefined;
  readonly yes: boolean;
}

function parseEntryArgs(args: readonly string[]): EntryArgs | null {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      options: {
        tag: { type: "string", multiple: true },
        private: { type: "boolean" },
        public: { type: "boolean" },
        yes: { type: "boolean", short: "y", default: false },
      },
      strict: true,
      allowPositionals: true,
    });
    if (values.private && values.public) return null;
    return {
      positionals,
      tags: values.tag ? normalizeTags(values.tag) : undefined,
      private: values.private ? true : values.public ? false : undefined,
      yes: values.yes,
    };
  } catch {
    return null;
  }
}

function usage(s: Session): number {
  s.ctx.io.err(`Usage: ${JOURNAL_USAGE.join("\n       ")}`);
  return 1;
}

/** `saltus journal ...`. */
export async function journalCommand(s: Session, argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "list") return rest.length === 0 ? listEntries(s) : usage(s);
  if (sub === "edit") return editEntry(s, rest);
  if (sub === "rm") return removeEntry(s, rest);
  return writeEntry(s, sub === "add" ? rest : argv);
}

async function writeEntry(s: Session, argv: readonly string[]): Promise<number> {
  const { io, deps } = s.ctx;
  const args = parseEntryArgs(argv);
  if (!args || args.yes || args.private === false) return usage(s);
  const text = args.positionals.join(" ").trim();
  if (!text) return usage(s);
  const tags = args.tags ?? [];
  const problem = checkEntry(text, tags);
  if (problem) {
    io.err(problem);
    return 1;
  }
  const state = await loadState(s);
  if (!state) return 1;
  const credentials = await credentialsForApi(s.ctx);
  if (credentials && state.account_id && credentials.account_id !== state.account_id) {
    io.err("This CLI profile has work saved for a different Saltus account. Sign in to the original account.");
    return 1;
  }
  const here = await repoHere(state, deps.cwd ? deps.cwd() : process.cwd());
  const draft: JournalDraft = {
    client_id: randomUUID(),
    text,
    written_at: isoWithOffset(deps.now()),
    ...(here ? { repo_key: here.repo.repo_key } : {}),
    ...(here?.branch && !here.repo.private ? { branch: here.branch } : {}), // never kept for a private repo
    ...(here?.lastSha ? { last_sha: here.lastSha } : {}),
    tags,
    private: args.private === true,
  };
  // Saved locally first, so nothing is lost if Saltus can't be reached.
  await updateState(s, (st) => {
    st.journal_queue.push(draft);
  });
  const where = here ? ` (${here.repo.label}${here.branch ? `, ${here.branch}` : ""})` : "";

  if (!credentials) {
    const background = await loadSyncCredential(deps.configDir, s.ctx.api.origin);
    if (state.auto_sync && background && background.account_id === state.account_id) {
      io.out(`Saved on this computer${where}. It will be sent on the next hourly sync.`);
      return 0;
    }
    io.out(`Saved on this computer${where}. It will be sent after you log in (saltus login) and sync.`);
    return 0;
  }
  let posted: Awaited<ReturnType<typeof postDraft>>;
  try {
    posted = await postDraft(s, credentials.key, draft);
  } catch (error) {
    if (error instanceof ApiError && error.kind !== "redirect") {
      io.out(`Saved on this computer${where}. You're offline, so it will be sent on the next sync.`);
      return 0;
    }
    throw error;
  }
  switch (posted.result) {
    case "sent": {
      await dropDraft(s, draft.client_id);
      const id = field(posted.res.data, "id");
      io.out(`Saved${where}.${typeof id === "string" || typeof id === "number" ? ` Id: ${clean(String(id), 64)}` : ""}`);
      return 0;
    }
    case "refused":
      await dropDraft(s, draft.client_id);
      io.err(`Saltus refused this entry: ${detailOf(posted.res) || "invalid entry"}`);
      return 1;
    case "unavailable":
      io.out(`Saved on this computer${where}. Journal sync isn't available yet; it will be sent later.`);
      return 0;
    case "rate-limited":
      io.out(`Saved on this computer${where}. Saltus is busy, so it will be sent on the next sync.`);
      return 0;
    case "failed":
      await reportFailure(s, posted.res);
      io.out("It is saved on this computer and will be sent on the next sync.");
      return 1;
  }
}

function entryId(entry: unknown): string | null {
  const id = field(entry, "id");
  const text = typeof id === "number" || typeof id === "string" ? String(id) : "";
  return ID.test(text) ? text : null;
}

function entryLine(id: string, writtenAt: string, tags: readonly string[], isPrivate: boolean, text: string, note = ""): string {
  const tagText = tags.length > 0 ? `  ${tags.map((t) => `#${clean(t, 30)}`).join(" ")}` : "";
  const lock = isPrivate ? "  (private)" : "";
  const when = localTime(writtenAt); // this computer's time zone, like saltus status
  return `${id.padEnd(10)}  ${when === "never" ? "".padEnd(16) : when}  ${clean(text, 70)}${tagText}${lock}${note}`;
}

async function listEntries(s: Session): Promise<number> {
  const { io, api } = s.ctx;
  const state = await loadState(s);
  if (!state) return 1;
  const queued = state.journal_queue;
  for (const d of [...queued].reverse()) {
    io.out(entryLine(LOCAL_PREFIX + d.client_id.slice(0, 8), d.written_at, d.tags, d.private, d.text, "  (not sent yet)"));
  }
  const key = await requireKey(s);
  if (!key) return queued.length > 0 ? 0 : 1;
  let res: ApiResponse;
  try {
    res = await api.request("GET", `${PATHS.journal}?limit=${LIST_LIMIT}`, { key, signal: s.signal });
  } catch (error) {
    if (error instanceof ApiError && error.kind !== "redirect") {
      io.err("Could not reach Saltus, so only entries not sent yet are shown.");
      return queued.length > 0 ? 0 : 1;
    }
    throw error;
  }
  if (res.status !== 200) {
    await reportFailure(s, res);
    return 1;
  }
  const entries = field(res.data, "entries");
  const list = Array.isArray(entries) ? entries : [];
  for (const e of list) {
    const id = entryId(e);
    if (!id) continue;
    const tags = field(e, "tags");
    io.out(
      entryLine(
        id,
        stringField(e, "written_at") ?? "",
        Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string") : [],
        field(e, "private") === true,
        stringField(e, "text") ?? "",
      ),
    );
  }
  if (list.length === 0 && queued.length === 0) io.out('No journal entries yet. Write one: saltus journal "Fixed the flaky test"');
  return 0;
}

/** A queued entry by its "local-xxxxxxxx" id. */
function findQueued(queue: readonly JournalDraft[], id: string): JournalDraft | undefined {
  if (!id.startsWith(LOCAL_PREFIX)) return undefined;
  const prefix = id.slice(LOCAL_PREFIX.length);
  const matches = queue.filter((d) => d.client_id.startsWith(prefix));
  return matches.length === 1 ? matches[0] : undefined;
}

async function editEntry(s: Session, argv: readonly string[]): Promise<number> {
  const { io, api } = s.ctx;
  const args = parseEntryArgs(argv);
  const [id, ...words] = args?.positionals ?? [];
  if (!args || !id || args.yes || !ID.test(id)) return usage(s);
  let text: string | undefined = words.join(" ").trim() || undefined;
  if (text === undefined && args.tags === undefined && args.private === undefined) {
    if (!s.canAsk) return usage(s);
    text = (await s.ask("New text: ")).trim() || undefined;
    if (text === undefined) {
      io.out("Nothing changed.");
      return 0;
    }
  }
  const problem = checkEntry(text ?? "x", args.tags ?? []);
  if (problem) {
    io.err(problem);
    return 1;
  }

  const state = await loadState(s);
  if (!state) return 1;
  const queued = findQueued(state.journal_queue, id);
  if (queued) {
    await updateState(s, (st) => {
      const d = st.journal_queue.find((q) => q.client_id === queued.client_id);
      if (!d) return;
      if (text !== undefined) d.text = text;
      if (args.tags !== undefined) d.tags = args.tags;
      if (args.private !== undefined) d.private = args.private;
    });
    io.out("Updated (not sent yet).");
    return 0;
  }
  if (id.startsWith(LOCAL_PREFIX)) {
    io.err(`No unsent entry ${id}. Run saltus journal list to see the ids.`);
    return 1;
  }
  const key = await requireKey(s);
  if (!key) return 1;
  const body = {
    ...(text !== undefined ? { text } : {}),
    ...(args.tags !== undefined ? { tags: args.tags } : {}),
    ...(args.private !== undefined ? { private: args.private } : {}),
  };
  const res = await api.request("PATCH", PATHS.journalEntry(id), { key, body, signal: s.signal });
  if (res.status === 200) {
    io.out("Updated.");
    return 0;
  }
  if (res.status === 404) io.err(`No journal entry ${id}. Run saltus journal list to see the ids.`);
  else await reportFailure(s, res);
  return 1;
}

async function removeEntry(s: Session, argv: readonly string[]): Promise<number> {
  const { io, api } = s.ctx;
  const args = parseEntryArgs(argv);
  const [id, ...extra] = args?.positionals ?? [];
  if (!args || !id || extra.length > 0 || args.tags !== undefined || args.private !== undefined || !ID.test(id)) return usage(s);
  if (!args.yes) {
    if (!s.canAsk) {
      io.err(`Nothing was deleted. To delete without a question, run: saltus journal rm ${id} --yes`);
      return 1;
    }
    if (!(await s.confirm(`Delete journal entry ${id}? (y/N) `, false))) {
      io.out("Nothing was deleted.");
      return 0;
    }
  }
  const state = await loadState(s);
  if (!state) return 1;
  const queued = findQueued(state.journal_queue, id);
  if (queued) {
    await dropDraft(s, queued.client_id);
    io.out("Deleted.");
    return 0;
  }
  if (id.startsWith(LOCAL_PREFIX)) {
    io.err(`No unsent entry ${id}. Run saltus journal list to see the ids.`);
    return 1;
  }
  const key = await requireKey(s);
  if (!key) return 1;
  const res = await api.request("DELETE", PATHS.journalEntry(id), { key, signal: s.signal });
  if (res.status === 200 || res.status === 204) {
    io.out("Deleted.");
    return 0;
  }
  if (res.status === 404) io.err(`No journal entry ${id}. Run saltus journal list to see the ids.`);
  else await reportFailure(s, res);
  return 1;
}
