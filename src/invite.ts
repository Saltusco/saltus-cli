import { field, numberField, stringField } from "./api/client.js";
import { APP_BASE_URL } from "./config.js";
import { reportFailure, requireKey, type Session } from "./sync/session.js";

const CODE = /^[0-9a-f]{32}$/;

/** Shown after a report or a Wrapped card is ready, never on every command. */
export const INVITE_LINE =
  "Know a developer who'd need this? Refer them, and if they become a Pro user, you get a free month of Saltus Pro. Run: saltus invite";

/** The code in an invite link, or a bare code; null for anything else. */
export function inviteCode(text: string): string | null {
  const value = text.trim();
  if (CODE.test(value)) return value;
  try {
    const url = new URL(value);
    const code = url.searchParams.get("ref") ?? "";
    return url.origin === APP_BASE_URL && CODE.test(code) ? code : null;
  } catch {
    return null;
  }
}

/** `saltus invite`: your link, and what it has earned. */
export async function inviteCommand(s: Session): Promise<number> {
  const { io, api } = s.ctx;
  const key = await requireKey(s);
  if (!key) return 1;
  const res = await api.request("GET", "/api/v1/cli/invite", { key, signal: s.signal });
  const code = stringField(res.data, "code") ?? "";
  if (res.status === 404 || (res.status === 200 && !CODE.test(code))) {
    io.err("Invites aren't available right now. Please try again later.");
    return 1;
  }
  if (res.status !== 200) {
    await reportFailure(s, res);
    return 1;
  }
  const count = (name: string): number => numberField(res.data, name) ?? 0;
  io.out("When a friend you invite pays for their first plan, you get a free month of Saltus Pro.");
  io.out("");
  io.out("Your invite link:");
  io.out(`${APP_BASE_URL}/signup?ref=${code}`);
  io.out("");
  io.out("If they prefer the terminal, they can run:");
  io.out(`saltus signup --invite ${code}`);
  io.out("");
  io.out(`Joined ${count("joined")} · Paid ${count("paid")} · Free months earned ${count("months")}`);
  if (field(res.data, "limit") !== undefined && count("this_year") >= count("limit")) {
    io.out("You've earned this year's maximum. New invites earn months again in January.");
  }
  io.out(`More details: ${APP_BASE_URL}/settings/profile`);
  return 0;
}
