import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { leaseWorktree } from '../src/worktree.ts';
import { syncProject } from '../src/sync.ts';
import { addOrigin, cleanup, git, makeHome, makeRepo } from './helpers.ts';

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
