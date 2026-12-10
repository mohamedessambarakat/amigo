import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadProjects, projectPosture } from '../src/config.ts';
import { cliPath, lockPath } from '../src/paths.ts';
import { syncProject } from '../src/sync.ts';
import { getTask, listTasks } from '../src/tasks.ts';
import { leasedPath } from '../src/worktree.ts';
import { addOrigin, cleanup, cli, cloneOf, fakeTreehouseEnv, git, idFrom, makeHome, makeRepo, releaseHeld, waitFor } from './helpers.ts';

const home = (env: NodeJS.ProcessEnv): string => env.AMIGO_HOME as string;

/** A source repo with a bare origin holding its main, registered with `amigo add <origin>` under the name `repo`. */
function project(dir: string, env: NodeJS.ProcessEnv, ...flags: string[]): { repo: string; bare: string; clone: string } {
  const repo = makeRepo(join(dir, 'repo'));
  const bare = addOrigin(dir, repo);
  const added = cli(env, ['add', bare, '--name', 'repo', ...flags]);
  assert.equal(added.code, 0, added.err);
  return { repo, bare, clone: cloneOf(env, 'repo') };
}

/** Advance origin's main by one commit, made in the source repo and pushed. */
function advanceOrigin(repo: string, file: string): string {
  writeFileSync(join(repo, file), `${file}\n`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', `add ${file}`);
  git(repo, 'push', '-q', 'origin', 'main');
  return git(repo, 'rev-parse', 'HEAD').trim();
}

describe('home layout', () => {
  it('the first command creates config/, data/, state/ and projects/', () => {
    const { dir, env } = makeHome();
    try {
      const fresh = { ...env, AMIGO_HOME: join(dir, 'fresh') };
      assert.equal(cli(fresh, ['projects']).code, 0);
      for (const sub of ['config', 'data', 'state', 'projects']) assert.ok(existsSync(join(dir, 'fresh', sub)), `${sub}/ exists`);
      assert.ok(existsSync(join(dir, 'fresh', 'config', 'config.json')));
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'fresh', 'data', 'projects.json'), 'utf8')), { projects: [] });
      assert.ok(!existsSync(join(dir, 'fresh', 'config.json')) && !existsSync(join(dir, 'fresh', 'projects.json')), 'nothing at the top of the home');
    } finally {
      cleanup(dir);
    }
  });
});

