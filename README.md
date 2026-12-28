# Saltus CLI

Use [Saltus](https://saltusco.com) to turn local Git history into a yearly Wrapped card or keep a work journal from your terminal. You decide which repositories to include and whether to enable ongoing sync.

It never uploads your code, file names or folder paths, and it has no telemetry. See [What the CLI sends](#what-the-cli-sends-and-what-it-never-sends).

## Install

Requirements: Node.js 22 or newer and git 2.37 or newer. Works on Windows (PowerShell and WSL), macOS and Linux.

```sh
npm install -g @saltusco/cli
saltus --version
```

## Quick start

Run `saltus` for the interactive menu, or start in a Git checkout with one of these workflows.

### Preview your year

```sh
saltus wrapped .
```

Tick your author emails and confirm each one with a code sent to that inbox (no account needed). The preview counts only confirmed emails, and before you publish Saltus shows any change to the count and why. GitHub noreply addresses count when you sign in with GitHub.

### Keep a work journal

```sh
saltus signup          # new here; already have an account? saltus login
saltus connect git .
saltus journal "Walked the support team through the new search filters"
saltus preview
saltus sync
saltus notes --browse
```

Review the history range before confirming the initial import. The preview command shows pending changes for the next sync. Use `saltus request` in an interactive terminal to generate a note for a date range; it asks whether the note is for a client or just you, and sets the tone to match.

### Troubleshooting

- **Missing commits** — Run `git log -5 --format="%ae"` in the checkout and check the addresses against `saltus status`. Verify work addresses or connect GitHub for noreply addresses.
- **Browser on another device** — Use `saltus login --device` and enter the activation code on the Saltus page.
- **Unsent changes** — Check `saltus status` for paused sync or a missing schedule. Run `saltus sync` when connected.
- **Command help** — Run `saltus help <command>`. To check for a newer version, run `saltus update`.

## Commands

| Command | Description |
| --- | --- |
| `saltus help [command]` | Show help for the CLI or a single command |
| `saltus version` | Show the CLI version |
| `saltus update` | Check npm for a newer version and print the command to update |
| `saltus login [--force] [--name <name>]` | Log in to your Saltus account from this computer |
| `saltus login --email\|--google\|--github` | Choose a sign-in method directly |
| `saltus signup` | Create a free account with email, Google or GitHub |
| `saltus signup --invite <code>` | The same, crediting the friend who invited you |
| `saltus invite` | Your invite link, and the free months of Pro it has earned |
| `saltus login --signup` | Create a free account and verify your email in the terminal |
| `saltus whoami` | Show which account you are signed in as |
| `saltus logout` | Sign out of Saltus (approved background sync keeps running) |
| `saltus disconnect` | Disconnect this computer and stop uploads |
| `saltus wrapped [folders...]` | Your 2026 in commits from local git, then (if you choose) your shareable Wrapped card |
| `saltus wrapped --delete` | Delete your 2026 Wrapped card |
| `saltus connect git [folders...]` | Connect repositories: pick repos and emails, choose today, 30, 90 or 365 days of history |
| `saltus repos list\|add\|rename\|remove` | List, rename or remove connected repositories (`remove` also deletes their synced commits) |
| `saltus preview` | Show exactly what the next sync would send, without sending it |
| `saltus sync [--quiet]` | Send new commits (and journal entries written offline) to Saltus |
| `saltus sync --schedule on\|off` | Sync every hour in the background (Task Scheduler, launchd, systemd or cron) |
| `saltus pause` / `resume` | Pause or resume syncing |
| `saltus private on\|off <repo>` | Private mode for a repository: only times and counts are sent, never commit messages |
| `saltus status` | Show account, repositories and sync status |
| `saltus journal "text"` / `list\|edit\|rm` | Write and manage journal entries while signed in, including offline |
| `saltus projects` | Create projects, choose sources and manage reporting |
| `saltus notes [--limit N]` | Your latest notes (default 10, at most 50), newest first, each with its link |
| `saltus notes --browse` | Browse all notes or filter by reporting period |
| `saltus request [--print]` | Write a report on your work for any period, for a client or for yourself. Opens it in your browser; `--print` shows it all in the terminal |
| `saltus stats [--week\|--month\|--from D --to D]` | Commits, pull requests, active repos and streak (default: the last 7 days) |
| `saltus tools` | Show your connected sources: GitHub, the CLI and the computers signed in |
| `saltus pro` | Compare plans and open pricing or billing |
| `saltus forget <repo>\|--all` | Delete the data the CLI has sent to Saltus (for one repository or everything), and its local settings |

`notes`, `stats` and `tools` say "Not available yet" when your account doesn't have that feature yet.

## Logging in

New to Saltus? Run `saltus signup` and create an account with email, Google or GitHub (Google and GitHub sign you in if the account already exists). Already have one? Choose email, Google or GitHub with `saltus login`. Email sign-in uses a six-digit code. Google and GitHub open the chosen provider in your browser and return to the waiting terminal on the same computer. Use `saltus login --device` for manual computer activation.

`saltus pro` lists benefits and prices, then offers to open pricing for guests or Billing for signed-in users. In the repository menu, Connect GitHub opens Integrations and Connect Local Git stays in your terminal.

After publishing Wrapped you can choose to track the selected repositories. This imports up to 365 days of verified activity and requests ongoing background sync. Declining leaves your card available.

Use `--name "Work laptop"` to choose how this computer appears in Saltus (default: its hostname), and `--force` to log in again.

**Where the key is stored:** a `credentials.json` file in your user config folder, readable only by you.

| OS | Folder | Permissions |
| --- | --- | --- |
| Windows | `%APPDATA%\saltus` | inherited access removed; only your user (set with `icacls`) |
| macOS | `~/Library/Application Support/saltus` | file `0600`, folder `0700` |
| Linux | `$XDG_CONFIG_HOME/saltus` or `~/.config/saltus` | file `0600`, folder `0700` |

**Signing out** — `saltus logout` ends your interactive session. Separately approved background sync continues. Use `saltus disconnect` to stop future uploads.

`saltus whoami` shows the account you are logged in as. `saltus status` shows whether you are logged in, your repos and sync state, and (when logged in) your totals on Saltus. Logged out, it works without contacting the server.

## Commit sync

```sh
saltus connect git ~/code     # choose repos and history, verify emails and set up sync
saltus preview                # exactly what the next sync would send; sends nothing
saltus sync                   # send new commits now
saltus private on <repo>      # never send that repo's commit messages (and clear stored ones)
saltus pause / saltus resume  # stop and restart syncing
saltus status                 # account, repos, last sync, unsent commits, CLI version
```

- **Repos** are identified to Saltus by a random 22-character key generated on your computer, the label you choose (default: the folder name) and the host family (github, gitlab, bitbucket, azure, other or none), worked out locally from the remote. The remote URL and folder path never leave your computer.
- **saltusco.com is in charge:** every sync, `saltus repos list` and `saltus status` ask Saltus for your repos first. A label or private mode changed on the website is used here; a repo removed on the website stops syncing here and is mentioned once ("… was removed on saltusco.com, so it's no longer synced"). The CLI never registers a removed repo again on its own: run `saltus connect git` to add it back.
- **Repository labels** default to the folder name. Choose a different label if the name is unavailable. You can rename a connected repo with `saltus repos rename`.
- **Emails:** only commits by emails you pick *and* have verified with Saltus are sent. Unverified emails get a one-time code by email; commits from an email you don't verify are never sent.
- **Which commits:** non-merge commits on local and remote-tracking branches, authored on or after the first day of the import period you chose. Each commit is sent once: the CLI remembers which SHAs Saltus has (it never decides by date), and a commit found in two clones is sent once.
- **Fetching:** `connect git` runs `git fetch --quiet` first (30 s timeout, no password prompts; any failure is ignored). The fetch only uses https and ssh remotes, runs no hooks, submodules or maintenance, and is skipped when the repository's own `.git/config` sets something that could make git start a program (such as `core.sshCommand`, a credential helper, `url.*.insteadOf` or `remote.*.uploadpack`). Your global git settings are used as usual.
- **Hourly sync** runs `saltus sync --quiet` under your own user account. The scheduler depends on your operating system.
  - **Windows:** a Task Scheduler task "Saltus sync". It starts `wscript.exe` with a small launcher (`saltus-sync.js` in the config folder) that runs node with its window hidden, so no console window flashes every hour.
  - **macOS:** a LaunchAgent `~/Library/LaunchAgents/com.saltusco.sync.plist` (every 3600 s), loaded for your user.
  - **Linux:** a systemd user timer `saltus-sync.timer`, or, without a systemd user session, one crontab line ending in `# saltus-sync` (no other line is touched).

  Explicitly turn hourly sync on with `saltus sync --schedule on`, or approve it when connecting repos. With separate background approval the schedule survives CLI sign-out. `saltus sync --schedule off` removes the task and ends the background permission, while `saltus forget --all` also clears local sync data. On an older backend the schedule uses the interactive key and is still removed on logout. If an old schedule was removed, `saltus login` can offer to restore it. Run `saltus status` to check the schedule and its last run or diagnose a moved executable. The scheduler respects `saltus pause` and uses a lock to prevent overlap.
- **Background sync:** if automatic sync is on and the last sync was over an hour ago, any `saltus` command starts `saltus sync --quiet` in the background afterwards. It never delays the command or prints anything. `saltus pause` stops it.
- **Busy or offline:** if Saltus asks the CLI to slow down, or you're offline, nothing is lost: the rest is sent on a later sync. A commit Saltus refuses (for example a date in the future) is reported once and not retried.

Local sync settings live in `sync.json` next to `credentials.json`, with the same permissions.

## Journal

```sh
saltus journal "Fixed the flaky login test" --tag tests
saltus journal "1:1 notes" --private
saltus journal list
saltus journal edit 42 "New text"
saltus journal rm 42
```

Run inside a connected repository, an entry also records that repo, its current branch and the last commit SHA. In a repository in private mode the branch name is never sent. Private entries sync to your journal and are excluded from generated notes. While signed in, entries are saved on your computer first, so they work offline and they're sent on the next sync.

## Saltus Wrapped

`saltus wrapped` turns your 2026 commits into a Wrapped card. Run it on the computer that has most of your code: it reads only the git repositories on this machine.

```sh
saltus wrapped                 # pick a folder and repositories interactively
saltus wrapped ~/code ~/work   # scan both folders for repositories
```

1. **Scan.** Use an absolute path or a path relative to your current directory. It reads commit metadata from local and remote-tracking branches with read-only git commands. Merge commits are skipped, and the same commit in two clones is counted once. A git worktree is counted as part of its main repository, not as a repository of its own (the same applies to `connect git`). Dates use each commit's author time in the author's own timezone.
2. **Which commits are yours?** It lists the commit authors (bots such as dependabot, renovate and github-actions are hidden) with the emails it thinks are yours already ticked: your `git config user.email` (global and per repository) and, if you're logged in, your Saltus account email. Type numbers to tick or untick, then press Enter.
3. **Prove your emails.** For each ticked email that isn't already verified on your account, Saltus emails a 6-digit code to that address; type it to confirm (Enter skips the email, `r` sends a new code). This works before you have an account. GitHub noreply addresses can't receive mail: their commits count if you sign in with GitHub when you publish. An address that can't receive mail (such as `.local`) is skipped. Limits: 5 addresses per run, 1 minute between codes to the same address, 3 codes per address an hour.
4. **Teaser.** Your commits, longest streak, busiest hour, biggest day and top language, from confirmed emails only. Commits from a GitHub noreply address are shown as "+N when you sign in with GitHub".
5. **Your card (optional).** Say yes to "Get your full card?" and the CLI logs you in (or creates your account) if needed. Your confirmed emails become verified commit emails on your account. An address already verified by another Saltus account is not counted. If the count changes, Saltus lists each email that was added or dropped and why, before you agree to upload. The CLI also warns you if you already have a 2026 Wrapped (uploading replaces it), shows exactly what will be uploaded and asks again. After the upload it prints your persona and your share link (`https://product.saltusco.com/wrapped/…`), and offers to open it. If the upload replaced an earlier card, the link is opened with `?v=…` added, so your browser shows the new card rather than a cached copy.

**What is uploaded:** commits per day and per hour of the week, the number of repositories, lines added and removed (lock files, minified files and `node_modules/`, `dist/`, `build/`, `out/`, `vendor/`, `.next/`, `coverage/` don't count), how many changed files were in each language (from a fixed list; Markdown, JSON, YAML and TOML aren't counted) and up to three words from your commit subjects, only from a fixed list of neutral developer words, such as "fix" or "login".

**Excluded from the Wrapped payload:** your code, repository names, file names, commit messages or emails.

Without a terminal (for example in a script), pass the folders and your email, and `--yes` to upload without questions:

```sh
saltus wrapped ~/code --email you@example.com --email you@work.example --yes
```

In noninteractive mode, omitting `--yes` shows the teaser and uploads nothing. With `--yes`, sign in first: no codes are sent, so only addresses already verified on your account count. Interactive runs ask for codes whether you tick emails or pass `--email`. `--yes` never opens a browser.

To delete your card (the share link stops working):

```sh
saltus wrapped --delete        # asks first; add --yes to skip the question
```

## What the CLI sends, and what it never sends

**Login:** your chosen sign-in details and the computer name (your hostname unless you pass `--name`) and the CLI version. Every request also sends the CLI version in its User-Agent.

**Wrapped:** each email you ask to confirm, so Saltus can send it a code; then activity totals, language counts and up to three allowlisted words, when you confirm the upload (see [Saltus Wrapped](#saltus-wrapped)).

**Commit sync, per commit:** its SHA, author time with timezone offset, your (verified) author email, how many files and lines changed, file-extension counts (for example `.ts: 3`), co-author emails from `Co-authored-by:` lines and, unless the repo is in private mode, its full message, subject and body (up to 2,000 characters). Commit messages are used to write your notes.

**Journal:** the entries you write, with their tags and time and, inside a connected repo, its key, the last commit SHA and (unless the repo is in private mode) the branch name.

**Never sends:**

- your code or file contents
- file names, folder names you didn't choose as a label, or absolute paths
- remote URLs or credentials
- commits by other people, bots or unverified emails
- environment variables

`saltus preview` shows exactly what the next sync would send before anything leaves your machine. The CLI has no telemetry, analytics or crash reporting. Apart from `git fetch` to your own remotes (see [Commit sync](#commit-sync)), it talks to Saltus and checks the npm registry for this package's latest version. Interactive commands check at most once every 24 hours. Set `SALTUS_NO_UPDATE_NOTICE=1` to turn off automatic checks. `saltus update` still works on request.

## Removing your data and uninstalling

Delete what the CLI has sent to Saltus:

```sh
saltus forget <repo>      # one repository's synced commits (type its label to confirm)
saltus forget --all       # all CLI sync data: repos, commits and journal entries (type "forget all" to confirm)
saltus wrapped --delete   # your Wrapped card, if you made one
```

`saltus forget --all` also clears the sync settings on this computer and removes the hourly sync. It keeps your login and your Wrapped card. To delete single journal entries instead, use `saltus journal rm <id>`.

Then sign this computer out and uninstall:

```sh
saltus logout                    # Sign out of Saltus.
npm uninstall -g @saltusco/cli
```

Finally, delete the config folder if it is still there (`%APPDATA%\saltus` on Windows, `~/Library/Application Support/saltus` on macOS, `$XDG_CONFIG_HOME/saltus` or `~/.config/saltus` on Linux).

## Security

Please report vulnerabilities privately, through this repository's **Security** tab (**Report a vulnerability**) or by email to **support@saltusco.com** with "Security" in the subject. Don't open a public issue. See [SECURITY.md](SECURITY.md) for details.

## Development

Building from source needs Node.js 22 or newer, npm and git 2.37 or newer.

```sh
git clone https://github.com/Saltusco/saltus-cli.git
cd saltus-cli
npm ci              # install exact dependency versions
npm run typecheck   # TypeScript, strict mode
npm run lint        # ESLint
npm test            # Vitest
npm run build       # compile to dist/
node dist/index.js --help
```

To put a development build on your PATH as `saltus`, run `npm link` (undo with `npm unlink -g @saltusco/cli`). Install scripts from dependencies are disabled in `.npmrc` (`ignore-scripts=true`).

Every commit is checked for secrets with [gitleaks](https://github.com/gitleaks/gitleaks), in CI across the full history and, once you run `npm run hooks:install`, locally by a pre-commit hook (`.githooks/pre-commit`, which runs `gitleaks protect --staged`). The hook needs gitleaks installed (`winget install --id Gitleaks.Gitleaks -e`, `brew install gitleaks`, or a release from the gitleaks releases page).

## Licence

[MIT](LICENSE). Copyright (c) 2026 SaltusTech Ltd.
