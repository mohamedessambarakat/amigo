import { riskyRefusal } from './risky.ts';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { loadProjects, type Project } from './config.ts';
import { classifyDone } from './delivery.ts';
import { withLock } from './fsx.ts';
import { addedFromDiff, type AddedText, assertConfigSafe, assertWorktreeIntact, branchSha, cloneConfigProblem, liveProblem, originFetchArgs, secretRefusal, worktreeGitArgs, worktreeRun } from './git.ts';
import { lockPath } from './paths.ts';
import { run } from './proc.ts';
import { parseNmRunState, parseNmStatus, runNoMistakes, type NmRun } from './nmdaemon.ts';
import { defaultBranch } from './projects.ts';
import { parsePrUrl, prBindingProblem } from './pr.ts';
import type { Task } from './tasks.ts';

/** How long a fetch the gates make may take before they decide on the refs they already have. */
const FETCH_TIMEOUT_MS = 60_000;

const firstLine = (s: string): string => s.trim().split(/\r?\n/)[0] ?? '';
const git = (dir: string, args: string[]) => run('git', ['-C', dir, ...args]);

/**
 * Refresh the clone's remote-tracking refs from origin (bounded), dropping those of branches deleted there: a stale ref would show
 * work as pushed that is gone. A no-mistakes pipeline pushes from its own clone, so nothing else brings that push here. Returns why
 * it could not, or null.
 */
export function refreshRemote(clone: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const unsafe = cloneConfigProblem(clone, env);
  if (unsafe) return unsafe;
  if (git(clone, ['remote', 'get-url', 'origin']).status !== 0) return 'no origin remote';
  const r = run('git', ['-C', clone, 'fetch', '--quiet', '--prune', ...originFetchArgs(clone, env)], { timeoutMs: FETCH_TIMEOUT_MS });
  return r.error || r.status !== 0 ? firstLine(r.error?.message || r.stderr || r.stdout) || 'fetch failed' : null;
}

/** Remote-tracking refs (other than the local no-mistakes mirror, which is not a forge) that contain this exact commit. */
export function remoteRefsContaining(clone: string, sha: string): string[] {
  const r = git(clone, ['for-each-ref', '--contains', sha, '--format=%(refname)', 'refs/remotes']);
  if (r.status !== 0) return [];
  return r.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('refs/remotes/no-mistakes/') && !l.endsWith('/HEAD'));
}