describe('projects are clones', () => {
  it('add clones into projects/<name> and records the delivery posture; the same source again updates it', () => {
    const { dir, env } = makeHome();
    try {
      const live = join(dir, 'live-install');
      mkdirSync(live);
      const { repo, bare, clone } = project(dir, env, '--mode', 'direct-PR', '--yolo', '--live', live);
      assert.equal(git(clone, 'remote', 'get-url', 'origin').trim(), bare);
      assert.equal(git(clone, 'rev-parse', 'HEAD').trim(), git(repo, 'rev-parse', 'HEAD').trim());
      const [p] = loadProjects(env);
      assert.deepEqual({ ...p, addedAt: undefined }, { name: 'repo', source: bare, path: clone, mode: 'direct-PR', yolo: true, live, addedAt: undefined });
      const stored = JSON.parse(readFileSync(join(home(env), 'data', 'projects.json'), 'utf8')).projects[0];
      assert.equal(stored.path, undefined, 'the clone path is derived, never stored');
      assert.deepEqual(projectPosture('repo', env), { mode: 'direct-PR', yolo: true });
      assert.match(projectPosture('nope', env).warning ?? '', /not registered; defaulting to no-mistakes, yolo off/);
      assert.deepEqual({ ...projectPosture('nope', env), warning: undefined }, { mode: 'no-mistakes', yolo: false, warning: undefined });

      const again = cli(env, ['add', bare, '--name', 'repo', '--no-yolo', '--mode', 'local-only']);
      assert.equal(again.code, 0, again.err);
      assert.match(again.out, /^Updated repo: clone of /);
      assert.deepEqual([loadProjects(env)[0]?.mode, loadProjects(env)[0]?.yolo, loadProjects(env)[0]?.live], ['local-only', false, live]);
      assert.match(cli(env, ['projects']).out, /repo  \[local-only\]  .*\(clone, from [\s\S]*live install: /);
    } finally {
      cleanup(dir);
    }
  });

  it('add defaults to no-mistakes, yolo off, and refuses what it must not touch', () => {
    const { dir, env } = makeHome();
    try {
      const { clone } = project(dir, env);
      assert.deepEqual([loadProjects(env)[0]?.mode, loadProjects(env)[0]?.yolo], ['no-mistakes', false]);

      const other = makeRepo(join(dir, 'other'));
      assert.match(cli(env, ['add', other, '--name', 'repo']).err, /already exists, cloned from/);
      mkdirSync(join(home(env), 'projects', 'taken'));
      const taken = cli(env, ['add', other, '--name', 'taken']);
      assert.equal(taken.code, 1);
      assert.match(taken.err, /already exists and is not a registered project; amigo never overwrites a folder/);
      const plain = join(dir, 'plain');
      mkdirSync(plain);
      const notGit = cli(env, ['add', plain]);
      assert.equal(notGit.code, 1);
      assert.match(notGit.err, /git clone .* failed/);
      assert.ok(!existsSync(join(home(env), 'projects', 'plain')), 'a failed clone leaves nothing behind');
      assert.match(cli(env, ['add', other, '--mode', 'fast']).err, /--mode must be one of no-mistakes, direct-PR, local-only/);
      assert.match(cli(env, ['add', other, '--live', join(dir, 'missing')]).err, /is not a folder/);
      assert.deepEqual(loadProjects(env).map((p) => p.name), ['repo'], 'nothing else was registered');
      assert.ok(existsSync(clone));
    } finally {
      cleanup(dir);
    }
  });
});

describe('amigo remove', () => {
  it('unregisters a project and keeps its clone; --delete-clone removes it; open tasks and unknown names are refused', async () => {
    const { dir, env } = makeHome();
    try {
      const { clone } = project(dir, env);
      assert.match(cli(env, ['remove', 'nope']).err, /Unknown project "nope"/);
      assert.match(cli(env, ['remove']).err, /remove needs a project/);

      const id = idFrom(cli(env, ['spawn', '--project', 'repo', '--type', 'fix'], 'Title: Keep it open').out);
      await waitFor(id, env, ['done', 'failed']);
      const refused = cli(env, ['remove', 'repo']);
      assert.equal(refused.code, 1);
      assert.match(refused.err, new RegExp(`Cannot remove repo while it has open tasks: ${id}`));
      assert.deepEqual(loadProjects(env).map((p) => p.name), ['repo'], 'still registered');
      assert.ok(existsSync(clone));
      assert.equal(cli(env, ['close', id, '--force']).code, 0);

      const kept = cli(env, ['remove', 'repo']);
      assert.equal(kept.code, 0, kept.err);
      assert.match(kept.out, /Removed repo from the registry/);
      assert.ok(kept.out.includes(clone), 'the kept clone path is printed');
      assert.deepEqual(loadProjects(env), []);
      assert.ok(existsSync(clone), 'the clone stays on disk by default');

      // A kept clone is never reused by add (amigo does not overwrite a folder); with it moved away, add again and --delete-clone.
      assert.match(cli(env, ['add', join(dir, 'origin.git'), '--name', 'repo']).err, /already exists and is not a registered project/);
      cleanup(clone);
      assert.equal(cli(env, ['add', join(dir, 'origin.git'), '--name', 'repo']).code, 0);
      const gone = cli(env, ['remove', 'repo', '--delete-clone']);
      assert.equal(gone.code, 0, gone.err);
      assert.match(gone.out, /Deleted its clone/);
      assert.ok(!existsSync(clone));
      assert.deepEqual(loadProjects(env), []);
    } finally {
      releaseHeld(env);
      cleanup(dir);
    }
  });

  it('clears the stale entry of a clone that is already gone', () => {
    const { dir, env } = makeHome();
    try {
      const { clone } = project(dir, env);
      cleanup(clone);
      const r = cli(env, ['remove', 'repo', '--delete-clone']);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /was already gone/);
      assert.deepEqual(loadProjects(env), []);
    } finally {
      cleanup(dir);
    }
  });
});

