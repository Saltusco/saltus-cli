import { describe, expect, it } from "vitest";
import { AI_AGENTS, detectAgent } from "../src/wrapped/agents.js";
import {
  authorsToShow,
  CLOSING_LINE,
  formatTeaser,
  MAX_AUTHORS_SHOWN,
  parseAuthorAnswer,
  parseSelection,
} from "../src/wrapped/command.js";
import { languageOf } from "../src/wrapped/languages.js";
import { computeWrappedStats, subjectWords, type StatsCommit } from "../src/wrapped/stats.js";

let n = 0;
function mk(authorDate: string, extra: Partial<StatsCommit> = {}): StatsCommit {
  n += 1;
  return {
    sha: `sha${n}`,
    repo: "app",
    authorDate,
    subject: "update things",
    coAuthors: [],
    linesAdded: 1,
    linesRemoved: 0,
    extensions: ["ts"],
    ...extra,
  };
}

describe("computeWrappedStats", () => {
  // 2026-03-02 is a Monday; 2026-03-07/08 are Saturday/Sunday.
  const commits = [
    mk("2026-03-02T09:15:00+02:00"),
    mk("2026-03-03T09:45:00+02:00"),
    mk("2026-03-04T09:05:00-07:00"),
    mk("2026-03-04T14:00:00+00:00"),
    mk("2026-03-04T23:10:00+00:00"),
    mk("2026-03-07T10:00:00+00:00"),
    mk("2026-03-08T10:00:00+00:00"),
    mk("2026-05-11T09:00:00+00:00"), // Monday
    mk("2026-05-12T03:00:00+00:00"),
    mk("2025-12-31T09:00:00+00:00"), // other year: ignored
  ];
  const stats = computeWrappedStats(commits, 2026);

  it("counts only commits authored in the year (author local time)", () => {
    expect(stats.totalCommits).toBe(9);
  });

  it("finds the longest streak of consecutive local days", () => {
    expect(stats.longestStreak).toEqual({ days: 3, start: "2026-03-02", end: "2026-03-04" });
  });

  it("finds the biggest day", () => {
    expect(stats.biggestDay).toEqual({ date: "2026-03-04", commits: 3 });
  });

  it("finds the busiest hour, weekday and month", () => {
    expect(stats.busiestHour).toEqual({ hour: 9, commits: 4 });
    expect(stats.busiestWeekday).toMatchObject({ name: "Wednesday", commits: 3 });
    expect(stats.busiestMonth).toMatchObject({ month: 3, name: "March", commits: 7 });
  });

  it("computes weekend and night-owl percentages", () => {
    expect(stats.weekendPercent).toBe(Math.round((2 / 9) * 100));
    expect(stats.nightOwlPercent).toBe(Math.round((2 / 9) * 100)); // 23:10 and 03:00
  });

  it("sums lines", () => {
    expect(stats.linesAdded).toBe(9);
    expect(stats.linesRemoved).toBe(0);
  });

  it("returns empty results for no commits", () => {
    const empty = computeWrappedStats([], 2026);
    expect(empty).toMatchObject({ totalCommits: 0, busiestHour: null, longestStreak: null, biggestDay: null, topWord: null });
    expect(empty.nightOwlPercent).toBe(0);
  });

  it("ranks repos by commits (labels only) and languages by files", () => {
    const s = computeWrappedStats(
      [
        mk("2026-01-01T10:00:00Z", { repo: "api", extensions: ["py", "py", "md"] }),
        mk("2026-01-02T10:00:00Z", { repo: "web", extensions: ["tsx"] }),
        mk("2026-01-03T10:00:00Z", { repo: "web", extensions: ["weird"] }),
      ],
      2026,
    );
    expect(s.topRepos).toEqual([{ name: "web", commits: 2 }, { name: "api", commits: 1 }]);
    expect(s.topLanguages[0]).toEqual({ language: "Python", files: 2 });
    expect(s.topLanguages.map((l) => l.language)).toContain("Other");
  });
});

describe("commit words", () => {
  it("reduces conventional prefixes and ignores stopwords", () => {
    expect(subjectWords("feat(api)!: Add the login to API")).toEqual(["feat", "add", "login", "api"]);
    expect(subjectWords("fix: handle 404 for café")).toEqual(["fix", "handle", "café"]);
  });

  it("picks the most-used word", () => {
    const s = computeWrappedStats(
      [
        mk("2026-02-01T10:00:00Z", { subject: "fix(parser): crash on empty input" }),
        mk("2026-02-02T10:00:00Z", { subject: "fix: typo in the readme" }),
        mk("2026-02-03T10:00:00Z", { subject: "feat(ui): new parser view" }),
      ],
      2026,
    );
    expect(s.topWord).toEqual({ word: "fix", count: 2 });
  });
});

