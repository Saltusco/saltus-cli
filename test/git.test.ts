import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dedupeBySha, findRepos, listAuthors, readCommits, yearWindow, type Commit } from "../src/git/index.js";
import { computeWrappedStats } from "../src/wrapped/stats.js";
import { commit, createSandbox, fileUrl, git, initRepo, merge, type Sandbox } from "./helpers/fixture.js";

const ME = "me@example.com";
const OTHER = "other@example.com";
const Y2026 = yearWindow(2026);

let box: Sandbox;
let repoA: string; // path contains spaces and non-ASCII characters
let commits: Commit[];
const sha: Record<string, string> = {};

beforeAll(() => {
  box = createSandbox();
  repoA = initRepo(path.join(box.root, "main repo é"));

  sha.first = commit(repoA, {
    email: "ME@Example.com",
    date: "2026-03-02T10:00:00+00:00",
    message: "feat: first commit\n",
    files: { "src/my file.ts": "export const a = 1;\nexport const b = 2;\n" },
  });
  sha.crlf = commit(repoA, {
    email: OTHER,
    date: "2026-03-03T10:00:00+00:00",
    message:
      "feat(cli): add café ✨ support\r\n\r\nSecond line ünïcode\r\nthird line\r\n\r\n" +
      "Co-authored-by: Me Person <Me@Example.com>\r\nCo-authored-by: Claude <noreply@anthropic.com>\r\n",
    files: { "assets/logo.png": Buffer.from([0, 1, 2, 0, 255, 0, 7]) },
  });
  sha.rebased = commit(repoA, {
    email: ME,
    date: "2026-12-31T12:00:00+00:00",
    committerDate: "2027-01-15T09:00:00+00:00",
    message: "fix: rebased late\n",
  });
  sha.authoredBefore = commit(repoA, {
    email: ME,
    date: "2025-12-20T12:00:00+00:00",
    committerDate: "2026-01-05T09:00:00+00:00",
    message: "chore: authored in 2025\n",
  });
  sha.lateNight = commit(repoA, {
    email: ME,
    date: "2026-06-12T23:30:00+01:00",
    message: "late night\n",
  });
  sha.pastMidnight = commit(repoA, {
    email: ME,
    date: "2026-06-13T00:30:00+01:00", // 2026-06-12 23:30 in UTC
    message: "past midnight\n",
  });

  // Clock skew: a commit with an old committer date between two 2026 commits.
  // Plain --since stops walking at it; --since-as-filter must still find its parent.
  sha.beforeSkew = commit(repoA, { email: ME, date: "2026-07-01T10:00:00+00:00", message: "before skew\n" });
  sha.skewed = commit(repoA, {
    email: OTHER,
    date: "2024-01-01T10:00:00+00:00",
    message: "skewed clock\n",
  });
  sha.afterSkew = commit(repoA, { email: ME, date: "2026-07-02T10:00:00+00:00", message: "after skew\n" });

  // A merge: both sides count, the merge commit does not.
  git(repoA, ["checkout", "-q", "-b", "feature"]);
  sha.feature = commit(repoA, { email: ME, date: "2026-08-01T10:00:00+00:00", message: "feature work\n" });
  git(repoA, ["checkout", "-q", "main"]);
  sha.mainSide = commit(repoA, { email: ME, date: "2026-08-02T10:00:00+00:00", message: "main work\n" });
  sha.merge = merge(repoA, "feature", "2026-08-03T10:00:00+00:00");

  // A branch that will only exist as a remote-tracking branch in the clones.
  git(repoA, ["checkout", "-q", "-b", "only-remote"]);
  sha.onlyRemote = commit(repoA, { email: ME, date: "2026-09-01T10:00:00+00:00", message: "only on a branch\n" });
  git(repoA, ["checkout", "-q", "main"]);

  // A stash in 2026: --all would include its non-merge "index on" commit; --branches --remotes must not.
  writeFileSync(path.join(repoA, "src/my file.ts"), "changed\n");
  git(repoA, ["stash", "-q"], {
    GIT_AUTHOR_NAME: "x", GIT_AUTHOR_EMAIL: ME, GIT_AUTHOR_DATE: "2026-10-01T10:00:00+00:00",
    GIT_COMMITTER_NAME: "x", GIT_COMMITTER_EMAIL: ME, GIT_COMMITTER_DATE: "2026-10-01T10:00:00+00:00",
  });

  // Two full clones (same SHAs) and one shallow clone.
  mkdirSync(path.join(box.root, "clones"));
  git(box.root, ["clone", "-q", repoA, path.join(box.root, "clones", "one")]);
  git(box.root, ["clone", "-q", repoA, path.join(box.root, "clones", "two")]);
  git(box.root, ["clone", "-q", "--depth", "1", fileUrl(repoA), path.join(box.root, "shallow clone")]);

  // Repos the scanner must skip.
  initRepo(path.join(box.root, "node_modules", "dep"));
  initRepo(path.join(box.root, ".hidden", "repo"));
  initRepo(path.join(box.root, "deep", "a", "b", "too-deep"));
}, 120_000);

afterAll(() => box.cleanup());

function bySha(list: readonly Commit[], s: string | undefined): Commit | undefined {
  return list.find((c) => c.sha === s);
}

