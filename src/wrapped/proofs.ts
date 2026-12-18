import { detailText, field, stringField, type ApiResponse } from "../api/client.js";
import type { Io } from "../io.js";
import { EMAIL_PATTERN } from "./authors.js";

/**
 * Wrapped: prove each ticked email BEFORE the preview, so the preview only
 * counts commits the card will count. Works without an account: the server
 * emails a 6-digit code and remembers the proof in a short-lived session.
 * After sign-in the CLI claims the session, and the proven emails become
 * verified commit emails on the account (same rules as the website: one
 * verified owner per address, at most 10 per account).
 *
 * GitHub noreply addresses can't receive a code; they count once the GitHub
 * account is linked (signing in with GitHub links it).
 */
export const PROOFS_PATH = "/api/v1/cli/wrapped/proofs";

export const PROOF_MESSAGES = {
  intro: "Saltus counts only emails you can prove are yours.",
  sent: (email: string) => `We emailed a code to ${email}.`,
  ask: (email: string) => `Code for ${email} (Enter to skip, r to resend): `,
  proven: (email: string) => `  Confirmed: ${email}`,
  skipped: (email: string) => `  Skipped ${email}: its commits won't count.`,
  wrong: "That code didn't work. Check the latest email and try again.",
  locked: "Too many wrong codes for this address. Type r for a new code, or Enter to skip.",
  noreply: (email: string) =>
    `  ${email} is a GitHub noreply address, so it can't get a code. Its commits count if you sign in with GitHub when you publish.`,
  unavailable: "Email confirmation isn't available right now, so emails will be checked when you sign in instead.",
} as const;

const CODE_PATTERN = /^\d{6}$/;
const SESSION_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface ProofApi {
  request(method: "GET" | "POST", path: string, options: { key?: string; body?: unknown; signal?: AbortSignal }): Promise<ApiResponse>;
}

export interface ProofContext {
  readonly io: Io;
  readonly api: ProofApi;
  readonly signal: AbortSignal;
  readonly ask: (question: string) => Promise<string>;
}

export interface Proofs {
  /** Emails proven by a code in this run, or already verified on the signed-in account. */
  readonly proven: Set<string>;
  /** GitHub noreply addresses that count only after a GitHub sign-in. */
  readonly github: Set<string>;
  /** The proof session to claim after sign-in (undefined if no code was confirmed). */
  readonly session: string | undefined;
  /** True when the server has no proof endpoints: fall back to checking at sign-in. */
  readonly unavailable: boolean;
}

/** A GitHub noreply address (name@users.noreply.github.com or 123+name@…). */
export function isNoreply(email: string): boolean {
  return email.toLowerCase().endsWith("@users.noreply.github.com");
}

/** The login (and id, if present) a noreply address stands for; null for other addresses. */
export function noreplyParts(email: string): { id: string | null; login: string } | null {
  const m = /^(?:(\d+)\+)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)@users\.noreply\.github\.com$/i.exec(email.trim());
  if (!m || !m[2]) return null;
  return { id: m[1] ?? null, login: m[2].toLowerCase() };
}

/**
 * True when `email` is one of `verified`. A noreply address also matches the
 * other form of the same GitHub account ("123+ada@…" and "ada@…"), because
 * Saltus lists only one form but commits may use either.
 */
export function isVerified(email: string, verified: ReadonlySet<string>, github?: GithubAccount | null): boolean {
  const lc = email.toLowerCase();
  if (verified.has(lc)) return true;
  const mine = noreplyParts(lc);
  if (!mine) return false;
  // The account's linked GitHub, as the server matches it: by id when both
  // ids are known, else by login.
  if (github && (github.id !== null || github.login !== null)) {
    if (mine.id !== null && github.id !== null) {
      if (mine.id === github.id) return true;
    } else if (github.login !== null && mine.login === github.login) return true;
  }
  for (const v of verified) {
    const other = noreplyParts(v);
    if (!other) continue;
    if (mine.id && other.id) {
      if (mine.id === other.id) return true;
    } else if (mine.login === other.login) return true;
  }
  return false;
}