/** The worktree's uncommitted entries (all untracked files included), less the .claude/ allowance. */
function dirtyEntries(t: Task): string[] {
  const r = worktreeRun(t.repo as string, t.worktree as string, ['status', '--porcelain', '--untracked-files=all'], { gitDir: t.gitDir });
  if (r.status !== 0) throw new Error(`could not read the worktree's status: ${firstLine(r.stderr || r.stdout)}`);
  return r.stdout
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => l.slice(3))
    .filter((f) => !f.replace(/^"/, '').startsWith('.claude/'));
}

function worktreeHead(t: Task): string {
  const r = worktreeRun(t.repo as string, t.worktree as string, ['rev-parse', '--verify', 'HEAD'], { gitDir: t.gitDir });
  if (r.status !== 0) throw new Error(`could not read the worktree's HEAD: ${firstLine(r.stderr || r.stdout)}`);
  return r.stdout.trim();
}

/** What a live PR read gives the done gate; null when it could not be read (which does not refuse). */
export type PrPeek = (url: string) => { isDraft?: boolean; headRefOid?: string; headRefName?: string } | null;

/**
 * The Definition-of-done gate on a build's done line. Returns what to record on the task,
 * or throws with the refusal, which the crew member reads. Builds only; anything else passes.
 *
 * no-mistakes   the first done (a summary) is the pipeline handoff and is not gated; `PR <url> checks green` is.
 * direct-PR     `PR <url>`.
 * local-only    `ready in branch <branch>`: the worktree is clean and its HEAD is the branch itself; that head is latched.
 *
 * A direct-PR ready line passes only when the worktree is clean and its HEAD is on a remote-tracking ref after a fetch: a done whose
 * named head exists only in the crew member's disposable copy is not ready. The PR must be one of the project's repository (and,
 * when GitHub can be read, have the task's branch as its head, at this HEAD); a draft is refused. A no-mistakes ready line is
 * judged against the PR the pipeline pushed (see pipelineHeadProblem): its head is not this worktree's HEAD. The accepted head is
 * recorded as prHead, the one commit mate merge will merge.
 */
export function acceptDone(t: Task, note: string, peek?: PrPeek, env: NodeJS.ProcessEnv = process.env): Partial<Task> {
  if (!t.mode || !t.repo || !t.branch || !t.worktree) return {};
  const claim = classifyDone(t.mode, note);
  if (claim.kind === 'handoff') return {};
  if (claim.kind === 'unready') throw new Error(`done refused: ${claim.why}.`);
  if (!existsSync(t.worktree)) throw new Error(`done refused: the worktree ${t.worktree} is gone.`);
  const dirty = dirtyEntries(t);
  if (dirty.length) throw new Error(`done refused: the worktree has uncommitted changes (${dirty.slice(0, 10).join(', ')}${dirty.length > 10 ? ', ...' : ''}). Commit them on ${t.branch}, or remove scratch files, then report done again.`);
  const head = worktreeHead(t);
  if (claim.kind === 'branch') {
    const tip = branchSha(t.repo, t.branch);
    if (tip !== head) throw new Error(`done refused: your HEAD ${head.slice(0, 12)} is not your branch ${t.branch}${tip ? ` (${tip.slice(0, 12)})` : ' (it does not exist)'}. Commit on ${t.branch} itself, then report done again.`);
    return { localDoneHead: head };
  }
  const bound = prBindingProblem(t, parsePrUrl(claim.url));
  if (bound) throw new Error(`done refused: ${bound}. Report the PR of your own branch ${t.branch}.`);
  const unsafe = cloneConfigProblem(t.repo, env);
  if (unsafe) throw new Error(`done refused: ${unsafe}`);
  const fetchProblem = refreshRemote(t.repo, env);
  if (t.mode !== 'no-mistakes' && !remoteRefsContaining(t.repo, head).length) {
    throw new Error(`done refused: your HEAD ${head.slice(0, 12)} exists only in this copy, not on any remote branch${fetchProblem ? ` (could not refresh from origin: ${fetchProblem}; decided on the last-known refs, so retry once origin is reachable)` : ''}. Push it to your PR branch (git push origin ${t.branch}), then report done again.`);
  }
  const live = peek?.(claim.url) ?? null;
  const wrongBranch = live?.headRefName !== undefined ? prBindingProblem(t, parsePrUrl(claim.url), live.headRefName) : null;
  if (wrongBranch) throw new Error(`done refused: ${wrongBranch}. Report the PR of your own branch ${t.branch}.`);
  let accepted = head;
  if (t.mode === 'no-mistakes') {
    if (!live?.headRefOid) throw new Error(`done refused: could not read ${claim.url} from GitHub (is gh installed and logged in?), and in no-mistakes mode its head cannot be taken from this worktree, because the pipeline pushes from its own clone. Report done again once the PR can be read.`);
    const problem = pipelineHeadProblem(t, claim.url, head, live.headRefOid, fetchProblem, env);
    if (problem) throw new Error(`done refused: ${problem}`);
    accepted = live.headRefOid;
  } else if (live?.headRefOid && live.headRefOid !== head) {
    throw new Error(`done refused: ${claim.url}'s head is ${live.headRefOid.slice(0, 12)}, not your HEAD ${head.slice(0, 12)}. Push your HEAD to your PR branch (git push origin ${t.branch}), then report done again.`);
  }
  if (live?.isDraft === true) throw new Error(`done refused: ${claim.url} is a draft, and a draft cannot be merged. Mark it ready (gh pr ready), then report done again; to keep it a draft on purpose, report paused instead.`);
  return { pr: claim.url, prHead: accepted };
}

/**
 * Why the live head of a no-mistakes PR is not acceptable for this worktree's HEAD, or null when it is. The pipeline pushes from its
 * own clone: fix commits land on top of this HEAD, but its rebase step and its CI monitor (after a conflict, or when the branch falls
 * behind) push a head that does not descend from it. So after a fetch the live head must be what origin has for the branch, and it
 * must be this HEAD, descend from it, or contain its content (merging HEAD into it changes nothing, as with a clean rebase); else
 * no-mistakes itself must report a run of this branch for this PR whose head_sha is that head (a rebase that resolved conflicts). Never
 * a head mate could not tie to this task.
 */
function pipelineHeadProblem(t: Task, url: string, head: string, live: string, fetchProblem: string | null, env: NodeJS.ProcessEnv): string | null {
  const repo = t.repo as string;
  const origin = git(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${t.branch}^{commit}`]).stdout.trim();
  if (origin !== live) {
    return `GitHub says the head of ${url} is ${live.slice(0, 12)}, but origin/${t.branch} is ${origin ? origin.slice(0, 12) : 'missing'} in this clone${fetchProblem ? ` (could not refresh from origin: ${fetchProblem})` : ''}. Report done again once the pipeline's push has settled.`;
  }
  if (live === head || git(repo, ['merge-base', '--is-ancestor', head, live]).status === 0) return null;
  const merged = git(repo, ['merge-tree', '--write-tree', live, head]);
  if (merged.status === 0) {
    if (firstLine(merged.stdout) === git(repo, ['rev-parse', `${live}^{tree}`]).stdout.trim()) return null;
    // Merging HEAD into the live head adds changes: the live head lost some of the crew member's work. No proof makes that acceptable.
    return `the PR head ${live.slice(0, 12)} is missing changes from your HEAD ${head.slice(0, 12)} (the pipeline's head dropped some of your files or edits). Do not detach to it: tell mate, so the user looks at the PR before anything is accepted.`;
  }
  const ran = pipelineHeadCheck(t, url, live, env);
  if (ran.state === 'vouched') return null;
  const tail = ran.state === 'unreadable'
    ? `Run \`git checkout --detach ${live}\` in this worktree, so your HEAD is the commit the pipeline pushed, then report done again.`
    : 'Something other than the pipeline moved the branch: do not detach to it. Tell mate, so the user looks at the PR.';
  return `the PR head ${live.slice(0, 12)} does not descend from your HEAD ${head.slice(0, 12)} and does not contain its content, and no-mistakes does not vouch for it (${ran.why}). ${tail}`;
}

/** What `no-mistakes axi status` says about the live head: vouched (a run of this branch for this PR has it as its head_sha), unreadable (no answer), or a run that does not (other: its head_sha is another head, none: no run). */
export interface PipelineCheck {
  state: 'vouched' | 'unreadable' | 'other' | 'none';
  why: string;
}

/** The runs of this task's branch in `no-mistakes axi status` (run in the worktree), newest first, or why they cannot be read. */
type PipelineRuns = { problem: string } | { status: { stdout: string }; branchRuns: NmRun[] };

function pipelineRuns(t: Task, env: NodeJS.ProcessEnv): PipelineRuns {
  if (t.repo && t.worktree && existsSync(t.worktree)) {
    // no-mistakes runs git in the crew member's worktree: its config must be safe first (the status read itself gets no hooks off).
    try {
      assertWorktreeIntact(t.repo, t.worktree, t.gitDir);
      assertConfigSafe(worktreeGitArgs(t.repo, t.worktree, [], t.gitDir), t.worktree);
    } catch (err) {
      return { problem: (err as Error).message };
    }
  }
  const status = t.worktree && existsSync(t.worktree) ? runNoMistakes(['axi', 'status'], t.worktree, env) : null;
  if (!status) return { problem: 'no-mistakes could not be run in the worktree' };
  if (!status.ok) return { problem: `no-mistakes axi status failed: ${status.said}` };
  const runs = parseNmStatus(status.stdout);
  if (!runs.length) return { problem: 'no-mistakes axi status printed no runs mate can read' };
  return { status, branchRuns: runs.filter((r) => r.branch === t.branch).slice(0, 10) };
}

/**
 * One run's head_sha (the pipeline's current head for the run, not necessarily what it pushed), its PR and the status text that
 * describes it. The table shape has only a short sha and no steps: the run is read by id, and an id that is not a plain token, or
 * starts like an option, is never passed on.
 */
function runDetail(run: NmRun, status: { stdout: string }, t: Task, env: NodeJS.ProcessEnv): { sha?: string; pr?: string; text: string } {
  if (run.headSha) return { sha: run.headSha, pr: run.pr, text: status.stdout };
  if (!run.id || !/^[0-9A-Za-z][0-9A-Za-z_-]*$/.test(run.id)) return { text: '' };
  const detail = runNoMistakes(['axi', 'status', '--run', run.id], t.worktree as string, env);
  if (!detail?.ok) return { text: '' };
  const own = parseNmStatus(detail.stdout).find((r) => r.id === run.id);
  return { sha: own?.headSha, pr: own?.pr ?? run.pr, text: detail.stdout };
}

/** Ask no-mistakes (run in the worktree) whether a run of this branch for this PR has `live` as its head_sha. Fails closed. */
export function pipelineHeadCheck(t: Task, url: string, live: string, env: NodeJS.ProcessEnv): PipelineCheck {
  const read = pipelineRuns(t, env);
  if ('problem' in read) return { state: 'unreadable', why: read.problem };
  const mine = read.branchRuns.filter((r) => r.pr === url).slice(0, 5);
  for (const run of mine) {
    if (runDetail(run, read.status, t, env).sha === live) return { state: 'vouched', why: 'a run of this branch pushed it' };
  }
  return mine.length
    ? { state: 'other', why: `its runs of ${t.branch} for this PR pushed another head` }
    : { state: 'none', why: `it reports no run of ${t.branch} for this PR` };
}

/** What no-mistakes shows for the head about to be merged: a refusal, or the run that passed (why names it). */
export type ReviewProof = { ok: boolean; why: string };

const PASSED_RUN = new Set(['completed', 'running', 'checks_passed', 'handed_off']);
const PASSED_OUTCOME = new Set(['passed', 'checks_passed', 'handed_off']);
/** The steps that must be completed: review, and the push and the PR that follow testing, so a run still going has not passed before it has tested and pushed. */
const REQUIRED_STEPS = ['review', 'push', 'pr'];
/** The ci step may still be watching the PR (running) or be skipped by config; failed (refused above), parked, pending or absent is not green. */
const CI_OK = new Set(['completed', 'running', 'skipped']);
const norm = (v: string): string => v.toLowerCase().replace(/-/g, '_');

/**
 * Did the no-mistakes pipeline run and pass for exactly `head`? Of the runs of this branch (any PR) the newest one whose head_sha is
 * `head` is the run that counts: it must be for this PR (a newer failed run of the same head with another PR, or none, blocks), and
 * its own block of the status (found by its id) must show a status that is not failed or cancelled, a clean `outcome:` (passed,
 * checks-passed, handed-off; passed-with-override and passed-with-skips are not; a run still going may have none yet), a steps table,
 * no failed step, the review, push and pr steps completed, and the ci step completed, running or skipped. A run that is not listed, or a status missing its status line, its steps
 * table or its block, refuses: the format may have changed, and a refusal is the safe answer. Status lists only the newest runs across
 * all branches when the worktree is on no branch, so a task's run can be missing from it.
 *
 * What this does not prove: `review: completed` also follows a crew's own `--yes` or `respond --action approve`, explicit
 * `--skip=test` or `--skip=document` still show passed, and review may have approved an earlier head of the same run.
 */
export function pipelineReviewProof(t: Task, url: string, head: string, env: NodeJS.ProcessEnv): ReviewProof {
  const read = pipelineRuns(t, env);
  if ('problem' in read) return { ok: false, why: read.problem };
  const short = head.slice(0, 12);
  for (const run of read.branchRuns) {
    const { sha, pr, text } = runDetail(run, read.status, t, env);
    if (sha !== head) continue;
    const named = `run ${run.id ?? '(no id)'}`;
    if (pr !== url) return { ok: false, why: `its newest run of ${t.branch} at this head (${run.id ?? 'no id'}) is for ${pr || 'no PR'}, not ${url}` };
    const state = run.id ? parseNmRunState(text, run.id) : null;
    if (!state) return { ok: false, why: `its status has no block for ${named}, so its state cannot be read` };
    if (!state.status) return { ok: false, why: `its ${named} printed no status line, so its state cannot be read` };
    if (!PASSED_RUN.has(norm(state.status))) return { ok: false, why: `its ${named} is ${state.status}, not passed` };
    const going = norm(state.status) === 'running';
    if (!state.outcome && !going) return { ok: false, why: `its ${named} is ${state.status} but printed no outcome line, so its state cannot be read` };
    if (state.outcome && !PASSED_OUTCOME.has(norm(state.outcome))) return { ok: false, why: `its ${named} did not pass cleanly: its outcome is ${state.outcome}` };
    const steps = Object.entries(state.steps);
    if (!steps.length) return { ok: false, why: `its ${named} printed no steps table, so mate cannot tell whether review passed (the status format may have changed)` };
    const failed = steps.find(([, v]) => norm(v) === 'failed');
    if (failed) return { ok: false, why: `its ${named} has a failed ${failed[0]} step` };
    for (const step of REQUIRED_STEPS) {
      if (state.steps[step] !== 'completed') return { ok: false, why: `its ${named} has not finished: its ${step} step is ${state.steps[step] ?? 'missing'}` };
    }
    // ci is the only CI signal of a --no-ci project, so a ci step that is parked, pending or absent is not green.
    if (!CI_OK.has(norm(state.steps.ci ?? ''))) return { ok: false, why: `its ${named} has not got a good ci step: its ci step is ${state.steps.ci ?? 'missing'}` };
    return { ok: true, why: `review passed for head ${short} (${named})` };
  }
  return { ok: false, why: `no-mistakes lists no run of ${t.branch} that is at head ${short}, so the run could not be found (a worktree on no branch lists only the newest runs of all branches)` };
}

export interface Landed {
  landed: boolean;
  why: string;
  /** landedWork: the worktree HEAD that was tested. */
  head?: string;
}

/**
 * The landed-work test teardown runs before it discards a worktree. Uncommitted changes are never
 * landed. Committed work has landed when its HEAD has (see landedCommit): on a remote branch, in the local default branch
 * (local-only, or a project without origin), in the task's merged PR head, or its content already in origin's default branch (the
 * squash-merge-then-delete-branch case). Anything else is not landed.
 */
export function landedWork(t: Task): Landed {
  // A remote crew member's worktree is on its machine: never a path here, and never "no worktree" (remote.ts remoteLanded asks the machine).
  if (t.remote) return { landed: false, why: `its worktree is on ${t.machine}: ask that machine (remoteLanded)` };
  if (!t.worktree || !t.repo) return { landed: true, why: 'no worktree' };
  if (!existsSync(t.worktree)) return { landed: true, why: 'the worktree is already gone' };
  try {
    assertWorktreeIntact(t.repo, t.worktree, t.gitDir);
  } catch (err) {
    return { landed: false, why: (err as Error).message };
  }
  let dirty: string[];
  let head: string;
  try {
    dirty = dirtyEntries(t);
    head = worktreeHead(t);
  } catch (err) {
    return { landed: false, why: (err as Error).message };
  }
  if (dirty.length) return { landed: false, why: `uncommitted changes in the worktree (${dirty.slice(0, 10).join(', ')}${dirty.length > 10 ? ', ...' : ''})` };
  return { ...landedCommit({ mode: t.mode, merge: t.merge, prHead: t.prHead, repo: t.repo }, head), head };
}

/**
 * Whether one commit of the clone has landed: on a remote branch, in the local default branch (local-only, or no origin), in the
 * task's merged PR head, or with its content already in origin's default branch. origin is fetched with --prune first, so a
 * remote-tracking ref of a branch deleted on the forge is gone and does not count; when origin cannot be reached, the last-known
 * refs decide. `refresh: false` skips that fetch for a caller that has just made it.
 */
export function landedCommit(t: Pick<Task, 'mode' | 'merge' | 'prHead'> & { repo: string }, head: string, refresh = true): Landed {
  const short = head.slice(0, 12);
  const unsafe = cloneConfigProblem(t.repo);
  if (unsafe) return { landed: false, why: unsafe };
  const problem = refresh ? refreshRemote(t.repo) : null;
  if (remoteRefsContaining(t.repo, head).length) return { landed: true, why: `${short} is on a remote branch` };
  const def = defaultBranch(t.repo);
  if (def && (t.mode === 'local-only' || problem === 'no origin remote') && git(t.repo, ['merge-base', '--is-ancestor', head, `refs/heads/${def}`]).status === 0) {
    return { landed: true, why: `${short} is in the local ${def}` };
  }
  const prHead = t.merge?.head ?? t.prHead;
  if (t.merge && prHead && git(t.repo, ['cat-file', '-e', `${prHead}^{commit}`]).status === 0 && git(t.repo, ['merge-base', '--is-ancestor', head, prHead]).status === 0) {
    return { landed: true, why: `${short} is in the merged PR's head` };
  }
  const base = def ? `refs/remotes/origin/${def}` : null;
  if (base && git(t.repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]).status === 0) {
    const merged = git(t.repo, ['merge-tree', '--write-tree', base, head]);
    const baseTree = git(t.repo, ['rev-parse', `${base}^{tree}`]).stdout.trim();
    if (merged.status === 0 && firstLine(merged.stdout) === baseTree) return { landed: true, why: `the content of ${short} is already in origin/${def}` };
  }
  return { landed: false, why: `${short} is on no remote branch, not in the default branch, and its content is not in origin's default branch${problem && problem !== 'no origin remote' ? ` (could not refresh from origin: ${problem})` : ''}` };
}