describe('amigo remove guards', () => {
  it('--delete-clone refuses a dirty clone or commits no remote branch has, names what blocks it, and --force overrides', () => {
    const { dir, env } = makeHome();
    try {
      const { clone } = project(dir, env);
      writeFileSync(join(clone, 'scratch.txt'), 'not committed\n');
      const dirty = cli(env, ['remove', 'repo', '--delete-clone']);
      assert.equal(dirty.code, 1);
      assert.match(dirty.err, /uncommitted changes/);
      assert.match(dirty.err, /--force/);
      assert.deepEqual(loadProjects(env).map((p) => p.name), ['repo'], 'a refusal changes nothing');
      assert.ok(existsSync(clone));

      rmSync(join(clone, 'scratch.txt'));
      git(clone, 'checkout', '-q', '-b', 'local-work');
      git(clone, 'commit', '-q', '--allow-empty', '-m', 'only here');
      const unpushed = cli(env, ['remove', 'repo', '--delete-clone']);
      assert.equal(unpushed.code, 1);
      assert.match(unpushed.err, /commits that are on no remote branch/);
      assert.ok(existsSync(clone));

      const forced = cli(env, ['remove', 'repo', '--delete-clone', '--force']);
      assert.equal(forced.code, 0, forced.err);
      assert.ok(!existsSync(clone));
      assert.deepEqual(loadProjects(env), []);
    } finally {
      cleanup(dir);
    }
  });

  it('a kept clone is never refused for its state, and the hint does not suggest a command that fails by then', () => {
    const { dir, env } = makeHome();
    try {
      const { clone } = project(dir, env);
      writeFileSync(join(clone, 'scratch.txt'), 'not committed\n');
      const r = cli(env, ['remove', 'repo']);
      assert.equal(r.code, 0, r.err);
      assert.ok(r.out.includes(clone));
      assert.doesNotMatch(r.out, /--delete-clone/);
      assert.ok(existsSync(join(clone, 'scratch.txt')));
    } finally {
      cleanup(dir);
    }
  });

  it('waits for the queue lock, so it cannot interleave with a start that holds it', async () => {
    const { dir, env } = makeHome();
    try {
      project(dir, env);
      const lock = lockPath('queue', env);
      mkdirSync(join(lock, '..'), { recursive: true });
      writeFileSync(lock, `${process.pid} held-by-the-test`);
      const child = spawn(process.execPath, [cliPath, 'remove', 'repo'], { env, stdio: 'ignore' });
      const exited = new Promise<number | null>((done) => child.on('exit', done));
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(child.exitCode, null, 'still waiting on the lock');
      assert.deepEqual(loadProjects(env).map((p) => p.name), ['repo'], 'nothing was unregistered while the lock was held');
      rmSync(lock);
      assert.equal(await exited, 0);
      assert.deepEqual(loadProjects(env), []);
    } finally {
      cleanup(dir);
    }
  });
});