/** The GitHub account linked to the Saltus account (from GET /api/v1/cli/emails). */
export interface GithubAccount {
  readonly id: string | null;
  readonly login: string | null;
}

/** The linked GitHub account from GET /api/v1/cli/emails; null when none (or an older server). */
export function githubFrom(res: ApiResponse): GithubAccount | null {
  if (res.status !== 200) return null;
  const g = field(res.data, "github");
  if (typeof g !== "object" || g === null) return null;
  const rawId = field(g, "id");
  const id = typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0 ? String(rawId)
    : typeof rawId === "string" && /^\d{1,20}$/.test(rawId) ? rawId : null;
  const rawLogin = stringField(g, "login");
  const login = rawLogin && /^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(rawLogin) ? rawLogin.toLowerCase() : null;
  return id || login ? { id, login } : null;
}

/** The account's verified emails from GET /api/v1/cli/emails, or null if it couldn't be read. */
export function verifiedFrom(res: ApiResponse): Set<string> | null {
  if (res.status !== 200) return null;
  const list = field(res.data, "emails");
  if (!Array.isArray(list)) return null;
  const out = new Set<string>();
  for (const entry of list) {
    const email = stringField(entry, "email");
    if (email && field(entry, "verified") === true) out.add(email.toLowerCase());
  }
  return out;
}

function detail(res: ApiResponse): string {
  return detailText(res.data) || `Saltus answered ${res.status}.`;
}

type Sent = { kind: "sent"; session: string } | { kind: "proven"; session: string } | { kind: "skip"; message: string } | { kind: "unavailable" };

async function send(c: ProofContext, email: string, session: string | undefined): Promise<Sent> {
  const res = await c.api.request("POST", `${PROOFS_PATH}/start`, {
    body: session ? { email, session } : { email },
    signal: c.signal,
  });
  if (res.status === 404 || res.status === 503) return { kind: "unavailable" };
  if (res.status !== 200) return { kind: "skip", message: detail(res) };
  const token = stringField(res.data, "session") ?? "";
  if (!SESSION_PATTERN.test(token)) return { kind: "unavailable" };
  return stringField(res.data, "status") === "verified" ? { kind: "proven", session: token } : { kind: "sent", session: token };
}

/**
 * Proves each ticked email that isn't verified yet: one code each, typed here.
 * `alreadyVerified` is the signed-in account's verified list (empty when signed out).
 */
export async function proveEmails(
  c: ProofContext,
  ticked: readonly string[],
  alreadyVerified: ReadonlySet<string>,
  linked: GithubAccount | null = null,
): Promise<Proofs> {
  const proven = new Set<string>();
  const github = new Set<string>();
  let session: string | undefined;
  let confirmed = false;
  const todo: string[] = [];
  for (const raw of ticked) {
    const email = raw.toLowerCase();
    if (isVerified(email, alreadyVerified, linked)) proven.add(email);
    else if (isNoreply(email)) github.add(email);
    else if (EMAIL_PATTERN.test(email)) todo.push(email);
  }
  if (todo.length === 0 && github.size === 0) return { proven, github, session, unavailable: false };

  c.io.out("");
  c.io.out(PROOF_MESSAGES.intro);
  for (const email of github) c.io.out(PROOF_MESSAGES.noreply(email));

  for (const email of todo) {
    let sent = await send(c, email, session);
    if (sent.kind === "unavailable") {
      c.io.err(PROOF_MESSAGES.unavailable);
      for (const e of todo) proven.add(e);
      return { proven, github, session: confirmed ? session : undefined, unavailable: true };
    }
    if (sent.kind === "skip") {
      c.io.err(`  ${email}: ${sent.message}`);
      c.io.out(PROOF_MESSAGES.skipped(email));
      continue;
    }
    session = sent.session;
    if (sent.kind === "proven") {
      proven.add(email);
      confirmed = true;
      c.io.out(PROOF_MESSAGES.proven(email));
      continue;
    }
    c.io.out(PROOF_MESSAGES.sent(email));
    for (;;) {
      const answer = (await c.ask(PROOF_MESSAGES.ask(email))).trim().toLowerCase();
      if (answer === "") {
        c.io.out(PROOF_MESSAGES.skipped(email));
        break;
      }
      if (answer === "r") {
        sent = await send(c, email, session);
        if (sent.kind === "sent") c.io.out(PROOF_MESSAGES.sent(email));
        else if (sent.kind === "proven") { proven.add(email); confirmed = true; c.io.out(PROOF_MESSAGES.proven(email)); break; }
        else if (sent.kind === "skip") c.io.err(sent.message);
        else c.io.err(PROOF_MESSAGES.unavailable);
        continue;
      }
      const code = answer.replace(/\s+/g, "");
      if (!CODE_PATTERN.test(code)) {
        c.io.err("Enter the 6-digit code from the email.");
        continue;
      }
      const res = await c.api.request("POST", `${PROOFS_PATH}/confirm`, { body: { session, email, code }, signal: c.signal });
      if (res.status === 200 && field(res.data, "verified") === true) {
        proven.add(email);
        confirmed = true;
        c.io.out(PROOF_MESSAGES.proven(email));
        break;
      }
      if (res.status === 429) c.io.err(PROOF_MESSAGES.locked);
      else if (res.status === 400) c.io.err(PROOF_MESSAGES.wrong);
      else c.io.err(detail(res));
    }
  }
  return { proven, github, session: confirmed ? session : undefined, unavailable: false };
}

