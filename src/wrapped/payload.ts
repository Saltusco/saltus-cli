import type { FileChange } from "../git/log.js";
import {
  LANGUAGES,
  MAX_DAILY,
  MAX_LANGUAGE_FILES,
  MAX_LANGUAGES,
  MAX_LINES,
  MAX_REPOS,
  MAX_TOP_WORDS,
  MAX_TOTAL_COMMITS,
  SCHEMA_VERSION,
  STOP_WORDS,
  WORD_SET,
  type LanguageName,
} from "./allowlist.js";
import { isExcludedPath, languageOf } from "./languages.js";

/** Exactly what `POST /api/v1/cli/wrapped` receives: numbers and allowlisted names only. */
export interface WrappedUpload {
  readonly schema_version: 1;
  readonly year: number;
  /** Commits per day of the year, in the author's local calendar. */
  readonly daily: readonly number[];
  /** 7 rows (0 = Monday … 6 = Sunday) × 24 hours, author local time. */
  readonly hour_grid: readonly (readonly number[])[];
  readonly repos: number;
  readonly lines_added: number;
  readonly lines_removed: number;
  readonly languages: readonly { readonly name: LanguageName; readonly files: number }[];
  readonly top_words: readonly { readonly word: string; readonly count: number }[];
}

/** A commit the user chose as theirs. `repo` is a local index only, never sent. */
export interface PayloadCommit {
  readonly sha: string;
  readonly repo: number;
  readonly authorDate: string;
  readonly subject: string;
  readonly files: readonly FileChange[];
}

const DAY_MS = 86_400_000;

function dayNumber(date: string): number {
  return Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) / DAY_MS;
}

export function daysInYear(year: number): number {
  return dayNumber(`${year + 1}-01-01`) - dayNumber(`${year}-01-01`);
}

/** The date of a day index in the year, as YYYY-MM-DD. */
export function dateOfDay(year: number, index: number): string {
  return new Date((dayNumber(`${year}-01-01`) + index) * DAY_MS).toISOString().slice(0, 10);
}

/** 0 = Monday … 6 = Sunday. */
function weekdayOf(date: string): number {
  return (new Date(dayNumber(date) * DAY_MS).getUTCDay() + 6) % 7;
}

const CONVENTIONAL_PREFIX = /^[a-z]+(\([^)]*\))?!?:/i;

/**
 * The server's counting rule: the subject line, without a leading conventional-commit
 * prefix ("fix:", "feat(api):", "chore(deps)!:"), lowercased and split on anything
 * that is not a–z, keeping only allowlisted words that are not stop words.
 */
export function subjectWords(subject: string): string[] {
  const first = subject.split(/\r?\n/, 1)[0] ?? "";
  return first
    .trim()
    .replace(CONVENTIONAL_PREFIX, "")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((w) => w !== "" && !STOP_WORDS.has(w) && WORD_SET.has(w));
}

/**
 * Top words, count descending, ties alphabetical. A word counts once per commit,
 * so a count never exceeds the number of commits (the server requires 1..total).
 */
export function topWords(subjects: readonly string[], limit = MAX_TOP_WORDS): { word: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const subject of subjects) {
    for (const word of new Set(subjectWords(subject))) counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, limit)
    .map(([word, count]) => ({ word, count }));
}

/**
 * Builds the upload from your commits. Pure: no I/O, no clock, no machine timezone.
 * Keeps commits authored in `year` (author's local date), counts each SHA once,
 * and uses the author's own offset for day and hour. Merges are already skipped by the git reader.
 */
