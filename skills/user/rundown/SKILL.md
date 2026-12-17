---
name: rundown
description: When the user types /rundown (or /rundown file) or asks where things stand - a fresh four-section snapshot of all the work.
---

# rundown

A full current snapshot, read-only: no closing, merging, dispatching, steering or answering during it. Read state with `mate status`, `mate status <id>` and `mate backlog list`; never `mate inbox` or `mate wait` (they mark results seen).

Four sections, in this order, each always present (with its empty line when there is nothing):

1. **Your call** - only what needs the user now: a decision, a PR to approve, a credential, a blocker only they can clear. Empty: "Nothing needs you right now."
2. **Landed** - merged PRs, finished surveys and local landings. Empty: "Nothing landed recently."
3. **Underway** - live work, one line each. Empty: "Nothing is underway."
4. **Next up** - queued or waiting work with what it waits on, and decisions deferred to a date. Empty: "Nothing is queued."

One line per item, every PR as its full URL. `/rundown file` also writes `data/status-report-<YYYY-MM-DD>.md` (replaced if it exists) with the detail chat leaves out, and names its path in the chat rundown. Never put secret values in it.