/**
 * What changed between the preview and the card, one line per email, so a
 * user sees exactly why each number moved (or that it didn't). Empty when
 * nothing changed. `previewEmails`/`cardEmails` are the author email of each
 * commit counted in the preview and in the card.
 */
export function cardChanges(
  previewEmails: readonly string[],
  cardEmails: readonly string[],
  claim: ClaimResult,
  pendingGithub: number,
): string[] {
  const tally = (list: readonly string[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const e of list) {
      const key = isNoreply(e) ? "noreply" : e;
      m.set(key, (m.get(key) ?? 0) + 1);
    }
    return m;
  };
  const before = tally(previewEmails);
  const after = tally(cardEmails);
  const lines: string[] = [];
  for (const [email, n] of before) {
    const lost = n - (after.get(email) ?? 0);
    if (lost <= 0) continue;
    const reason = claim.conflicts.includes(email) ? "already verified on another Saltus account"
      : claim.overLimit.includes(email) ? "not added, your account already has 10 verified commit emails"
      : "not verified on this account";
    lines.push(`  - ${lost} from ${email}: ${reason}`);
  }
  for (const [email, n] of after) {
    const gained = n - (before.get(email) ?? 0);
    if (gained <= 0) continue;
    lines.push(email === "noreply"
      ? `  + ${gained} from your GitHub noreply address, confirmed by your linked GitHub`
      : `  + ${gained} from ${email}, already verified on your account`);
  }
  const noreplyCounted = after.get("noreply") ?? 0;
  if (pendingGithub > 0 && noreplyCounted === 0) {
    lines.push(`  ${pendingGithub} from your GitHub noreply address not counted: this Saltus account isn't linked to that GitHub. Connect GitHub at saltusco.com, then run saltus wrapped again.`);
  }
  if (lines.length === 0) return [];
  const total = cardEmails.length;
  const head = total === previewEmails.length
    ? `Your card: ${total.toLocaleString("en-US")} commits, the same as the preview.`
    : `Your card: ${total.toLocaleString("en-US")} commits (the preview showed ${previewEmails.length.toLocaleString("en-US")}).`;
  return [head, ...lines];
}

export interface ClaimResult {
  readonly conflicts: readonly string[];
  readonly overLimit: readonly string[];
}

/** After sign-in: attach the session's proven emails to the account. Never throws on a refusal. */
export async function claimProofs(c: Omit<ProofContext, "ask">, key: string, session: string): Promise<ClaimResult> {
  const res = await c.api.request("POST", `${PROOFS_PATH}/claim`, { key, body: { session }, signal: c.signal });
  if (res.status !== 200) return { conflicts: [], overLimit: [] };
  const list = (name: string): string[] => {
    const v = field(res.data, name);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase()) : [];
  };
  return { conflicts: list("conflicts"), overLimit: list("over_limit") };
}
