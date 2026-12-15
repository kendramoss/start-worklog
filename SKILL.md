---
name: start-worklog
description: Start-of-day recap of the user's own work. Says where they left off, then lists done and not done for yesterday, this week and this month. Use when the user types /start-worklog, or asks to start their day, for a worklog or standup notes, or what they finished or still have open recently.
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/scripts/start-worklog.mjs")
---

# Start worklog

Like `/recap`, but for days instead of one session.

!`node "${CLAUDE_SKILL_DIR}/scripts/start-worklog.mjs"`

If there is nothing above, run `node "${CLAUDE_SKILL_DIR}/scripts/start-worklog.mjs"` once.

Write the worklog by the rules above. If the user passed a word after the command, narrow the answer: `today`, `yesterday`, `week` or `month` shows only that period, and a project name shows only that project. They passed: "$ARGUMENTS"
