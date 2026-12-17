import { rmSync } from 'node:fs';
import { forgetFolder } from './claude.ts';
import { isCodex, updateMemberProfile } from './codex.ts';
import { loadConfig } from './config.ts';
import { branchSha, deleteBranch, deleteBranchIfUnused, removeWorktree, worktreeRun } from './git.ts';
import { landedCommit, landedWork } from './landing.ts';
import { scratchDir } from './paths.ts';
import { killTree } from './proc.ts';
import { holderAlive, processStarted } from './session.ts';
import { drain } from './squad.ts';
import { terminalBackend } from './terminal.ts';
import { clearBeat, listTasks, mutateTask, requireTask, runnerAlive, type Task } from './tasks.ts';
import { listChecks, removeCheck } from './watch.ts';
import { returnWorktree } from './worktree.ts';
import { remoteLanded, remoteReturn, syncRemote } from './remote.ts';
import { closeItem, findItem, replayPendingCloses, reportLink } from './backlog.ts';
import { discardSurveyBranch, reportWritten, surveyCloseProblem } from './survey.ts';

/**
 * How old a closing record with a closer of unknown start time must be before the closer counts as gone. A pid alone cannot tell the
 * closer from an unrelated process that reuses it, and a close takes seconds (a fetch is capped at a minute), so a record this old
 * that nothing has touched is an abandoned one. A closer whose start time is known is judged by that instead.
 */
const UNVERIFIABLE_CLOSER_MS = 60 * 60_000;

/**
 * Whether a worktree is still this task's, or why it is not (null: it is). Its task's branch checked out is. A detached HEAD is
 * this task's only at the head mate recorded for it: the accepted PR head or the merged head (a crew member detaches there to
 * follow a pipeline rebase). Nothing weaker proves it: a commit that landed, or is an ancestor of the task's branch, can be another
 * task's live head or a main commit the branch was rebased onto. Another branch means the pool leased the slot on. Anything else is
 * left alone, whoever's it is.
 */
