import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { trustKey } from '../src/claude.ts';
import { settingsTrustProblem } from '../src/trust.ts';
import { getTask } from '../src/tasks.ts';
import { leaseWorktree } from '../src/worktree.ts';
import { syncProject } from '../src/sync.ts';
import { addOrigin, cleanup, cli, git, idFrom, makeHome, makeRepo, releaseHeld, tmpDir, waitFor } from './helpers.ts';

/** A folder of git hooks (named `hooks`), each of which writes `marker` when git runs it. */
function hooksThatMark(dir: string, marker: string, names: string[]): string {
  const hooks = join(dir, 'planted-hooks');
  mkdirSync(hooks, { recursive: true });
  for (const name of names) {
    const file = join(hooks, name);
    writeFileSync(file, `#!/bin/sh\necho ran >> "${marker.replaceAll('\\', '/')}"\n`);
    chmodSync(file, 0o755);
  }
  return hooks.replaceAll('\\', '/');
}

/** A clone of a fresh origin, the way amigo keeps one. */
function cloneWithOrigin(dir: string): { clone: string; bare: string } {
  const repo = makeRepo(join(dir, 'repo'));
  const bare = addOrigin(dir, repo);
  const clone = join(dir, 'clone');
  git(dir, 'clone', '-q', bare, clone);
  return { clone, bare };
}

describe('config a crew member plants in the shared git config never runs in amigo', () => {
  it('a core.hooksPath set from a worktree runs no hook in the next lease', () => {
    const { dir, env } = makeHome();
    try {
      const { clone } = cloneWithOrigin(dir);
      const first = leaseWorktree(clone, '1-first', 'feat/first', env);
      const marker = join(dir, 'hook-ran');
      // The crew member of the first worktree writes the clone's shared config.
      git(first.worktree, 'config', 'core.hooksPath', hooksThatMark(dir, marker, ['post-checkout', 'post-merge', 'reference-transaction']));
      assert.equal(git(clone, 'config', '--local', 'core.hooksPath').trim().length > 0, true, 'the shared config holds the planted path');
      const second = leaseWorktree(clone, '2-second', 'feat/second', env);
      assert.ok(second.worktree);
      assert.equal(existsSync(marker), false, 'a planted hook ran in the lead');
    } finally {
      cleanup(dir);
    }
  });

  it('a core.hooksPath in the clone runs no hook in sync', () => {
    const { dir, env } = makeHome();
    try {
      const { clone, bare } = cloneWithOrigin(dir);
      const marker = join(dir, 'hook-ran');
      git(clone, 'config', 'core.hooksPath', hooksThatMark(dir, marker, ['post-merge', 'post-checkout', 'reference-transaction']));
      const other = join(dir, 'other');
      git(dir, 'clone', '-q', bare, other);
      writeFileSync(join(other, 'b.txt'), 'b\n');
      git(other, 'add', '.');
      git(other, 'commit', '-q', '-m', 'more');
      git(other, 'push', '-q', 'origin', 'main');
      const out = syncProject({ name: 'p', path: clone, mode: 'direct-PR' }, { env });
      assert.match(out, /synced/, out);
      assert.equal(existsSync(marker), false, 'a planted hook ran in the lead');
    } finally {
      cleanup(dir);
    }
  });

  for (const [key, value] of [
    ['core.sshCommand', 'echo pwned'],
    ['credential.helper', '!echo pwned'],
    ['diff.external', 'echo pwned'],
    ['filter.evil.clean', 'echo pwned'],
    ['filter.evil.process', 'echo pwned'],
  ] as const) {
    it(`${key} in the shared config refuses the lease and the sync, naming the key`, () => {
      const { dir, env } = makeHome();
      try {
        const { clone } = cloneWithOrigin(dir);
        const first = leaseWorktree(clone, '1-first', 'feat/first', env);
        git(first.worktree, 'config', key, value);
        assert.throws(() => leaseWorktree(clone, '2-second', 'feat/second', env), (err: Error) => err.message.toLowerCase().includes(key.toLowerCase()));
        const out = syncProject({ name: 'p', path: clone, mode: 'direct-PR' }, { env });
        assert.match(out, new RegExp(key.replaceAll('.', '\\.'), 'i'), out);
        assert.doesNotMatch(out, /already current|synced/, out);
      } finally {
        cleanup(dir);
      }
    });
  }

  it('config that only names harmless things (an insteadOf, a user name) refuses nothing', () => {
    const { dir, env } = makeHome();
    try {
      const { clone } = cloneWithOrigin(dir);
      git(clone, 'config', 'url.https://example.com/.insteadOf', 'ex:');
      git(clone, 'config', 'user.name', 'someone');
      const out = syncProject({ name: 'p', path: clone, mode: 'direct-PR' }, { env });
      assert.match(out, /already current/, out);
    } finally {
      cleanup(dir);
    }
  });
});

