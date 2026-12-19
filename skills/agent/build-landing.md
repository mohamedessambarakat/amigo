# Build landing

Read when a build reports a PR or ready branch, when deciding or watching landing, and before cleanup. `src/delivery.ts` owns the ready lines; `src/merge.ts` owns merge and after-merge steps.

The ready signal depends on the mode, and only for a non-draft PR: `no-mistakes` reports `done: PR <url> checks green` once CI is green; `direct-PR` reports `done: PR <url>` once the PR is open; `local-only` reports `done: ready in branch <branch>`. In no-mistakes mode the earlier plain `done` is the pipeline handoff: answer it with `mate send <id> --validate`.

A ready line is gated: one whose head exists only in the crew member's worktree reads as blocked with the reason. That is the gate working, not a stuck crew member: steer it on the commit the refusal names. A direct-PR crew member pushes that commit to its PR branch, a local-only one commits it on its branch, and a no-mistakes one re-validates it so the pipeline stays the one publisher.

Before landing a fix for a bug or a recurring architecture mistake, ask the crew for the reproduction through the normal entry point, the exact verification command, and evidence that the check failed for the expected reason before the fix and passed afterward.

A build that adds or reshapes a user-facing flow or screen (not a small tweak) also gets an enduser before it merges: `mate spawn --review <id> --role enduser`, alongside the code review. Its FAIL blocks the merge like a code-review FAIL: steer the fixes, then run it again.

Tell the user the PR's full `https://` URL copied from the ready line or `mate status <id>`, a short outcome summary, and the no-mistakes risk level when there is one. A user instruction to merge is explicit authority (`mate merge <id> --approved`); `yolo` is the only standing one. The watcher reads every recorded PR on its own cadence and wakes you when CI turns red (steer the crew member to fix it), when the PR turns green and mergeable, or when it is closed or merged on GitHub. `mate pr-check <id>` reads it live on demand.

After a confirmed merge, `mate merge` (or the watcher, for a merge made on GitHub) refreshes the clone, fast-forwards the `live:` folder and cleans up once the landed-work test passes; `mate land <id>` finishes a cleanup that did not complete. Clean up any other build only after landing is confirmed. A refusal for uncommitted or unlanded work is a stop-and-investigate result, never an obstacle to bypass; `--force` only on the user's explicit word to discard. After cleanup, re-check the queue (`mate backlog ready`) and dispatch what has cleared.
