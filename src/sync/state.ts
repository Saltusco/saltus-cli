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
/** A lock older than this is from a sync that died; it is taken over. */
export const LOCK_STALE_MS = 10 * 60_000;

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
  repos: RepoState[];
  /** Commit emails the user picked and verified. Commits by any other email are never sent. */
  emails: string[];
  paused: boolean;
  /** Answer to "Sync automatically every hour?"; null if never asked. */
  auto_sync: boolean | null;
  /** Last sync that reached Saltus (ISO). */
  last_sync_at: string | null;
  /** Last time a sync started or a background sync was launched (ISO). */
  last_attempt_at: string | null;
  /** After a 429, no sync is tried before this time (ISO). */
  rate_limited_until: string | null;
  /** Journal entries written here but not yet accepted by Saltus (the offline queue). */
  journal_queue: JournalDraft[];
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
    repos,
    emails: strings(raw.emails),
    paused: raw.paused === true,
    auto_sync: typeof raw.auto_sync === "boolean" ? raw.auto_sync : null,
    last_sync_at: optionalIso(raw.last_sync_at),
    last_attempt_at: optionalIso(raw.last_attempt_at),
    rate_limited_until: optionalIso(raw.rate_limited_until),
    journal_queue: drafts,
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
    const posix = this.platform !== "win32";
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    if (posix) await chmod(this.dir, 0o700);
    const temp = path.join(this.dir, `.sync-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
    await writeFile(temp, JSON.stringify(state) + "\n", { mode: 0o600, flag: "wx" });
    try {
      if (posix) await chmod(temp, 0o600);
      else await restrictWindowsFile(temp); // best effort, as for credentials.json
      await renameWithRetry(temp, this.file);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }

  /**
   * Re-reads the file, applies `change` and writes it back, so two CLI processes
   * (for example a background sync and `saltus journal`) don't overwrite each other's work.
   */
  async update(apiBaseUrl: string, change: (state: SyncState) => void): Promise<SyncState> {
    const loaded = await this.load(apiBaseUrl);
    const state = loaded.kind === "ok" ? loaded.state : emptyState(apiBaseUrl);
    change(state);
    await this.save(state);
    return state;
  }

  async clear(): Promise<void> {
    await rm(this.file, { force: true });
  }

  /** Takes the sync lock; false if another sync holds it. */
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
          const age = now - (await stat(file)).mtimeMs;
          if (age < LOCK_STALE_MS) return false;
          await rm(file, { force: true });
        } catch {
          // the lock vanished between the two calls: try again
        }
      }
    }
    return false;
  }

  async unlock(): Promise<void> {
    await rm(path.join(this.dir, LOCK_FILE), { force: true });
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