export function buildUpload(commits: readonly PayloadCommit[], year: number): WrappedUpload {
  const days = daysInYear(year);
  const daily = new Array<number>(days).fill(0);
  const grid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  const repos = new Set<number>();
  const languageFiles = new Map<LanguageName, number>();
  const subjects: string[] = [];
  const seen = new Set<string>();
  const jan1 = dayNumber(`${year}-01-01`);
  let added = 0;
  let removed = 0;

  for (const c of commits) {
    if (seen.has(c.sha)) continue;
    const date = c.authorDate.slice(0, 10);
    const hour = Number(c.authorDate.slice(11, 13));
    if (Number(date.slice(0, 4)) !== year || !(hour >= 0 && hour < 24)) continue;
    seen.add(c.sha);

    const day = dayNumber(date) - jan1;
    daily[day] = (daily[day] ?? 0) + 1;
    const row = grid[weekdayOf(date)];
    if (row) row[hour] = (row[hour] ?? 0) + 1;
    repos.add(c.repo);
    subjects.push(c.subject);

    for (const file of c.files) {
      if (isExcludedPath(file.path)) continue;
      added += file.added;
      removed += file.removed;
      const language = languageOf(file.path);
      if (language) languageFiles.set(language, (languageFiles.get(language) ?? 0) + 1);
    }
  }

  const languages = [...languageFiles]
    .sort((a, b) => b[1] - a[1] || LANGUAGES.indexOf(a[0]) - LANGUAGES.indexOf(b[0]))
    .slice(0, MAX_LANGUAGES)
    .map(([name, files]) => ({ name, files }));

  return {
    schema_version: SCHEMA_VERSION,
    year,
    daily,
    hour_grid: grid,
    repos: repos.size,
    lines_added: added,
    lines_removed: removed,
    languages,
    top_words: topWords(subjects),
  };
}

export function totalCommits(upload: WrappedUpload): number {
  return upload.daily.reduce((a, b) => a + b, 0);
}

/**
 * The server's own checks, run locally so a bad upload is never sent.
 * Returns the server's error code for the first rule broken, or null.
 */
export function checkUpload(u: WrappedUpload, year: number): string | null {
  const isCount = (n: number, max: number): boolean => Number.isInteger(n) && n >= 0 && n <= max;
  if (u.year !== year) return "wrong_year";
  if (u.daily.length !== daysInYear(year)) return "daily_length";
  if (!u.daily.every((n) => isCount(n, MAX_DAILY))) return "invalid_upload";
  if (u.hour_grid.length !== 7 || !u.hour_grid.every((r) => r.length === 24 && r.every((n) => isCount(n, MAX_TOTAL_COMMITS)))) {
    return "invalid_upload";
  }
  if (!Number.isInteger(u.repos) || u.repos < 1 || u.repos > MAX_REPOS) return "invalid_upload";
  if (!isCount(u.lines_added, MAX_LINES) || !isCount(u.lines_removed, MAX_LINES)) return "invalid_upload";
  if (u.languages.length > MAX_LANGUAGES || !u.languages.every((l) => isCount(l.files, MAX_LANGUAGE_FILES))) {
    return "invalid_upload";
  }
  if (u.top_words.length > MAX_TOP_WORDS) return "invalid_upload";
  const total = totalCommits(u);
  if (u.hour_grid.flat().reduce((a, b) => a + b, 0) !== total) return "sum_mismatch";
  if (total < 1 || total > MAX_TOTAL_COMMITS) return "total_out_of_range";
  const names = u.languages.map((l) => l.name);
  if (new Set(names).size !== names.length) return "duplicate_language";
  if (!names.every((n) => (LANGUAGES as readonly string[]).includes(n))) return "unknown_language";
  const words = u.top_words.map((t) => t.word);
  if (!words.every((w) => WORD_SET.has(w))) return "unknown_word";
  if (new Set(words).size !== words.length) return "duplicate_word";
  if (!u.top_words.every((t) => Number.isInteger(t.count) && t.count >= 1 && t.count <= total)) {
    return "top_word_count_out_of_range";
  }
  if (u.top_words.some((t, i) => i > 0 && (u.top_words[i - 1]?.count ?? 0) < t.count)) return "top_words_out_of_order";
  return null;
}
