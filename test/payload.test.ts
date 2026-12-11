import { describe, expect, it } from "vitest";
import { LANGUAGES, STOP_WORDS, WORD_SET, WORDS } from "../src/wrapped/allowlist.js";
import { countAuthors, isBot, parseSelection, parseToggleAnswer } from "../src/wrapped/authors.js";
import { authorsToShow, MAX_AUTHORS_SHOWN, parseWrappedArgs } from "../src/wrapped/command.js";
import { isExcludedPath, languageOf } from "../src/wrapped/languages.js";
import { buildUpload, checkUpload, subjectWords, topWords, type PayloadCommit, type WrappedUpload } from "../src/wrapped/payload.js";
import { formatPreview, formatTeaser, summarize } from "../src/wrapped/summary.js";
import { isShareUrl } from "../src/wrapped/upload.js";

let n = 0;
function mk(authorDate: string, extra: Partial<PayloadCommit> = {}): PayloadCommit {
  n += 1;
  return { sha: `sha${n}`, repo: 0, authorDate, subject: "update things", files: [{ path: "a.ts", added: 1, removed: 0 }], ...extra };
}

/** Every string anywhere in the payload, values only (keys are the fixed schema). */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

describe("buildUpload", () => {
  it("produces exactly the schema keys, 365 days and a 7×24 grid", () => {
    const u = buildUpload([mk("2026-01-01T10:00:00Z")], 2026);
    expect(Object.keys(u).sort()).toEqual(
      ["daily", "hour_grid", "languages", "lines_added", "lines_removed", "repos", "schema_version", "top_words", "year"],
    );
    expect(u.schema_version).toBe(1);
    expect(u.year).toBe(2026);
    expect(u.daily).toHaveLength(365);
    expect(u.hour_grid).toHaveLength(7);
    expect(u.hour_grid.every((r) => r.length === 24)).toBe(true);
    expect(checkUpload(u, 2026)).toBeNull();
  });

  it("uses the author's local date and hour, Monday = row 0", () => {
    // 2026-01-05 is a Monday. 23:30 -05:00 is Tuesday in UTC; 00:15 +09:00 is Sunday in UTC.
    const u = buildUpload([mk("2026-01-05T23:30:00-05:00"), mk("2026-01-06T00:15:00+09:00")], 2026);
    expect(u.daily[4]).toBe(1);
    expect(u.daily[5]).toBe(1);
    expect(u.hour_grid[0]?.[23]).toBe(1);
    expect(u.hour_grid[1]?.[0]).toBe(1);
    expect(u.hour_grid[6]?.[0]).toBe(0);
  });

  it("keeps only 2026 by local date and the last day lands at index 364", () => {
    const u = buildUpload(
      [mk("2025-12-31T23:59:00-10:00"), mk("2027-01-01T00:00:00+14:00"), mk("2026-12-31T23:00:00-12:00")],
      2026,
    );
    expect(u.daily.reduce((a, b) => a + b, 0)).toBe(1);
    expect(u.daily[364]).toBe(1);
    expect(u.hour_grid[3]?.[23]).toBe(1); // 2026-12-31 is a Thursday
  });

  it("counts a SHA once across repos (first repo wins) and counts repos with commits", () => {
    const a = mk("2026-02-01T10:00:00Z", { repo: 0 });
    const u = buildUpload([a, { ...a, repo: 1 }, mk("2026-02-02T10:00:00Z", { repo: 2 })], 2026);
    expect(u.daily.reduce((x, y) => x + y, 0)).toBe(2);
    expect(u.repos).toBe(2);
    expect(u.lines_added).toBe(2);
  });

  it("excludes lock files, minified files and generated folders from lines and languages", () => {
    const files = [
      "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "Cargo.lock", "poetry.lock",
      "Pipfile.lock", "composer.lock", "Gemfile.lock", "go.sum", "web/app.min.js", "web/app.min.css",
      "node_modules/x/i.js", "dist/i.js", "build/i.js", "out/i.js", "vendor/x.go", ".next/x.js",
      "coverage/x.js", "packages/a/node_modules/b/c.ts",
    ].map((path) => ({ path, added: 100, removed: 50 }));
    const u = buildUpload([mk("2026-02-01T10:00:00Z", { files: [...files, { path: "src/ok.ts", added: 3, removed: 2 }] })], 2026);
    expect(u.lines_added).toBe(3);
    expect(u.lines_removed).toBe(2);
    expect(u.languages).toEqual([{ name: "TypeScript", files: 1 }]);
  });

  it("ranks languages by files, ties in server order; Markdown/JSON/YAML/TOML are left out", () => {
    const files = ["a.py", "b.go", "c.go", "Dockerfile", "README.md", "x.json", "y.yml", "z.toml", "notes.txt"]
      .map((path) => ({ path, added: 1, removed: 0 }));
    const u = buildUpload([mk("2026-02-01T10:00:00Z", { files })], 2026);
    expect(u.languages).toEqual([
      { name: "Go", files: 2 },
      { name: "Python", files: 1 },
      { name: "Dockerfile", files: 1 },
      { name: "Other", files: 1 },
    ]);
    expect(u.lines_added).toBe(9); // docs and data lines still count as lines
  });

  it("a Markdown-only commit counts as a commit with no language", () => {
    const u = buildUpload([mk("2026-02-01T10:00:00Z", { files: [{ path: "README.md", added: 4, removed: 0 }] })], 2026);
    expect(u.daily.reduce((a, b) => a + b, 0)).toBe(1);
    expect(u.languages).toEqual([]);
    expect(checkUpload(u, 2026)).toBeNull();
  });

  it("every string in the payload is a known language name or an allowlisted word", () => {
    const u = buildUpload(
      [
        mk("2026-03-01T10:00:00Z", {
          subject: "feat(secret-client): add Acme Corp billing for jane@example.com in /home/jane/repo",
          files: [{ path: "/home/jane/acme/secret.ts", added: 1, removed: 0 }, { path: "weird.xyz", added: 1, removed: 0 }],
        }),
        mk("2026-03-02T10:00:00Z", { subject: "fix: login", files: [{ path: "Makefile", added: 1, removed: 0 }] }),
      ],
      2026,
    );
    const all = strings(u);
    expect(all.length).toBeGreaterThan(0);
    for (const s of all) expect((LANGUAGES as readonly string[]).includes(s) || WORD_SET.has(s)).toBe(true);
    expect(JSON.stringify(u)).not.toMatch(/acme|jane|secret|example|corp/i);
  });
});