/** The lines a git diff or log command adds, read with the real objects and as text (`--text`: an attribute, or a NUL byte, must not hide a file from the scan). Throws (a landing never goes on a guess) when git cannot show them. */
function addedLines(clone: string, args: string[], paths: string[] = []): AddedText[] {
  const r = git(clone, ['--no-replace-objects', ...args, '-p', '--text', '-U0', '--no-ext-diff', '--no-textconv', '--no-renames', '--format=', ...(paths.length ? ['--', ...paths] : [])]);
  if (r.status !== 0) throw new Error(`Could not read the lines added by \`git ${args.join(' ')}\` in ${clone}: ${firstLine(r.stderr || r.stdout)}${args.includes('--remerge-diff') ? ' (--remerge-diff needs git 2.36 or newer)' : ''}. Nothing was merged.`);
  return addedFromDiff(r.stdout);
}

/**
 * What GitHub's patches cannot show for a PR, read from the clone (which has fetched the head): the lines the conflict resolutions
 * of `merges` added, and the lines of `files` (changed files GitHub sent no patch for, in the final diff or in commit `sha`). A binary
 * file adds no line. Throws when the merge commits cannot be read; a file that cannot be read is returned in `unscanned`.
 */
export function localAdded(clone: string, base: string, head: string, need: { merges: string[]; files: { file: string; sha?: string }[] }): { added: AddedText[]; unscanned: string[] } {
  const has = (sha: string): boolean => git(clone, ['--no-replace-objects', 'cat-file', '-e', `${sha}^{commit}`]).status === 0;
  const readable = has(base) && has(head);
  const added: AddedText[] = [];
  if (need.merges.length) {
    if (!readable) throw new Error(`Could not read the merge commits of the PR in ${clone}: it has not fetched ${base.slice(0, 12)}...${head.slice(0, 12)}, so what their conflict resolutions add cannot be checked for secrets. Nothing was merged.`);
    added.push(...addedLines(clone, ['log', '--merges', '--remerge-diff', `${base}..${head}`]));
  }
  const unscanned: string[] = [];
  for (const { file, sha } of need.files) {
    try {
      if (!readable || (sha && !has(sha))) throw new Error('commit not in the clone');
      added.push(...addedLines(clone, sha ? ['show', sha] : ['diff', base, head], [file]));
    } catch {
      unscanned.push(file);
    }
  }
  return { added, unscanned };
}

