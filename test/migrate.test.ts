import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { migrateHome } from '../src/migrate.ts';

function userHome(): string {
  return mkdtempSync(join(os.tmpdir(), 'mate-migrate-'));
}

describe('moving the home from ~/.amigo to ~/.mate', () => {
  it('moves the old home once and keeps its records', () => {
    const u = userHome();
    try {
      mkdirSync(join(u, '.amigo', 'data'), { recursive: true });
      writeFileSync(join(u, '.amigo', 'data', 'projects.json'), '{"projects":[]}');
      const line = migrateHome({}, u);
      assert.match(line ?? '', /amigo is now mate/);
      assert.ok(!existsSync(join(u, '.amigo')));
      assert.equal(readFileSync(join(u, '.mate', 'data', 'projects.json'), 'utf8'), '{"projects":[]}');
      assert.equal(migrateHome({}, u), null, 'a second run does nothing');
    } finally {
      rmSync(u, { recursive: true, force: true });
    }
  });

  it('leaves a chosen MATE_HOME and an existing ~/.mate alone', () => {
    const u = userHome();
    try {
      mkdirSync(join(u, '.amigo'));
      assert.equal(migrateHome({ MATE_HOME: join(u, 'elsewhere') }, u), null);
      mkdirSync(join(u, '.mate'));
      assert.equal(migrateHome({}, u), null);
      assert.ok(existsSync(join(u, '.amigo')), 'the old home is never touched when ~/.mate exists');
    } finally {
      rmSync(u, { recursive: true, force: true });
    }
  });

  it('refuses while a task is still open in the old home, and changes nothing', () => {
    const u = userHome();
    try {
      const dir = join(u, '.amigo', 'state', 'tasks', 'repo-1');
      mkdirSync(dir, { recursive: true });
      const now = new Date().toISOString();
      writeFileSync(join(dir, 'task.json'), JSON.stringify({ id: 'repo-1', status: 'running', createdAt: now, updatedAt: now, runs: 1, followUps: [] }));
      assert.throws(() => migrateHome({}, u), /still open there \(repo-1\)/);
      assert.ok(existsSync(join(u, '.amigo')) && !existsSync(join(u, '.mate')));
    } finally {
      rmSync(u, { recursive: true, force: true });
    }
  });
});

describe('moving a home with a worktree pool', () => {
  it('pooled worktrees still work from the new home', () => {
    const u = mkdtempSync(join(os.tmpdir(), 'mate-migrate-'));
    const g = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      const clone = join(u, '.amigo', 'projects', 'app');
      mkdirSync(clone, { recursive: true });
      g(clone, 'init', '-q', '-b', 'main');
      g(clone, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init');
      const pooled = join(u, '.amigo', 'state', 'worktrees', '.treehouse', 'app-1', '1', 'app');
      mkdirSync(join(pooled, '..'), { recursive: true });
      g(clone, 'worktree', 'add', '-q', '--detach', pooled);
      migrateHome({}, u);
      const moved = join(u, '.mate', 'state', 'worktrees', '.treehouse', 'app-1', '1', 'app');
      assert.equal(g(moved, 'rev-parse', '--is-inside-work-tree').trim(), 'true', 'the pooled worktree reads as a worktree');
      assert.match(g(join(u, '.mate', 'projects', 'app'), 'worktree', 'list'), /\.mate[\\/]state[\\/]worktrees/, 'the clone lists it at its new path');
    } finally {
      rmSync(u, { recursive: true, force: true });
    }
  });
});