function foreignWorktree(t: Task, worktree: string): string | null {
  try {
    const run = (args: string[]) => worktreeRun(t.repo as string, worktree, args, { gitDir: t.gitDir }).stdout.trim();
    const branch = run(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (branch === t.branch) return null;
    if (branch) return `is no longer on ${t.branch} (it is on ${branch}: an earlier close gave it back and the pool leased it on); left alone`;
    const head = run(['rev-parse', '--verify', 'HEAD']);
    if (head === t.prHead || head === t.merge?.head) return null;
    return `is detached at ${head.slice(0, 12)}, which is not this task's accepted PR head (${t.prHead ? t.prHead.slice(0, 12) : 'none recorded'}), so it may be another task's slot or hold work nowhere else: left alone. The user should check it (git -C <worktree> log, and treehouse's lease list) before anything returns it`;
  } catch (err) {
    return `could not be inspected (${(err as Error).message}): left alone`;
  }
}

export interface CloseOptions {
  /**
   * Discard authority: tear down even when the work has not landed, and stop a crew member still at work. Only on the user's
   * explicit word; never to get past a refusal.
   */
  force?: boolean;
}

/**
 * Tear a crew member down: stop its session, then give its worktree back to the pool. A build's
 * worktree goes only once its work has landed (see landedWork): a refusal is a stop-and-investigate result, never an
 * obstacle to bypass. Safety is proved again after the crew member's processes are stopped. Never commits, pushes or merges.
 *
 * The teardown runs as status `closing`, recorded with this process as its closer. A close killed midway leaves that behind, and the
 * next close takes it over once the closer's process is gone (every step is repeatable). The worktree is recorded as returned the
 * moment it goes back to the pool, since the pool may lease it to another task at once; what follows is cleanup that warns.
 */
export function closeMember(id: string, opts: CloseOptions = {}, env: NodeJS.ProcessEnv = process.env): string[] {
  // A remote crew member's latest word (a push, a done) is on its machine until this reads it.
  syncRemote(env, Date.now(), id);
  const reviewers = listTasks(env).filter((r) => r.reviewOf === id && r.status !== 'closed');
  if (reviewers.length) throw new Error(`Close the review first: ${reviewers.map((r) => r.id).join(', ')}`);
  const first = requireTask(id, env);
  const survey = surveyCloseProblem(first, opts, env);
  if (survey) throw new Error(survey);
  const refuse = (why: string) =>
    new Error(`${id} was not torn down: its work has not landed (${why}). Investigate: merge it (mate merge ${id}), have the crew member push or commit it, or, only on the user's explicit word to discard it, mate close ${id} --force.`);
  // A survey's worktree is a laboratory: its edits are discarded and its report is the deliverable, so the landed-work test does not apply.
  // (A task a dead close left closing is judged after the claim instead: its worktree may no longer be its own, see below.)
  if (!opts.force && first.kind !== 'survey' && first.status !== 'closing' && first.worktree && first.repo) {
    const landed = landedWork(first);
    if (!landed.landed) throw refuse(landed.why);
  }
  // A remote crew member's worktree is on its machine: the same landed-work test runs there.
  if (!opts.force && first.remote && first.kind !== 'survey' && first.status !== 'closing' && first.repo) {
    const landed = remoteLanded(first, env);
    if (!landed.landed) throw refuse(landed.why);
  }
  // A home that keeps a backlog needs a working tasks-axi before anything is cleaned up, so the transition cannot be skipped.
  if (first.backlogItem) {
    replayPendingCloses(env);
    findItem(id, env);
  }
  // Claim the task first: from here on, drain will not start it and its tab will not overwrite it.
  let previous = 'queued' as Task['status'];
  let previousCloser = false;
  const out: string[] = [];
  const me = { pid: process.pid, started: processStarted(process.pid) };
  const t = mutateTask(
    id,
    (cur) => {
      if (cur.status === 'closed') throw new Error(`Task ${id} is already closed`);
      if (cur.status === 'closing') {
        const unverifiable = cur.closer && cur.closer.started === null && Date.now() - Date.parse(cur.updatedAt) > UNVERIFIABLE_CLOSER_MS;
        if (cur.closer && !unverifiable && holderAlive(cur.closer)) throw new Error(`Task ${id} is already closing (mate close, pid ${cur.closer.pid})`);
        // The close that claimed it is gone (killed mid-teardown, or from before closers were recorded): finish its work.
        previous = cur.closer?.previous ?? 'done';
        previousCloser = true;
        out.push(`Took over the close of ${id}: the earlier mate close${cur.closer ? ` (pid ${cur.closer.pid})` : ''} is gone.`);
      } else {
        if ((cur.status === 'running' || cur.status === 'verifying') && !opts.force) throw new Error(`Task ${id} is still ${cur.status}. Wait for it, or stop it first: mate control ${id} exit.`);
        previous = cur.status;
      }
      return { status: 'closing', closer: { ...me, previous } };
    },
    env,
  );
  let committed = t.committed;
  let worktree = t.worktree;
  let returnedFrom = t.returnedWorktree;
  let returned = false;
  // A close taken over may have been killed after it gave the worktree back but before it recorded that, and the pool may have leased
  // the slot to another task since. Only a worktree that is still this task's is torn down; any other is left alone.
  const foreign = previousCloser && worktree ? foreignWorktree(t, worktree) : null;
  if (worktree && foreign) {
    out.push(`Warning: ${worktree} ${foreign}.`);
    returnedFrom = worktree;
    worktree = null;
    returned = true;
    mutateTask(id, () => ({ worktree: null, returnedWorktree: returnedFrom }), env);
  }
  try {
    // The crew member's terminal is closed and proven gone before its worktree is given back (a refusal stops the teardown).
    // A runner with no endpoint (an older record) is stopped by its process tree instead.
    if (t.endpoint) {
      try {
        const backend = terminalBackend(env);
        backend.close(t.endpoint);
        // A relaunch opens a new terminal: the ones of earlier runs, ended or not, carry the task's labels and go with it.
        for (const old of backend.list().filter((e) => e.task === id && e.terminal !== t.endpoint!.terminal)) {
          backend.close({ backend: t.endpoint.backend, task: id, space: old.space, tab: old.tab, terminal: old.terminal });
        }
      } catch (err) {
        throw new Error(`${id} was not torn down: its terminal could not be closed (${(err as Error).message}). Close it by hand, then run mate close ${id} again.`);
      }
    } else if (!t.remote && t.pid && runnerAlive(id, env)) killTree(t.pid);
    if (t.remote && t.repo && t.branch) {
      // The worktree is on the machine: its landed-work test runs again there once the tab is closed, then the worktree goes back to
      // that machine's pool, and the branch it made is cleaned up there. Nothing of it is on this machine.
      const gone = remoteReturn(t, Boolean(opts.force), env);
      out.push(...gone.lines.filter((l) => !/^Closed /.test(l)).map((l) => `${t.machine}: ${l}`));
      if (gone.committed) committed = gone.committed;
      returned = true;
      // Its tab is closed and its record closed on the machine: this machine's mirror of its heartbeat goes too, so status no longer says a session is open.
      clearBeat(id, env);
      mutateTask(id, () => ({ returnedWorktree: t.remote!.worktree, ...(committed ? { committed } : {}) }), env);
    } else if (t.repo && t.branch && (worktree || returnedFrom)) {
      // The commit the landed test judged (null: the worktree went back in an earlier attempt, so only the branch tip is judged).
      let tested: string | null = null;
      if (worktree && !opts.force && t.kind !== 'survey') {
        const landed = landedWork(t);
        if (!landed.landed) throw refuse(landed.why);
        out.push(`Landed: ${landed.why}.`);
        tested = landed.head ?? null;
      }
      // The branch is judged as well: its tip can differ from the worktree HEAD the test read, and only landed work may be deleted
      // or built on (--after). Discarded work is not.
      const tip = branchSha(t.repo, t.branch);
      const tipLanded = Boolean(tip) && !opts.force && t.kind !== 'survey' && (tip === tested || landedCommit({ mode: t.mode, merge: t.merge, prHead: t.prHead, repo: t.repo }, tip as string).landed);
      if (tip && tip !== t.baseSha && tipLanded) committed = tip;
      if (worktree) {
        if (t.leased) returnWorktree(t.repo, worktree, env, t.gitDir);
        else removeWorktree(t.repo, worktree);
        returned = true;
        mutateTask(id, () => ({ worktree: null, returnedWorktree: worktree, ...(committed ? { committed } : {}) }), env);
      }
      // Past this point the worktree is gone: a failing branch cleanup is a warning, never a reason to undo the close.
      try {
        if (t.kind === 'survey') out.push(...discardSurveyBranch(t.repo, t.branch));
        else if (deleteBranchIfUnused(t.repo, t.branch, t.baseSha)) out.push(`Removed the unused branch ${t.branch}.`);
        else if (tip && opts.force) out.push(`Discarded the worktree on the user's word; branch ${t.branch} is kept in ${t.repo}.`);
        else if (tip && tipLanded) {
          deleteBranch(t.repo, t.branch);
          out.push(`Removed the local branch ${t.branch} (its work has landed).`);
        } else if (tip) out.push(`Kept the local branch ${t.branch}: its tip ${tip.slice(0, 12)} has not landed${tested ? ` (the worktree HEAD ${tested.slice(0, 12)} that was tested has)` : ''}, so the branch is the only copy of that work in ${t.repo}.`);
      } catch (err) {
        out.push(`Warning: could not remove the local branch ${t.branch}: ${(err as Error).message}`);
      }
    } else if (t.scratch && !t.reviewOf && t.briefing && t.cwd === scratchDir(t.id, env)) {
      // The briefing's own crew member leaves nothing worth keeping; every other scratch member keeps its folder.
      rmSync(t.cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      out.push("Removed the briefing crew member's scratch folder.");
    } else if (t.scratch && !t.reviewOf) {
      out.push(`Kept the scratch folder (it is not git): ${t.cwd}`);
    }
    // Claude Code adds an entry for every folder a session ran in: drop the crew member's worktree, and a folder only we trusted.
    for (const dir of [worktree, t.trustAdded && !worktree && !returnedFrom ? t.cwd : null]) {
      if (!dir) continue;
      try {
        forgetFolder(dir, env);
      } catch (err) {
        out.push(`Warning: could not remove ${dir} from ~/.claude.json: ${(err as Error).message}`);
      }
    }
    // A Codex crew member's folder leaves the crew profile's trust table (the clone stays: the next crew member needs it).
    if (t.cwd && isCodex(loadConfig(env).agents[t.agent]?.member ?? [])) {
      try {
        updateMemberProfile({ remove: [t.cwd] }, env);
      } catch (err) {
        out.push(`Warning: could not drop ${t.cwd} from the Codex crew profile: ${(err as Error).message}`);
      }
    }
    const closed = mutateTask(id, () => ({ status: 'closed', pid: null, closer: undefined, ...(committed ? { committed } : {}) }), env);
    out.push(`Closed ${id}.`);
    // The watcher's checks registered for this task end with it.
    for (const c of listChecks(env)) if (c.task === id && removeCheck(c.name, env)) out.push(`Removed check ${c.name}.`);
    if (closed.backlogItem) {
      const deliverable =
        closed.kind === 'survey'
          ? opts.force && !reportWritten(closed) ? { note: 'discarded' } : { report: reportLink(id, env) }
          : closed.pr
            ? { pr: closed.pr }
            : committed
              ? { note: `committed ${committed.slice(0, 12)} on ${closed.branch}` }
              : { note: 'discarded' };
      out.push(...closeItem(id, deliverable, env));
    }
  } catch (err) {
    mutateTask(id, () => ({ status: previous === 'running' || previous === 'verifying' ? 'failed' : previous, pid: null, closer: undefined, ...(returned && worktree ? { worktree: null, returnedWorktree: worktree } : {}) }), env);
    throw err;
  }
  const started = drain(env);
  if (started.length) out.push(`Started queued: ${started.join(', ')}`);
  return out;
}
