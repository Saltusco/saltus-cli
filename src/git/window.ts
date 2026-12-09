/** A date range in the author's local calendar: `start` inclusive, `end` exclusive (YYYY-MM-DD). */
export interface DateWindow {
  readonly start: string;
  readonly end: string;
}

export function yearWindow(year: number): DateWindow {
  return { start: `${year}-01-01`, end: `${year + 1}-01-01` };
}

/** Days git's commit-date filter is widened by, so commits authored in the window are never missed. */
export const WINDOW_MARGIN_DAYS = 31;

function shiftDate(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const ms = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1) + days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * git's date limits filter by COMMIT date. We query a wider range and filter by
 * AUTHOR date in code (see `inWindow`). We use --since-as-filter (git 2.37+)
 * because plain --since stops walking history at the first commit with an older
 * commit date, so one commit with a skewed clock would hide everything before it.
 */
export function gitDateArgs(window: DateWindow): string[] {
  return [
    `--since-as-filter=${shiftDate(window.start, -WINDOW_MARGIN_DAYS)} 00:00:00 +0000`,
    `--until=${shiftDate(window.end, WINDOW_MARGIN_DAYS)} 00:00:00 +0000`,
  ];
}

/** True if a strict ISO author date (with its own offset) falls in the window, in the author's local calendar. */
export function inWindow(isoDate: string, window: DateWindow): boolean {
  const local = isoDate.slice(0, 10);
  return local >= window.start && local < window.end;
}
