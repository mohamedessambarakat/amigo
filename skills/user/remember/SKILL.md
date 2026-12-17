---
name: remember
description: When the user types /remember or asks mate to save what it learned, and before a session rotation - file what only this conversation knows into the right durable place.
---

# remember

Leave nothing that matters only in this conversation.

- **The user's preferences and working style** (said in passing or corrected) go to their memory folder, named in "Your setup". Follow that folder's own format: one fact per file with its front matter, plus a one-line pointer in its index. Update an existing file rather than adding a duplicate. No memory folder configured: list the preferences in your reply instead.
- **Fleet notes** (how mate, the tools, the machines and these projects behave) go to `data/learnings.md`: one line each, current facts only. Rewrite stale lines; keep the file under about 60 lines by merging and dropping what no longer helps.
- **Role notes** (what a role's crew members should know next time: where a project's design system lives, a look the user rejected, a test command that works) go to `data/roles/<role>/_general.md`, or `<project>.md` when it holds for one project: one line each, current facts only, each file under about 30 lines.
- **Open work** this session knows: file every undone next step as a backlog item, correct records you know are stale, and put task notes in their backlog item (`mate backlog show <id>`, then replace its body with a considered version).
- Never save secrets, customer data or what a tool already records.

Reply in one or two lines: what you saved and where, and whether anything is left only in this session.
