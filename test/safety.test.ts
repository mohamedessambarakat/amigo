import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadProjects } from '../src/config.ts';
import { prWatch } from '../src/merge.ts';
import { renderBrief } from '../src/delivery.ts';
import { parseNmRunState, parseNmStatus } from '../src/nmdaemon.ts';
import { codeRoot } from '../src/paths.ts';
import { verifyMergeable } from '../src/pr.ts';
import { syncProject } from '../src/sync.ts';
import { claimTaskDir, getTask, saveTask, type Task } from '../src/tasks.ts';
import { addOrigin, cleanup, cli, cloneOf, deadPid, fakeGhEnv, ghCalls, git, githubOrigin, idFrom, makeHome, makeRepo, releaseHeld, waitFor } from './helpers.ts';

/** A task record with only what a test needs (the daemon tests seed theirs the same way). */
function seed(env: NodeJS.ProcessEnv, id: string, patch: Partial<Task> = {}): void {
  const now = new Date().toISOString();
  assert.ok(claimTaskDir(id, env));
  saveTask({ id, title: id, project: '(scratch)', agent: 'fake', cwd: '.', repo: null, worktree: null, branch: null, baseSha: null, status: 'running', createdAt: now, updatedAt: now, startedAt: now, runs: 1, followUps: [], seen: true, ...patch }, env);
}