describe("AI agents", () => {
  it("detects agents by name or email domain", () => {
    expect(detectAgent({ name: "Claude", email: "noreply@anthropic.com" })).toBe("Claude");
    expect(detectAgent({ name: "Anything", email: "bot@mail.anthropic.com" })).toBe("Claude");
    expect(detectAgent({ name: "Copilot", email: "123+copilot@users.noreply.github.com" })).toBe("Copilot");
    expect(detectAgent({ name: "Cursor Agent", email: "cursoragent@cursor.com" })).toBe("Cursor");
    expect(detectAgent({ name: "devin-ai-integration[bot]", email: "1+bot@users.noreply.github.com" })).toBe("Devin");
    expect(detectAgent({ name: "Codex", email: "codex@openai.com" })).toBe("Codex");
  });

  it("does not count people who share a first name with an agent", () => {
    expect(detectAgent({ name: "Claude Dupont", email: "claude.dupont@example.com" })).toBeNull();
    expect(detectAgent({ name: "Devin Smith", email: "devin@example.com" })).toBeNull();
  });

  it("keeps the agent list in one constant", () => {
    expect(AI_AGENTS.map((a) => a.name)).toEqual(expect.arrayContaining(["Claude", "Copilot", "Codex", "Cursor", "Devin"]));
  });

  it("counts AI co-authored commits once each, with a per-agent breakdown", () => {
    const s = computeWrappedStats(
      [
        mk("2026-04-01T10:00:00Z", { coAuthors: [{ name: "Claude", email: "noreply@anthropic.com" }] }),
        mk("2026-04-02T10:00:00Z", {
          coAuthors: [
            { name: "Claude", email: "noreply@anthropic.com" },
            { name: "Copilot", email: "1+Copilot@users.noreply.github.com" },
          ],
        }),
        mk("2026-04-03T10:00:00Z", { coAuthors: [{ name: "A Human", email: "human@example.com" }] }),
      ],
      2026,
    );
    expect(s.aiCoAuthored).toEqual({
      commits: 2,
      byAgent: [{ agent: "Claude", commits: 2 }, { agent: "Copilot", commits: 1 }],
    });
  });
});

describe("languages", () => {
  it("maps known extensions and falls back to Other", () => {
    expect(languageOf("TS")).toBe("TypeScript");
    expect(languageOf("")).toBe("Other");
    expect(languageOf("xyz")).toBe("Other");
  });
});

describe("selection and teaser", () => {
  it("parses selections", () => {
    expect(parseSelection("", 4, true)).toEqual([0, 1, 2, 3]);
    expect(parseSelection("", 4, false)).toBeNull();
    expect(parseSelection("all", 3, false)).toEqual([0, 1, 2]);
    expect(parseSelection("1, 3", 4, true)).toEqual([0, 2]);
    expect(parseSelection("2-4 1", 4, true)).toEqual([0, 1, 2, 3]);
    expect(parseSelection("5", 4, true)).toBeNull();
    expect(parseSelection("0", 4, true)).toBeNull();
    expect(parseSelection("x", 4, true)).toBeNull();
    expect(parseSelection("3-2", 4, true)).toBeNull();
  });

  it("parses author answers: numbers, typed emails, and defaults", () => {
    const shown = ["a@x.com", "b@x.com", "c@x.com"];
    expect(parseAuthorAnswer("1,3", shown, [])).toEqual(["a@x.com", "c@x.com"]);
    expect(parseAuthorAnswer("2 Me@Other.org", shown, [])).toEqual(["b@x.com", "me@other.org"]);
    expect(parseAuthorAnswer("", shown, ["b@x.com"])).toEqual(["b@x.com"]);
    expect(parseAuthorAnswer("", shown, [])).toBeNull();
    expect(parseAuthorAnswer("4", shown, [])).toBeNull();
    expect(parseAuthorAnswer("not@an@email", shown, [])).toBeNull();
  });

  it("lists the busiest authors plus any matching git config", () => {
    const authors = Array.from({ length: 40 }, (_, i) => ({ email: `u${i}@x.com`, commits: 100 - i }));
    const shown = authorsToShow(authors, new Set(["u39@x.com"]));
    expect(shown).toHaveLength(MAX_AUTHORS_SHOWN + 1);
    expect(shown.at(-1)?.email).toBe("u39@x.com");
  });

  it("prints the teaser rows", () => {
    const text = formatTeaser(
      computeWrappedStats(
        [
          mk("2026-03-02T23:15:00+02:00", { coAuthors: [{ name: "Claude", email: "noreply@anthropic.com" }] }),
          mk("2026-03-03T23:45:00+02:00"),
        ],
        2026,
      ),
    );
    for (const label of ["Commits", "Longest streak", "Busiest hour", "Biggest day", "Top language", "Night owl", "AI co-authored"]) {
      expect(text).toContain(label);
    }
    expect(text).toContain("23:00–00:00");
    expect(text).toContain("TypeScript");
    expect(text).toContain("100%");
    expect(CLOSING_LINE).toBe("Want your full Saltus Wrapped card? Coming soon: sign in to unlock it.");
  });
});
