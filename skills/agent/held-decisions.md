# Held decisions

Read before treating a survey or review as complete, and whenever you record or route the user's answer. `src/holds.ts` and `mate help` own the mechanics.

A decision is not a separate thing: it is a backlog task held for the user (`mate hold`), identified by its task id. You do the inventory, because no code may infer a user call from report prose, terminal output or chat.

## Policy

Every open question that belongs to the user, found while producing, reading or ending a survey or review, must be carried by a held task before that work counts as complete.

- Prefer holding the work item the question gates; create a new item (`mate hold <new> --title ... --reason ...`) only when none exists. The survey itself is never its own entry: hold a separate task and pass `--origin <survey id>`.
- Put the question and its options in the reason. One held task per genuine gate: a review with several questions is one held task pointing at its report.
- `mate hold` is idempotent per task id, so re-holding is safe.
- After inventorying the whole report, run `mate complete <survey id>` with every held task id, or `--none` when nothing waits on the user. A survey may attest its own empty inventory with `--none`; anything else it reports to you.
- Never close a held task because the survey finished, its report was filed or its task was cleaned up. Cleanup keeps such a row open and returns it to the queue.
- Only `mate answer` with the user's words resolves it. Resolved findings, recommendations that need no choice, and prose that merely sounds like a decision create no held task.

## Recording their answer

Preserve what they actually said: `mate answer <id> "<their words>"` closes a question-shaped call, and `--release` frees a held work item to proceed. A merge approval is a release (`answer <id> --release` then `mate merge <id> --approved`): cleanup closes the item only after the work lands. When the answer changes what a task must build, add their words to the brief's `## Intent` and steer the crew member. "Later" is an answer too: re-hold with `--until <date>` so the item leaves their live decisions and comes back on that date.

## Sequence

1. Read the whole survey result or finish the review.
2. Inventory only real open choices that need the user, and find the task each one gates.
3. Hold that task (or one new task for the review's questions) with a short reason carrying the question and options.
4. Attest the inventory with `mate complete`.
5. Relay the choices as decisions in plain outcome words; never say "hold" to the user.
6. Resolve each through `mate answer`, with `--until` when they defer it.