describe('crew members cannot reach managing commands by blanking their environment', () => {
  const blanked = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...env, AMIGO_TASK: '', CLAUDE_PID: '', CLAUDE_CODE_SESSION_ID: '' });

  it('an empty AMIGO_TASK still counts as a crew member', () => {
    const { dir, env } = makeHome();
    try {
      const r = cli(blanked(env), ['merge', '7', '--boss', '--allow-red', 'ci']);
      assert.notEqual(r.code, 0);
      assert.match(r.err, /running inside a crew member's session: only amigo can merge/);
    } finally {
      cleanup(dir);
    }
  });

  it('a process running in a crew member scratch folder, task worktree or the worktree pool is refused with no variables at all', () => {
    const { dir, env } = makeHome();
    try {
      const scratchId = idFrom(cli(env, ['spawn', '--scratch'], 'Title: Held\nMODE:hold').out);
      const scratch = join(env.AMIGO_HOME as string, 'state', 'scratch', scratchId);
      mkdirSync(scratch, { recursive: true });
      const worktree = join(dir, 'elsewhere', 'wt');
      mkdirSync(worktree, { recursive: true });
      seed(env, '9-leased', { worktree, repo: join(dir, 'repo'), branch: 'fix/x' });
      const slot = join(env.AMIGO_HOME as string, 'state', 'worktrees', 'slot-1', 'deep');
      mkdirSync(slot, { recursive: true });
      for (const cwd of [scratch, worktree, slot]) {
        const r = cli(env, ['merge', '7', '--boss', '--allow-red', 'ci'], undefined, cwd);
        assert.notEqual(r.code, 0, cwd);
        assert.match(r.err, /running inside (crew member \S+|a crew member's session): only amigo can merge/, cwd);
      }
      // The Boss at a plain terminal elsewhere is never locked out.
      assert.doesNotMatch(cli(env, ['merge', '7', '--boss'], undefined, dir).err, /crew member's session/);
    } finally {
      releaseHeld(env);
      cleanup(dir);
    }
  });

  it('the planning commands (answer, hold, backlog, complete) refuse a blanked environment and a crew member folder too', () => {
    const { dir, env } = makeHome();
    try {
      const scratchId = idFrom(cli(env, ['spawn', '--scratch'], 'Title: Held\nMODE:hold').out);
      const scratch = join(env.AMIGO_HOME as string, 'state', 'scratch', scratchId);
      mkdirSync(scratch, { recursive: true });
      const asks: [string[], RegExp][] = [
        [['answer', 'item', '--release'], /only amigo can record the Boss's answer/],
        [['hold', 'item', '--reason', 'x'], /only amigo can hold work for the Boss/],
        [['backlog', 'add', 'x'], /only amigo can change or read the backlog/],
        [['complete', scratchId, 'other-item'], /you may only run "complete|only amigo can complete/],
      ];
      for (const [args, why] of asks) {
        const blank = cli(blanked(env), args);
        assert.notEqual(blank.code, 0, args.join(' '));
        assert.match(blank.err, /running inside (crew member \S+|a crew member's session)/, args.join(' '));
        assert.match(blank.err, why, args.join(' '));
        const folder = cli(env, args, undefined, scratch);
        assert.match(folder.err, /running inside (crew member \S+|a crew member's session)/, `${args.join(' ')} from a crew folder`);
      }
      // A crew member named by its variable keeps the one thing it may do: attest its own empty inventory.
      assert.doesNotMatch(cli({ ...env, AMIGO_TASK: scratchId }, ['complete', scratchId, '--none']).err, /you may only run/);
    } finally {
      releaseHeld(env);
      cleanup(dir);
    }
  });

  it('rotate is a managing command', () => {
    const { dir, env } = makeHome();
    try {
      assert.match(cli({ ...env, AMIGO_TASK: 'x' }, ['rotate']).err, /only amigo can rotate/);
    } finally {
      cleanup(dir);
    }
  });
});

/** A direct-PR project whose origin is github.com/example/repo (really a local bare repo), with the fake gh answering from `prFile`. */
function prProject(extra: NodeJS.ProcessEnv = {}, mode = 'direct-PR') {
  const { dir, env: base } = makeHome();
  const gh = fakeGhEnv(dir);
  const prFile = join(dir, 'pr.json');
  const repo = makeRepo(join(dir, 'repo'));
  const bare = addOrigin(dir, repo);
  const env: NodeJS.ProcessEnv = { ...base, ...gh.env, FAKE_GH_PR: prFile, FAKE_GH_ORIGIN: bare, AMIGO_MERGE_RETRY_MS: '50', ...extra };
  assert.equal(cli(env, ['add', bare, '--name', 'repo', '--mode', mode, '--yolo']).code, 0);
  githubOrigin(cloneOf(env, 'repo'), bare);
  return { dir, env, prFile, bare, clone: cloneOf(env, 'repo') };
}

const BRIEF = "Title: Write the file\n## Boss's intent\nwrite the member output file\n## amigo spec\nKeep it to one file.\n";
const BRANCH = 'feat/write-the-file';
const openPr = (head: string, more: object = {}): string =>
  JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', headRefOid: head, headRefName: BRANCH, baseRefName: 'main', baseRefOid: 'b'.repeat(40), statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-11-22T10:00:00Z' }], ...more });

describe('a PR is tied to the task that reported it', () => {
  it('refuses a done line whose PR belongs to another repository', async () => {
    const p = prProject({ FAKE_PR_URL: 'https://github.com/evil/repo/pull/7' });
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(t.status, 'blocked');
      assert.match(t.summary ?? '', /done refused: .*evil\/repo.* not of repo's repository example\/repo/);
      assert.equal(t.pr, undefined);
    } finally {
      cleanup(p.dir);
    }
  });

  it('refuses a done line whose PR head is another branch, or is not the HEAD the crew member pushed', async () => {
    for (const [pr, why] of [
      [openPr('a'.repeat(40), { headRefName: 'evil/branch' }), /done refused: .*head branch is evil\/branch, not this task's branch feat\/write-the-file/],
      [openPr('a'.repeat(40)), /done refused: .*head is a{12}, not your HEAD/],
    ] as const) {
      const p = prProject();
      try {
        writeFileSync(p.prFile, pr);
        const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
        const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
        assert.equal(t.status, 'blocked');
        assert.match(t.summary ?? '', why);
        assert.equal(t.pr, undefined);
      } finally {
        cleanup(p.dir);
      }
    }
  });

  it('merge refuses a PR whose head moved after the done was accepted, naming re-acceptance', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(t.status, 'done', t.summary);
      const accepted = git(p.clone, 'rev-parse', BRANCH).trim();
      assert.equal(t.prHead, accepted, 'the accepted head is recorded');
      // The crew member pushes again after its done was accepted: the PR head is no longer the one that was checked.
      const moved = 'e'.repeat(40);
      writeFileSync(p.prFile, openPr(moved));
      const r = cli(p.env, ['merge', id]);
      assert.notEqual(r.code, 0);
      assert.match(r.err, new RegExp(`its head moved from ${accepted} to ${moved} after .*done was accepted.*report done again`));
      assert.equal(ghCalls(join(p.dir, 'gh.log')).find((c) => c.args[1] === 'merge'), undefined, 'gh pr merge never ran');
      // Naming another head than the accepted one is the Boss's call: yolo may not.
      assert.match(cli(p.env, ['merge', id, '--expected-head', moved]).err, /--expected-head names a head other than the accepted one.*needs a current, explicit instruction from the Boss/);
      assert.equal(ghCalls(join(p.dir, 'gh.log')).find((c) => c.args[1] === 'merge'), undefined);
      // The accepted head merges.
      writeFileSync(p.prFile, openPr(accepted));
      assert.equal(cli(p.env, ['merge', id]).code, 0);
    } finally {
      cleanup(p.dir);
    }
  });

  it('merge refuses --pr from another repository, and a PR whose head branch is not the task branch', async () => {
    const p = prProject();
    try {
      const unpushed = idFrom(cli(p.env, ['spawn', '--project', 'repo'], 'Title: Unpushed\nMODE:nopush').out);
      assert.equal((await waitFor(unpushed, p.env, ['done', 'blocked', 'failed'])).status, 'blocked');
      assert.match(cli(p.env, ['merge', unpushed, '--boss', '--pr', 'https://github.com/other/repo/pull/7', '--expected-head', 'a'.repeat(40)]).err, /pull request of other\/repo, not of repo's repository example\/repo/);
      writeFileSync(p.prFile, openPr('a'.repeat(40), { headRefName: 'evil/branch' }));
      assert.match(cli(p.env, ['merge', unpushed, '--boss', '--pr', 'https://github.com/example/repo/pull/7', '--expected-head', 'a'.repeat(40)]).err, /head branch is evil\/branch, not this task's branch/);
      assert.match(cli(p.env, ['merge', unpushed, '--boss', '--pr', 'https://github.com/example/repo/pull/7']).err, /no accepted PR head/);
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('a no-mistakes done is judged against the PR the pipeline pushed', () => {
  const NM_BRIEF = BRIEF.replace('write the member output file', 'write the member output file MODE:nmship MODE:pipelinefix');
  const noHead = (more: object = {}): string => JSON.stringify({ ...JSON.parse(openPr('x')), headRefOid: undefined, ...more });

  it('accepts a PR whose head holds pipeline fix commits past the worktree HEAD, records the live head and merges it', async () => {
    const p = prProject({}, 'no-mistakes');
    try {
      writeFileSync(p.prFile, noHead());
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], NM_BRIEF).out);
      const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(t.status, 'done', t.summary);
      const local = git(t.worktree as string, 'rev-parse', 'HEAD').trim();
      const live = git(p.bare, 'rev-parse', BRANCH).trim();
      assert.notEqual(live, local, 'the pipeline pushed a commit this worktree does not have');
      assert.equal(t.prHead, live, 'the live PR head is what was accepted, never the old local HEAD');
      // A yolo self-merge needs the pipeline's passed run for the head it merges.
      const merged = cli({ ...p.env, AMIGO_NO_MISTAKES: join(codeRoot, 'test', 'fake-no-mistakes.mjs'), FAKE_NM_STATE: 'up', FAKE_NM_RUN: `${BRANCH}|https://github.com/example/repo/pull/7` }, ['merge', id]);
      assert.equal(merged.code, 0, merged.err);
      assert.equal(getTask(id, p.env)?.merge?.head, live);
    } finally {
      cleanup(p.dir);
    }
  });

  it('refuses, with a no-mistakes message, when the live PR cannot be read or is not the head origin has', async () => {
    for (const [pr, why] of [
      [null, /done refused: could not read .*pull\/7 .*in no-mistakes mode/],
      [noHead({ headRefOid: 'a'.repeat(40) }), /done refused: GitHub says the head of .* is a{12}, but origin\/feat\/write-the-file is/],
    ] as const) {
      const p = prProject({}, 'no-mistakes');
      try {
        if (pr) writeFileSync(p.prFile, pr);
        const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], NM_BRIEF).out);
        const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
        assert.equal(t.status, 'blocked');
        assert.match(t.summary ?? '', why);
        assert.doesNotMatch(t.summary ?? '', /git push/, 'the no-mistakes contract never tells the crew member to push');
        assert.equal(t.prHead, undefined);
      } finally {
        cleanup(p.dir);
      }
    }
  });
});

describe('a PR with no check reported is not green', () => {
  it('verifyMergeable refuses an empty rollup unless the project has no CI', () => {
    const view = { state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', headRefOid: 'a'.repeat(40), headRefName: BRANCH, baseRefName: 'main', baseRefOid: 'b'.repeat(40), statusCheckRollup: [] };
    const none = { names: [], errors: [] };
    assert.match(verifyMergeable(view, none).refusals.join('\n'), /no checks have reported at head a{40}.*--no-ci/);
    assert.deepEqual(verifyMergeable(view, none, { noCi: true }).refusals, []);
  });

  it('merge refuses it, the watcher calls it pending, and a project registered --no-ci merges and wakes as ready', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      assert.equal((await waitFor(id, p.env, ['done', 'blocked', 'failed'])).status, 'done');
      const head = git(p.clone, 'rev-parse', BRANCH).trim();
      writeFileSync(p.prFile, openPr(head, { statusCheckRollup: [] }));
      const refused = cli(p.env, ['merge', id]);
      assert.notEqual(refused.code, 0);
      assert.match(refused.err, /no checks have reported at head/);
      assert.match(prWatch(id, p.env).sig, /^pending:/, 'the watcher waits for a check to report');
      assert.equal(getTask(id, p.env)?.merge, undefined);

      assert.equal(cli(p.env, ['add', p.bare, '--name', 'repo', '--no-ci']).code, 0);
      assert.equal(loadProjects(p.env)[0]?.noCi, true);
      assert.match(prWatch(id, p.env).sig, /^green:/);
      const merged = cli(p.env, ['merge', id]);
      assert.equal(merged.code, 0, merged.err);
      assert.equal(getTask(id, p.env)?.merge?.authority, 'yolo');
      assert.equal(cli(p.env, ['add', p.bare, '--name', 'repo', '--ci', '--no-ci']).code, 1, 'the two flags contradict each other');
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('close survives a killed process and a failing tail', () => {
  it('a task left closing by a dead closer is taken over; a live closer, or a reused pid, is told apart', () => {
    const { dir, env } = makeHome();
    try {
      const closing = (id: string, closer?: object) => seed(env, id, { status: 'closing', scratch: true, cwd: join(dir, 'scratch', id), ...(closer ? { closer } : {}) } as Partial<Task>);
      closing('1-dead', { pid: deadPid(), started: null, previous: 'done' });
      closing('2-live', { pid: process.pid, started: null, previous: 'done' });
      closing('3-reused', { pid: process.pid, started: 'a start time this process never had', previous: 'blocked' });
      closing('4-old');
      for (const id of ['1-dead', '3-reused', '4-old']) {
        const r = cli(env, ['close', id]);
        assert.equal(r.code, 0, `${id}: ${r.err}`);
        assert.equal(getTask(id, env)?.status, 'closed', id);
      }
      const r = cli(env, ['close', '2-live']);
      assert.notEqual(r.code, 0);
      assert.match(r.err, /already closing .*pid \d+/);
      assert.equal(getTask('2-live', env)?.status, 'closing');
    } finally {
      cleanup(dir);
    }
  });

  it('a failing branch delete after the worktree went back to the pool is a warning, and the task no longer points at the slot', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      git(p.clone, 'push', '-q', 'origin', `${BRANCH}:main`); // landed: it is on main as well
      // git cannot lock the branch ref, so deleting it fails once the worktree is back.
      writeFileSync(join(p.clone, '.git', 'refs', 'heads', 'feat', 'write-the-file.lock'), '');
      const r = cli(p.env, ['close', id]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /Warning: could not remove the local branch feat\/write-the-file/);
      const t = getTask(id, p.env)!;
      assert.equal(t.status, 'closed');
      assert.equal(t.worktree, null, 'the returned slot is not recorded as this task\'s worktree');
      assert.equal(t.returnedWorktree, done.worktree, 'the old path is kept for the record');
    } finally {
      cleanup(p.dir);
    }
  });

  it('close keeps a branch whose tip is not landed although the worktree HEAD it tested is', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      const pushed = git(p.clone, 'rev-parse', BRANCH).trim();
      // The worktree sits detached at the pushed commit while the branch moved on to a commit nobody has pushed.
      git(done.worktree as string, 'checkout', '-q', '--detach');
      const extra = git(p.clone, 'commit-tree', `${pushed}^{tree}`, '-p', pushed, '-m', 'unpushed work').trim();
      git(p.clone, 'update-ref', `refs/heads/${BRANCH}`, extra);
      const r = cli(p.env, ['close', id]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, new RegExp(`Kept the local branch ${BRANCH}: its tip ${extra.slice(0, 12)} has not landed`));
      assert.equal(git(p.clone, 'rev-parse', BRANCH).trim(), extra, 'the unpushed commit is still on its branch');
      assert.equal(getTask(id, p.env)?.committed, undefined, 'only landed work is a commit a later task builds on');
    } finally {
      cleanup(p.dir);
    }
  });

  it('a branch deleted on GitHub no longer counts as a remote branch: close refuses, the work is not landed', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      assert.equal((await waitFor(id, p.env, ['done', 'blocked', 'failed'])).status, 'done');
      assert.ok(git(p.clone, 'branch', '-r', '--list', `origin/${BRANCH}`).trim(), 'the clone has the remote-tracking ref');
      git(p.bare, 'branch', '-D', BRANCH); // deleted on the forge, never merged
      const r = cli(p.env, ['close', id]);
      assert.notEqual(r.code, 0);
      assert.match(r.err, /has not landed/);
      assert.equal(getTask(id, p.env)?.status, 'done');
      assert.ok(getTask(id, p.env)?.worktree, 'the worktree stays');
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('sync prunes only branches whose work is safe elsewhere', () => {
  it('keeps a gone-upstream branch with unpushed commits, or one an open task owns, and still prunes merged ones', () => {
    const { dir, env } = makeHome();
    try {
      const repo = makeRepo(join(dir, 'repo'));
      const bare = addOrigin(dir, repo);
      const clone = join(dir, 'clone');
      git(dir, 'clone', '-q', bare, clone);
      const commit = (cwd: string, file: string) => {
        writeFileSync(join(cwd, file), `${file}\n`);
        git(cwd, 'add', '.');
        git(cwd, 'commit', '-q', '-m', `add ${file}`);
      };
      /** A branch from main, pushed with its upstream set; back on main afterwards. */
      const pushed = (name: string, file: string) => {
        git(clone, 'checkout', '-q', '-b', name, 'main');
        commit(clone, file);
        git(clone, 'push', '-q', '-u', 'origin', name);
        git(clone, 'checkout', '-q', 'main');
      };
      pushed('feat/unpushed', 'u1.txt');
      git(clone, 'checkout', '-q', 'feat/unpushed');
      commit(clone, 'u2.txt'); // a commit that exists nowhere else
      git(clone, 'checkout', '-q', 'main');
      pushed('feat/ff-merged', 'f.txt');
      pushed('feat/open-task', 'o.txt');
      git(bare, 'update-ref', 'refs/heads/main', git(clone, 'rev-parse', 'feat/ff-merged').trim()); // fast-forward merge on the forge
      pushed('feat/squashed', 's.txt');
      // Someone squash-merges feat/squashed on the forge: main gets its content in a new commit.
      const other = join(dir, 'other');
      git(dir, 'clone', '-q', bare, other);
      git(other, 'merge', '-q', '--squash', 'origin/feat/squashed');
      git(other, 'commit', '-q', '-m', 'feat: squashed');
      git(other, 'push', '-q', 'origin', 'main');
      for (const b of ['feat/unpushed', 'feat/ff-merged', 'feat/open-task', 'feat/squashed']) git(bare, 'branch', '-D', b); // every PR branch is deleted on the forge
      seed(env, '5-open', { status: 'done', repo: clone, branch: 'feat/open-task', worktree: null });

      const out = syncProject({ name: 'p', path: clone, mode: 'direct-PR' }, { env });
      const branches = git(clone, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean).sort();
      assert.deepEqual(branches, ['feat/open-task', 'feat/unpushed', 'main'], out);
      assert.match(out, /p: pruned feat\/ff-merged/);
      assert.match(out, /p: pruned feat\/squashed/);
      assert.match(out, /p: kept feat\/unpushed: it has commits that are on no remote branch/);
      assert.match(out, /p: kept feat\/open-task: crew member 5-open is still done/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('pr-check records a merge only for the task branch', () => {
  it('refuses a merged PR whose head branch is not the task branch, for a recorded and for a new URL', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      assert.equal((await waitFor(id, p.env, ['done', 'blocked', 'failed'])).status, 'done');
      const head = git(p.clone, 'rev-parse', BRANCH).trim();
      writeFileSync(p.prFile, openPr(head, { state: 'MERGED', headRefName: 'evil/branch' }));
      const r = cli(p.env, ['pr-check', id]);
      assert.notEqual(r.code, 0);
      assert.match(r.err, /head branch is evil\/branch, not this task's branch/);
      assert.equal(getTask(id, p.env)?.merge, undefined, 'no merge was recorded');

      const bare = idFrom(cli(p.env, ['spawn', '--project', 'repo'], 'Title: Unpushed\nMODE:nopush').out);
      assert.equal((await waitFor(bare, p.env, ['done', 'blocked', 'failed'])).status, 'blocked');
      const n = cli(p.env, ['pr-check', bare, 'https://github.com/example/repo/pull/7']);
      assert.match(n.err, /head branch is evil\/branch/);
      assert.equal(getTask(bare, p.env)?.pr, undefined, 'the URL was not recorded');
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('a close taken over never tears out a slot that is no longer the task\'s', () => {
  it('leaves a worktree alone when its checked-out branch is not the task branch, and records it as returned', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      // The first close returned the slot and was killed before it recorded that; the pool leased the slot to another task, now on its own branch.
      git(done.worktree as string, 'checkout', '-q', '-b', 'fix/another-task');
      const dead = deadPid();
      const file = join(p.env.AMIGO_HOME as string, 'state', 'tasks', id, 'task.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'closing', closer: { pid: dead, started: null, previous: 'done' } }));
      const r = cli(p.env, ['close', id]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /Warning: .* is no longer on feat\/write-the-file .*left alone/);
      assert.ok(existsSync(done.worktree as string), 'the other task\'s folder is untouched');
      assert.equal(git(done.worktree as string, 'branch', '--show-current').trim(), 'fix/another-task');
      assert.equal(ghCalls(join(p.dir, 'treehouse.log')).filter((c) => c.args[0] === 'return').length, 0, 'treehouse return never ran');
      const t = getTask(id, p.env)!;
      assert.deepEqual([t.status, t.worktree, t.returnedWorktree], ['closed', null, done.worktree]);
    } finally {
      cleanup(p.dir);
    }
  });

  it('a closer recorded without a start time is taken over once the record is old, not before', () => {
    const { dir, env } = makeHome();
    try {
      const hours = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();
      const closing = (id: string, updatedAt: string) => seed(env, id, { status: 'closing', scratch: true, cwd: join(dir, 'scratch', id), updatedAt, closer: { pid: process.pid, started: null, previous: 'done' } } as Partial<Task>);
      closing('1-fresh', hours(0));
      closing('2-old', hours(3));
      assert.match(cli(env, ['close', '1-fresh']).err, /already closing/);
      const r = cli(env, ['close', '2-old']);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /Took over the close of 2-old/);
    } finally {
      cleanup(dir);
    }
  });
});describe('a no-mistakes pipeline rebase moves the PR head off the worktree HEAD', () => {
  const fakeNm = join(codeRoot, 'test', 'fake-no-mistakes.mjs');
  const NM = BRIEF.replace('write the member output file', 'write the member output file MODE:nmship');
  const URL = 'https://github.com/example/repo/pull/7';
  const DONE = `PR ${URL} checks green`;

  /** A no-mistakes project with an accepted done; the PR's head is whatever the pushed branch holds. */
  async function accepted() {
    const p = prProject({ AMIGO_NO_MISTAKES: fakeNm, FAKE_NM_STATE: 'up' }, 'no-mistakes');
    writeFileSync(p.prFile, JSON.stringify({ ...JSON.parse(openPr('x')), headRefOid: undefined }));
    const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], NM).out);
    const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
    assert.equal(t.status, 'done', t.summary);
    assert.equal(t.prHead, git(p.bare, 'rev-parse', BRANCH).trim());
    return { p, id, t };
  }

  /** What a pipeline rebase or its CI monitor pushes: a commit on main's tip, force-pushed over the PR branch. A clean rebase keeps the content; a conflict resolved by hand changes a file the crew member wrote. */
  function rebase(p: { dir: string; clone: string }, how: 'clean' | 'conflict' | 'drop'): string {
    git(p.clone, 'fetch', '-q', 'origin');
    const main = git(p.clone, 'rev-parse', 'origin/main').trim();
    const head = git(p.clone, 'rev-parse', `origin/${BRANCH}`).trim();
    let tree = git(p.clone, 'rev-parse', `${head}^{tree}`).trim();
    if (how === 'conflict') {
      const index = join(p.dir, 'rebase.index');
      const g = (args: string[], input?: string) => execFileSync('git', args, { cwd: p.clone, encoding: 'utf8', input, env: { ...process.env, GIT_INDEX_FILE: index } }).trim();
      g(['read-tree', head]);
      const blob = g(['hash-object', '-w', '--stdin'], 'resolved by hand\n');
      g(['update-index', '--add', '--cacheinfo', `100644,${blob},member-output.txt`]);
      tree = g(['write-tree']);
    }
    if (how === 'drop') tree = git(p.clone, 'rev-parse', `${main}^{tree}`).trim(); // a bad rebase that lost the crew member's file
    const sha = git(p.clone, 'commit-tree', tree, '-p', main, '-m', 'rebased').trim();
    git(p.clone, 'push', '-q', '-f', 'origin', `${sha}:refs/heads/${BRANCH}`);
    return sha;
  }

  it('a clean rebase (same content) is accepted by a fresh done and merges; merge named the new head before that', async () => {
    const { p, id, t } = await accepted();
    try {
      const live = rebase(p, 'clean');
      const old = git(t.worktree as string, 'rev-parse', 'HEAD').trim();
      assert.notEqual(old, live);
      const refused = cli(p.env, ['merge', id]);
      assert.match(refused.err, new RegExp(`its head moved from ${t.prHead} to ${live}.*no-mistakes.*git checkout --detach ${live}`));
      assert.doesNotMatch(refused.err, /axi sync/);
      const again = cli(p.env, ['report', 'done', DONE, '--task', id]);
      assert.equal(again.code, 0, again.err);
      assert.equal(getTask(id, p.env)?.prHead, live);
      const merged = cli({ ...p.env, FAKE_NM_RUN: `${BRANCH}|${URL}` }, ['merge', id]); // a yolo self-merge needs the pipeline's passed run for this head
      assert.equal(merged.code, 0, merged.err);
      assert.equal(getTask(id, p.env)?.merge?.head, live);
    } finally {
      cleanup(p.dir);
    }
  });

  it('a rebase that resolved conflicts is accepted when no-mistakes reports the run that pushed the live head, in either status shape', async () => {
    for (const mode of ['detail', 'table']) {
      const { p, id } = await accepted();
      try {
        const live = rebase(p, 'conflict');
        const run = { FAKE_NM_RUN: `${BRANCH}|${URL}`, FAKE_NM_RUN_MODE: mode };
        // A run of another PR, or one whose head is not the live head, proves nothing.
        assert.match(cli({ ...p.env, ...run, FAKE_NM_RUN: `${BRANCH}|https://github.com/example/repo/pull/8` }, ['report', 'done', DONE, '--task', id]).err, /done refused/, mode);
        const r = cli({ ...p.env, ...run }, ['report', 'done', DONE, '--task', id]);
        assert.equal(r.code, 0, `${mode}: ${r.err}`);
        assert.equal(getTask(id, p.env)?.prHead, live, mode);
      } finally {
        cleanup(p.dir);
      }
    }
  });

  it('refuses when neither the content nor a pipeline run vouches for the live head; checking out the live head then passes, and merges', async () => {
    const { p, id, t } = await accepted();
    try {
      const live = rebase(p, 'conflict');
      for (const env of [p.env]) { // status unreadable here: the advice stays (a readable status with no vouching run is the next test)
        const r = cli(env, ['report', 'done', DONE, '--task', id]);
        assert.notEqual(r.code, 0);
        assert.match(r.err, new RegExp(`done refused: .*${live.slice(0, 12)}.*git checkout --detach ${live}`));
        assert.doesNotMatch(r.err, /axi sync/);
      }
      assert.equal(getTask(id, p.env)?.prHead, t.prHead, 'nothing was accepted');
      git(t.worktree as string, 'checkout', '-q', '--detach', live);
      assert.equal(cli(p.env, ['report', 'done', DONE, '--task', id]).code, 0);
      const merged = cli({ ...p.env, FAKE_NM_RUN: `${BRANCH}|${URL}` }, ['merge', id]); // a yolo self-merge needs the pipeline's passed run for this head
      assert.equal(merged.code, 0, merged.err);
    } finally {
      cleanup(p.dir);
    }
  });

  it('a rebase that dropped one of the crew member\'s files is refused, not taken for a clean rebase', async () => {
    const { p, id, t } = await accepted();
    try {
      const live = rebase(p, 'drop');
      const r = cli(p.env, ['report', 'done', DONE, '--task', id]);
      assert.notEqual(r.code, 0);
      assert.match(r.err, new RegExp(`done refused: .*${live.slice(0, 12)}.*missing changes from your HEAD.*the Boss looks`));
      assert.doesNotMatch(r.err, /git checkout --detach/, 'detaching would make a head that lost the crew member\'s work the accepted one');
      const vouched = cli({ ...p.env, FAKE_NM_RUN: `${BRANCH}|${URL}`, FAKE_NM_RUN_MODE: 'table' }, ['report', 'done', DONE, '--task', id]);
      assert.notEqual(vouched.code, 0, 'no-mistakes vouching for that head does not outweigh lost changes');
      assert.match(vouched.err, /missing changes from your HEAD/);
      assert.equal(getTask(id, p.env)?.prHead, t.prHead);
    } finally {
      cleanup(p.dir);
    }
  });

  it('when no-mistakes reports a run that pushed another head, or none, the refusal says something else moved the branch and gives no detach advice; unreadable status keeps the advice', async () => {
    const { p, id } = await accepted();
    try {
      const live = rebase(p, 'conflict');
      const nm = (more: NodeJS.ProcessEnv) => cli({ ...p.env, ...more }, ['report', 'done', DONE, '--task', id]);
      const other = nm({ FAKE_NM_RUN: `${BRANCH}|${URL}`, FAKE_NM_NESTED: '1' }); // the run's own head_sha is another head; the live one sits in a nested block
      assert.notEqual(other.code, 0);
      assert.match(other.err, /pushed another head.*[Ss]omething other than the pipeline moved the branch.*the Boss/);
      assert.doesNotMatch(other.err, /git checkout --detach/);
      const none = nm({ FAKE_NM_RUN: `other/branch|${URL}` });
      assert.match(none.err, /reports no run of feat\/write-the-file for this PR.*[Ss]omething other than the pipeline moved the branch/);
      assert.doesNotMatch(none.err, /git checkout --detach/);
      assert.match(nm({}).err, new RegExp(`git checkout --detach ${live}`));
      // merge says the same, from the same reading
      assert.doesNotMatch(cli({ ...p.env, FAKE_NM_RUN: `${BRANCH}|${URL}`, FAKE_NM_NESTED: '1' }, ['merge', id]).err, /git checkout --detach/);
      assert.match(cli(p.env, ['merge', id]).err, new RegExp(`git checkout --detach ${live}`));
    } finally {
      cleanup(p.dir);
    }
  });

  it('a run id that is not a plain token, or starts like an option, is never passed to --run', async () => {
    const { p, id, t } = await accepted();
    try {
      rebase(p, 'conflict');
      for (const [n, runId] of ['01X --abort', '--help', '-x'].entries()) {
        const log = join(p.dir, `nm-${n}.log`);
        const r = cli({ ...p.env, FAKE_NM_RUN: `${BRANCH}|${URL}`, FAKE_NM_RUN_MODE: 'table', FAKE_NM_RUN_ID: runId, FAKE_NM_LOG: log }, ['report', 'done', DONE, '--task', id]);
        assert.notEqual(r.code, 0, runId);
        const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).args as string[]);
        assert.ok(calls.some((a) => a[1] === 'status'), `${runId}: status was read`);
        assert.ok(!calls.some((a) => a.includes('--run')), `${runId}: no --run call was made`);
        assert.equal(getTask(id, p.env)?.prHead, t.prHead);
      }
    } finally {
      cleanup(p.dir);
    }
  });

  it('a done whose live head is not what origin has for the branch is refused', async () => {
    const { p, id } = await accepted();
    try {
      // GitHub reports a head the clone's origin/<branch> does not have (a push GitHub has and the fetch did not bring, or the reverse).
      writeFileSync(p.prFile, JSON.stringify({ ...JSON.parse(openPr('x')), headRefOid: 'e'.repeat(40) }));
      assert.match(cli(p.env, ['report', 'done', DONE, '--task', id]).err, /done refused: GitHub says the head of .* is e{12}, but origin\/feat\/write-the-file is [0-9a-f]{12} in this clone/);
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('a PR with no check reported is not green', () => {
  it('verifyMergeable refuses an empty rollup unless the project has no CI', () => {
    const view = { state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', headRefOid: 'a'.repeat(40), headRefName: BRANCH, baseRefName: 'main', baseRefOid: 'b'.repeat(40), statusCheckRollup: [] };
    const none = { names: [], errors: [] };
    assert.match(verifyMergeable(view, none).refusals.join('\n'), /no checks have reported at head a{40}.*--no-ci/);
    assert.deepEqual(verifyMergeable(view, none, { noCi: true }).refusals, []);
  });

  it('merge refuses it, the watcher calls it pending, and a project registered --no-ci merges and wakes as ready', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      assert.equal((await waitFor(id, p.env, ['done', 'blocked', 'failed'])).status, 'done');
      const head = git(p.clone, 'rev-parse', BRANCH).trim();
      writeFileSync(p.prFile, openPr(head, { statusCheckRollup: [] }));
      const refused = cli(p.env, ['merge', id]);
      assert.notEqual(refused.code, 0);
      assert.match(refused.err, /no checks have reported at head/);
      assert.match(prWatch(id, p.env).sig, /^pending:/, 'the watcher waits for a check to report');
      assert.equal(getTask(id, p.env)?.merge, undefined);

      assert.equal(cli(p.env, ['add', p.bare, '--name', 'repo', '--no-ci']).code, 0);
      assert.equal(loadProjects(p.env)[0]?.noCi, true);
      assert.match(prWatch(id, p.env).sig, /^green:/);
      const merged = cli(p.env, ['merge', id]);
      assert.equal(merged.code, 0, merged.err);
      assert.equal(getTask(id, p.env)?.merge?.authority, 'yolo');
      assert.equal(cli(p.env, ['add', p.bare, '--name', 'repo', '--ci', '--no-ci']).code, 1, 'the two flags contradict each other');
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('close survives a killed process and a failing tail', () => {
  it('a task left closing by a dead closer is taken over; a live closer, or a reused pid, is told apart', () => {
    const { dir, env } = makeHome();
    try {
      const closing = (id: string, closer?: object) => seed(env, id, { status: 'closing', scratch: true, cwd: join(dir, 'scratch', id), ...(closer ? { closer } : {}) } as Partial<Task>);
      closing('1-dead', { pid: deadPid(), started: null, previous: 'done' });
      closing('2-live', { pid: process.pid, started: null, previous: 'done' });
      closing('3-reused', { pid: process.pid, started: 'a start time this process never had', previous: 'blocked' });
      closing('4-old');
      for (const id of ['1-dead', '3-reused', '4-old']) {
        const r = cli(env, ['close', id]);
        assert.equal(r.code, 0, `${id}: ${r.err}`);
        assert.equal(getTask(id, env)?.status, 'closed', id);
      }
      const r = cli(env, ['close', '2-live']);
      assert.notEqual(r.code, 0);
      assert.match(r.err, /already closing .*pid \d+/);
      assert.equal(getTask('2-live', env)?.status, 'closing');
    } finally {
      cleanup(dir);
    }
  });

  it('a failing branch delete after the worktree went back to the pool is a warning, and the task no longer points at the slot', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      git(p.clone, 'push', '-q', 'origin', `${BRANCH}:main`); // landed: it is on main as well
      // git cannot lock the branch ref, so deleting it fails once the worktree is back.
      writeFileSync(join(p.clone, '.git', 'refs', 'heads', 'feat', 'write-the-file.lock'), '');
      const r = cli(p.env, ['close', id]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /Warning: could not remove the local branch feat\/write-the-file/);
      const t = getTask(id, p.env)!;
      assert.equal(t.status, 'closed');
      assert.equal(t.worktree, null, 'the returned slot is not recorded as this task\'s worktree');
      assert.equal(t.returnedWorktree, done.worktree, 'the old path is kept for the record');
    } finally {
      cleanup(p.dir);
    }
  });

  it('close keeps a branch whose tip is not landed although the worktree HEAD it tested is', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      const pushed = git(p.clone, 'rev-parse', BRANCH).trim();
      // The worktree sits detached at the pushed commit while the branch moved on to a commit nobody has pushed.
      git(done.worktree as string, 'checkout', '-q', '--detach');
      const extra = git(p.clone, 'commit-tree', `${pushed}^{tree}`, '-p', pushed, '-m', 'unpushed work').trim();
      git(p.clone, 'update-ref', `refs/heads/${BRANCH}`, extra);
      const r = cli(p.env, ['close', id]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, new RegExp(`Kept the local branch ${BRANCH}: its tip ${extra.slice(0, 12)} has not landed`));
      assert.equal(git(p.clone, 'rev-parse', BRANCH).trim(), extra, 'the unpushed commit is still on its branch');
      assert.equal(getTask(id, p.env)?.committed, undefined, 'only landed work is a commit a later task builds on');
    } finally {
      cleanup(p.dir);
    }
  });

  it('a branch deleted on GitHub no longer counts as a remote branch: close refuses, the work is not landed', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      assert.equal((await waitFor(id, p.env, ['done', 'blocked', 'failed'])).status, 'done');
      assert.ok(git(p.clone, 'branch', '-r', '--list', `origin/${BRANCH}`).trim(), 'the clone has the remote-tracking ref');
      git(p.bare, 'branch', '-D', BRANCH); // deleted on the forge, never merged
      const r = cli(p.env, ['close', id]);
      assert.notEqual(r.code, 0);
      assert.match(r.err, /has not landed/);
      assert.equal(getTask(id, p.env)?.status, 'done');
      assert.ok(getTask(id, p.env)?.worktree, 'the worktree stays');
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('sync prunes only branches whose work is safe elsewhere', () => {
  it('keeps a gone-upstream branch with unpushed commits, or one an open task owns, and still prunes merged ones', () => {
    const { dir, env } = makeHome();
    try {
      const repo = makeRepo(join(dir, 'repo'));
      const bare = addOrigin(dir, repo);
      const clone = join(dir, 'clone');
      git(dir, 'clone', '-q', bare, clone);
      const commit = (cwd: string, file: string) => {
        writeFileSync(join(cwd, file), `${file}\n`);
        git(cwd, 'add', '.');
        git(cwd, 'commit', '-q', '-m', `add ${file}`);
      };
      /** A branch from main, pushed with its upstream set; back on main afterwards. */
      const pushed = (name: string, file: string) => {
        git(clone, 'checkout', '-q', '-b', name, 'main');
        commit(clone, file);
        git(clone, 'push', '-q', '-u', 'origin', name);
        git(clone, 'checkout', '-q', 'main');
      };
      pushed('feat/unpushed', 'u1.txt');
      git(clone, 'checkout', '-q', 'feat/unpushed');
      commit(clone, 'u2.txt'); // a commit that exists nowhere else
      git(clone, 'checkout', '-q', 'main');
      pushed('feat/ff-merged', 'f.txt');
      pushed('feat/open-task', 'o.txt');
      git(bare, 'update-ref', 'refs/heads/main', git(clone, 'rev-parse', 'feat/ff-merged').trim()); // fast-forward merge on the forge
      pushed('feat/squashed', 's.txt');
      // Someone squash-merges feat/squashed on the forge: main gets its content in a new commit.
      const other = join(dir, 'other');
      git(dir, 'clone', '-q', bare, other);
      git(other, 'merge', '-q', '--squash', 'origin/feat/squashed');
      git(other, 'commit', '-q', '-m', 'feat: squashed');
      git(other, 'push', '-q', 'origin', 'main');
      for (const b of ['feat/unpushed', 'feat/ff-merged', 'feat/open-task', 'feat/squashed']) git(bare, 'branch', '-D', b); // every PR branch is deleted on the forge
      seed(env, '5-open', { status: 'done', repo: clone, branch: 'feat/open-task', worktree: null });

      const out = syncProject({ name: 'p', path: clone, mode: 'direct-PR' }, { env });
      const branches = git(clone, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean).sort();
      assert.deepEqual(branches, ['feat/open-task', 'feat/unpushed', 'main'], out);
      assert.match(out, /p: pruned feat\/ff-merged/);
      assert.match(out, /p: pruned feat\/squashed/);
      assert.match(out, /p: kept feat\/unpushed: it has commits that are on no remote branch/);
      assert.match(out, /p: kept feat\/open-task: crew member 5-open is still done/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('pr-check records a merge only for the task branch', () => {
  it('refuses a merged PR whose head branch is not the task branch, for a recorded and for a new URL', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      assert.equal((await waitFor(id, p.env, ['done', 'blocked', 'failed'])).status, 'done');
      const head = git(p.clone, 'rev-parse', BRANCH).trim();
      writeFileSync(p.prFile, openPr(head, { state: 'MERGED', headRefName: 'evil/branch' }));
      const r = cli(p.env, ['pr-check', id]);
      assert.notEqual(r.code, 0);
      assert.match(r.err, /head branch is evil\/branch, not this task's branch/);
      assert.equal(getTask(id, p.env)?.merge, undefined, 'no merge was recorded');

      const bare = idFrom(cli(p.env, ['spawn', '--project', 'repo'], 'Title: Unpushed\nMODE:nopush').out);
      assert.equal((await waitFor(bare, p.env, ['done', 'blocked', 'failed'])).status, 'blocked');
      const n = cli(p.env, ['pr-check', bare, 'https://github.com/example/repo/pull/7']);
      assert.match(n.err, /head branch is evil\/branch/);
      assert.equal(getTask(bare, p.env)?.pr, undefined, 'the URL was not recorded');
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('a close taken over never tears out a slot that is no longer the task\'s', () => {
  it('leaves a worktree alone when its checked-out branch is not the task branch, and records it as returned', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      // The first close returned the slot and was killed before it recorded that; the pool leased the slot to another task, now on its own branch.
      git(done.worktree as string, 'checkout', '-q', '-b', 'fix/another-task');
      const dead = deadPid();
      const file = join(p.env.AMIGO_HOME as string, 'state', 'tasks', id, 'task.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'closing', closer: { pid: dead, started: null, previous: 'done' } }));
      const r = cli(p.env, ['close', id]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /Warning: .* is no longer on feat\/write-the-file .*left alone/);
      assert.ok(existsSync(done.worktree as string), 'the other task\'s folder is untouched');
      assert.equal(git(done.worktree as string, 'branch', '--show-current').trim(), 'fix/another-task');
      assert.equal(ghCalls(join(p.dir, 'treehouse.log')).filter((c) => c.args[0] === 'return').length, 0, 'treehouse return never ran');
      const t = getTask(id, p.env)!;
      assert.deepEqual([t.status, t.worktree, t.returnedWorktree], ['closed', null, done.worktree]);
    } finally {
      cleanup(p.dir);
    }
  });

  it('a closer recorded without a start time is taken over once the record is old, not before', () => {
    const { dir, env } = makeHome();
    try {
      const hours = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();
      const closing = (id: string, updatedAt: string) => seed(env, id, { status: 'closing', scratch: true, cwd: join(dir, 'scratch', id), updatedAt, closer: { pid: process.pid, started: null, previous: 'done' } } as Partial<Task>);
      closing('1-fresh', hours(0));
      closing('2-old', hours(3));
      assert.match(cli(env, ['close', '1-fresh']).err, /already closing/);
      const r = cli(env, ['close', '2-old']);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /Took over the close of 2-old/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('parseNmStatus reads only the run\'s own fields', () => {
  it('ignores nested blocks, which carry their own id, branch and head_sha', () => {
    const text = [
      'current_branch: feat/x',
      'run:',
      '  id: "01REAL"',
      '  branch: feat/x',
      '  status: completed',
      '  head_sha: ' + 'a'.repeat(40),
      '  pr: "https://github.com/o/r/pull/1"',
      '  branch_sync:',
      '    id: "01NESTED"',
      '    branch: other',
      '    head_sha: ' + 'b'.repeat(40),
      '    pr: "https://github.com/o/r/pull/2"',
      'outcome: passed',
    ].join('\n');
    assert.deepEqual(parseNmStatus(text), [{ id: '01REAL', branch: 'feat/x', pr: 'https://github.com/o/r/pull/1', headSha: 'a'.repeat(40) }]);
  });
});

describe('the no-mistakes brief tells the crew what to do after a pipeline rebase', () => {
  it('names git checkout --detach, not axi sync', () => {
    const text = renderBrief({ id: '3-x', project: 'web', mode: 'no-mistakes', branch: 'fix/x', clone: '/home/projects/web', intent: 'the ask', spec: 'the spec', dataDir: '/d/3-x', statusFile: '/s/3-x/status', inboxDir: '/s/3-x/inbox' });
    assert.match(text, /rebase[\s\S]*git checkout --detach <pushed sha>/);
    assert.doesNotMatch(text, /axi sync/);
  });
});

describe('a crew member found by its folder reports only its own task', () => {
  it('report --task naming another task is refused when the process runs in a crew folder', () => {
    const { dir, env } = makeHome();
    try {
      const own = idFrom(cli(env, ['spawn', '--scratch'], 'Title: Mine\nMODE:hold').out);
      const other = idFrom(cli(env, ['spawn', '--scratch'], 'Title: Other\nMODE:hold').out);
      const folder = join(env.AMIGO_HOME as string, 'state', 'scratch', own);
      mkdirSync(folder, { recursive: true });
      const r = cli(env, ['report', 'done', 'x', '--task', other], undefined, folder);
      assert.notEqual(r.code, 0);
      assert.match(r.err, new RegExp(`running inside crew member ${own}: it may report only its own task, not ${other}`));
      assert.notEqual(getTask(other, env)?.status, 'done');
      // Its own task, and the lead outside any crew folder naming a task, still work.
      assert.equal(cli(env, ['report', 'working', 'x', '--task', own], undefined, folder).code, 0);
      assert.equal(cli(env, ['report', 'working', 'x', '--task', other]).code, 0);
    } finally {
      releaseHeld(env);
      cleanup(dir);
    }
  });
});

describe('a taken-over close and a detached worktree', () => {
  it('a branch rebased onto a newer main does not make that main commit this task\'s: a slot detached there is left alone', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      const wt = done.worktree as string;
      // main moves on (another task's merge), and the pipeline rebases the branch onto it.
      const main = git(p.clone, 'rev-parse', 'origin/main').trim();
      const newer = git(p.clone, 'commit-tree', `${main}^{tree}`, '-p', main, '-m', 'another task merged').trim();
      git(p.clone, 'push', '-q', 'origin', `${newer}:refs/heads/main`);
      const rebased = git(p.clone, 'commit-tree', `${git(p.clone, 'rev-parse', BRANCH).trim()}^{tree}`, '-p', newer, '-m', 'rebased').trim();
      git(p.clone, 'push', '-q', '-f', 'origin', `${rebased}:refs/heads/${BRANCH}`);
      git(p.clone, 'fetch', '-q', 'origin');
      // The slot went on to another task, which detached at that newer main commit.
      git(wt, 'checkout', '-q', '--detach', newer);
      const file = join(p.env.AMIGO_HOME as string, 'state', 'tasks', id, 'task.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'closing', closer: { pid: deadPid(), started: null, previous: 'done' } }));
      const r = cli(p.env, ['close', id]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /Warning: .*detached at [0-9a-f]{12}.*not this task's.*The Boss should check/);
      assert.doesNotMatch(r.out, /--force/);
      assert.equal(ghCalls(join(p.dir, 'treehouse.log')).filter((c) => c.args[0] === 'return').length, 0, 'treehouse return never ran');
      assert.equal(git(wt, 'rev-parse', 'HEAD').trim(), newer);
    } finally {
      cleanup(p.dir);
    }
  });

  it('a worktree detached at another branch\'s pushed commit (or on origin/main) is left alone: landed is not the same as this task\'s', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      const wt = done.worktree as string;
      // The slot went to a task whose live PR head is on its own pushed branch, and it detached there.
      const other = git(p.clone, 'commit-tree', `${git(p.clone, 'rev-parse', 'origin/main').trim()}^{tree}`, '-p', git(p.clone, 'rev-parse', 'origin/main').trim(), '-m', 'other task').trim();
      git(p.clone, 'push', '-q', 'origin', `${other}:refs/heads/fix/other-task`);
      for (const at of [other, git(p.clone, 'rev-parse', 'origin/main').trim()]) {
        git(wt, 'checkout', '-q', '--detach', at);
        const file = join(p.env.AMIGO_HOME as string, 'state', 'tasks', id, 'task.json');
        writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'closing', closer: { pid: deadPid(), started: null, previous: 'done' } }));
        const r = cli(p.env, ['close', id]);
        assert.equal(r.code, 0, r.err);
        assert.match(r.out, /Warning: .*detached at [0-9a-f]{12}.*not this task's.*left alone/);
        assert.doesNotMatch(r.out, /treehouse return --force/);
        assert.equal(ghCalls(join(p.dir, 'treehouse.log')).filter((c) => c.args[0] === 'return').length, 0, 'treehouse return never ran');
        assert.equal(git(wt, 'rev-parse', 'HEAD').trim(), at);
        // reopen the record for the next position
        writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'done', worktree: wt, closer: undefined, returnedWorktree: undefined }));
      }
    } finally {
      cleanup(p.dir);
    }
  });

  const closingByDeadCloser = (p: { env: NodeJS.ProcessEnv }, id: string) => {
    const file = join(p.env.AMIGO_HOME as string, 'state', 'tasks', id, 'task.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'closing', closer: { pid: deadPid(), started: null, previous: 'done' } }));
  };
  const returns = (p: { dir: string }) => ghCalls(join(p.dir, 'treehouse.log')).filter((c) => c.args[0] === 'return').length;

  it('a worktree detached at the accepted PR head is still the task\'s and goes back to the pool', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      git(done.worktree as string, 'checkout', '-q', '--detach');
      assert.equal(git(done.worktree as string, 'rev-parse', 'HEAD').trim(), done.prHead);
      closingByDeadCloser(p, id);
      const r = cli(p.env, ['close', id]);
      assert.equal(r.code, 0, r.err);
      assert.equal(returns(p), 1, 'the slot was returned');
      assert.equal(getTask(id, p.env)?.status, 'closed');
    } finally {
      cleanup(p.dir);
    }
  });

  it('a worktree detached at commits that have not landed is left alone, and the warning does not suggest returning it', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      const wt = done.worktree as string;
      const head = git(wt, 'rev-parse', 'HEAD').trim();
      git(wt, 'checkout', '-q', '--detach');
      const extra = git(wt, 'commit-tree', `${head}^{tree}`, '-p', head, '-m', 'unpushed').trim();
      git(wt, 'checkout', '-q', '--detach', extra);
      closingByDeadCloser(p, id);
      const r = cli(p.env, ['close', id]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, new RegExp(`Warning: .*detached at ${extra.slice(0, 12)}.*not this task's.*The Boss should check`));
      assert.doesNotMatch(r.out, /treehouse return --force/);
      assert.equal(returns(p), 0);
      assert.equal(git(wt, 'rev-parse', 'HEAD').trim(), extra, 'the commit is untouched');
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('a yolo self-merge of a no-mistakes build needs a passed pipeline run for the head', () => {
  const fakeNm = join(codeRoot, 'test', 'fake-no-mistakes.mjs');
  const NM = BRIEF.replace('write the member output file', 'write the member output file MODE:nmship');
  const URL = 'https://github.com/example/repo/pull/7';
  const RUN = `${BRANCH}|${URL}`;

  /** A yolo no-mistakes project with an accepted done. Merges run with `run` (the fake's environment) on top of it. */
  async function ready(mode = 'no-mistakes') {
    const p = prProject({ AMIGO_NO_MISTAKES: fakeNm, FAKE_NM_STATE: 'up' }, mode);
    writeFileSync(p.prFile, JSON.stringify({ ...JSON.parse(openPr('x')), headRefOid: undefined }));
    const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], mode === 'no-mistakes' ? NM : BRIEF).out);
    const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
    assert.equal(t.status, 'done', t.summary);
    return { p, id, head: git(p.bare, 'rev-parse', BRANCH).trim() };
  }
  const merge = (p: { env: NodeJS.ProcessEnv }, id: string, more: NodeJS.ProcessEnv, ...args: string[]) => cli({ ...p.env, ...more }, ['merge', id, ...args]);
  const REFUSED = /refusing a yolo self-merge of .*: .*Ask the Boss; if the Boss says "merge it", run `amigo merge .* --boss`\. Nothing was merged\./s;
  const nothingMerged = (p: { env: NodeJS.ProcessEnv; dir: string }, id: string) => {
    assert.equal(getTask(id, p.env)?.merge, undefined, 'nothing was recorded');
    assert.equal(ghCalls(join(p.dir, 'gh.log')).find((c) => c.args[1] === 'merge'), undefined, 'gh pr merge never ran');
  };

  it('refuses when no-mistakes shows no run of the branch for this PR', async () => {
    const { p, id } = await ready();
    try {
      for (const run of [`other/branch|${URL}`, `${BRANCH}|https://github.com/example/repo/pull/8`]) {
        const r = merge(p, id, { FAKE_NM_RUN: run });
        assert.notEqual(r.code, 0, run);
        assert.match(r.err, REFUSED, run);
        assert.match(r.err, /reports no run of feat\/write-the-file for this PR/, run);
        nothingMerged(p, id);
      }
    } finally {
      cleanup(p.dir);
    }
  });

  it('refuses a run that pushed another head than the one being merged', async () => {
    const { p, id } = await ready();
    try {
      const r = merge(p, id, { FAKE_NM_RUN: RUN, FAKE_NM_HEAD: 'd'.repeat(40) });
      assert.notEqual(r.code, 0);
      assert.match(r.err, REFUSED);
      assert.match(r.err, /pushed another head/);
      nothingMerged(p, id);
    } finally {
      cleanup(p.dir);
    }
  });

  it('refuses when no-mistakes status cannot be read', async () => {
    const { p, id } = await ready();
    try {
      const unreadable = merge(p, id, {}); // the fake fails without FAKE_NM_RUN, as a repo that is not initialized does
      assert.notEqual(unreadable.code, 0);
      assert.match(unreadable.err, REFUSED);
      assert.match(unreadable.err, /no-mistakes axi status failed: error: repo not initialized/);
      const missing = merge(p, id, { AMIGO_NO_MISTAKES: join(p.dir, 'not-installed.mjs'), FAKE_NM_RUN: RUN });
      assert.match(missing.err, REFUSED);
      assert.match(missing.err, /no-mistakes could not be run in the worktree/);
      nothingMerged(p, id);
    } finally {
      cleanup(p.dir);
    }
  });

  it('refuses a run that did not pass review: failed, cancelled, skipped or still running review, or an override or skip outcome', async () => {
    const { p, id } = await ready();
    try {
      const cases: [NodeJS.ProcessEnv, RegExp][] = [
        [{ FAKE_NM_RUN_STATUS: 'failed', FAKE_NM_OUTCOME: 'failed' }, /is failed, not passed/],
        [{ FAKE_NM_RUN_STATUS: 'cancelled', FAKE_NM_OUTCOME: 'cancelled' }, /is cancelled, not passed/],
        [{ FAKE_NM_REVIEW: 'skipped' }, /review step is skipped/],
        [{ FAKE_NM_REVIEW: 'awaiting_approval', FAKE_NM_RUN_STATUS: 'running', FAKE_NM_OUTCOME: 'none' }, /review step is awaiting_approval/],
        [{ FAKE_NM_OUTCOME: 'passed-with-override' }, /outcome is passed-with-override/],
        [{ FAKE_NM_OUTCOME: 'passed-with-skips' }, /outcome is passed-with-skips/],
      ];
      for (const [more, why] of cases) {
        const r = merge(p, id, { FAKE_NM_RUN: RUN, ...more });
        assert.notEqual(r.code, 0, JSON.stringify(more));
        assert.match(r.err, REFUSED, JSON.stringify(more));
        assert.match(r.err, why, JSON.stringify(more));
        nothingMerged(p, id);
      }
    } finally {
      cleanup(p.dir);
    }
  });

  it('merges when a passed run of this branch and PR pushed the head, in either status shape, and a run still in its CI monitor counts', async () => {
    for (const more of [{}, { FAKE_NM_RUN_MODE: 'table' }, { FAKE_NM_RUN_STATUS: 'running', FAKE_NM_OUTCOME: 'none' }, { FAKE_NM_OUTCOME: 'checks-passed' }]) {
      const { p, id, head } = await ready();
      try {
        const r = merge(p, id, { FAKE_NM_RUN: RUN, ...more });
        assert.equal(r.code, 0, `${JSON.stringify(more)}: ${r.err}`);
        assert.match(r.out, /no-mistakes: review passed for head /);
        assert.match(r.out, /authority: yolo/);
        assert.equal(getTask(id, p.env)?.merge?.head, head);
      } finally {
        cleanup(p.dir);
      }
    }
  });

  it('when status carries no step list, a run for the exact head is the proof, and the merge says so', async () => {
    const { p, id } = await ready();
    try {
      const r = merge(p, id, { FAKE_NM_RUN: RUN, FAKE_NM_STEPS: 'none', FAKE_NM_OUTCOME: 'none' });
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /no-mistakes: a run for this head exists \(run 01FAKERUN\), but its status does not say whether review passed/);
    } finally {
      cleanup(p.dir);
    }
  });

  it('--boss bypasses the gate, even with no run and unreadable status', async () => {
    const { p, id, head } = await ready();
    try {
      const r = merge(p, id, {}, '--boss');
      assert.equal(r.code, 0, r.err);
      assert.equal(getTask(id, p.env)?.merge?.authority, 'boss');
      assert.equal(getTask(id, p.env)?.merge?.head, head);
    } finally {
      cleanup(p.dir);
    }
  });

  it('direct-PR yolo has no reviewer and still merges on green CI alone', async () => {
    const { p, id } = await ready('direct-PR');
    try {
      const r = merge(p, id, {});
      assert.equal(r.code, 0, r.err);
      assert.doesNotMatch(r.out, /no-mistakes:/);
      assert.equal(getTask(id, p.env)?.merge?.authority, 'yolo');
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('parseNmRunState reads the run\'s own status, steps and outcome', () => {
  it('ignores a nested block\'s fields and reads the steps table', () => {
    const text = [
      'current_branch: feat/x',
      'run:',
      '  id: "01REAL"',
      '  branch: feat/x',
      '  status: running',
      '  head_sha: ' + 'a'.repeat(40),
      '  steps[3]{step,status,findings,duration_ms}:',
      '    intent,completed,0,4',
      '    review,completed,0,84272',
      '    ci,running,0,10',
      '  branch_sync:',
      '    id: "01NESTED"',
      '    status: failed',
      '    steps[1]{step,status,findings,duration_ms}:',
      '      review,failed,0,1',
    ].join('\n');
    assert.deepEqual(parseNmRunState(text), { status: 'running', steps: { intent: 'completed', review: 'completed', ci: 'running' } });
    assert.deepEqual(parseNmRunState('run:\n  status: completed\noutcome: passed'), { status: 'completed', outcome: 'passed', steps: {} });
    assert.deepEqual(parseNmRunState('nothing here'), { steps: {} });
  });
});
