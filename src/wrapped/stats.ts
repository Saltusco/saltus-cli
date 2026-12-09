import type { CoAuthor } from "../git/log.js";
import { detectAgent } from "./agents.js";
import { languageOf } from "./languages.js";

/** The commit fields the stats need. A pure subset of git/log Commit. */
export interface StatsCommit {
  readonly sha: string;
  readonly repo: string;
  readonly authorDate: string;
  readonly subject: string;
  readonly coAuthors: readonly CoAuthor[];
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly extensions: readonly string[];
}

export interface WrappedStats {
  readonly year: number;
  readonly totalCommits: number;
  readonly busiestMonth: { readonly month: number; readonly name: string; readonly commits: number } | null;
  readonly busiestWeekday: { readonly weekday: number; readonly name: string; readonly commits: number } | null;
  readonly busiestHour: { readonly hour: number; readonly commits: number } | null;
  readonly longestStreak: { readonly days: number; readonly start: string; readonly end: string } | null;
  readonly biggestDay: { readonly date: string; readonly commits: number } | null;
  /** Percent of commits made 22:00–04:59 author local time (rounded). */
  readonly nightOwlPercent: number;
  /** Percent of commits made on Saturday or Sunday, author local time (rounded). */
  readonly weekendPercent: number;
  readonly topRepos: readonly { readonly name: string; readonly commits: number }[];
  /** Ranked by number of changed files in each language. */
  readonly topLanguages: readonly { readonly language: string; readonly files: number }[];
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly topWord: { readonly word: string; readonly count: number } | null;
  readonly aiCoAuthored: {
    readonly commits: number;
    readonly byAgent: readonly { readonly agent: string; readonly commits: number }[];
  };
}

export const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;
export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

export const STOPWORDS: ReadonlySet<string> = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "if", "in", "into",
  "is", "it", "its", "of", "on", "or", "so", "that", "the", "then", "this", "to", "up", "via",
  "was", "when", "with", "not", "no", "all", "some", "more", "now", "out",
]);

const TOP_N = 5;
const DAY_MS = 86_400_000;

/** Local calendar parts read straight from a strict ISO date; the machine's timezone is never used. */
function localParts(iso: string): { date: string; year: number; month: number; day: number; hour: number } {
  const date = iso.slice(0, 10);
  return {
    date,
    year: Number(iso.slice(0, 4)),
    month: Number(iso.slice(5, 7)),
    day: Number(iso.slice(8, 10)),
    hour: Number(iso.slice(11, 13)),
  };
}

function dayNumber(date: string): number {
  return Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) / DAY_MS;
}

function weekdayOf(date: string): number {
  return new Date(dayNumber(date) * DAY_MS).getUTCDay();
}

/** Index of the largest count; ties go to the earliest index. */
function argmax(counts: readonly number[]): number {
  let best = 0;
  counts.forEach((n, i) => {
    if (n > (counts[best] ?? 0)) best = i;
  });
  return best;
}

function ranked<K extends string>(counts: Map<K, number>): [K, number][] {
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function percent(part: number, total: number): number {
  return total === 0 ? 0 : Math.round((part / total) * 100);
}

/** Words from a commit subject, with conventional prefixes like "feat(scope)!:" reduced to "feat". */
export function subjectWords(subject: string): string[] {
  const text = subject.toLowerCase().replace(/^([a-z]+)(\([^)]*\))?!?:/u, "$1 ");
  return (text.match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (w) => w.length > 1 && !/^\p{N}+$/u.test(w) && !STOPWORDS.has(w),
  );
}

function longestStreak(dates: readonly string[]): WrappedStats["longestStreak"] {
  const days = [...new Set(dates)].sort();
  if (days.length === 0) return null;
  let best = { days: 1, start: days[0] ?? "", end: days[0] ?? "" };
  let runStart = days[0] ?? "";
  let runLength = 1;
  for (let i = 1; i < days.length; i++) {
    const day = days[i] ?? "";
    if (dayNumber(day) - dayNumber(days[i - 1] ?? "") === 1) {
      runLength += 1;
    } else {
      runStart = day;
      runLength = 1;
    }
    if (runLength > best.days) best = { days: runLength, start: runStart, end: day };
  }
  return best;
}

/** Computes Wrapped stats for one calendar year from the commits given, in each author's local time. */
export function computeWrappedStats(commits: readonly StatsCommit[], year: number): WrappedStats {
  const inYear = commits.filter((c) => localParts(c.authorDate).year === year);
  const total = inYear.length;

  const months = new Array<number>(12).fill(0);
  const weekdays = new Array<number>(7).fill(0);
  const hours = new Array<number>(24).fill(0);
  const perDay = new Map<string, number>();
  const perRepo = new Map<string, number>();
  const perLanguage = new Map<string, number>();
  const perWord = new Map<string, number>();
  const perAgent = new Map<string, number>();
  let night = 0;
  let weekend = 0;
  let added = 0;
  let removed = 0;
  let aiCommits = 0;

  for (const c of inYear) {
    const p = localParts(c.authorDate);
    const weekday = weekdayOf(p.date);
    months[p.month - 1] = (months[p.month - 1] ?? 0) + 1;
    weekdays[weekday] = (weekdays[weekday] ?? 0) + 1;
    hours[p.hour] = (hours[p.hour] ?? 0) + 1;
    perDay.set(p.date, (perDay.get(p.date) ?? 0) + 1);
    perRepo.set(c.repo, (perRepo.get(c.repo) ?? 0) + 1);
    if (p.hour >= 22 || p.hour < 5) night += 1;
    if (weekday === 0 || weekday === 6) weekend += 1;
    added += c.linesAdded;
    removed += c.linesRemoved;
    for (const ext of c.extensions) {
      const lang = languageOf(ext);
      perLanguage.set(lang, (perLanguage.get(lang) ?? 0) + 1);
    }
    for (const word of subjectWords(c.subject)) perWord.set(word, (perWord.get(word) ?? 0) + 1);
    const agents = new Set(c.coAuthors.map(detectAgent).filter((a): a is string => a !== null));
    if (agents.size > 0) aiCommits += 1;
    for (const agent of agents) perAgent.set(agent, (perAgent.get(agent) ?? 0) + 1);
  }

  const m = argmax(months);
  const w = argmax(weekdays);
  const h = argmax(hours);
  const [bigDay] = [...perDay].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const [word] = ranked(perWord);

  return {
    year,
    totalCommits: total,
    busiestMonth: total ? { month: m + 1, name: MONTHS[m] ?? "", commits: months[m] ?? 0 } : null,
    busiestWeekday: total ? { weekday: w, name: WEEKDAYS[w] ?? "", commits: weekdays[w] ?? 0 } : null,
    busiestHour: total ? { hour: h, commits: hours[h] ?? 0 } : null,
    longestStreak: longestStreak([...perDay.keys()]),
    biggestDay: bigDay ? { date: bigDay[0], commits: bigDay[1] } : null,
    nightOwlPercent: percent(night, total),
    weekendPercent: percent(weekend, total),
    topRepos: ranked(perRepo).slice(0, TOP_N).map(([name, n]) => ({ name, commits: n })),
    topLanguages: ranked(perLanguage).slice(0, TOP_N).map(([language, files]) => ({ language, files })),
    linesAdded: added,
    linesRemoved: removed,
    topWord: word ? { word: word[0], count: word[1] } : null,
    aiCoAuthored: {
      commits: aiCommits,
      byAgent: ranked(perAgent).map(([agent, n]) => ({ agent, commits: n })),
    },
  };
}
