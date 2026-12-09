# Saltus CLI

The Saltus CLI is a terminal front end to [Saltus](https://saltusco.com). It reads your own commits from local git repositories you choose and sends their metadata to Saltus, where you get your Wrapped card, journal entries, stats, summaries and exports.

> **Status: early development.** `login`, `logout`, `whoami` and `status` work. `saltus wrapped` works as an offline preview. The other commands are placeholders that print "Coming soon". No commit data is sent anywhere yet.

## Install from source

Requirements: Node.js 22 or newer, npm and git 2.37 or newer. Works on Windows (PowerShell and WSL), macOS and Linux.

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
| `saltus login [--force] [--name <name>]` | Log in to your Saltus account from this computer |
| `saltus logout` | Revoke this computer's key and remove it locally |
| `saltus whoami` | Show which account you are signed in as |
| `saltus wrapped` | Preview your Wrapped highlights from local git (offline) |
| `saltus connect git` | Connect local git so Saltus can read your own commits |
| `saltus repos add\|remove\|list` | Choose which repositories Saltus reads |
| `saltus tools` | Show your connected sources and their status |
| `saltus preview` | Show exactly what the next sync would send, without sending it |
| `saltus sync` | Send new commit metadata to Saltus |
| `saltus pause` / `resume` | Pause or resume syncing |
| `saltus private on\|off <repo>` | Private mode for a repository: only times and counts are sent, never commit messages |
| `saltus journal add\|list\|edit\|rm` | Write and manage journal entries |
| `saltus notes` | Show your notes |
| `saltus stats` | Show your coding stats |
| `saltus status` | Show login, API and sync status |
| `saltus forget <repo>\|--all` | Planned: delete the data the CLI has sent to Saltus (for one repository or everything), and its local settings |
| `saltus update` | Check for a newer version |
| `saltus --version` | Show the CLI version |

## Logging in

`saltus login` uses a device login, so you never type your password into the terminal:

1. The CLI asks Saltus for a one-time code and shows it, for example `WDJB-MJHT`.
2. It opens `https://product.saltusco.com/cli/activate?code=…` in your browser (or prints the link if it cannot). The CLI always builds this link itself.
3. You sign in on the website, check that the code matches, and approve this computer.
4. The CLI receives a key for this computer and saves it. It shows only the start of the key, never the whole thing.

Use `--name "Work laptop"` to choose how this computer appears in Saltus (default: its hostname), and `--force` to log in again.

**Where the key is stored:** a `credentials.json` file in your user config folder, readable only by you.

| OS | Folder | Permissions |
| --- | --- | --- |
| Windows | `%APPDATA%\saltus` | inherited access removed; only your user (set with `icacls`) |
| macOS | `~/Library/Application Support/saltus` | file `0600`, folder `0700` |
| Linux | `$XDG_CONFIG_HOME/saltus` or `~/.config/saltus` | file `0600`, folder `0700` |

**Logging out:** `saltus logout` revokes the key on the server and always deletes it from this computer, even when offline. You can also revoke any computer from the website in **Settings → Computers**, for example a laptop you no longer have.

`saltus whoami` shows the account you are logged in as. `saltus status` shows whether you are logged in, without contacting the server.

## What `saltus wrapped` reads

`saltus wrapped` reads commit metadata (dates, author emails, subjects, co-author trailers and changed-file counts) from the repositories you pick, using read-only git commands. It works offline, sends nothing and saves nothing (for now). It asks which folder to scan, which repositories to include, and which author emails are yours, then prints a short summary of your year.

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