describe("words", () => {
  it("strips a conventional prefix, lowercases, splits on non a–z, keeps allowlisted non-stop words", () => {
    expect(subjectWords("feat(api)!: Add the login to API")).toEqual(["add", "login", "api"]);
    expect(subjectWords("chore(deps)!: bump react-dom")).toEqual(["bump", "react"]);
    expect(subjectWords("Fix: handle 404 for café")).toEqual(["handle"]);
    expect(subjectWords("fix login\nsecond line with deploy")).toEqual(["fix", "login"]);
    expect(subjectWords("wip")).toEqual(["wip"]);
  });

  it("top 3, count desc, ties alphabetical, once per commit", () => {
    expect(topWords(["fix fix login", "fix api", "update api", "zebra deploy", "add"])).toEqual([
      { word: "api", count: 2 },
      { word: "fix", count: 2 },
      { word: "add", count: 1 },
    ]);
  });

  it("the allowlists are clean: lowercase a–z, unique, no stop words", () => {
    expect(new Set(WORDS).size).toBe(WORDS.length);
    expect(WORDS.every((w) => /^[a-z]{2,20}$/.test(w) && !STOP_WORDS.has(w))).toBe(true);
  });
});

describe("files", () => {
  it("maps languages, by file name for Dockerfile and Makefile", () => {
    expect(languageOf("src/App.TSX")).toBe("TypeScript");
    expect(languageOf("Dockerfile")).toBe("Dockerfile");
    expect(languageOf("docker/Dockerfile.prod")).toBe("Dockerfile");
    expect(languageOf("Makefile")).toBe("Makefile");
    for (const [file, lang] of [
      ["a.zig", "Zig"], ["a.cljc", "Clojure"], ["a.fsx", "F#"], ["a.jl", "Julia"], ["a.pm", "Perl"],
      ["a.groovy", "Groovy"], ["a.sol", "Solidity"], ["a.astro", "Astro"], ["a.gql", "GraphQL"],
    ] as const) expect(languageOf(file)).toBe(lang);
    expect(languageOf("README.md")).toBeNull();
    expect(languageOf("config.yaml")).toBeNull();
    expect(languageOf("LICENSE")).toBe("Other");
  });

  it("every mapped language is a server language", () => {
    for (const f of ["a.ts", "a.rs", "a.ps1", "a.tf", "a.vue", "a.svelte", "a.unknown"]) {
      expect(LANGUAGES).toContain(languageOf(f));
    }
  });

  it("excludes generated paths, including on Windows-style separators", () => {
    expect(isExcludedPath("web\\node_modules\\x.js")).toBe(true);
    expect(isExcludedPath("src/distance.ts")).toBe(false);
    expect(isExcludedPath("src/build.ts")).toBe(false);
  });
});

