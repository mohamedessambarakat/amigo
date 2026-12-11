import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { describe, it, mock } from 'node:test';
import { taskDataDir, taskDir } from '../src/paths.ts';
import { removeProject } from '../src/projects.ts';
import { spawnMember } from '../src/squad.ts';
import { claimTaskDir, clearSpawning, markSpawning, saveTask, taskFile, type Task } from '../src/tasks.ts';
import { addOrigin, asBuildBrief, cleanup, cli, cloneOf, makeHome, makeRepo, waitFor } from './helpers.ts';

/** A home with one registered project, `repo`. */
function homeWithProject(): { dir: string; env: NodeJS.ProcessEnv; clone: string } {
  const { dir, env } = makeHome();
  const repo = makeRepo(join(dir, 'repo'));
  const bare = addOrigin(dir, repo);
  const added = cli(env, ['add', bare, '--name', 'repo']);
  assert.equal(added.code, 0, added.err);
  return { dir, env, clone: cloneOf(env, 'repo') };
}

/** A spawn that has claimed `id` (folder and marker) and is leasing its worktree: no task.json yet. */
function claimed(env: NodeJS.ProcessEnv, id: string, clone: string, branch: string, extra: { started?: string | null; at?: number } = {}): void {
  assert.ok(claimTaskDir(id, env));
  markSpawning(id, { project: 'repo', repo: clone, branch, started: extra.started ?? null }, env);
  if (extra.at !== undefined) writeMarkerAt(env, id, extra.at);
}

function writeMarkerAt(env: NodeJS.ProcessEnv, id: string, at: number): void {
  const file = join(taskDir(id, env), 'spawning.json');
  const mark = JSON.parse(fs.readFileSync(file, 'utf8')) as object;
  writeFileSync(file, JSON.stringify({ ...mark, at }));
}

/** What a spawn does when its lease is done: write task.json, then clear its marker. */
function finishSpawn(env: NodeJS.ProcessEnv, id: string, clone: string, branch: string): void {
  const now = new Date().toISOString();
  const task: Task = { id, title: id, project: 'repo', agent: 'fake', cwd: '', repo: clone, worktree: null, branch, baseSha: null, status: 'done', createdAt: now, updatedAt: now, runs: 0, followUps: [], seen: true };
  saveTask(task, env);
  clearSpawning(id, env);
}

/**
 * Run `between` once, right after the first read of `id`'s task.json finds none: the moment a reader that lists tasks has passed
 * this crew member by while its spawn finishes (task.json written, marker cleared). Restored by the returned function.
 */
function finishAfterFirstMiss(env: NodeJS.ProcessEnv, id: string, between: () => void): { restore: () => void; fired: () => boolean } {
  const real = fs.readFileSync;
  let fired = false;
  mock.method(fs, 'readFileSync', (...args: Parameters<typeof real>) => {
    try {
      return (real as (...a: unknown[]) => unknown)(...args);
    } catch (err) {
      if (!fired && String(args[0]) === taskFile(id, env) && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        fired = true;
        mock.restoreAll();
        syncBuiltinESMExports();
        between();
      }
      throw err;
    }
  });
  syncBuiltinESMExports();
  return { restore: () => { mock.restoreAll(); syncBuiltinESMExports(); }, fired: () => fired };
}

describe('a spawn that finishes while a reader looks', () => {
  it('remove sees the crew member either as its claim or as its task, never as neither', () => {
    const { dir, env, clone } = homeWithProject();
    const id = '1-late';
    claimed(env, id, clone, 'fix/late');
    const seam = finishAfterFirstMiss(env, id, () => finishSpawn(env, id, clone, 'fix/late'));
    try {
      assert.throws(() => removeProject('repo', {}, env), /Cannot remove repo while it has open tasks: .*1-late/);
      assert.ok(seam.fired(), 'the spawn finished in the middle of the read');
    } finally {
      seam.restore();
      cleanup(dir);
    }
  });

  it('another spawn sees its branch as taken either way', async () => {
    const { dir, env, clone } = homeWithProject();
    const id = '1-same-words';
    claimed(env, id, clone, 'fix/same-words');
    const seam = finishAfterFirstMiss(env, id, () => finishSpawn(env, id, clone, 'fix/same-words'));
    try {
      const { task } = spawnMember({ project: 'repo', type: 'fix', brief: asBuildBrief('Title: Same words\nSame.') }, {}, env);
      assert.ok(seam.fired(), 'the first spawn finished in the middle of the read');
      assert.equal(task.branch, 'fix/same-words-2');
      seam.restore();
      await waitFor(task.id, env, ['done', 'blocked', 'failed']);
    } finally {
      seam.restore();
      cleanup(dir);
    }
  });
});

describe('a spawn marker that no longer belongs to a live spawn', () => {
  it('is ignored when its pid is reused by another process, and when it is older than the cutoff; a fresh live one still blocks remove', () => {
    const { dir, env, clone } = homeWithProject();
    try {
      // The pid is alive (this process) but was started at another time: the spawn that wrote it is gone.
      claimed(env, '1-reused', clone, 'fix/reused', { started: 'a-different-start-time' });
      // Its start cannot be read, so it counts as alive, but it is far older than any spawn setup takes.
      claimed(env, '2-ancient', clone, 'fix/ancient', { at: Date.now() - 31 * 60_000 });
      claimed(env, '3-live', clone, 'fix/live');
      const message = removeProjectOrMessage(env);
      assert.match(message, /3-live \(spawning\)/, 'a fresh claim of a live spawn still blocks');
      assert.doesNotMatch(message, /1-reused|2-ancient/, 'neither leftover is counted');
      fs.rmSync(taskDir('3-live', env), { recursive: true });
      assert.equal(removeProjectOrMessage(env), 'removed', 'neither leftover blocks a remove');
    } finally {
      cleanup(dir);
    }
  });

  it('is refused with a way to clear it, and without telling anyone to close it', () => {
    const { dir, env, clone } = homeWithProject();
    try {
      claimed(env, '1-open', clone, 'fix/open');
      const message = removeProjectOrMessage(env);
      assert.match(message, /1-open \(spawning\)/);
      assert.match(message, /wait for that spawn/i);
      assert.ok(message.includes(taskDir('1-open', env)), 'it names the folder to delete');
      assert.match(message, /if no spawn is running, delete /i);
      assert.doesNotMatch(message, /Close them first/);
    } finally {
      cleanup(dir);
    }
  });
});

function removeProjectOrMessage(env: NodeJS.ProcessEnv): string {
  try {
    removeProject('repo', {}, env);
    return 'removed';
  } catch (err) {
    return (err as Error).message;
  }
}

describe('a spawn that throws after claiming its folder', () => {
  it('leaves nothing behind, so the same task can be spawned again', () => {
    const { dir, env } = makeHome();
    try {
      // Making the brief's folder fails: a file sits where it must go.
      mkdirSync(join(taskDataDir('1-boom', env), '..'), { recursive: true });
      writeFileSync(taskDataDir('1-boom', env), 'in the way');
      const failed = cli(env, ['spawn', '--scratch'], 'Title: Boom\nDo nothing.');
      assert.notEqual(failed.code, 0);
      assert.ok(!existsSync(taskDir('1-boom', env)), 'the claimed folder was removed');
      assert.ok(!existsSync(taskDataDir('1-boom', env)), 'and so was its data folder');
      const again = cli(env, ['spawn', '--scratch'], 'Title: Boom\nDo nothing.');
      assert.equal(again.code, 0, again.err);
      assert.match(again.out, /task:\s+1-boom/);
    } finally {
      cleanup(dir);
    }
  });
});
