import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { claimTaskDir, saveTask, type Task } from '../src/tasks.ts';
import { cleanup, cli, idFrom, makeHome, releaseHeld } from './helpers.ts';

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

  it('rotate is a managing command', () => {
    const { dir, env } = makeHome();
    try {
      assert.match(cli({ ...env, AMIGO_TASK: 'x' }, ['rotate']).err, /only amigo can rotate/);
    } finally {
      cleanup(dir);
    }
  });
});
