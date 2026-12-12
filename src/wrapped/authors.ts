/** A commit author: lowercased email and how many of the year's commits they made. */
export interface AuthorCount {
  readonly email: string;
  readonly commits: number;
}

const BOT_MARKERS = ["[bot]", "dependabot", "github-actions", "renovate"];

/**
 * True for automation accounts: names or emails containing [bot], dependabot,
 * github-actions or renovate. This also covers GitHub's bot noreply addresses
 * (`123+name[bot]@users.noreply.github.com`); people's own noreply addresses are kept.
 */
export function isBot(name: string, email: string): boolean {
  const text = `${name}\n${email}`.toLowerCase();
  return BOT_MARKERS.some((marker) => text.includes(marker));
}

/** Distinct author emails with commit counts, most commits first (ties alphabetical). */
export function countAuthors(commits: readonly { readonly authorEmail: string }[]): AuthorCount[] {
  const counts = new Map<string, number>();
  for (const c of commits) counts.set(c.authorEmail, (counts.get(c.authorEmail) ?? 0) + 1);
  return [...counts]
    .map(([email, n]) => ({ email, commits: n }))
    .sort((a, b) => b.commits - a.commits || (a.email < b.email ? -1 : a.email > b.email ? 1 : 0));
}

export const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+$/;

/**
 * Parses a selection like "1,3", "2-4" or "1 2" into 0-based indexes.
 * Empty input (or "all") selects everything when `emptyMeansAll` is set.
 * Returns null if the input is invalid.
 */
export function parseSelection(input: string, count: number, emptyMeansAll: boolean): number[] | null {
  const text = input.trim().toLowerCase();
  if (text === "" || text === "all") {
    return emptyMeansAll || text === "all" ? Array.from({ length: count }, (_, i) => i) : null;
  }
  const picked = new Set<number>();
  for (const part of text.split(/[\s,]+/).filter(Boolean)) {
    const range = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!range) return null;
    const from = Number(range[1]);
    const to = Number(range[2] ?? range[1]);
    if (from < 1 || to > count || from > to) return null;
    for (let n = from; n <= to; n++) picked.add(n - 1);
  }
  return picked.size > 0 ? [...picked].sort((a, b) => a - b) : null;
}

/**
 * The "which commits are yours?" question, with an example that fits the list:
 * one email can only be ticked or unticked, two get "e.g. 2", three or more "e.g. 2 or 1,3".
 */
export function pickerQuestion(count: number, firstTicked: boolean): string {
  if (count === 0) return "Type an email to add, or press Enter to confirm: ";
  if (count === 1) return `Press Enter to confirm, or type 1 to ${firstTicked ? "untick" : "tick"} (or an email to add): `;
  const example = count === 2 ? "e.g. 2" : "e.g. 2 or 1,3";
  return `Type numbers to tick or untick (${example}), an email to add, or press Enter to confirm: `;
}

export type ToggleAnswer =
  | { readonly kind: "confirm" }
  | { readonly kind: "toggle"; readonly indexes: readonly number[] }
  | { readonly kind: "add"; readonly emails: readonly string[] }
  | { readonly kind: "invalid" };

/** Parses one answer in the "which commits are yours?" picker. */
export function parseToggleAnswer(input: string, count: number): ToggleAnswer {
  const text = input.trim();
  if (text === "") return { kind: "confirm" };
  const tokens = text.split(/[\s,]+/).filter(Boolean);
  if (tokens.every((t) => t.includes("@"))) {
    return tokens.every((t) => EMAIL_PATTERN.test(t))
      ? { kind: "add", emails: tokens.map((t) => t.toLowerCase()) }
      : { kind: "invalid" };
  }
  const indexes = parseSelection(text, count, false);
  return indexes ? { kind: "toggle", indexes } : { kind: "invalid" };
}