describe("findRepos", () => {
  it("finds repos, skips node_modules, hidden and too-deep folders, flags shallow clones", async () => {
    const repos = await findRepos(box.root);
    const names = repos.map((r) => path.relative(box.root, r.path).replace(/\\/g, "/")).sort();
    expect(names).toEqual(["clones/one", "clones/two", "main repo é", "shallow clone"]);
    expect(repos.find((r) => r.name === "shallow clone")?.shallow).toBe(true);
    expect(repos.find((r) => r.name === "main repo é")?.shallow).toBe(false);
  });

  it("finds a repo at depth 4 when allowed", async () => {
    const names = (await findRepos(box.root, 4)).map((r) => r.name);
    expect(names).toContain("too-deep");
  });
});

describe("readCommits", () => {
  beforeAll(async () => {
    commits = await readCommits(repoA, Y2026, [ME]);
  });

  it("excludes merge commits but keeps both sides", () => {
    expect(bySha(commits, sha.merge)).toBeUndefined();
    expect(bySha(commits, sha.feature)).toBeDefined();
    expect(bySha(commits, sha.mainSide)).toBeDefined();
  });

  it("filters by AUTHOR date, using a widened commit-date window", () => {
    // committed in 2027, authored in 2026: included
    expect(bySha(commits, sha.rebased)?.authorDate).toBe("2026-12-31T12:00:00Z"); // git writes +00:00 as Z
    // committed in 2026, authored in 2025: excluded
    expect(bySha(commits, sha.authoredBefore)).toBeUndefined();
  });

  it("keeps walking past a commit with a skewed (old) date", () => {
    expect(bySha(commits, sha.beforeSkew)).toBeDefined();
    expect(bySha(commits, sha.afterSkew)).toBeDefined();
    expect(bySha(commits, sha.skewed)).toBeUndefined(); // authored in 2024
  });

  it("does not read stashes", () => {
    expect(commits.some((c) => /^(index on|WIP on)/.test(c.subject))).toBe(false);
  });

  it("parses a CRLF, multi-line, unicode message and its Co-authored-by trailers", () => {
    const c = bySha(commits, sha.crlf);
    expect(c?.subject).toBe("feat(cli): add café ✨ support");
    expect(c?.authorEmail).toBe(OTHER);
    expect(c?.coAuthors).toEqual([
      { name: "Me Person", email: "me@example.com" },
      { name: "Claude", email: "noreply@anthropic.com" },
    ]);
  });

  it("credits co-authored commits and marks how they are yours", () => {
    expect(bySha(commits, sha.crlf)?.mine).toBe("co-author");
    expect(bySha(commits, sha.first)?.mine).toBe("author"); // author email matched case-insensitively
  });

  it("counts a binary file as a changed file with 0 lines", () => {
    const c = bySha(commits, sha.crlf);
    expect(c).toMatchObject({ filesChanged: 1, linesAdded: 0, linesRemoved: 0, extensions: ["png"] });
  });

  it("reads numstat for a path with spaces", () => {
    const c = bySha(commits, sha.first);
    expect(c).toMatchObject({ filesChanged: 1, linesAdded: 2, linesRemoved: 0, extensions: ["ts"], repo: "main repo é" });
  });

  it("keeps the author's own timezone offset", () => {
    expect(bySha(commits, sha.pastMidnight)?.authorDate).toBe("2026-06-13T00:30:00+01:00");
  });
});

describe("timezone", () => {
  it("23:30 +01:00 is night-owl time on the author's local date", () => {
    const late = commits.filter((c) => c.sha === sha.lateNight);
    const stats = computeWrappedStats(late, 2026);
    expect(stats.nightOwlPercent).toBe(100);
    expect(stats.busiestHour?.hour).toBe(23);
    expect(stats.biggestDay?.date).toBe("2026-06-12");
  });

  it("00:30 +01:00 lands on the author's local date, not the UTC date", () => {
    const stats = computeWrappedStats(commits.filter((c) => c.sha === sha.pastMidnight), 2026);
    expect(stats.biggestDay?.date).toBe("2026-06-13");
    expect(stats.busiestHour?.hour).toBe(0);
  });
});

describe("clones", () => {
  it("reads remote-tracking branches (--remotes)", async () => {
    const one = await readCommits(path.join(box.root, "clones", "one"), Y2026, [ME]);
    expect(bySha(one, sha.onlyRemote)).toBeDefined();
  });

  it("de-duplicates the same SHA across two clones", async () => {
    const one = await readCommits(path.join(box.root, "clones", "one"), Y2026, [ME]);
    const two = await readCommits(path.join(box.root, "clones", "two"), Y2026, [ME]);
    expect(one.length).toBeGreaterThan(0);
    expect(dedupeBySha([...one, ...two])).toHaveLength(one.length);
  });

  it("listAuthors counts each SHA once across clones and lowercases emails", async () => {
    const clones = [path.join(box.root, "clones", "one"), path.join(box.root, "clones", "two")];
    const authors = await listAuthors(clones, Y2026);
    const single = await listAuthors(clones[0] ?? "", Y2026);
    expect(authors).toEqual(single);
    expect(authors.map((a) => a.email)).toEqual([ME, OTHER]);
    expect(authors.every((a) => a.email === a.email.toLowerCase())).toBe(true);
  });
});
