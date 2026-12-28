import { INVITE_LINE } from "../invite.js";
import { detailText, field, numberField, stringField, type ApiResponse } from "../api/client.js";
import { credentialsForApi, httpProblem, loginFlow, MESSAGES, type AuthContext } from "../auth/commands.js";
import { APP_BASE_URL } from "../config.js";
import { WRAPPED_YEAR } from "./allowlist.js";
import { checkUpload, totalCommits, type WrappedUpload } from "./payload.js";
import { formatPreview, plural, PRIVACY_LINE } from "./summary.js";

export const WRAPPED_PATH = "/api/v1/cli/wrapped";
export const SHARE_PREFIX = `${APP_BASE_URL}/wrapped/`;

export const WRAPPED_MESSAGES = {
  unavailable: "Saltus Wrapped isn't available yet.",
  rateLimited: "You've hit today's upload limit. Try again tomorrow.",
  rejected: (code: string) =>
    `Saltus couldn't accept this upload (code: ${code}). Please report it at support@saltusco.com.`,
  badLink:
    `Your Wrapped was saved, but Saltus sent an unexpected link, so the CLI did not show or open it. ` +
    `Find your card at ${APP_BASE_URL}.`,
  privacy: PRIVACY_LINE,
  deleted: "Deleted.",
  noCard: `You don't have a ${WRAPPED_YEAR} Wrapped.`,
} as const;

/** What the upload and delete flows need from the command. */
export interface Session {
  readonly ctx: AuthContext;
  readonly signal: AbortSignal;
  /** --yes: answer yes to every question except opening the browser. */
  readonly yes: boolean;
  ask?: (question: string) => Promise<string>;
  releaseInput?: () => void;
  onPublished?: (owner: string | undefined) => Promise<void>;
  /** Commits from GitHub noreply addresses that count only after a GitHub sign-in. */
  pendingGithub?: number;
  /** Asks a yes/no question; an empty answer means `defaultYes`. Only called when interactive. */
  readonly confirm: (question: string, defaultYes: boolean) => Promise<boolean>;
}

/** A share link we are willing to print or open: our own web app, /wrapped/<token>, nothing else. */
export function isShareUrl(url: string): boolean {
  return url.startsWith(SHARE_PREFIX) && /^[A-Za-z0-9_-]{1,64}$/.test(url.slice(SHARE_PREFIX.length));
}

/** A checked share link with `?v=<time>` added, so a browser fetches the card again instead of showing a cached one. */
export function cacheBusted(shareUrl: string, now: number): string {
  return `${shareUrl}?v=${Math.max(0, Math.trunc(now))}`;
}

/** Removes control characters (terminal escapes) from a server-provided string. */
function clean(text: string, max = 80): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, max);
}

function rejectionCode(data: unknown): string {
  const code = stringField(field(data, "detail"), "code") ?? "";
  return /^[a-z0-9_]{1,40}$/.test(code) ? code : "unknown";
}

/** Friendly message for a failed Wrapped request. 401 also removes the dead login. */
async function fail(s: Session, res: ApiResponse): Promise<number> {
  const { io, store } = s.ctx;
  if (res.status === 401) {
    await store.clear();
    io.err(MESSAGES.loginRevoked);
  } else if (res.status === 403) io.err(MESSAGES.forbidden);
  else if (res.status === 404 || res.status === 503) io.err(WRAPPED_MESSAGES.unavailable);
  else if (res.status === 413 || res.status === 422) io.err(WRAPPED_MESSAGES.rejected(rejectionCode(res.data)));
  else if (res.status === 429) io.err(WRAPPED_MESSAGES.rateLimited);
  else io.err(httpProblem(res.status, detailText(res.data)));
  return 1;
}

