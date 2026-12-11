# Remote crew members (first machine: the Mac mini)

amigo can start a crew member on another machine reached through hc. The first one is the always-on Mac mini `essams-mac-mini`. Local stays the default; `amigo spawn --on <machine>` (or a project's `machine` setting) sends a task there.

## Architecture: a satellite home

amigo is installed on the remote machine too (`~/amigo`, a clone of this repo) with its own home `~/.amigo`, marked as a satellite (`config/satellite.json`). A satellite never drains, refreshes or spawns on its own. The PC stays in charge:

- The remote tab runs the satellite's `node ~/amigo/src/cli.ts _tab <id>`, so the crew member's session, hooks (`_hook`), `amigo report`, `acceptDone`, heartbeats and inbox all run unchanged against the Mac's paths.
- The PC pulls the satellite's state with one `hc exec --on <machine> -- node ~/amigo/src/cli.ts _remote export` per watcher scan (and before `status`, `send`, `close`, `merge`), and copies only the fields the satellite owns: status/summary while the PC record is running or finished, `statusSeen`, `pr`, `prHead`, `sessionStarted`, `transcriptPath`, `turnStartedAt`, `exitCode`. Never `pid`. The PC owns `runs`, `followUps`, `queued`, `closing`/`closed` and `endpoint`.
- Wakes come from the existing `scan()` signal logic, at most one poll late.
- Rejected: the satellite forwarding to the PC (the Mac's hc has no route back: `hc machine ls` there is empty); a bare `claude` with no amigo on the Mac (loses the Stop-hook enforcement and the done gate).

## Lifecycle

- **Liveness:** the PC touches its heartbeat for a remote task while the satellite's is fresh. If the machine cannot be reached for `REMOTE_UNREACHABLE_MS` (10 min), the task fails with "machine <m> unreachable".
- **Steering:** follow-ups go to the satellite's inbox with `_remote inbox-put`; resume goes through `_remote start <id>`, which writes the prompt and settings there, trusts the folder in the satellite's `~/.claude.json` and returns its `tab.sh`.
- **Stopping:** `killTree(pid)` never runs for a remote task (its pid is on another machine); the session is stopped through the terminal backend or `_remote stop`.
- **Clones and worktrees:** `_remote ensure-project` registers the project in the satellite home (`~/.amigo/projects/<name>`); its `leaseWorktree` leases from treehouse there. Close runs `landedWork`, `foreignWorktree` and `returnWorktree` on the satellite through `_remote return`.
- **Version:** every `_remote` call carries the PC's amigo commit. If the satellite differs, the PC has it fetch and check out that commit; a commit that is not on origin is refused.

## Delivery

- direct-PR works first. no-mistakes is phase 2 (it needs no-mistakes and its daemon on the machine).
- local-only is refused for remote tasks: the branch would exist only on the remote machine.
- The PC re-checks an imported `prHead` against its own clone after fetching origin; the secret scan and merge already work from the PC clone.

## Terminals

`herdr-app do space.new --machine <m> --folder <dir on m>` returns machine-prefixed addresses (`essams-mac-mini/t7`, verified 2026-12-11); `hc ls`, `hc send`, `hc read` and `herdr-app do tab.close --id <machine>/<tab>` accept them.

## Done when

1. `amigo spawn --on essams-mac-mini` opens a herdr-app tab on the Mac that `hc ls` lists on the PC; a spawn without `--on` behaves as before (existing tests).
2. The crew member's reports (working, blocked, done with a PR) reach the lead as wakes within one poll, and `amigo status <id>` shows the PR and `prHead`.
3. A real direct-PR task on `mohamedessambarakat/amigo-remote-test` runs end to end on the Mac and is merged and closed by amigo like a local one.
4. `npm test` and `npm run typecheck` pass, including `test/remote.test.ts` with a fake hc.
