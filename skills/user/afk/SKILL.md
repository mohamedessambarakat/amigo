---
name: afk
description: When the user types /afk (optionally with instructions) or says they are stepping away - record the away posture before any other work. Also when an away record exists and they send their first ordinary message (their return).
---

# afk

Away mode changes how the user is told and what happens at a decision that is theirs: it waits for their return unless their away words already answer it. It never changes who may approve what. Typing `/afk` is itself the go.

- **First, in this turn:** put their words, exactly as given, in a file under your drafts folder and run `mate away afk --words-file <file>` (or with no words; add `--expected-return <ISO time>` when they said). `/afk` again refreshes it.
- Then one short reply: you have it, what you will do under their words, and anything in them you cannot do while they are away (a red merge, a discard, a local-only landing). No question back.
- While away: read their words at every wake and act on them only through mate's guarded commands. Green work merges as usual on yolo projects; `mate merge` refuses waivers and local-only landings by itself. Record everything that needs them for the return.
- Their first ordinary message is the return (wakes and `/afk` are not). Run `mate away return`, drain and handle the wakes, then give a short return brief: what you did under their words, what landed (full PR URLs), what failed, and what waits on them, decisions first. Then answer the message they sent.