describe("checkUpload (the server's rules)", () => {
  const good = buildUpload([mk("2026-04-01T10:00:00Z", { subject: "fix login" })], 2026);
  const bad = (patch: Partial<WrappedUpload>): string | null => checkUpload({ ...good, ...patch }, 2026);

  it("accepts a built upload and rejects broken ones with the server's codes", () => {
    expect(checkUpload(good, 2026)).toBeNull();
    expect(bad({ year: 2025 })).toBe("wrong_year");
    expect(bad({ daily: good.daily.slice(1) })).toBe("daily_length");
    expect(bad({ daily: good.daily.map(() => 0) })).toBe("sum_mismatch");
    expect(bad({ languages: [{ name: "Go", files: 1 }, { name: "Go", files: 1 }] })).toBe("duplicate_language");
    expect(bad({ top_words: [{ word: "zzz", count: 1 }] })).toBe("unknown_word");
    expect(bad({ top_words: [{ word: "fix", count: 2 }] })).toBe("top_word_count_out_of_range");
    expect(bad({ repos: 0 })).toBe("invalid_upload");
  });

  it("an empty year is not uploadable", () => {
    expect(checkUpload(buildUpload([], 2026), 2026)).toBe("invalid_upload"); // repos 0
  });
});

describe("authors", () => {
  it("recognises bots", () => {
    expect(isBot("dependabot[bot]", "49699333+dependabot[bot]@users.noreply.github.com")).toBe(true);
    expect(isBot("github-actions", "actions@github.com")).toBe(true);
    expect(isBot("Renovate Bot", "bot@renovateapp.com")).toBe(true);
    expect(isBot("Some Tool", "1+tool[bot]@users.noreply.github.com")).toBe(true);
    expect(isBot("Ada", "123+ada@users.noreply.github.com")).toBe(false);
  });

  it("counts authors, most first", () => {
    expect(countAuthors([{ authorEmail: "b@x" }, { authorEmail: "a@x" }, { authorEmail: "b@x" }])).toEqual([
      { email: "b@x", commits: 2 },
      { email: "a@x", commits: 1 },
    ]);
  });

  it("parses toggles, emails and confirm", () => {
    expect(parseToggleAnswer("", 3)).toEqual({ kind: "confirm" });
    expect(parseToggleAnswer("1,3", 3)).toEqual({ kind: "toggle", indexes: [0, 2] });
    expect(parseToggleAnswer("Me@X.org", 3)).toEqual({ kind: "add", emails: ["me@x.org"] });
    expect(parseToggleAnswer("4", 3)).toEqual({ kind: "invalid" });
    expect(parseToggleAnswer("a@b@c", 3)).toEqual({ kind: "invalid" });
  });

  it("parses selections", () => {
    expect(parseSelection("", 4, true)).toEqual([0, 1, 2, 3]);
    expect(parseSelection("2-4 1", 4, true)).toEqual([0, 1, 2, 3]);
    expect(parseSelection("3-2", 4, true)).toBeNull();
  });

  it("lists the busiest authors plus any pre-ticked", () => {
    const authors = Array.from({ length: 40 }, (_, i) => ({ email: `u${i}@x.com`, commits: 100 - i }));
    const shown = authorsToShow(authors, new Set(["u39@x.com"]));
    expect(shown).toHaveLength(MAX_AUTHORS_SHOWN + 1);
    expect(shown.at(-1)?.email).toBe("u39@x.com");
  });
});