/** Steps after the teaser: confirm, log in if needed, warn about a replace, preview, upload, show and open the link. */
export async function uploadFlow(s: Session, publicCard: (key: string) => Promise<WrappedUpload | null>, rerun: string): Promise<number> {
  const { io, api, deps } = s.ctx;
  io.out("");
  if (!s.yes) {
    if (!io.interactive) {
      io.out("Nothing was uploaded. To create your full card, run this again with --yes:");
      io.out(`  ${rerun}`);
      return 0;
    }
    if (!(await s.confirm("Get your full card? (Y/n) ", true))) return 0;
  }

  let credentials = await credentialsForApi(s.ctx);
  const signedInAtStart = Boolean(credentials);
  if (!credentials) {
    if (!io.interactive || s.yes || !s.ask) {
      io.err("Sign in with saltus login --email or create an account with saltus login --signup first.");
      return 1;
    }
    io.out("Your full card is free. Choose how to continue.");
    const github = s.pendingGithub ? ` (also counts your ${plural(s.pendingGithub, "noreply commit")})` : "";
    io.out(`1. Create a free account here\n2. Sign in by email here\n3. Sign in with Google\n4. Sign in with GitHub${github}`);
    const choice = (await s.ask("Choose 1–4, or press Enter to cancel: ")).trim();
    if (!["1","2","3","4"].includes(choice)) { io.out("Nothing uploaded."); return 0; }
    s.releaseInput?.();
    const code = await loginFlow(s.ctx, { force: false, name: undefined, signup: choice === "1", email: choice === "2", provider: choice === "3" ? "google" : choice === "4" ? "github" : undefined }, s.signal);
    if (code !== 0) return code;
    credentials = await credentialsForApi(s.ctx);
    if (!credentials) {
      io.err(MESSAGES.notLoggedIn);
      return 1;
    }
    io.out("");
  }
  const key = credentials.key;

  const upload = await publicCard(key);
  if (!upload) return 1;
  const total = totalCommits(upload);
  const existing = await api.request("GET", WRAPPED_PATH, { key, signal: s.signal });
  const replacing = existing.status === 200;
  if (replacing) {
    const before = numberField(field(field(existing.data, "card"), "stats"), "total_commits");
    const count = before === undefined ? "" : ` (${plural(before, "commit")})`;
    io.out(
      `You already have a ${WRAPPED_YEAR} Wrapped${count}. ` +
        `Uploading will replace it with this one (${plural(total, "commit")}).`,
    );
    if (!s.yes && !(await s.confirm("Continue? (y/N) ", false))) return 0;
  } else if (existing.status !== 404) {
    return fail(s, existing);
  }

  io.out(formatPreview(upload));
  io.out(WRAPPED_MESSAGES.privacy);
  if (!s.yes && !(await s.confirm("Upload? (Y/n) ", true))) return 0;

  const problem = checkUpload(upload, WRAPPED_YEAR);
  if (problem) {
    io.err(WRAPPED_MESSAGES.rejected(problem));
    return 1;
  }

  const res = await api.request("POST", WRAPPED_PATH, { key, body: upload, signal: s.signal });
  if (res.status !== 200 && res.status !== 201) return fail(s, res);

  const url = stringField(res.data, "share_url") ?? "";
  const persona = clean(stringField(field(res.data, "card"), "persona") ?? "");
  io.out("");
  if (persona) io.out(`Your ${WRAPPED_YEAR} persona: ${persona}`);
  if (!isShareUrl(url)) {
    io.err(WRAPPED_MESSAGES.badLink);
    return 1;
  }
  io.out(`Your card: ${url}`);
  if (field(res.data, "created") === true) io.out("We also emailed you the link.");

  // --yes never opens a browser on its own; it only skips the questions before the upload.
  if (io.interactive && !s.yes && (await s.confirm(signedInAtStart ? "Open in your browser? (Y/n) " : "Open in your browser? (y/N) ", signedInAtStart))) {
    // A replaced card keeps its link, so the browser may still have the old one cached.
    const opened = await deps.openUrl(replacing ? cacheBusted(url, deps.now()) : url);
    if (!opened) io.out("Could not open your browser. Use the link above.");
  }
  await s.onPublished?.(credentials.account_id);
  if (io.interactive) {
    io.out("");
    io.out("Your year is done. Your next one can write itself. Sign up for Saltus Pro to keep a weekly, monthly, quarterly and annual journal of your work, ready for 1:1s, performance reviews, client updates or just showing off.");
    io.out("Get Pro: https://saltusco.com/pricing");
    if (signedInAtStart) {   // Someone who has only just joined isn't asked to invite people.
      io.out("");
      io.out(INVITE_LINE);
    }
  }
  return 0;
}

/** `saltus wrapped --delete`. */
export async function deleteFlow(s: Session): Promise<number> {
  const { io, api } = s.ctx;
  const credentials = await credentialsForApi(s.ctx);
  if (!credentials) {
    io.err(MESSAGES.notLoggedIn);
    return 1;
  }
  if (!s.yes) {
    if (!io.interactive) {
      io.err("Nothing was deleted. To delete without a question, run: saltus wrapped --delete --yes");
      return 1;
    }
    if (!(await s.confirm(`Delete your ${WRAPPED_YEAR} Wrapped? The link will stop working. (y/N) `, false))) {
      io.out("Nothing was deleted.");
      return 0;
    }
  }
  const res = await api.request("DELETE", WRAPPED_PATH, { key: credentials.key, signal: s.signal });
  if (res.status === 204 || res.status === 200) {
    io.out(WRAPPED_MESSAGES.deleted);
    return 0;
  }
  if (res.status === 404) {
    io.out(WRAPPED_MESSAGES.noCard);
    return 0;
  }
  return fail(s, res);
}
