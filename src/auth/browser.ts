import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { APP_BASE_URL } from "../config.js";
import type { AuthContext } from "./commands.js";

export async function browserLogin(ctx: AuthContext, provider: "google" | "github", signal: AbortSignal, invite?: string) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(32).toString("base64url");
  const server = createServer();
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") return;
    const host = "127.0.0.1:" + address.port;
    const received = new Promise<string | undefined>(resolve => {
      if (timeout.aborted) return resolve(undefined);
      timeout.addEventListener("abort", () => resolve(undefined), { once: true });
      server.on("request", (req, res) => {
        const u = new URL("http://" + host + (req.url?.startsWith("/") ? req.url : "/invalid"));
        const ticket = u.searchParams.get("ticket") ?? "";
        if (req.method !== "GET" || req.headers.host !== host || u.pathname !== "/saltus" ||
            u.searchParams.get("state") !== state || !/^[\w-]{43}$/.test(ticket)) {
          res.writeHead(400).end("Invalid sign-in request.");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
        res.end("Return to your Saltus terminal to finish signing in.");
        resolve(ticket);
      });
    });
    const link = APP_BASE_URL + "/cli/signin#" + new URLSearchParams({provider, state, challenge, port: String(address.port), ...(invite ? { ref: invite } : {})});
    ctx.io.out("Continue with " + (provider === "google" ? "Google" : "GitHub") + " in your browser. Press Ctrl+C to cancel.");
    if (!(await ctx.deps.openUrl(link).catch(() => false))) ctx.io.out("Open on this computer: " + link);
    const ticket = await received;
    if (ticket) return { ticket, verifier };
    ctx.io.err("Sign-in cancelled or expired. Run saltus login to try again.");
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