describe('worktrees from the pool', () => {
  it("a build starts from origin's tip on a branch named after it, never from the clone's checkout, and goes back to the pool", async () => {
    const { dir, env } = makeHome();
    try {
      const { repo, clone } = project(dir, env);
      // The clone's checkout drifts: a feature branch with a local commit. Origin moves on meanwhile.
      git(clone, 'checkout', '-q', '-b', 'stray');
      git(clone, 'commit', '-q', '--allow-empty', '-m', 'local only');
      const tip = advanceOrigin(repo, 'fresh.txt');
      assert.match(cli(env, ['projects']).out, /CLONE ON BRANCH stray, not its default/);

      const id = idFrom(cli(env, ['spawn', '--project', 'repo', '--type', 'fix'], 'Title: Fix the fresh base').out);
      const t = await waitFor(id, env, ['done', 'failed']);
      assert.equal(t.status, 'done', t.summary);
      assert.equal(t.branch, 'fix/the-fresh-base');
      assert.equal(t.baseSha, tip, "origin's tip, fetched at spawn");
      assert.equal(git(t.worktree as string, 'rev-parse', 'HEAD~1').trim(), tip, 'its one commit sits on the base');
      assert.ok(existsSync(join(t.worktree as string, 'fresh.txt')));
      assert.equal(git(clone, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'stray', 'the clone was not touched');
      assert.ok(t.worktree?.startsWith(join(home(env), 'state', 'worktrees')), 'the pool lives in the home');
      const log = readFileSync(join(dir, 'treehouse.log'), 'utf8');
      assert.match(log, new RegExp(`"args":\\["get","--lease","--lease-holder","${id}","--json"\\]`));

      assert.match(cli(env, ['close', id]).err, /has not landed/, 'committed work nobody pushed is not discarded');
      assert.equal(cli(env, ['close', id, '--force']).code, 0);
      assert.equal(git(clone, 'log', '-1', '--format=%s', 'fix/the-fresh-base').trim(), 'feat: write member output', 'a discarded build keeps its branch');
      assert.equal(git(t.worktree as string, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'HEAD', 'returned detached');
      assert.match(readFileSync(join(dir, 'treehouse.log'), 'utf8'), /"args":\["return","--force",/);

      // The next build reuses the returned slot, still from origin's tip.
      const next = idFrom(cli(env, ['spawn', '--project', 'repo'], 'Title: Again').out);
      const n = await waitFor(next, env, ['done', 'failed']);
      assert.equal(n.worktree, t.worktree, 'the same pool slot');
      assert.equal(n.baseSha, tip);
    } finally {
      cleanup(dir);
    }
  });

  it('refuses a worktree that is not isolated, and a pooled slot that is dirty, leaving it leased', async () => {
    const { dir, env: base } = makeHome();
    try {
      const { clone } = project(dir, base);
      // A treehouse that answers with the clone itself.
      const evilDir = join(dir, 'evil');
      mkdirSync(evilDir);
      const script = join(evilDir, 'treehouse.mjs');
      writeFileSync(script, `if (process.argv[2] === 'get' && process.argv.includes('--help')) console.log('--lease'); else console.log(JSON.stringify({ path: ${JSON.stringify(clone)} }));\n`);
      const evil = { ...base, ...fakeTreehouseEnv(evilDir, script) };
      const r = cli(evil, ['spawn', '--project', 'repo'], 'Title: Tangle');
      assert.equal(r.code, 1);
      assert.match(r.err, /treehouse did not yield an isolated worktree .*it is the project clone itself/);
      assert.equal(listTasks(base).length, 0, 'no task was made');

      // A pooled slot left dirty is never reset.
      const first = cli(base, ['spawn', '--project', 'repo'], 'Title: First\nMODE:hold');
      const id = idFrom(first.out);
      const wt = getTask(id, base)?.worktree as string;
      releaseHeld(base);
      await waitFor(id, base, ['done']);
      assert.equal(cli(base, ['close', id, '--force']).code, 0);
      writeFileSync(join(wt, 'left-behind.txt'), 'x');
      const dirty = cli(base, ['spawn', '--project', 'repo'], 'Title: Second');
      assert.equal(dirty.code, 1);
      assert.match(dirty.err, /is not clean; refusing to discard uncommitted work[\s\S]*stays leased[\s\S]*treehouse return --force/);
      assert.ok(existsSync(join(wt, 'left-behind.txt')), 'the work is kept');
    } finally {
      releaseHeld(base);
      cleanup(dir);
    }
  });

  it('reads the leased path from JSON or a bare line', () => {
    assert.equal(leasedPath('banner\n{"path":"/p/1","lease_id":"x"}\n'), '/p/1');
    assert.equal(leasedPath('/p/2\n'), '/p/2');
    assert.equal(leasedPath(''), null);
  });
});

describe('guarded sync', () => {
  it('fast-forwards a clean clone, prunes merged branches no worktree holds, and leaves anything unsafe untouched', () => {
    const { dir, env } = makeHome();
    try {
      const { repo, bare, clone } = project(dir, env);
      const p = loadProjects(env)[0]!;
      assert.equal(syncProject(p), 'repo: already current');
      const tip = advanceOrigin(repo, 'b.txt');
      const synced = syncProject(p);
      assert.match(synced, /^repo: synced [0-9a-f]+\.\.[0-9a-f]+$/);
      assert.equal(git(clone, 'rev-parse', 'main').trim(), tip);

      // A merged branch: pushed, tracked, then deleted on origin.
      git(clone, 'branch', 'fix/done');
      git(clone, 'push', '-q', '-u', 'origin', 'fix/done');
      git(bare, 'branch', '-D', 'fix/done');
      advanceOrigin(repo, 'c.txt');
      assert.match(syncProject(p), /^repo: pruned fix\/done\nrepo: synced /);
      assert.equal(git(clone, 'branch', '--list', 'fix/done').trim(), '');

      writeFileSync(join(clone, 'a.txt'), 'dirty\n');
      advanceOrigin(repo, 'd.txt');
      assert.match(syncProject(p), /^repo: STUCK: on branch main with uncommitted changes, 1 commits behind origin\/main - needs attention$/);
      assert.equal(readFileSync(join(clone, 'a.txt'), 'utf8'), 'dirty\n', 'nothing was discarded');
      git(clone, 'checkout', '-q', '--', 'a.txt');

      git(clone, 'checkout', '-q', '--detach');
      assert.match(syncProject(p), /^repo: recovered: re-attached main, synced /, 'a clean detached HEAD with no commits of its own is healed');
      git(clone, 'checkout', '-q', '-b', 'stray');
      assert.match(syncProject(p), /^repo: STUCK: on branch stray, 0 commits behind origin\/main - needs attention$/);

      assert.match(syncProject({ ...p, mode: 'local-only' }), /skipped: local-only project/);
      assert.match(cli(env, ['sync']).out, /^repo: STUCK: on branch stray/m);
      assert.match(cli(env, ['sync', 'nope']).err, /Unknown project "nope"/);
    } finally {
      cleanup(dir);
    }
  });
});
