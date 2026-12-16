import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { restrictWindowsFile } from "../auth/store.js";

/**
 * Local sync state: one JSON file next to credentials.json. It holds folder paths,
 * which never leave this computer. Written atomically (temp file + rename) with the
 * same owner-only permissions as the credentials file.
 */
export const STATE_FILE = "sync.json";
export const LOCK_FILE = "sync.lock";
/** A lock older than this is taken over even if its process still seems to exist (a hung sync). */
export const LOCK_STALE_MS = 30 * 60_000;

export type Host = "github" | "gitlab" | "bitbucket" | "azure" | "other" | "none";
export const HOSTS: readonly Host[] = ["github", "gitlab", "bitbucket", "azure", "other", "none"];

export interface RepoState {
  /** 22-char random id, generated here. Identifies the repo to Saltus instead of its path or URL. */
  readonly repo_key: string;
  label: string;
  /** Absolute folder path. Local only: never sent. */
  readonly path: string;
  readonly host: Host;
  private: boolean;
  /** Commits authored on or after this date (YYYY-MM-DD, author's calendar) are synced. */
  readonly import_from: string;
  /** SHAs Saltus has (accepted or duplicate). Tracked by SHA, never by date. */
  sent: string[];
  /** SHAs the user chose not to import when connecting. */
  skipped: string[];
  /** SHAs Saltus rejected, with the reason (shown once, never retried). */
  rejected: Record<string, string>;
  /** Set once the user was told this repo's SHA-256 commits can't be synced. */
  sha256_noted?: true;
}

export interface JournalDraft {
  readonly client_id: string;
  text: string;
  readonly written_at: string;
  readonly repo_key?: string;
  readonly branch?: string;
  readonly last_sha?: string;
  tags: string[];
  private: boolean;
}

export interface SyncState {
  version: 1;
  /** The Saltus API these repos are registered with. */
  api_base_url: string;
  /** Background sync and queued work are bound to this account once authorised. */
  account_id?: string;
  repos: RepoState[];
  /** Commit emails the user picked and verified. Commits by any other email are never sent. */
  emails: string[];
  paused: boolean;
  /** Whether hourly sync is on (connect git turns it on; --schedule on/off changes it); null if never set. */
  auto_sync: boolean | null;
  /** Last sync that reached Saltus (ISO). */
  last_sync_at: string | null;
  /** Last time a sync started or a background sync was launched (ISO). */
  last_attempt_at: string | null;
  /** After a 429, no sync is tried before this time (ISO). */
  rate_limited_until: string | null;
  /** Journal entries written here but not yet accepted by Saltus (the offline queue). */
  journal_queue: JournalDraft[];
  /** Labels of repos removed on saltusco.com that haven't been mentioned yet (each is shown once). */
  removed_notices: string[];
}