/**
 * Land a local-only build: fast-forward the clone's default branch to the latched done head. The
 * one sanctioned write to a clone outside the guarded sync, and narrow: the branch must still point at that exact head, the
 * clone must be on its default branch and clean, and the move must be a fast-forward. Git's ref transaction verifies the
 * branch and moves the default branch together. Returns one line; throws with the refusal.
 */
export function mergeLocal(t: Task, env: NodeJS.ProcessEnv, selfMerge = false): string {
  if (t.mode !== 'local-only') throw new Error(`Task ${t.id} is mode ${t.mode ?? 'unknown'}, not local-only: merge its PR instead`);
  const head = t.localDoneHead;
  if (!head || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) throw new Error(`Task ${t.id} has no accepted done head: the crew member must report "done: ready in branch ${t.branch}" first`);
  const clone = t.repo as string;
  const branch = t.branch as string;
  return withLock(lockPath(`land-${t.project}`, env), () => {
    assertConfigSafe(['-C', clone], clone);
    if (branchSha(clone, branch) !== head) throw new Error(`Branch ${branch} differs from the accepted done head ${head.slice(0, 12)}; refusing. Have the crew member report done again.`);
    const def = defaultBranch(clone);
    if (!def) throw new Error(`Cannot determine the default branch of ${clone}; expected origin/HEAD, main or master`);
    const cur = git(clone, ['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout.trim();
    if (cur !== def) throw new Error(`${clone} is on '${cur || 'a detached HEAD'}', expected its default branch '${def}'; cannot merge safely`);
    if (git(clone, ['status', '--porcelain']).stdout.trim()) throw new Error(`${clone} has a dirty working tree; refusing to merge into it`);
    const before = git(clone, ['rev-parse', `refs/heads/${def}`]).stdout.trim();
    // Every read and write below sees the real objects: a replace ref or a graft could otherwise show innocent commits while the
    // real ones land. Replace refs are ignored; a grafts file refuses.
    const real = (args: string[]) => git(clone, ['--no-replace-objects', ...args]);
    const grafts = git(clone, ['rev-parse', '--git-path', 'info/grafts']).stdout.trim();
    if (!grafts || existsSync(isAbsolute(grafts) ? grafts : join(clone, grafts))) throw new Error(`${clone} has a grafts file (or its path could not be read), which rewrites history; refusing to merge into it`);
    if (real(['merge-base', '--is-ancestor', before, head]).status !== 0) {
      throw new Error(`REFUSED: ${branch} is not a fast-forward of ${def} (it has diverged). Have the crew member rebase ${branch} onto ${def} and report done again.`);
    }
    // Not a waivable check: commits that add or change a secret-looking file never land, not even on the user's word. The final
    // files and every commit are read (merges against each parent), so a secret added and later deleted still refuses: the
    // history lands too.
    const names = (args: string[]): string[] => {
      const r = real([...args, '--no-renames', '--diff-filter=d', '--name-only', '-z']);
      if (r.status !== 0) throw new Error(`Could not read the files ${branch} changes in ${clone}: ${firstLine(r.stderr || r.stdout)}. Nothing was merged.`);
      return r.stdout.split(/[\0\r\n]+/).filter(Boolean);
    };
    // The branch's own added lines are scanned too (git's own textconv and external diff drivers stay off): its net change, each
    // commit that is not a merge, so a secret added and deleted again still refuses, and the conflict resolutions of its merge commits
    // (`--remerge-diff`: a merge's plain diff against main's side would show main's changes as the branch's).
    const added = [...addedLines(clone, ['diff', before, head]), ...addedLines(clone, ['log', '--no-merges', `${before}..${head}`]), ...addedLines(clone, ['log', '--merges', '--remerge-diff', `${before}..${head}`])];
    const secrets = secretRefusal(branch, names(['diff', before, head]), names(['log', '--diff-merges=separate', '--format=', `${before}..${head}`]), added);
    if (secrets) throw new Error(secrets);
    if (selfMerge) {
      // Deleted and renamed files count too: removing a CI workflow is as risky as changing it.
      const touched = real(['diff', before, head, '--no-renames', '--name-only', '-z']);
      if (touched.status !== 0) throw new Error(`Could not read the files ${branch} touches in ${clone}: ${firstLine(touched.stderr || touched.stdout)}. Nothing was merged.`);
      const own = loadProjects(env).find((p) => p.name === t.project)?.riskyPaths;
      const risky = riskyRefusal(branch, t.id, touched.stdout.split(/[\0\r\n]+/).filter(Boolean), own);
      if (risky) throw new Error(risky);
    }
    // The two-tree checkout stages the fast-forward and refuses obstructing files; the transaction moves the ref only if the branch still holds the head.
    const staged = real(['read-tree', '-m', '-u', before, head]);
    if (staged.status !== 0) throw new Error(`Could not stage the fast-forward in ${clone}: ${firstLine(staged.stderr || staged.stdout)}`);
    const tx = run('git', ['-C', clone, '--no-replace-objects', 'update-ref', '-m', `merge ${branch}: Fast-forward`, '--stdin'], {
      input: `start\nverify refs/heads/${branch} ${head}\nupdate refs/heads/${def} ${head} ${before}\nprepare\ncommit\n`,
    });
    if (tx.status !== 0) {
      real(['read-tree', '-m', '-u', head, before]);
      throw new Error(`The local merge was refused and ${def} left as it was: ${firstLine(tx.error?.message || tx.stderr || tx.stdout)}`);
    }
    return `merged ${branch} into local ${def} (${before.slice(0, 7)} -> ${head.slice(0, 7)}) in ${clone}`;
  });
}

/**
 * Bring a project's live install up to the merged default branch: fetch it from mate's clone and fast-forward. Skipped and
 * reported, never forced, when the folder is not a git repo, is on another branch, has uncommitted changes, or has diverged. The
 * folder is the user's own checkout, so git runs in it as configured, its hooks included (the one place mate's safe git config is off).
 */
export function fastForwardLive(project: Pick<Project, 'name' | 'path' | 'live'>, env: NodeJS.ProcessEnv = process.env): string | null {
  const live = project.live;
  if (!live) return null;
  const label = `live ${live}`;
  // The live folder is the user's own checkout, not a crew member's: its git runs as configured, its hooks included.
  const own = (args: string[]) => run('git', ['-C', live, ...args], { ownCheckout: true });
  if (!existsSync(live)) return `${label}: skipped: the folder is missing`;
  const shared = liveProblem(project.path, live, env);
  if (shared) return `${label}: skipped: ${shared}`;
  if (own(['rev-parse', '--is-inside-work-tree']).stdout.trim() !== 'true') return `${label}: skipped: not a git repo`;
  const def = defaultBranch(project.path);
  if (!def) return `${label}: skipped: cannot determine the default branch of ${project.path}`;
  const cur = own(['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout.trim();
  if (cur !== def) return `${label}: skipped: on '${cur || 'a detached HEAD'}', not ${def} - needs attention`;
  if (own(['status', '--porcelain']).stdout.trim()) return `${label}: skipped: uncommitted changes - needs attention`;
  const fetched = run('git', ['-C', live, 'fetch', '--quiet', project.path, `refs/heads/${def}`], { timeoutMs: FETCH_TIMEOUT_MS, ownCheckout: true });
  if (fetched.error || fetched.status !== 0) return `${label}: skipped: could not fetch from ${project.path}: ${firstLine(fetched.error?.message || fetched.stderr || fetched.stdout)}`;
  const target = own(['rev-parse', 'FETCH_HEAD']).stdout.trim();
  const before = own(['rev-parse', 'HEAD']).stdout.trim();
  if (before === target) return `${label}: already current`;
  if (own(['merge-base', '--is-ancestor', before, target]).status !== 0) return `${label}: skipped: diverged from ${def} - needs attention`;
  const merged = own(['merge', '--ff-only', '--quiet', target]);
  if (merged.status !== 0) return `${label}: skipped: fast-forward failed: ${firstLine(merged.stderr || merged.stdout)}`;
  return `${label}: fast-forwarded ${before.slice(0, 7)}..${target.slice(0, 7)}`;
}
