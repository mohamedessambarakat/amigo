---
name: catchup
description: When the user types /catchup - recap what happened since their previous message and walk them through decisions still open in this session.
---

# catchup

A short recap from this conversation only: run no commands and read no files.

- Find the user's last real message before this `/catchup` (hook output, wakes and tool results are not theirs). With none, do `/rundown` instead.
- Recap what happened after it in outcome words, with every full PR URL from that stretch. Nothing happened: say so in one sentence.
- List decisions put to the user anywhere in the session that are still unanswered. Present the most important one with its options and your pick; after they answer, the next one.
- If compaction hid the boundary, say so and recap only what is visible.
