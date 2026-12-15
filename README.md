# start-worklog

A [Claude Code](https://claude.com/claude-code) skill that starts your day. Type `/start-worklog` to see where you left off, and what is done and not done for yesterday, this week and this month.

It is like `/recap`, but for days and across all your projects instead of one session.

## Example

This example is made up.

```
Recap: You were fixing card errors in the shop checkout. Next: get the tests on #52 passing.

Start here
- Shop: #52 has failing checks
- Docs: Sam is waiting for your review of #18

Yesterday · Mon 9 Mar
Done (5)
- Shop · #48 fixed: card errors are clear
  - #50 changed: checkout on one page
  - 2 commits changed
- Docs · #18 done: install guide

Not done (2)
- Shop · #52 waiting: save the cart between visits, checks failing
- Docs · 2 commits not pushed

Earlier this week · 3 Mar – 8 Mar
...

Earlier this month · 8 Feb – 2 Mar
...
```

## Install

You need [Node.js](https://nodejs.org) 20 or newer, Git, and the [GitHub CLI](https://cli.github.com), signed in with `gh auth login`.

```
git clone https://github.com/kendramoss/start-worklog ~/.claude/skills/start-worklog
```

Then start a new Claude Code session and type `/start-worklog`.

You can add a word to see less: `/start-worklog yesterday`, `/start-worklog week`, `/start-worklog month`, or a project name.

To update, run `git pull` in that folder.

## What it reads

| | Source |
|---|---|
| **Done** | Your merged pull requests, issues you closed or were assigned, and commits you made without a pull request |
| **Not done** | Your open pull requests and issues, changed files you have not committed, and commits you have not pushed |
| **Where you left off** | Recaps that Claude Code already saved on your computer |

- Items are grouped by project, one per line, with one word for what happened: fixed (a bug label or a "Fix" title), changed, done, planned (open issue), waiting (open pull request), not committed or not pushed.
- Each item appears once. The periods do not overlap: "this week" is the 7 days before today, without yesterday, and "this month" is the 30 days before today, without that week.
- An open item is listed under the day it was last changed on GitHub.
- An issue closed by one of your pull requests counts as part of that pull request.
- Issues closed as "not planned" or "duplicate" do not count as done.
- Local folders are checked on their current branch only.
- Recaps appear only if Claude Code's recaps setting is on (`/config`).

## Settings

Settings are optional. Create `~/.claude/start-worklog.json`:

```json
{
  "users": ["my-login", "my-second-login"],
  "skip": ["some-organisation", "my-login/old-repo"],
  "names": { "my-login/shop-frontend-v2": "Shop" },
  "folders": ["~", "~/code"],
  "recaps": true
}
```

| Setting | Meaning | If you leave it out |
|---|---|---|
| `users` | GitHub accounts that are you | The account `gh` is signed in with |
| `skip` | Owners or repos to leave out. Recaps from sessions started inside those repos are left out too | Nothing is left out |
| `names` | Names to show instead of repo names | The repo name |
| `folders` | Where to look for local repos, up to two folders deep | Your home folder |
| `recaps` | Read Claude Code's saved recaps | `true` |

## Speed

Collecting the data takes several seconds. So each run saves its result, and the next run within the hour (and on the same day) shows that saved result at once and refreshes it in the background. The first line says when it was saved.

To have a fresh result ready before you ask, refresh it whenever Claude Code starts. Add this to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [
      { "matcher": "startup", "hooks": [
        { "type": "command", "command": "node ~/.claude/skills/start-worklog/scripts/start-worklog.mjs --warm", "async": true }
      ] }
    ]
  }
}
```

`--warm` returns at once and refreshes in the background, at most once every 10 minutes. `--live` skips the saved result.

## Privacy

The script only reads. It sends search queries to GitHub through `gh` and nothing to any other service. Its output, which includes titles from your private repos and your recaps, goes into your Claude Code session so Claude can summarise it. The last result is saved in `~/.claude/start-worklog-saved.txt`, readable only by you where the system allows, so the next run can show it at once.

## Without Claude

```
node scripts/start-worklog.mjs
```

prints the same data as plain text. Run the tests with `node --test`.

## Licence

MIT
