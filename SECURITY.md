# Security policy

## Reporting a vulnerability

Please report security vulnerabilities privately, in one of these ways:

- **GitHub:** the **Security** tab of this repository → **Report a vulnerability** (private vulnerability reporting).
- **Email:** **support@saltusco.com**, with "Security" in the subject.

Do **not** open a public GitHub issue, discussion or pull request for a security problem. Public reports put users at risk before a fix is available.

Helpful details to include:

- a description of the issue and its impact
- steps to reproduce, or a proof of concept
- the CLI version (`saltus --version`) and your operating system

We will acknowledge your report and keep you informed while we work on a fix. Please give us a reasonable time to fix the issue before you disclose it publicly.

## Scope

- The `saltus` command-line interface in this repository and the `@saltusco/cli` package on npm.
- The Saltus CLI API it talks to (`/api/v1/cli`), when the problem is reachable through the CLI.

Please don't test against other people's accounts or data, and don't run denial-of-service or automated scanning against Saltus servers.

## Supported versions

Security fixes go into the latest published version. Update with `saltus update`, which prints the command to run.

## What the CLI is designed to protect

- Your Saltus key: stored only in your user's config folder with owner-only permissions, sent only to the Saltus API it belongs to, over https, and never printed.
- Your code: the CLI never uploads code, file names or folder paths. See "What the CLI sends, and what it never sends" in the README.
- Your computer: git and other programs are run without a shell, by absolute path, and a repository's own settings can't make the CLI run a program.
