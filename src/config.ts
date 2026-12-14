/**
 * Central configuration for the Saltus CLI. Every API request goes through
 * the base URL resolved here, so there is exactly one place to review.
 */

/** The production Saltus API. It may move to a custom domain later. */
export const API_BASE_URL = "https://saltus-py.vercel.app";

/** The Saltus web app, where you approve a login. */
export const APP_BASE_URL = "https://product.saltusco.com";

/** Optional override for testing against a preview backend. Must be https. */
export const API_URL_ENV = "SALTUS_API_URL";

export type ApiBase =
  | { readonly ok: true; readonly url: string; readonly nonDefault: boolean }
  | { readonly ok: false; readonly error: string };

/** Resolves the API base URL from the environment. Only https base URLs (no path, no credentials) are accepted. */
export function resolveApiBase(env: NodeJS.ProcessEnv): ApiBase {
  const raw = env[API_URL_ENV]?.trim();
  if (!raw) return { ok: true, url: API_BASE_URL, nonDefault: false };

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: `${API_URL_ENV} is not a valid URL.` };
  }
  if (url.protocol !== "https:") {
    return { ok: false, error: `${API_URL_ENV} must start with https://. Other schemes are rejected.` };
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    return { ok: false, error: `${API_URL_ENV} must be a plain base URL, like https://example.com.` };
  }
  return { ok: true, url: url.origin, nonDefault: url.origin !== API_BASE_URL };
}

/**
 * The page where you type the login code. Built locally; never taken from a server response.
 * The code is not put in the URL: the page asks for it, so a link alone can't approve a login.
 */
export const ACTIVATION_URL = `${APP_BASE_URL}/cli/activate`;
