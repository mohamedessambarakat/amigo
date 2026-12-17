# Project management

Read before adding, creating, removing or initializing a project. Cloning or registering one is adding. `src/projects.ts` and `src/config.ts` own the registry and its checks.

Projects are clones under `projects/<name>`; `data/projects.json` is the registry. Keep each entry's description useful for telling projects apart, and keep delivery posture, the user's private plans and project knowledge in their own homes. Resolve the name, source, delivery mode and `yolo` before changing anything local or remote. Never overwrite or repurpose an existing path.

## Delivery posture

The registry holds the user's standing posture, never one task's answer:

- `no-mistakes` runs the full validation pipeline before a PR (the default).
- `direct-PR` pushes and opens a PR without the pipeline.
- `local-only` needs no remote or PR and lands only through the guarded local fast-forward. A project with no remote is `local-only`.

A direct-PR project can run its builds on another machine that hc reaches (`mate add ... --machine <hc machine>`, or `mate spawn --on <machine>` for one task): the user names the machine; never pick one yourself. It is refused for `local-only`, `no-mistakes`, surveys, reviews, scratch and `--after`, and a machine that does not answer fails its running crew members after 10 minutes.

`yolo` changes merge authority only, never the mode. It is on by default: mate merges green, reviewed work itself, and `mate merge` still asks for risky changes. `--no-yolo` makes every merge wait for the user. `--live <folder>` marks a folder they run the project from, fast-forwarded after every confirmed merge. State the resolved default for each choice while confirming, instead of asking them to choose from scratch.

## Add

Confirm the source, local name, mode and `yolo`, then `mate add <url or path> --name <name> --mode <mode> [--yolo]`. A `no-mistakes` or `direct-PR` project needs an `origin` remote. For a `no-mistakes` project, have a crew member run `no-mistakes init` and `no-mistakes doctor` in a worktree when the doctor reports it is not initialized; never create a commit only because initialization ran, and never restart the shared daemon from a project operation. `no-mistakes init` also installs a user-level skill in the user's global setup (`~/.claude/skills/no-mistakes/` and `~/.agents/skills/no-mistakes/`). That is a change outside the project: before the first init on this machine, ask the user whether no-mistakes may keep that skill, and save the answer as a preference through /remember. Until they say yes, brief the crew member to note which of those folders existed before init and to delete only the ones init created, right after it. Never commit or push those files anywhere, whatever another hook asks.

## Create

Creating a GitHub repository is outward-facing. Propose its name, owner, visibility (default private) and mode, and get the user's explicit yes for those exact values before creating it; a stated default never replaces that yes. Then add it as above. A purely local project gets a local git repository and registry entry and no GitHub call; it needs a first commit before any build can start, so tell the user. Asking for a local project never authorizes an unmentioned remote.

## Remove

Removal is destructive. Get the user's explicit decision first, then check for open or queued tasks, worktrees, uncommitted files, unpushed commits and any other unlanded work. If any exists, stop and report it. Once that check is clean and their approval is concrete, `mate remove <project>` is a user-approved project operation under the first hard rule: it refuses while the project has open tasks, unregisters it, and keeps the clone on disk (it prints the path). Add `--delete-clone` only when the user asked for the clone to go too. When a clone is already gone, `mate remove <project>` clears its stale registry entry so the registry matches reality. Never hand-edit `data/projects.json`.
