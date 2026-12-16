import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findRepos, readCommits, yearWindow, type Commit } from "../src/git/index.js";
import { countAuthors } from "../src/wrapped/authors.js";
import { buildUpload } from "../src/wrapped/payload.js";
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

  // Excluded folders and a nested repo for testing the depth limit.
  initRepo(path.join(box.root, "node_modules", "dep"));
  initRepo(path.join(box.root, ".hidden", "repo"));
  initRepo(path.join(box.root, "deep", "a", "b", "nested-repo"));
}, 120_000);

afterAll(() => box.cleanup());

function bySha(list: readonly Commit[], s: string | undefined): Commit | undefined {
  return list.find((c) => c.sha === s);
}

describe("findRepos", () => {
  it("finds nested repos, skips node_modules and hidden folders, and flags shallow clones", async () => {
    const repos = await findRepos(box.root);
    const names = repos.map((r) => path.relative(box.root, r.path).replace(/\\/g, "/")).sort();
    expect(names).toEqual(["clones/one", "clones/two", "deep/a/b/nested-repo", "main repo é", "shallow clone"]);
    expect(repos.find((r) => r.name === "shallow clone")?.shallow).toBe(true);
    expect(repos.find((r) => r.name === "main repo é")?.shallow).toBe(false);
  });

  it("finds a repo at depth 4 when allowed", async () => {
    const names = (await findRepos(box.root, 4)).map((r) => r.name);
    expect(names).toContain("nested-repo");
  });
});

describe("readCommits", () => {
  beforeAll(async () => {
    commits = await readCommits(repoA, Y2026);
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

  it("reads only the subject of a CRLF, multi-line, unicode message", () => {
    const c = bySha(commits, sha.crlf);
    expect(c?.subject).toBe("feat(cli): add café ✨ support");
    expect(c?.authorEmail).toBe(OTHER);
  });

  it("lowercases author emails and keeps author names", () => {
    expect(bySha(commits, sha.first)).toMatchObject({ authorEmail: ME, authorName: "Test Author" });
  });

  it("counts a binary file as a changed file with 0 lines", () => {
    expect(bySha(commits, sha.crlf)?.files).toEqual([{ path: "assets/logo.png", added: 0, removed: 0 }]);
  });

  it("reads numstat for a path with spaces", () => {
    expect(bySha(commits, sha.first)?.files).toEqual([{ path: "src/my file.ts", added: 2, removed: 0 }]);
  });

  it("keeps the author's own timezone offset", () => {
    expect(bySha(commits, sha.pastMidnight)?.authorDate).toBe("2026-06-13T00:30:00+01:00");
  });
});

describe("timezone", () => {
  const upload = (s: string | undefined) =>
    buildUpload(commits.filter((c) => c.sha === s).map((c) => ({ ...c, repo: 0 })), 2026);

  it("23:30 +01:00 counts at 23:00 on the author's local date (Friday 2026-06-12)", () => {
    const u = upload(sha.lateNight);
    expect(u.daily[162]).toBe(1); // 2026-06-12 is day 163 of the year
    expect(u.hour_grid[4]?.[23]).toBe(1);
  });

  it("00:30 +01:00 lands on the author's local date (Saturday 2026-06-13), not the UTC date", () => {
    const u = upload(sha.pastMidnight);
    expect(u.daily[163]).toBe(1);
    expect(u.hour_grid[5]?.[0]).toBe(1);
  });
});

describe("clones", () => {
  it("reads remote-tracking branches (--remotes)", async () => {
    const one = await readCommits(path.join(box.root, "clones", "one"), Y2026);
    expect(bySha(one, sha.onlyRemote)).toBeDefined();
  });

  it("counts the same SHA once across two clones, and as one repo", async () => {
    const one = await readCommits(path.join(box.root, "clones", "one"), Y2026);
    const two = await readCommits(path.join(box.root, "clones", "two"), Y2026);
    expect(one.length).toBeGreaterThan(0);
    const single = buildUpload(one.map((c) => ({ ...c, repo: 0 })), 2026);
    const both = buildUpload([...one.map((c) => ({ ...c, repo: 0 })), ...two.map((c) => ({ ...c, repo: 1 }))], 2026);
    expect(both).toEqual(single);
    expect(both.repos).toBe(1);
  });

  it("countAuthors lists lowercased emails, most commits first", async () => {
    const one = await readCommits(path.join(box.root, "clones", "one"), Y2026);
    expect(countAuthors(one).map((a) => a.email)).toEqual([ME, OTHER]);
  });
});
