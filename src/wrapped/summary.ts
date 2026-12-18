import { OTHER_LANGUAGE } from "./allowlist.js";
import { dateOfDay, totalCommits, type WrappedUpload } from "./payload.js";

/** Highlights shown in the terminal, all derived from the upload itself (so the preview matches what is sent). */
export interface Summary {
  readonly totalCommits: number;
  readonly activeDays: number;
  readonly longestStreak: { readonly days: number; readonly start: string; readonly end: string } | null;
  readonly biggestDay: { readonly date: string; readonly commits: number } | null;
  readonly busiestHour: number | null;
  /** Percent of commits made 22:00–01:59 author local time (rounded), as the server defines Night Owl. */
  readonly nightOwlPercent: number;
  /** Named languages only (no "Other"), most files first. */
  readonly topLanguages: readonly string[];
}

/** The server's Night Owl hours (22:00–01:59, author local time). */
export const NIGHT_OWL_HOURS: readonly number[] = [22, 23, 0, 1];

/** Index of the largest value; ties go to the earliest. */
function argmax(values: readonly number[]): number {
  let best = 0;
  values.forEach((v, i) => {
    if (v > (values[best] ?? 0)) best = i;
  });
  return best;
}

export function summarize(u: WrappedUpload): Summary {
  const total = totalCommits(u);
  let streak: Summary["longestStreak"] = null;
  let run = 0;
  u.daily.forEach((n, i) => {
    run = n > 0 ? run + 1 : 0;
    if (run > 0 && run > (streak?.days ?? 0)) streak = { days: run, start: dateOfDay(u.year, i - run + 1), end: dateOfDay(u.year, i) };
  });
  const hours = Array.from({ length: 24 }, (_, h) => u.hour_grid.reduce((sum, row) => sum + (row[h] ?? 0), 0));
  const night = NIGHT_OWL_HOURS.reduce((sum, h) => sum + (hours[h] ?? 0), 0);
  const big = argmax(u.daily);
  return {
    totalCommits: total,
    activeDays: u.daily.filter((n) => n > 0).length,
    longestStreak: streak,
    biggestDay: total > 0 ? { date: dateOfDay(u.year, big), commits: u.daily[big] ?? 0 } : null,
    busiestHour: total > 0 ? argmax(hours) : null,
    nightOwlPercent: total === 0 ? 0 : Math.round((night / total) * 100),
    topLanguages: u.languages.filter((l) => l.name !== OTHER_LANGUAGE).map((l) => l.name),
  };
}

function n(value: number): string {
  return value.toLocaleString("en-US");
}

export function plural(count: number, word: string, many = `${word}s`): string {
  return `${n(count)} ${count === 1 ? word : many}`;
}

function hourRange(hour: number): string {
  const pad = (h: number): string => String(h).padStart(2, "0");
  return `${pad(hour)}:00–${pad((hour + 1) % 24)}:00`;
}

function table(title: string, rows: readonly [string, string][]): string {
  const width = Math.max(...rows.map(([label]) => label.length));
  return [title, ...rows.map(([label, value]) => `  ${label.padEnd(width)}  ${value}`)].join("\n");
}

/** The offline teaser. */
export function formatTeaser(u: WrappedUpload, pendingGithub = 0): string {
  const s = summarize(u);
  const pending = pendingGithub > 0 ? ` (+${n(pendingGithub)} when you sign in with GitHub)` : "";
  const rows: [string, string][] = [["Commits", n(s.totalCommits) + pending]];
  if (s.longestStreak) {
    const k = s.longestStreak;
    rows.push(["Longest streak", k.days > 1 ? `${plural(k.days, "day")} (${k.start} to ${k.end})` : "1 day"]);
  }
  if (s.busiestHour !== null) rows.push(["Busiest hour", hourRange(s.busiestHour)]);
  if (s.biggestDay) rows.push(["Biggest day", `${s.biggestDay.date} (${plural(s.biggestDay.commits, "commit")})`]);
  if (s.topLanguages[0]) rows.push(["Top language", s.topLanguages[0]]);
  rows.push(["Night owl", `${s.nightOwlPercent}% of commits after 10pm`]);
  return table(`Your ${u.year} in commits`, rows);
}

/** Exactly what the upload says, in words, shown before asking to upload. */
export function formatPreview(u: WrappedUpload): string {
  const s = summarize(u);
  const languages = s.topLanguages.slice(0, 5).join(", ") || "none";
  const words = u.top_words.map((w) => `${w.word} (${n(w.count)})`).join(", ") || "none";
  return table("What will be uploaded:", [
    ["Total commits", n(s.totalCommits)],
    ["Active days", n(s.activeDays)],
    ["Repos", n(u.repos)],
    ["Lines added", n(u.lines_added)],
    ["Lines removed", n(u.lines_removed)],
    ["Top languages", languages],
    ["Top words", words],
  ]);
}

export const PRIVACY_LINE = "Never sent: your code, repo names, file names, commit messages or emails.";