describe("arguments", () => {
  it("parses folders, repeated --email, --yes and --delete", () => {
    expect(parseWrappedArgs(["a", "b", "--email", "Me@X.com", "--email", "me@x.com", "--yes"])).toEqual({
      folders: ["a", "b"], emails: ["me@x.com"], yes: true, delete: false,
    });
    expect(parseWrappedArgs(["--delete"])).toMatchObject({ delete: true, yes: false });
    expect(parseWrappedArgs(["--delete", "folder"])).toBeNull();
    expect(parseWrappedArgs(["--email", "nope"])).toBeNull();
    expect(parseWrappedArgs(["--bogus"])).toBeNull();
  });
});

describe("summary", () => {
  const u = buildUpload(
    [
      mk("2026-03-02T23:15:00+02:00", { subject: "fix login" }),
      mk("2026-03-03T23:45:00+02:00", { subject: "add login" }),
      mk("2026-03-03T10:00:00Z", { files: [{ path: "x.py", added: 1, removed: 0 }] }),
    ],
    2026,
  );

  it("summarizes from the payload", () => {
    expect(summarize(u)).toMatchObject({
      totalCommits: 3,
      activeDays: 2,
      longestStreak: { days: 2, start: "2026-03-02", end: "2026-03-03" },
      biggestDay: { date: "2026-03-03", commits: 2 },
      busiestHour: 23,
      nightOwlPercent: 67,
    });
  });

  it("night owl uses the server's hours (22:00–01:59) from the uploaded hour_grid, worded like the card", () => {
    const at = (time: string): PayloadCommit => mk(`2026-05-04T${time}:00+05:30`);
    // In: 22:00, 23:59, 00:00, 01:59. Out: 02:00, 04:59, 21:59, 12:00.
    const night = buildUpload(
      ["22:00", "23:59", "00:00", "01:59", "02:00", "04:59", "21:59", "12:00"].map(at),
      2026,
    );
    expect(summarize(night).nightOwlPercent).toBe(50);
    expect(formatTeaser(night)).toMatch(/^ {2}Night owl +50% of commits after 10pm$/m);
    // Same numbers as the hour_grid that is uploaded.
    const fromGrid = [22, 23, 0, 1].reduce((sum, h) => sum + night.hour_grid.reduce((a, row) => a + (row[h] ?? 0), 0), 0);
    expect(fromGrid).toBe(4);
  });

  it("teaser has no AI line; preview lists what is sent", () => {
    const teaser = formatTeaser(u);
    for (const label of ["Commits", "Longest streak", "Busiest hour", "Biggest day", "Top language", "Night owl"]) {
      expect(teaser).toContain(label);
    }
    expect(teaser).not.toMatch(/AI|co-author/i);
    expect(teaser).toContain("Night owl       67% of commits after 10pm");
    const preview = formatPreview(u);
    for (const label of ["Total commits", "Active days", "Repos", "Lines added", "Top languages", "Top words"]) {
      expect(preview).toContain(label);
    }
    expect(preview).toContain("login (2)");
  });
});

describe("share links", () => {
  it("accepts only our own /wrapped/<token> links", () => {
    expect(isShareUrl("https://product.saltusco.com/wrapped/AbC_-123")).toBe(true);
    expect(isShareUrl("https://evil.example.net/wrapped/AbC")).toBe(false);
    expect(isShareUrl("https://product.saltusco.com.evil.net/wrapped/AbC")).toBe(false);
    expect(isShareUrl("https://product.saltusco.com/wrapped/")).toBe(false);
    expect(isShareUrl("https://product.saltusco.com/wrapped/a\u001b[2J")).toBe(false);
    expect(isShareUrl("http://product.saltusco.com/wrapped/abc")).toBe(false);
  });
});