export function emptyState(apiBaseUrl: string): SyncState {
  return {
    version: 1,
    api_base_url: apiBaseUrl,
    repos: [],
    emails: [],
    paused: false,
    auto_sync: null,
    last_sync_at: null,
    last_attempt_at: null,
    rate_limited_until: null,
    journal_queue: [],
    removed_notices: [],
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const optionalIso = (v: unknown): string | null => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : null);

function parseRepo(v: unknown): RepoState | null {
  if (!isObject(v)) return null;
  const { repo_key, label, path: p, host, import_from } = v;
  if (typeof repo_key !== "string" || typeof label !== "string" || typeof p !== "string") return null;
  if (typeof import_from !== "string" || !HOSTS.includes(host as Host)) return null;
  const rejected: Record<string, string> = {};
  if (isObject(v.rejected)) {
    for (const [sha, reason] of Object.entries(v.rejected)) if (typeof reason === "string") rejected[sha] = reason;
  }
  return {
    repo_key,
    label,
    path: p,
    host: host as Host,
    private: v.private === true,
    import_from,
    sent: strings(v.sent),
    skipped: strings(v.skipped),
    rejected,
    ...(v.sha256_noted === true ? { sha256_noted: true as const } : {}),
  };
}

function parseDraft(v: unknown): JournalDraft | null {
  if (!isObject(v) || typeof v.client_id !== "string" || typeof v.text !== "string" || typeof v.written_at !== "string") {
    return null;
  }
  return {
    client_id: v.client_id,
    text: v.text,
    written_at: v.written_at,
    ...(typeof v.repo_key === "string" ? { repo_key: v.repo_key } : {}),
    ...(typeof v.branch === "string" ? { branch: v.branch } : {}),
    ...(typeof v.last_sha === "string" ? { last_sha: v.last_sha } : {}),
    tags: strings(v.tags),
    private: v.private === true,
  };
}

/** Validates a parsed state file. Unknown or broken entries are dropped; a broken file is null. */
export function parseState(raw: unknown): SyncState | null {
  if (!isObject(raw) || raw.version !== 1 || typeof raw.api_base_url !== "string") return null;
  const repos = (Array.isArray(raw.repos) ? raw.repos : []).map(parseRepo).filter((r): r is RepoState => r !== null);
  const drafts = (Array.isArray(raw.journal_queue) ? raw.journal_queue : [])
    .map(parseDraft)
    .filter((d): d is JournalDraft => d !== null);
  return {
    version: 1,
    api_base_url: raw.api_base_url,
    ...(typeof raw.account_id === "string" && raw.account_id ? { account_id: raw.account_id } : {}),
    repos,
    emails: strings(raw.emails),
    paused: raw.paused === true,
    auto_sync: typeof raw.auto_sync === "boolean" ? raw.auto_sync : null,
    last_sync_at: optionalIso(raw.last_sync_at),
    last_attempt_at: optionalIso(raw.last_attempt_at),
    rate_limited_until: optionalIso(raw.rate_limited_until),
    journal_queue: drafts,
    removed_notices: strings(raw.removed_notices),
  };
}

export type LoadResult =
  | { readonly kind: "ok"; readonly state: SyncState }
  /** The file belongs to another Saltus API (SALTUS_API_URL changed). */
  | { readonly kind: "other-api"; readonly apiBaseUrl: string };

export class StateStore {
  constructor(
    readonly dir: string,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  get file(): string {
    return path.join(this.dir, STATE_FILE);
  }

  /** Reads the raw state, or null if there is none (or it is unreadable). */
  async read(): Promise<SyncState | null> {
    try {
      return parseState(JSON.parse(await readFile(this.file, "utf8")));
    } catch {
      return null;
    }
  }

  /** The state for `apiBaseUrl`; a fresh one if there is none yet. */
  async load(apiBaseUrl: string): Promise<LoadResult> {
    const state = await this.read();
    if (!state) return { kind: "ok", state: emptyState(apiBaseUrl) };
    if (state.api_base_url !== apiBaseUrl) return { kind: "other-api", apiBaseUrl: state.api_base_url };
    return { kind: "ok", state };
  }

  async save(state: SyncState): Promise<void> {
    await writePrivateFile(this.dir, STATE_FILE, JSON.stringify(state) + "\n", this.platform);
  }

  /**
   * Re-reads the file, applies `change` and writes it back, so two CLI processes
   * (for example a background sync and `saltus journal`) don't overwrite each other's work.
   */
  async update(apiBaseUrl: string, change: (state: SyncState) => void): Promise<SyncState> {
    const loaded = await this.load(apiBaseUrl);
    // Never overwrite settings that belong to another Saltus API.
    if (loaded.kind === "other-api") throw new Error(`Local sync settings belong to another Saltus API (${loaded.apiBaseUrl}).`);
    const state = loaded.state;
    change(state);
    await this.save(state);
    return state;
  }

  async clear(): Promise<void> {
    await rm(this.file, { force: true });
  }

  /** Takes the sync lock; false if another sync holds it. */
  /**
   * Takes the sync lock, so two syncs (scheduled, background or by hand) never overlap.
   * A lock is stale, and taken over, when the process that holds it is gone or it is
   * older than LOCK_STALE_MS. Returns false if another live sync holds it.
   */
  async lock(now: number): Promise<boolean> {
    const file = path.join(this.dir, LOCK_FILE);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await open(file, "wx", 0o600);
        await handle.writeFile(String(process.pid));
        await handle.close();
        return true;
      } catch {
        try {
          const holder = Number((await readFile(file, "utf8")).trim());
          const age = now - (await stat(file)).mtimeMs;
          if (age < LOCK_STALE_MS && isAlive(holder)) return false;
          await rm(file, { force: true });
        } catch {
          // the lock vanished between the two calls: try again
        }
      }
    }
    return false;
  }

  /** Releases the lock, but only if this process still holds it (it may have been taken over as stale). */
  async unlock(): Promise<void> {
    const file = path.join(this.dir, LOCK_FILE);
    try {
      if ((await readFile(file, "utf8")).trim() !== String(process.pid)) return;
    } catch {
      return;
    }
    await rm(file, { force: true });
  }
}

/** True if a process with this id is running (a lock written by it is still held). */
export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0); // signal 0: only checks that the process exists
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"; // exists, owned by someone else
  }
}

/**
 * Writes a file in the config folder atomically (temp file + rename) with owner-only
 * permissions, like credentials.json: 0600 in a 0700 folder, or restricted with icacls on Windows.
 */
export async function writePrivateFile(
  dir: string,
  name: string,
  content: string | Buffer,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const posix = platform !== "win32";
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (posix) await chmod(dir, 0o700);
  const temp = path.join(dir, `.${name}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
  await writeFile(temp, content, { mode: 0o600, flag: "wx" });
  try {
    if (posix) await chmod(temp, 0o600);
    else await restrictWindowsFile(temp); // best effort, as for credentials.json
    await renameWithRetry(temp, path.join(dir, name));
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Windows can briefly refuse to replace a file another process is reading. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

/** Finds a connected repo by label (exact, then case-insensitive). */
export function findRepo(state: SyncState, name: string): RepoState | undefined {
  return (
    state.repos.find((r) => r.label === name) ??
    state.repos.find((r) => r.label.toLowerCase() === name.toLowerCase())
  );
}
