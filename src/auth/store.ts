import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface Credentials {
  readonly key: string;
  readonly key_prefix: string;
  /** The API this key belongs to. A key is only ever sent to this origin. */
  readonly api_base_url: string;
  readonly created_at: string;
  readonly account_id?: string;
  readonly background_sync_available?: boolean;
}

export const CREDENTIALS_FILE = "credentials.json";

/** The per-user config folder for the CLI on each platform. */
export function configDirFor(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  if (platform === "win32") {
    return path.win32.join(env.APPDATA || path.win32.join(home, "AppData", "Roaming"), "saltus");
  }
  if (platform === "darwin") return path.posix.join(home, "Library", "Application Support", "saltus");
  const xdg = env.XDG_CONFIG_HOME;
  return path.posix.join(xdg && path.posix.isAbsolute(xdg) ? xdg : path.posix.join(home, ".config"), "saltus");
}

export function defaultConfigDir(): string {
  return configDirFor(process.platform, process.env, os.homedir());
}

/** Shows a key safely: its prefix followed by "…". Never the full key. */
export function maskKey(credentials: Pick<Credentials, "key" | "key_prefix">): string {
  const { key, key_prefix: prefix } = credentials;
  const safePrefix =
    prefix && key.startsWith(prefix) && prefix.length <= Math.min(16, key.length - 8) ? prefix : key.slice(0, 8);
  return `${safePrefix}…`;
}

function isCredentials(value: unknown): value is Credentials {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.key === "string" && v.key.length > 0 &&
    typeof v.key_prefix === "string" &&
    typeof v.api_base_url === "string" &&
    typeof v.created_at === "string"
  );
}

/** Limits a file to the current Windows user: removes inherited access and grants only this user. */
export function restrictWindowsFile(file: string): Promise<boolean> {
  const user = os.userInfo().username;
  const principal = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user;
  const icacls = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
  return new Promise((resolve) => {
    execFile(
      icacls,
      [file, "/inheritance:r", "/grant:r", `${principal}:F`],
      { timeout: 10_000, windowsHide: true },
      (error) => resolve(!error),
    );
  });
}

export interface SaveResult {
  /** Set if owner-only permissions could not be applied. */
  readonly warning?: string;
}

/** Stores CLI credentials in one JSON file, readable only by the current user. */
export class CredentialStore {
  constructor(
    readonly dir: string = defaultConfigDir(),
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly filename: string = CREDENTIALS_FILE,
  ) {}

  get file(): string {
    return path.join(this.dir, this.filename);
  }

  async load(): Promise<Credentials | null> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.file, "utf8"));
      return isCredentials(parsed) ? parsed : null;
    } catch {
      return null; // missing or unreadable: not logged in
    }
  }

  async save(credentials: Credentials): Promise<SaveResult> {
    const posix = this.platform !== "win32";
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    if (posix) await chmod(this.dir, 0o700);

    // Write a private temp file, lock it down, then move it into place,
    // so the credentials file never exists with looser permissions.
    const temp = path.join(this.dir, `.${this.filename}-${process.pid}-${Date.now()}.tmp`);
    await writeFile(temp, JSON.stringify(credentials, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    let warning: string | undefined;
    try {
      if (posix) {
        await chmod(temp, 0o600);
      } else if (!(await restrictWindowsFile(temp))) {
        warning =
          "Warning: could not restrict the credentials file to your Windows user (icacls failed). " +
          "It is still stored inside your user profile.";
      }
      await rename(temp, this.file);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
    return warning ? { warning } : {};
  }

  async clear(): Promise<void> {
    await rm(this.file, { force: true });
  }
}

export function syncCredentialStore(dir: string): CredentialStore {
  return new CredentialStore(dir, process.platform, "sync-credentials.json");
}

export async function loadSyncCredential(dir: string, origin: string): Promise<Credentials | null> {
  const saved = await syncCredentialStore(dir).load();
  return saved?.api_base_url === origin && saved.key.startsWith("slt_sync_") && saved.account_id ? saved : null;
}
