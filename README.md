# Saltus CLI

The Saltus CLI is a terminal front end to [Saltus](https://saltusco.com). It reads your own commits from local git repositories you choose and sends their metadata to Saltus, where you get your Wrapped card, journal entries, stats, summaries and exports.

> **Status: early development.** The commands below exist as placeholders and print "Coming soon". Nothing is read from git and nothing is sent anywhere yet.

## Install from source

Requirements: Node.js 22 or newer, npm and git. Works on Windows (PowerShell and WSL), macOS and Linux.

```sh
git clone https://github.com/Saltusco/saltus-cli.git
cd saltus-cli
npm ci
npm run build
node dist/index.js --help
```

To put `saltus` on your PATH while developing, run `npm link` (undo with `npm unlink -g @saltusco/cli`).

## Planned commands

| Command | Description |
| --- | --- |
| `saltus help [command]` | Show help for the CLI or a single command |
| `saltus login` / `logout` | Sign in to or out of your Saltus account |
| `saltus whoami` | Show which account you are signed in as |
| `saltus wrapped` | Show your Wrapped card |
| `saltus connect git` | Connect local git so Saltus can read your own commits |
| `saltus repos add\|remove\|list` | Choose which repositories Saltus reads |
| `saltus tools` | List the developer tools Saltus can connect to |
| `saltus preview` | Show exactly what the next sync would send, without sending it |
| `saltus sync` | Send new commit metadata to Saltus |
| `saltus pause` / `resume` | Pause or resume syncing |
| `saltus private on\|off` | Private mode: nothing is sent while it is on |
| `saltus journal add\|list\|edit\|rm` | Write and manage journal entries |
| `saltus notes` | Show your notes |
| `saltus stats` | Show your coding stats |
| `saltus status` | Show sign-in, sync and privacy status |
| `saltus forget` | Delete data the CLI has stored on this machine |
| `saltus update` | Check for a newer version |
| `saltus --version` | Show the CLI version |

## What the CLI sends, and what it never sends

**Sends:** commit metadata from the repositories you choose, and nothing from any other repository.

**Never sends:**

- your code or file contents
- absolute file paths
- environment variables

`saltus preview` will show exactly what a sync would send before anything leaves your machine. The CLI has no telemetry, analytics or crash reporting.

## Development

```sh
npm ci              # install exact dependency versions
npm run typecheck   # TypeScript, strict mode
npm run lint        # ESLint
npm test            # Vitest
npm run build       # compile to dist/
```

Install scripts from dependencies are disabled in `.npmrc` (`ignore-scripts=true`).

## Secret scanning

Every commit is checked for secrets with [gitleaks](https://github.com/gitleaks/gitleaks), locally by a pre-commit hook and in CI across the full history.

1. Install gitleaks:
   - Windows: `winget install --id Gitleaks.Gitleaks -e`
   - macOS: `brew install gitleaks`
   - Linux: download a release from the gitleaks releases page
2. Turn on the hook (once per clone):

   ```sh
   npm run hooks:install
   ```

   This runs a small dependency-free script (`scripts/install-hooks.mjs`) that sets `git config core.hooksPath .githooks`. The hook in `.githooks/pre-commit` runs `gitleaks protect --staged` and blocks the commit if it finds anything.

## Security

See [SECURITY.md](SECURITY.md) to report a vulnerability.