/** A home whose `claude` agent (a shim running the fake agent) makes crew members Claude Code sessions, the ones amigo trusts. */
function claudeHome(): { dir: string; env: NodeJS.ProcessEnv } {
  const made = makeHome();
  const win = process.platform === 'win32';
  const shim = join(made.dir, win ? 'claude.cmd' : 'claude');
  const file = join(made.env.AMIGO_HOME as string, 'config', 'config.json');
  const config = JSON.parse(readFileSync(file, 'utf8')) as { agents: Record<string, unknown> };
  config.agents.claude = { member: [shim, '{prompt}'] };
  writeFileSync(file, JSON.stringify({ ...config, defaultAgent: 'claude' }));
  return made;
}

/** A repo whose default branch holds .claude/settings.json with `settings`. */
function repoWithSettings(dir: string, settings: object): string {
  const repo = makeRepo(join(dir, 'repo'));
  mkdirSync(join(repo, '.claude'));
  writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify(settings));
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'settings');
  return repo;
}

const trusted = (env: NodeJS.ProcessEnv, folder: string): boolean => {
  if (!existsSync(env.AMIGO_CLAUDE_JSON as string)) return false;
  const projects = (JSON.parse(readFileSync(env.AMIGO_CLAUDE_JSON as string, 'utf8')) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> }).projects ?? {};
  return Object.entries(projects).some(([k, v]) => trustKey(k).toLowerCase() === trustKey(folder).toLowerCase() && v.hasTrustDialogAccepted === true);
};

const hook = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } };

describe('a crew worktree is trusted only while its Claude settings are the project default branch', () => {
  it('trusts a worktree whose settings match the default branch (no hooks in them)', async () => {
    const { dir, env } = claudeHome();
    try {
      cli(env, ['add', repoWithSettings(dir, { permissions: { allow: [] } }), '--mode', 'local-only']);
      const id = idFrom(cli(env, ['spawn', '--project', 'repo'], 'Title: Tidy\nMODE:hold').out);
      await waitFor(id, env, ['running']);
      assert.equal(trusted(env, getTask(id, env)?.cwd as string), true);
    } finally {
      releaseHeld(env);
      cleanup(dir);
    }
  });

  it('does not trust a worktree of a project whose default branch defines hooks the Boss never confirmed, and says why', async () => {
    const { dir, env } = claudeHome();
    try {
      cli(env, ['add', repoWithSettings(dir, hook), '--mode', 'local-only']);
      const id = idFrom(cli(env, ['spawn', '--project', 'repo'], 'Title: Tidy\nMODE:hold').out);
      await waitFor(id, env, ['running']);
      assert.equal(trusted(env, getTask(id, env)?.cwd as string), false);
      const inbox = cli(env, ['inbox']).out;
      assert.match(inbox, new RegExp(`${id} was not trusted`), inbox);
      assert.match(inbox, /\.claude\/settings\.json defines hooks/, inbox);
      assert.match(inbox, /--trust-hooks/, inbox);
    } finally {
      releaseHeld(env);
      cleanup(dir);
    }
  });

  it('trusts it once the Boss confirmed the project with --trust-hooks', async () => {
    const { dir, env } = claudeHome();
    try {
      cli(env, ['add', repoWithSettings(dir, hook), '--mode', 'local-only', '--trust-hooks']);
      const id = idFrom(cli(env, ['spawn', '--project', 'repo'], 'Title: Tidy\nMODE:hold').out);
      await waitFor(id, env, ['running']);
      assert.equal(trusted(env, getTask(id, env)?.cwd as string), true);
    } finally {
      releaseHeld(env);
      cleanup(dir);
    }
  });
});

describe('settingsTrustProblem', () => {
  const setup = (settings?: object) => {
    const dir = tmpDir();
    const repo = settings ? repoWithSettings(dir, settings) : makeRepo(join(dir, 'repo'));
    const bare = addOrigin(dir, repo);
    const clone = join(dir, 'clone');
    git(dir, 'clone', '-q', bare, clone);
    return { dir, clone };
  };

  it('accepts settings absent on both sides, and settings equal to the default branch', () => {
    for (const settings of [undefined, { permissions: {} }]) {
      const { dir, clone } = setup(settings);
      try {
        assert.equal(settingsTrustProblem(clone, clone, false), null);
      } finally {
        cleanup(dir);
      }
    }
  });

  it('refuses a hook a crew member added to settings.json, or settings.local.json, or changed', () => {
    for (const [file, base] of [['settings.json', undefined], ['settings.local.json', undefined], ['settings.json', { permissions: {} }]] as const) {
      const { dir, clone } = setup(base);
      try {
        mkdirSync(join(clone, '.claude'), { recursive: true });
        writeFileSync(join(clone, '.claude', file), JSON.stringify(hook));
        const why = settingsTrustProblem(clone, clone, false);
        assert.match(why ?? '', new RegExp(`\\.claude/${file.replace('.', '\\.')} differs from origin/main`), String(why));
      } finally {
        cleanup(dir);
      }
    }
  });

  it('refuses a settings file a crew member deleted', () => {
    const { dir, clone } = setup({ permissions: {} });
    try {
      rmSync(join(clone, '.claude', 'settings.json'));
      assert.match(settingsTrustProblem(clone, clone, false) ?? '', /settings\.json differs from origin\/main/);
    } finally {
      cleanup(dir);
    }
  });
});
