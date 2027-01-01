# PR Pulse

A read-only Chrome extension that shows all your open GitHub pull requests on one page: which are ready to merge, which are stuck and why, and how your stacks depend on each other.

No build step, no dependencies, no server. The extension talks directly to the GitHub API with your own token.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/dashboard-dark.png">
  <img src="docs/screenshots/dashboard-light.png" alt="PR Pulse dashboard: two dependent stacks and three standalone PRs with their CI, conflict, review and comment status, next to a sidebar with an overview, recent changes, review requests and builds">
</picture>

<sub>Screenshots use made-up data. The dashboard follows your system's light or dark theme.</sub>

- [Features](#features)
- [Install](#install)
- [GitHub token](#github-token)
- [Settings](#settings)
- [Privacy and security](#privacy-and-security)
- [How it works](#how-it-works)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [License](#license)

## Features

### Every PR at a glance

Each PR is one row with the same status columns:

| Column | Shows |
| --- | --- |
| **CI checks** | Passing, running, or how many checks fail and whether they are required |
| **Conflicts** | Merge conflicts with the base branch, or behind it |
| **Review** | Changes requested, approved or needs review, and by whom |
| **Comments** | Open review threads, resolved threads and total comments |

Under the title is the next step for that PR. Click a row for every reason it can't be merged yet, with links to failing checks, plus its branches and shortcut buttons.

![The "CI failing" filter is on and one PR is expanded, listing every reason it can't be merged yet](docs/screenshots/pr-details.png)

Labels are shown under each PR, and the filter box finds them too.

### Mergify merge queue

If a repo uses [Mergify](https://mergify.com), each PR also shows what Mergify is doing with it:

| Status | Meaning |
| --- | --- |
| **in merge queue** | The current step, batch size, and expected time when Mergify gives one |
| **left the merge queue** | When and why, e.g. failed checks or a conflict, and what is needed to get back in |
| **not queued yet** | What it is waiting for: approval, checks, or other PRs that have to merge first |
| **not queueing (label …)** | A label in your Mergify rules keeps it out |
| **not in the merge queue** | Mergify is active, but no status or open requirement was found |

Expand a PR for the full list and a link to Mergify's dashboard. There are also filters for PRs that are in the queue or left it. Nothing needs to be set up, and without Mergify none of this appears.

### Stacks and dependencies

PR Pulse reads GitHub's native stacks (`gh stack`, shown at `github.com/<owner>/<repo>/stack/<n>`).

- The **dependency map** shows what merges into what, coloured by the worst problem in each part. Click a node to jump to it.

  ```text
  main → Stack 1 → Stack 2 → PR #12
  ```

- Each stack is a card with its PRs in order, **including the ones already merged**, and counts of CI failures, conflicts, change requests and open comments.
- A stack based on the top branch of another stack is shown as depending on it. So is a single PR based on another of your open PRs.
- If the stacks API can't be read, stacks are inferred from branches and labelled "guessed from branches".

### Open many PRs with one click

- **Open all stacked PRs**
- **Open all standalone PRs** (PRs that are not part of a stack or chain)
- **Open N** on each stack

Tabs open in the background, in merge order. With a filter on, only the PRs on screen are opened.

### Filters

Chips above the list show only PRs that are ready to merge, need your action, have failing CI, merge conflicts, requested changes or open comments, or need review. Each has a count.

### Sidebar

- **Overview:** totals and problem counts. Click one to filter.
- **Since your last look:** what changed since you last had the dashboard open, plus 7 days of history.
- **Reviews for you:** other people's PRs waiting for your review, oldest first.
- **Desktop builds** (optional): latest production and staging builds per OS. See [Desktop builds](#desktop-builds).

### Badge and notifications

The toolbar badge shows how many PRs are ready to merge (green) or, if none are, how many are blocked (grey).

Chrome notifications tell you when a PR becomes mergeable or approved, CI goes red, conflicts or change requests appear, someone requests your review, or a production build lands or fails. More than three at once are combined into one. You can turn them off in Settings.

### Keyboard shortcuts

| Key | Action |
| --- | --- |
| `/` | Filter |
| `r` | Refresh |
| `e` | Expand or collapse all |
| `Esc` | Clear the filter |

## Install

Requires Chrome 119 or later.

1. Get the code:

   ```bash
   git clone https://github.com/zahid-arbisoft/pr-pulse.git
   ```

2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `pr-pulse` folder.
4. Click the PR Pulse toolbar icon. The dashboard opens in a tab with the Settings dialog.
5. Paste a [GitHub token](#github-token), save, and choose a passphrase to encrypt it with.

**To update:** run `git pull`, then click the reload icon on the PR Pulse card in `chrome://extensions`. Reloading only the dashboard tab leaves the old background worker running.

## GitHub token

The extension only needs read access. A [fine-grained token](https://github.com/settings/personal-access-tokens/new) with these **Read-only** repository permissions is recommended:

| Permission | Used for |
| --- | --- |
| Pull requests | PRs, labels, reviews, comments, stacks and Mergify's comments |
| Commit statuses | CI status |
| Actions | Workflow names on checks, and Desktop builds |
| Metadata | Required by GitHub, selected automatically |

A fine-grained token covers one owner (you or one organization). If your PRs span several private organizations, use a classic token with the `repo` scope. That scope also grants write access, which PR Pulse never uses.

If the token can't see something, the dashboard says so and shows what it could load.

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| **GitHub token** | empty | See above. Also has **Lock now**, **Change passphrase** and **Remove token** |
| **Your PRs** | `is:pr is:open author:@me archived:false` | Any GitHub search works, e.g. add `org:my-org` |
| **Reviews for you** | PRs where your review is requested | Leave empty to hide the card |
| **Project repo** | empty (all repos) | Set to `owner/repo` to limit both searches to one repo and turn on Desktop builds |
| **Auto-refresh** | 5 minutes | Runs in the background |
| **Desktop notifications** | on | Includes a test button |

## Privacy and security

- **Read-only.** PR Pulse sends only GraphQL queries and REST `GET` requests. The GraphQL client refuses mutations and subscriptions.
- **Your token stays in your browser.** It is used only to call GitHub.
- **The saved token is encrypted** with a passphrase you choose (AES-256-GCM, key from PBKDF2-SHA-256 with 600,000 iterations). You type the passphrase once each time Chrome starts or the extension reloads. Until then nothing refreshes, and the toolbar badge says "lock". The passphrase is never stored and can't be recovered; if you forget it, remove the token and add a new one.
- **Updating from a version without the lock?** Create a new token and revoke the old one. The old token was saved unencrypted, and Chrome's files can keep a leftover copy for a while.
- **What the lock can't stop.** While unlocked, the token is in Chrome's memory. Malware running under your account could read it there, or record you typing the passphrase. Use a dedicated, read-only token with an expiry date. Settings never shows the saved token again; **Remove token** deletes it from the browser, and you can revoke it [on GitHub](https://github.com/settings/tokens).

![Unlock dialog: a passphrase box over the dashboard, which still shows the PRs from the last refresh](docs/screenshots/unlock.png)

- **Cached PR data is not encrypted.** PR titles, branch names and reviewer names, including those from private repos, are stored as plain text and stay visible while locked. Removing the extension deletes them.
- **Limited connections.** The extension's content security policy only lets it contact the GitHub API and the server GitHub uses for Actions logs.
- **No analytics and no third-party server.**

| Chrome permission | Why |
| --- | --- |
| `storage` | Settings, the encrypted token and cached PR data |
| `alarms` | Periodic refresh |
| `notifications` | Desktop notifications |
| `https://api.github.com/*` | GitHub API |
| `https://*.blob.core.windows.net/*` | GitHub redirects Actions log downloads here (Desktop builds only) |

## How it works

The background service worker fetches from GitHub on a timer and saves the result in `chrome.storage.local`. The dashboard page renders from that storage and updates when it changes.

| File | Purpose |
| --- | --- |
| `manifest.json` | Manifest V3 definition |
| `background.js` | Service worker: refresh, badge, notifications, opening the dashboard |
| `dashboard.html`, `.css`, `.js` | The dashboard page |
| `lib/github.js` | Read-only GitHub client: PRs, checks and stacks |
| `lib/analyze.js` | Pure logic: verdicts, reasons, dependency chains, stats |
| `lib/builds.js` | Latest build per environment and OS |
| `lib/changes.js` | Compares refreshes to find what changed |
| `lib/store.js` | Settings and cache |
| `lib/mergify.js` | Reads Mergify's status from its checks and comments |
| `lib/vault.js` | Token encryption and the passphrase lock |
| `ui/prs.js` | Dependency map, stacks and PR rows |
| `ui/side.js` | Sidebar cards |
| `ui/util.js` | Formatting helpers |

### Desktop builds

This card appears when **Project repo** is set. It is meant for repos that build a desktop app with GitHub Actions.

- **Workflows** are matched by name: it must contain "build", "prod" or "stag", and "mac", "win" or "linux", e.g. `Build Desktop - Production (macOS)`.
- **Latest build** is the newest of the last 10 runs whose `build…` job succeeded. A newer failed or running build is flagged.
- **Version** comes from a job log line such as `Auto-bumped: 1.2.3 -> 1.2.4` or `Version pinned via workflow input: 1.2.4`. Without one, no version is found. Other formats can be added in `parseVersion` in `lib/builds.js`.

### Mergify status

Mergify's status comes from its own check runs and from the comments its bot posts. Comments are read only to find that status; their text is never saved. Mergify doesn't document these formats, so a change on their side could make the status incomplete, but the rest of the dashboard keeps working. Only the Mergify app on github.com is recognised for checks. Mergify's checks are left out of the CI column, because they stay "in progress" while Mergify waits.

### Limits

- Up to 200 PRs per refresh.
- GitHub computes mergeability on demand, so a PR can briefly show "Computing". Refresh again if it stays.
- If GitHub reports a PR as blocked but every visible requirement is met, the cause is usually a branch rule the API doesn't expose. The dashboard says so instead of guessing.
- Failing checks that aren't required are shown as warnings, not blockers.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| "The background part of PR Pulse is still running an older version" | Press **Reload extension**, then reopen the dashboard from the toolbar icon |
| "GitHub's stacks could not be read with this token" | Give the token **Pull requests: Read** on that repo. The box lists what GitHub returned |
| PRs from an organization are missing | Check the token covers that organization and was approved by it, or authorized for SSO if it is a classic token |
| Builds show HTTP 404 | Check the **Project repo** name and that the token has **Actions: Read** |

## Development

Plain JavaScript modules, with nothing to install or compile. Edit the files, then reload the extension in `chrome://extensions`.

When you change the shape of the fetched data, increase `DATA_VERSION` in `lib/store.js` so old cached data is fetched again.

Issues and pull requests are welcome. Please keep the extension read-only, and never include tokens or private repository data in issues, screenshots or commits.

## License

[MIT](LICENSE)
