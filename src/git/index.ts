export { GitError, runGit } from "./exec.js";
export { findRepos, type RepoInfo } from "./repos.js";
export { dedupeBySha, listAuthors, readCommits, type AuthorCount, type CoAuthor, type Commit } from "./log.js";
export { inWindow, yearWindow, type DateWindow } from "./window.js";
