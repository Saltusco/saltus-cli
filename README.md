# Saltus CLI

The Saltus CLI is a terminal front end to [Saltus](https://saltusco.com). It reads your own commits from local git repositories you choose and sends their metadata to Saltus, where you get your Wrapped card, journal entries, stats, summaries and exports.

It never uploads your code, file names or folder paths, and it has no telemetry. See [What the CLI sends](#what-the-cli-sends-and-what-it-never-sends).

## Install

Requirements: Node.js 22 or newer and git 2.37 or newer. Works on Windows (PowerShell and WSL), macOS and Linux.

```sh
npm install -g @saltusco/cli
saltus --version
```

Run `saltus` on its own for a menu tailored to your login and connected repos. Notes filters search your latest 50 notes. Requests, projects and the full dashboard open in your browser. Use `saltus help` for all commands, or `saltus help <command>` for help on one command. `saltus update` checks npm for a newer version and prints the command to update; it never installs anything itself.

## Commands

| Command | Description |
| --- | --- |
| `saltus help [command]` | Show help for the CLI or a single command |
| `saltus login [--force] [--name <name>]` | Log in to your Saltus account from this computer |
| `saltus logout` | Revoke this computer's key and remove it locally |
| `saltus whoami` | Show which account you are signed in as |
| `saltus status` | Show login, API and sync status |
| `saltus wrapped [folders...]` | Your 2026 in commits from local git, then (if you choose) your shareable Wrapped card |
| `saltus wrapped --delete` | Delete your 2026 Wrapped card |
| `saltus connect git [folders...]` | Connect repositories: pick repos and emails, import the last 60 days |
| `saltus repos list\|add\|rename\|remove` | List, rename or remove connected repositories (`remove` also deletes their synced commits) |
| `saltus preview` | Show exactly what the next sync would send, without sending it |
| `saltus sync [--quiet]` | Send new commits (and journal entries written offline) to Saltus |
| `saltus sync --schedule on\|off` | Sync every hour in the background (Task Scheduler, launchd, systemd or cron) |
| `saltus pause` / `resume` | Pause or resume syncing |
| `saltus private on\|off <repo>` | Private mode for a repository: only times and counts are sent, never commit messages |
| `saltus journal "text"` / `list\|edit\|rm` | Write and manage journal entries (works offline) |
| `saltus notes [--limit N]` | Your latest notes (default 10, at most 50), newest first, each with its link |
| `saltus stats [--week\|--month\|--from D --to D]` | Commits, pull requests, active repos and streak (default: the last 7 days) |
| `saltus tools` | Show your connected sources: GitHub, the CLI and the computers signed in |
| `saltus forget <repo>\|--all` | Delete the data the CLI has sent to Saltus (for one repository or everything), and its local settings |
| `saltus update` | Check npm for a newer version and print the command to update |
| `saltus --version` | Show the CLI version |

`notes`, `stats` and `tools` say "Not available yet" when your account doesn't have that feature yet.

## Logging in

`saltus login` uses a device login, so you never type your password into the terminal:

1. The CLI asks Saltus for a one-time code and shows it, for example `WDJB-MJHT`.
2. It opens `https://product.saltusco.com/cli/activate` in your browser (or prints the link if it cannot). The CLI always builds this link itself, and the code is never part of it.
3. You sign in on the website, type the code shown in your terminal, and approve this computer.
4. The CLI receives a key for this computer and saves it. It shows only the start of the key, never the whole thing.

Use `--name "Work laptop"` to choose how this computer appears in Saltus (default: its hostname), and `--force` to log in again.

**Where the key is stored:** a `credentials.json` file in your user config folder, readable only by you.

| OS | Folder | Permissions |
| --- | --- | --- |
| Windows | `%APPDATA%\saltus` | inherited access removed; only your user (set with `icacls`) |
| macOS | `~/Library/Application Support/saltus` | file `0600`, folder `0700` |
| Linux | `$XDG_CONFIG_HOME/saltus` or `~/.config/saltus` | file `0600`, folder `0700` |

**Logging out:** `saltus logout` revokes the interactive key and removes it from this computer even when offline. If you approved separate background sync, uploads keep running for that account. Revoke the computer in **Settings → Computers** to stop both forms of access. If you sign back in, approve the same Saltus account to keep the existing setup.

`saltus whoami` shows the account you are logged in as. `saltus status` shows whether you are logged in, your repos and sync state, and (when logged in) your totals on Saltus. Logged out, it works without contacting the server.

## Commit sync

```sh
saltus connect git ~/code     # pick repos, label them, pick and verify your emails, import 60 days, sync hourly
saltus preview                # exactly what the next sync would send; sends nothing
saltus sync                   # send new commits now
saltus private on <repo>      # never send that repo's commit messages (and clear stored ones)
saltus pause / saltus resume  # stop and restart syncing
saltus status                 # account, repos, last sync, unsent commits, CLI version
```

- **Repos** are identified to Saltus by a random 22-character key generated on your computer, the label you choose (default: the folder name) and the host family (github, gitlab, bitbucket, azure, other or none), worked out locally from the remote. The remote URL and folder path never leave your computer.
- **saltusco.com is in charge:** every sync, `saltus repos list` and `saltus status` ask Saltus for your repos first. A label or private mode changed on the website is used here; a repo removed on the website stops syncing here and is mentioned once ("… was removed on saltusco.com, so it's no longer synced"). The CLI never registers a removed repo again on its own: run `saltus connect git` to add it back.
- **Labels:** when connecting, a label of just `y`, `yes`, `n` or `no` is checked with you first (it was probably meant as an answer). On the "Upload them?" screen you can type a repo's number to rename it before uploading.
- **Emails:** only commits by emails you pick *and* have verified with Saltus are sent. Unverified emails get a one-time code by email; commits from an email you don't verify are never sent.
- **Which commits:** non-merge commits on local and remote-tracking branches, authored on or after the day 60 days before you connected the repo. Each commit is sent once: the CLI remembers which SHAs Saltus has (it never decides by date), and a commit found in two clones is sent once.
- **Fetching:** `connect git` runs `git fetch --quiet` first (30 s timeout, no password prompts; any failure is ignored). The fetch only uses https and ssh remotes, runs no hooks, submodules or maintenance, and is skipped when the repository's own `.git/config` sets something that could make git start a program (such as `core.sshCommand`, a credential helper, `url.*.insteadOf` or `remote.*.uploadpack`). Your global git settings are used as usual.
- **Hourly sync:** `connect git` turns it on by default (`saltus sync --schedule on` does the same; `--schedule off` turns it off). It installs an hourly `saltus sync --quiet` for your user only, no admin rights:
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

Run inside a connected repository, an entry also records that repo, its current branch and the last commit SHA. In a repository in private mode the branch name is never sent. Entries are saved on your computer first, so they work offline: they're sent on the next sync.

## Saltus Wrapped

`saltus wrapped` turns your 2026 commits into a Wrapped card. Run it on the computer that has most of your code: it reads only the git repositories on this machine.

```sh
saltus wrapped                 # pick a folder and repositories interactively
saltus wrapped ~/code ~/work   # scan these folders (every repository found, 3 levels down)
```

1. **Scan.** The folder prompt starts at your home folder; you can type a path relative to it, an absolute path, or `~/…`. It reads commit metadata from local and remote-tracking branches with read-only git commands. Merge commits are skipped, and the same commit in two clones is counted once. A git worktree is counted as part of its main repository, not as a repository of its own (the same applies to `connect git`). Dates use each commit's author time in the author's own timezone.
2. **Which commits are yours?** It lists the commit authors (bots such as dependabot, renovate and github-actions are hidden) with the emails it thinks are yours already ticked: your `git config user.email` (global and per repository) and, if you're logged in, your Saltus account email. Type numbers to tick or untick, then press Enter.
3. **Teaser.** Your commits, longest streak, busiest hour, biggest day and top language, computed offline.
4. **Your card (optional).** Say yes to "Get your full card?" and the CLI logs you in if needed, warns you if you already have a 2026 Wrapped (uploading replaces it), shows exactly what will be uploaded and asks again. After the upload it prints your persona and your share link (`https://product.saltusco.com/wrapped/…`), and offers to open it. If the upload replaced an earlier card, the link is opened with `?v=…` added, so your browser shows the new card rather than a cached copy.

**What is uploaded:** commits per day and per hour of the week, the number of repositories, lines added and removed (lock files, minified files and `node_modules/`, `dist/`, `build/`, `out/`, `vendor/`, `.next/`, `coverage/` don't count), how many changed files were in each language (from a fixed list; Markdown, JSON, YAML and TOML aren't counted) and up to three words from your commit subjects, only from a fixed list of neutral developer words, such as "fix" or "login".

**Never uploaded:** your code, repository names, file names, commit messages or emails.

Without a terminal (for example in a script), pass the folders and your email, and `--yes` to upload without questions:

```sh
saltus wrapped ~/code --email you@example.com --email you@work.example --yes
```

Without `--yes` it shows the teaser and uploads nothing. `--yes` never opens a browser.

To delete your card (the share link stops working):

```sh
saltus wrapped --delete        # asks first; add --yes to skip the question
```

## What the CLI sends, and what it never sends

**Login:** the computer name (your hostname unless you pass `--name`) and the CLI version. Every request also sends the CLI version in its User-Agent.

**Wrapped:** only your Wrapped totals, when you confirm the upload (see [Saltus Wrapped](#saltus-wrapped)).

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
saltus logout                    # revokes this computer's key, deletes it here and removes the hourly sync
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
