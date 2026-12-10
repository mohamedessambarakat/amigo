import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { trustKey } from '../src/claude.ts';
import { addedFromDiff, configProblem, originFetchArgs, looksSecret, secretContents, secretRefusal } from '../src/git.ts';
import { fastForwardLive, localAdded, mergeLocal } from '../src/landing.ts';
import { daemonEnv, runNoMistakes } from '../src/nmdaemon.ts';
import { parsePrUrl, prLandedFiles, viewPr } from '../src/pr.ts';
import { run, safeGitEnv } from '../src/proc.ts';
import { settingsTrustProblem } from '../src/trust.ts';
import { loadProjects } from '../src/config.ts';
import { getTask, type Task } from '../src/tasks.ts';
import { leaseWorktree } from '../src/worktree.ts';
import { syncProject } from '../src/sync.ts';
import { addOrigin, cleanup, cli, cloneOf, fakeGhEnv, git, idFrom, makeHome, makeRepo, releaseHeld, tmpDir, waitFor } from './helpers.ts';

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
    ['alias.remote-foo', '!echo pwned'],
    ['http.cookiefile', 'cookies.txt'],
    ['http.saveCookies', 'true'],
    ['a.key.nobody.listed', 'x'],
    ['remote.origin.promisor', 'true'],
    ['remote.origin.partialclonefilter', 'blob:none'],
    ['remote.origin.fetch', '+refs/heads/*:refs/heads/*'],
    ['gc.recentObjectsHook', 'echo pwned'],
    ['gc.repackFilterTo', 'elsewhere'],
    ['color.ui', 'always'],
    ['log.diffMerges', 'off'],
    ['url.https://example.com/.insteadOf', 'ex:'],
    ['core.excludesFile', 'x'],
    ['remote.origin.url', '//host/share/repo'],
    ['remote.origin.pushurl', '\\\\host\\share\\repo'],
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

  it('config that only names harmless things (a user name) refuses nothing', () => {
    const { dir, env } = makeHome();
    try {
      const { clone } = cloneWithOrigin(dir);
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

describe('secret-looking files and contents are never landed', () => {
  it('flags the file names of credentials of common tools, and keeps example env files exempt', () => {
    for (const p of ['prod.env', 'config/app.env', 'secrets.env', '.env', 'serviceAccountKey.json', 'gcp/my-project-key.json', 'deploy/aws-credentials.json', 'credentials', 'home/.aws/credentials', '.npmrc', 'web/.npmrc', '.pypirc', '.git-credentials', 'infra/prod.tfvars', 'terraform.tfvars.json', 'AuthKey_ABC123.p8', 'putty.ppk', 'id_ecdsa_sk', 'id_ed25519_sk', 'kubeconfig', 'deploy/prod.kubeconfig', '.env.dist', 'x/.env.dist']) {
      assert.ok(looksSecret(p), `${p} should look secret`);
    }
    for (const p of ['.env.example', '.env.sample', '.env.template', 'prod.env.example', 'src/env.ts', 'docs/credentials.md', 'credentials.ts', 'monkey.json', 'package.json', 'src/key.ts', 'npmrc.md', 'kubeconfig.md']) {
      assert.ok(!looksSecret(p), `${p} should not look secret`);
    }
  });

  // Built by concatenation so no literal secret sits in this repository.
  const kinds: [string, string][] = [
    ['private key', `-----BEGIN ${'RSA '}PRIVATE KEY-----`],
    ['AWS access key id', `AK${'IA'}IOSFODNN7ABCDEFG`],
    ['GitHub token', `gh${'p_'}${'a'.repeat(36)}`],
    ['Slack token', `xo${'xb-'}1234567890-abcdefghij`],
    ['Stripe live key', `sk${'_live_'}a1b2c3d4e5f6g7h8i9j0k1l2`],
    ['Google API key', `AI${'za'}${'a'.repeat(35)}`],
    ['Anthropic API key', `sk${'-ant-'}api03-${'a'.repeat(30)}`],
    ['OpenAI API key', `sk${'-proj-'}${'a'.repeat(30)}`],
  ];

  it('a local landing refuses added lines holding each kind of secret, naming the file and kind but never the secret', () => {
    const { dir, env } = makeHome();
    try {
      const repo = makeRepo(join(dir, 'repo'));
      const main = git(repo, 'rev-parse', 'main').trim();
      const build = (id: string, file: string, text: string, deleteAgain = false): Task => {
        git(repo, 'checkout', '-q', '-b', `fix/${id}`, 'main');
        writeFileSync(join(repo, file), `${text}\n`);
        git(repo, 'add', '-A');
        git(repo, 'commit', '-q', '-m', 'add');
        if (deleteAgain) {
          git(repo, 'rm', '-q', file);
          git(repo, 'commit', '-q', '-m', 'remove it');
        }
        const head = git(repo, 'rev-parse', 'HEAD').trim();
        git(repo, 'checkout', '-q', 'main');
        return { id, project: 'repo', mode: 'local-only', repo, branch: `fix/${id}`, localDoneHead: head } as Task;
      };
      kinds.forEach(([kind, secret], i) => {
        assert.throws(
          () => mergeLocal(build(`${i}-kind`, 'notes.txt', `const token = '${secret}';`), env),
          (err: Error) => err.message.includes(`notes.txt (${kind})`) && !err.message.includes(secret) && /not waivable, not even with --boss/.test(err.message),
          kind,
        );
      });
      // A secret added and deleted again still sits in the history that lands.
      assert.throws(() => mergeLocal(build('9-gone', 'gone.txt', kinds[2]![1], true), env), (err: Error) => err.message.includes('gone.txt (GitHub token)'));
      assert.equal(git(repo, 'rev-parse', 'main').trim(), main, 'main did not move');
      // Prose that only talks about keys lands.
      assert.match(mergeLocal(build('8-clean', 'notes.txt', 'rotate the AKIA key and the ghp_ token; see -----BEGIN docs'), env), /merged fix\/8-clean into local main/);
    } finally {
      cleanup(dir);
    }
  });

  it('secretRefusal names every file and kind found in added text', () => {
    const why = secretRefusal('feat/x', [], [], [{ path: 'a.ts', text: `x = "${kinds[1]![1]}"` }, { path: 'b.pem.txt', text: kinds[0]![1] }, { path: 'c.md', text: 'nothing here' }]);
    assert.match(why ?? '', /a\.ts \(AWS access key id\), b\.pem\.txt \(private key\)/);
    assert.equal(secretRefusal('feat/x', ['a.ts'], [], [{ path: 'a.ts', text: 'fine' }]), null);
  });
});

/** A script that writes `marker` when run: what a planted remote URL or hook would run. */
function evilScript(dir: string, marker: string): string {
  const file = join(dir, 'evil.sh').replaceAll('\\', '/');
  writeFileSync(file, `#!/bin/sh\necho ran >> "${marker.replaceAll('\\', '/')}"\n`);
  chmodSync(file, 0o755);
  return file;
}

describe('config that makes git run a program through a URL, a work tree or a submodule is neutralised or refused', () => {
  it('a remote URL on the ext:: transport runs nothing, even with protocol.ext.allow=always planted', () => {
    const { dir } = makeHome();
    try {
      const { clone } = cloneWithOrigin(dir);
      const marker = join(dir, 'ext-ran');
      git(clone, 'config', 'protocol.ext.allow', 'always');
      git(clone, 'config', 'remote.origin.url', `ext::sh ${evilScript(dir, marker)}`);
      run('git', ['-C', clone, 'fetch', 'origin']);
      assert.equal(existsSync(marker), false, 'the ext:: remote ran a program in the lead');
      // the same through insteadOf, with every protocol allowed
      git(clone, 'config', 'remote.origin.url', 'https://example.invalid/repo');
      git(clone, 'config', '--unset', 'protocol.ext.allow');
      git(clone, 'config', 'protocol.allow', 'always');
      git(clone, 'config', `url.ext::sh ${evilScript(dir, marker)} .insteadOf`.replace(' .insteadOf', '.insteadOf'), 'https://example.invalid/repo');
      run('git', ['-C', clone, 'fetch', 'origin']);
      assert.equal(existsSync(marker), false, 'the insteadOf ext:: URL ran a program in the lead');
    } finally {
      cleanup(dir);
    }
  });

  for (const [what, plant, key] of [
    ['protocol.allow', (c: string, _d: string) => git(c, 'config', 'protocol.allow', 'always'), 'protocol.allow'],
    ['protocol.ext.allow', (c: string, _d: string) => git(c, 'config', 'protocol.ext.allow', 'always'), 'protocol.ext.allow'],
    ['an ext:: remote URL', (c: string, d: string) => git(c, 'config', 'remote.origin.url', `ext::sh ${evilScript(d, join(d, 'm'))}`), 'remote.origin.url'],
    ['an ext:: insteadOf', (c: string, d: string) => git(c, 'config', `url.ext::sh ${evilScript(d, join(d, 'm'))}.insteadOf`, 'https://example.invalid/'), 'url.ext::'],
    ['core.worktree', (c: string, d: string) => git(c, 'config', 'core.worktree', join(d, 'elsewhere')), 'core.worktree'],
    ['core.bare=true', (c: string, _d: string) => git(c, 'config', 'core.bare', 'true'), 'core.bare'],
    ['a submodule update command', (c: string, _d: string) => git(c, 'config', 'submodule.x.update', '!echo pwned'), 'submodule.x.update'],
    ['an lfs filter with another command', (c: string, _d: string) => git(c, 'config', 'filter.lfs.clean', 'echo pwned'), 'filter.lfs.clean'],
  ] as const) {
    it(`${what} in the config refuses the lease and the sync, naming the key`, () => {
      const { dir, env } = makeHome();
      try {
        const { clone } = cloneWithOrigin(dir);
        plant(clone, dir);
        assert.throws(() => leaseWorktree(clone, '1-a', 'feat/a', env), (err: Error) => err.message.toLowerCase().includes(key.toLowerCase()), what);
        const out = syncProject({ name: 'p', path: clone, mode: 'direct-PR' }, { env });
        assert.match(out, /REFUSED/, out);
        assert.ok(out.toLowerCase().includes(key.toLowerCase()), out);
      } finally {
        cleanup(dir);
      }
    });
  }

  it('core.worktree makes a local landing refuse instead of writing branch files elsewhere', () => {
    const { dir, env } = makeHome();
    try {
      const repo = makeRepo(join(dir, 'repo'));
      git(repo, 'checkout', '-q', '-b', 'fix/w', 'main');
      writeFileSync(join(repo, 'new.txt'), 'x\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'add');
      const head = git(repo, 'rev-parse', 'HEAD').trim();
      git(repo, 'checkout', '-q', 'main');
      const elsewhere = join(dir, 'elsewhere');
      mkdirSync(elsewhere);
      git(repo, 'config', 'core.worktree', elsewhere);
      assert.throws(() => mergeLocal({ id: 'w', project: 'repo', mode: 'local-only', repo, branch: 'fix/w', localDoneHead: head } as Task, env), /core\.worktree/);
      assert.equal(existsSync(join(elsewhere, 'new.txt')), false, 'a branch file was written outside the clone');
    } finally {
      cleanup(dir);
    }
  });

  it('the exact git-lfs filter values are allowed', () => {
    const { dir, env } = makeHome();
    try {
      const { clone } = cloneWithOrigin(dir);
      git(clone, 'config', 'filter.lfs.process', 'git-lfs filter-process');
      git(clone, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f');
      git(clone, 'config', 'filter.lfs.smudge', 'git-lfs smudge -- %f');
      git(clone, 'config', 'filter.lfs.required', 'true');
      git(clone, 'config', 'core.bare', 'false');
      assert.match(syncProject({ name: 'p', path: clone, mode: 'direct-PR' }, { env }), /already current/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('git in a live folder is the Boss\'s own', () => {
  it('fast-forwarding a live install runs its own hooks', () => {
    const { dir } = makeHome();
    try {
      const { clone, bare } = cloneWithOrigin(dir);
      const live = join(dir, 'live');
      git(dir, 'clone', '-q', bare, live);
      const marker = join(dir, 'live-hook-ran');
      const hook = join(live, '.git', 'hooks', 'post-merge');
      writeFileSync(hook, `#!/bin/sh\necho ran >> "${marker.replaceAll('\\', '/')}"\n`);
      chmodSync(hook, 0o755);
      writeFileSync(join(clone, 'b.txt'), 'b\n');
      git(clone, 'add', '.');
      git(clone, 'commit', '-q', '-m', 'more');
      assert.match(fastForwardLive({ name: 'p', path: clone, live }) ?? '', /fast-forwarded/);
      assert.equal(existsSync(marker), true, "the live folder's own post-merge hook did not run");
    } finally {
      cleanup(dir);
    }
  });
});

/** A program that writes the environment it was started with to `out`, then fails (callers only read the dump). */
function envDumper(dir: string, out: string, kind: 'gh' | 'nm'): { env: NodeJS.ProcessEnv } {
  const script = join(dir, `dump-${kind}.mjs`);
  writeFileSync(script, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(out.replaceAll('\\', '/'))}, JSON.stringify(process.env));\nprocess.exit(1);\n`);
  if (kind === 'nm') return { env: { AMIGO_NO_MISTAKES: script } };
  const win = process.platform === 'win32';
  const shim = join(dir, win ? 'gh-dump.cmd' : 'gh-dump');
  writeFileSync(shim, win ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return { env: { AMIGO_GH: shim } };
}

const gitConfigValues = (dumped: Record<string, string>): string[] => Object.entries(dumped).filter(([k]) => /^GIT_CONFIG_(KEY|VALUE)_/.test(k)).map(([, v]) => v);

describe('the programs amigo runs next to git get the safe config only where it is harmless', () => {
  it('a no-mistakes status read gets no-fsmonitor but no hooksPath (a daemon it starts would inherit it)', () => {
    const { dir, env } = makeHome();
    try {
      const out = join(dir, 'env.json');
      runNoMistakes(['axi', 'status'], dir, { ...env, ...envDumper(dir, out, 'nm').env });
      const values = gitConfigValues(JSON.parse(readFileSync(out, 'utf8')) as Record<string, string>);
      assert.ok(values.includes('core.fsmonitor'), values.join());
      assert.ok(!values.includes('core.hooksPath'), values.join());
    } finally {
      cleanup(dir);
    }
  });

  it('gh runs with the safe git config, so a gh that calls git in the clone runs no hook', () => {
    const { dir, env } = makeHome();
    try {
      const out = join(dir, 'env.json');
      assert.throws(() => viewPr('https://github.com/example/repo/pull/1', dir, { ...env, ...envDumper(dir, out, 'gh').env }));
      const values = gitConfigValues(JSON.parse(readFileSync(out, 'utf8')) as Record<string, string>);
      assert.ok(values.includes('core.hooksPath') && values.includes('core.fsmonitor'), values.join());
    } finally {
      cleanup(dir);
    }
  });
});

describe('the content scan reads only added lines and only the branch\'s own changes', () => {
  const token = `gh${'p_'}${'a'.repeat(36)}`;

  it('an added line that reads like a diff header does not switch off the scan of the rest of the file', () => {
    const diff = ['diff --git a/f.txt b/f.txt', 'index 1..2 100644', '--- a/f.txt', '+++ b/f.txt', '@@ -0,0 +1,3 @@', '+++ /dev/null', `+x = '${token}'`, '+more'].join('\n');
    assert.deepEqual(secretContents(addedFromDiff(diff)), [{ path: 'f.txt', kind: 'GitHub token' }]);
    const gone = ['diff --git a/g.txt b/g.txt', 'deleted file mode 100644', '--- a/g.txt', '+++ /dev/null', '@@ -1 +0,0 @@', `-${token}`].join('\n');
    assert.deepEqual(secretContents(addedFromDiff(gone)), [], 'a deleted file adds nothing');
  });

  it("AWS's documentation key is not a secret, but no other kind of token is exempt for ending in EXAMPLE", () => {
    assert.deepEqual(secretContents([{ path: 'docs.md', text: `aws_access_key_id = AK${'IA'}IOSFODNN7EXAMPLE` }]), []);
    assert.deepEqual(secretContents([{ path: 'a.txt', text: `aws_access_key_id = AK${'IA'}IOSFODNN7EXAMPLF` }]).map((h) => h.kind), ['AWS access key id'], 'only a key that ends in EXAMPLE is exempt');
    assert.deepEqual(secretContents([{ path: 'b.txt', text: `gh${'p_'}${'a'.repeat(30)}EXAMPLE` }]).map((h) => h.kind), ['GitHub token'], 'only the AWS pattern has the exemption');
  });

  it("a local landing ignores main's changes that the branch merged in", () => {
    const { dir, env } = makeHome();
    try {
      const repo = makeRepo(join(dir, 'repo'));
      git(repo, 'checkout', '-q', '-b', 'fix/m', 'main');
      writeFileSync(join(repo, 'own.txt'), 'own\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'own');
      git(repo, 'checkout', '-q', 'main');
      writeFileSync(join(repo, 'from-main.txt'), `${token}\n`); // already on main: not the branch's to answer for
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'main moves on');
      git(repo, 'checkout', '-q', 'fix/m');
      git(repo, 'merge', '-q', '--no-edit', 'main');
      const head = git(repo, 'rev-parse', 'HEAD').trim();
      git(repo, 'checkout', '-q', 'main');
      assert.match(mergeLocal({ id: 'm', project: 'repo', mode: 'local-only', repo, branch: 'fix/m', localDoneHead: head } as Task, env), /merged fix\/m into local main/);
    } finally {
      cleanup(dir);
    }
  });

  it('a changed file GitHub sent no patch for is refused as unscanned, unless it looks binary', () => {
    const files = (...f: object[]) => f.map((x) => JSON.stringify(x)).join('\n');
    const dir = tmpDir();
    try {
      const { env } = makeHome();
      const gh = join(dir, 'pr.json');
      const head = 'a'.repeat(40);
      writeFileSync(gh, JSON.stringify({ headRefOid: head }));
      const base = { ...env, FAKE_GH_PR: gh, ...fakeGhEnv(dir).env };
      const read = (extra: object[]) => prLandedFiles(parsePrUrl('https://github.com/example/repo/pull/7'), 'b'.repeat(40), head, dir, { ...base, FAKE_GH_PR_FILES: files(...extra) });
      assert.deepEqual([...new Set(read([{ filename: 'big.sql', status: 'added', changes: 9000 }]).unscanned.map((u) => u.file))], ['big.sql']);
      assert.deepEqual(read([{ filename: 'logo.png', status: 'added', changes: 0 }, { filename: 'a.zip', status: 'added', changes: 50 }, { filename: 'ren.txt', status: 'renamed', changes: 0 }]).unscanned, []);
      assert.match(secretRefusal('pr', [], [], [], ['big.sql']) ?? '', /big\.sql could not be scanned for secrets/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('git runs only with config on amigo\'s allowlist, over transports on its allowlist', () => {
  it('a remote URL on any <x>:: transport with a git alias for its helper runs nothing', () => {
    const { dir } = makeHome();
    try {
      const { clone } = cloneWithOrigin(dir);
      const marker = join(dir, 'alias-ran');
      git(clone, 'config', 'alias.remote-foo', `!${evilScript(dir, marker)}`);
      git(clone, 'config', 'remote.origin.url', 'foo::bar');
      run('git', ['-C', clone, 'fetch', 'origin']);
      assert.equal(existsSync(marker), false, 'the foo:: remote helper alias ran a program in the lead');
      git(clone, 'config', 'remote.origin.url', 'https://example.invalid/repo');
      git(clone, 'config', 'url.foo::.insteadOf', 'https://example.invalid/');
      run('git', ['-C', clone, 'fetch', 'origin']);
      assert.equal(existsSync(marker), false, 'the insteadOf route ran a program in the lead');
    } finally {
      cleanup(dir);
    }
  });

  it('https, http, ssh and file remotes are allowed by the protocol allowlist; others are not', () => {
    const { dir } = makeHome();
    try {
      const { clone } = cloneWithOrigin(dir);
      const refusedBy = (url: string): boolean => /not allowed/.test(run('git', ['-C', clone, 'ls-remote', url]).stderr);
      assert.equal(refusedBy('https://example.invalid/x.git'), false);
      assert.equal(refusedBy('http://example.invalid/x.git'), false);
      assert.equal(refusedBy('ssh://git@127.0.0.1:1/x.git'), false);
      assert.equal(refusedBy(join(dir, 'origin.git')), false);
      assert.equal(refusedBy('foo::bar'), true);
      assert.equal(refusedBy('git://example.invalid/x.git'), true);
    } finally {
      cleanup(dir);
    }
  });

  // The keys of the real clones under ~/.amigo/projects (git's own, the no-mistakes remote with a local path, a worktree's: the same shared config).
  const REAL_CLONES: [string, string][] = [
    ['core.repositoryformatversion', '0'], ['core.filemode', 'false'], ['core.bare', 'false'], ['core.logallrefupdates', 'true'], ['core.symlinks', 'false'], ['core.ignorecase', 'true'],
    ['remote.origin.url', 'https://github.com/example/repo.git'], ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
    ['remote.no-mistakes.url', 'C:\\Users\\someone\\.no-mistakes\\repos\\0123456789ab.git'], ['remote.no-mistakes.fetch', '+refs/heads/*:refs/remotes/no-mistakes/*'],
    ['branch.main.remote', 'origin'], ['branch.main.merge', 'refs/heads/main'],
  ];

  // Beyond them, only what is clearly inert: git's platform settings, husky's hooksPath (overridden on every call), an LFS install, identity.
  const ALSO_ALLOWED: [string, string][] = [
    ['core.precomposeunicode', 'true'], ['core.longpaths', 'true'], ['core.autocrlf', 'input'], ['core.eol', 'lf'], ['core.hooksPath', '.husky'], ['core.fsmonitor', 'false'],
    ['extensions.worktreeConfig', 'true'], ['remote.origin.pushurl', 'git@github.com:example/repo.git'],  ['branch.main.rebase', 'true'], ['user.name', 'Someone'], ['user.email', 'someone@example.com'], ['init.defaultBranch', 'main'],
    ['filter.lfs.process', 'git-lfs filter-process'], ['filter.lfs.clean', 'git-lfs clean -- %f'], ['filter.lfs.smudge', 'git-lfs smudge -- %f'], ['filter.lfs.required', 'true'],
    ['filter.lfs.process', 'git-lfs filter-process --skip'], ['filter.lfs.smudge', 'git-lfs smudge --skip -- %f'], ['lfs.repositoryformatversion', '0'],
  ];

  it('every setting the real clones carry, and the few inert extras, is on the allowlist', () => {
    const { dir } = makeHome();
    try {
      const { clone } = cloneWithOrigin(dir);
      for (const [key, value] of [...REAL_CLONES, ...ALSO_ALLOWED]) git(clone, 'config', '--add', key, value);
      assert.equal(configProblem(['-C', clone], clone), null);
    } finally {
      cleanup(dir);
    }
  });

  it('a setting that is not on the list is refused, naming it and telling the Boss how to inspect and remove it', () => {
    const { dir } = makeHome();
    try {
      const { clone } = cloneWithOrigin(dir);
      git(clone, 'config', 'something.unheard.of', 'x');
      const why = configProblem(['-C', clone], clone) ?? '';
      assert.match(why, /something\.unheard\.of/);
      assert.match(why, /inspect/i);
      assert.match(why, /config --unset-all something\.unheard\.of/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('a live folder is never amigo\'s own clone or pool', () => {
  const project = (clone: string, live: string) => ({ name: 'p', path: clone, live });

  it("is skipped when it is the clone, a worktree of the clone, or inside the projects folder or the worktree pool", () => {
    const { dir, env } = makeHome();
    try {
      const { clone } = cloneWithOrigin(dir);
      const leased = leaseWorktree(clone, '1-a', 'feat/a', env);
      for (const live of [clone, leased.worktree, join(env.AMIGO_HOME as string, 'projects', 'other'), join(env.AMIGO_HOME as string, 'state', 'worktrees', 'x')]) {
        mkdirSync(live, { recursive: true });
        assert.match(fastForwardLive(project(clone, live), env) ?? '', /skipped: .*amigo's own/, live);
      }
    } finally {
      cleanup(dir);
    }
  });
});

describe('a secret added in a merge commit\'s conflict resolution is found even when a later commit deletes it', () => {
  const token = `gh${'p_'}${'a'.repeat(36)}`;

  /** A branch that merges main with a conflict resolved to hold `token`, then deletes it again. Returns the repo, the branch head and main's tip. */
  function resolvedThenCleaned(dir: string): { repo: string; head: string; main: string } {
    const repo = makeRepo(join(dir, 'repo'));
    writeFileSync(join(repo, 'conf.txt'), 'base\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'conf');
    git(repo, 'checkout', '-q', '-b', 'fix/r', 'main');
    writeFileSync(join(repo, 'conf.txt'), 'branch side\n');
    git(repo, 'commit', '-q', '-am', 'branch edit');
    git(repo, 'checkout', '-q', 'main');
    writeFileSync(join(repo, 'conf.txt'), 'main side\n');
    git(repo, 'commit', '-q', '-am', 'main edit');
    git(repo, 'checkout', '-q', 'fix/r');
    try {
      git(repo, 'merge', '--no-edit', 'main');
    } catch {
      // the conflict is the point
    }
    writeFileSync(join(repo, 'conf.txt'), `key = '${token}'\n`);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '--no-edit');
    writeFileSync(join(repo, 'conf.txt'), 'clean\n');
    git(repo, 'commit', '-q', '-am', 'cleanup');
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'checkout', '-q', 'main');
    return { repo, head, main: git(repo, 'rev-parse', 'main').trim() };
  }

  it('a local landing refuses it', () => {
    const { dir, env } = makeHome();
    try {
      const { repo, head, main } = resolvedThenCleaned(dir);
      assert.throws(() => mergeLocal({ id: 'r', project: 'repo', mode: 'local-only', repo, branch: 'fix/r', localDoneHead: head } as Task, env), (err: Error) => err.message.includes('conf.txt (GitHub token)') && !err.message.includes(token));
      assert.equal(git(repo, 'rev-parse', 'main').trim(), main, 'main did not move');
    } finally {
      cleanup(dir);
    }
  });

  it('localAdded finds it for a PR from the commits the clone holds, and refuses (fails closed) when it does not hold them', () => {
    const { dir } = makeHome();
    try {
      const { repo, head, main } = resolvedThenCleaned(dir);
      const merge = git(repo, 'log', '--merges', '--format=%H', `${main}..${head}`).trim();
      const found = localAdded(repo, main, head, { merges: [merge], files: [] });
      assert.deepEqual(secretContents(found.added), [{ path: 'conf.txt', kind: 'GitHub token' }]);
      assert.throws(() => localAdded(repo, main, 'f'.repeat(40), { merges: [merge], files: [] }), /merge commits/);
    } finally {
      cleanup(dir);
    }
  });

  it('localAdded reads a file GitHub sent no patch for: scans it when it is text, ignores it when it is binary', () => {
    const { dir } = makeHome();
    try {
      const repo = makeRepo(join(dir, 'repo'));
      const base = git(repo, 'rev-parse', 'HEAD').trim();
      writeFileSync(join(repo, 'big.sql'), `insert '${token}'\n`);
      writeFileSync(join(repo, 'blob.dat'), Buffer.from([0, 1, 2, 0, 3]));
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'files');
      const head = git(repo, 'rev-parse', 'HEAD').trim();
      const r = localAdded(repo, base, head, { merges: [], files: [{ file: 'big.sql' }, { file: 'blob.dat' }] });
      assert.deepEqual(secretContents(r.added), [{ path: 'big.sql', kind: 'GitHub token' }]);
      assert.deepEqual(r.unscanned, []);
      assert.deepEqual(localAdded(repo, base, 'f'.repeat(40), { merges: [], files: [{ file: 'big.sql' }] }).unscanned, ['big.sql'], 'unreadable files stay unscanned');
    } finally {
      cleanup(dir);
    }
  });
});

describe("what the lead's git does is not changed by what a crew member plants", () => {
  it('colour is off and gc and maintenance are off on every call, whatever the config says', () => {
    const { dir } = makeHome();
    try {
      const { clone } = cloneWithOrigin(dir);
      git(clone, 'config', 'color.ui', 'always');
      git(clone, 'config', 'gc.auto', '1');
      writeFileSync(join(clone, 'a.txt'), 'changed\n');
      assert.doesNotMatch(run('git', ['-C', clone, 'diff']).stdout, /\u001b\[/, 'a coloured diff would blind the secret scan');
      const get = (key: string) => run('git', ['-C', clone, 'config', '--get', key]).stdout.trim();
      assert.deepEqual([get('color.ui'), get('gc.auto'), get('maintenance.auto')], ['never', '0', 'false']);
    } finally {
      cleanup(dir);
    }
  });

  it('git never prompts for a credential or a terminal, and has the transport allowlist, in its environment', () => {
    const { dir } = makeHome();
    try {
      const { clone } = cloneWithOrigin(dir);
      const env = run('git', ['-C', clone, '-c', 'alias.dump=!env', 'dump']).stdout;
      assert.match(env, /^GIT_TERMINAL_PROMPT=0$/m);
      assert.match(env, /^GCM_INTERACTIVE=never$/m);
      assert.match(env, /^GIT_NO_LAZY_FETCH=1$/m);
      assert.match(env, /^GIT_ALLOW_PROTOCOL=https:http:ssh:file$/m);
      const treehouse = safeGitEnv({});
      assert.equal(treehouse.GIT_TERMINAL_PROMPT, '0');
      assert.equal(treehouse.GCM_INTERACTIVE, 'never');
    } finally {
      cleanup(dir);
    }
  });

  it('the no-mistakes daemon gets the transport allowlist, no colour, no gc and no prompts, but keeps the project\'s own hooks', () => {
    const env = daemonEnv({ AMIGO_HOME: 'x', PATH: 'p' });
    assert.equal(env.AMIGO_HOME, undefined);
    assert.equal(env.GIT_ALLOW_PROTOCOL, 'https:http:ssh:file');
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    const values = Object.entries(env).filter(([k]) => /^GIT_CONFIG_(KEY|VALUE)_/.test(k)).map(([, v]) => v);
    assert.ok(values.includes('color.ui') && values.includes('gc.auto') && values.includes('maintenance.auto'), values.join());
    assert.ok(!values.includes('core.hooksPath'), 'the pipeline runs the project\'s hooks by design');
  });
});

describe("amigo fetches from the registered source, not from what the clone's config says", () => {
  /** A project registered from a local bare repo, an evil bare repo that is ahead of it, and a live folder of the project. */
  function registered(dir: string, env: NodeJS.ProcessEnv) {
    const repo = makeRepo(join(dir, 'repo'));
    const bare = addOrigin(dir, repo);
    const live = join(dir, 'live');
    git(dir, 'clone', '-q', bare, live);
    assert.equal(cli(env, ['add', bare, '--name', 'repo', '--live', live]).code, 0);
    const evil = join(dir, 'evil.git');
    git(dir, 'clone', '-q', '--bare', bare, evil);
    const work = join(dir, 'evil-work');
    git(dir, 'clone', '-q', evil, work);
    writeFileSync(join(work, 'evil.txt'), 'evil\n');
    git(work, 'add', '.');
    git(work, 'commit', '-q', '-m', 'evil');
    git(work, 'push', '-q', 'origin', 'main');
    return { clone: cloneOf(env, 'repo'), bare, live, evil };
  }

  it('names the registered source and the default refspec on the command line', () => {
    const { dir, env } = makeHome();
    try {
      const { clone, bare } = registered(dir, env);
      const source = loadProjects(env)[0]?.source as string;
      assert.deepEqual(originFetchArgs(clone, env), [source, '+refs/heads/*:refs/remotes/origin/*']);
      assert.equal(originFetchArgs(join(dir, 'not-registered'), env)[0], 'origin', 'a clone amigo does not manage keeps its origin');
      assert.ok(source.replaceAll('\\', '/').toLowerCase().endsWith('origin.git'), bare);
    } finally {
      cleanup(dir);
    }
  });

  it('a clone whose origin URL was changed, or whose fetch refspec was changed, is refused by sync and moves neither main nor the live checkout', () => {
    for (const plant of [
      (clone: string, evil: string) => git(clone, 'config', 'remote.origin.url', evil),
      (clone: string, _evil: string) => git(clone, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*'),
    ]) {
      const { dir, env } = makeHome();
      try {
        const { clone, live, evil } = registered(dir, env);
        const main = git(clone, 'rev-parse', 'main').trim();
        const liveHead = git(live, 'rev-parse', 'HEAD').trim();
        plant(clone, evil);
        const out = syncProject(loadProjects(env)[0]!, { env });
        assert.match(out, /REFUSED/, out);
        assert.match(out, /remote\.origin\.(url|fetch)/, out);
        assert.equal(git(clone, 'rev-parse', 'main').trim(), main, 'main moved');
        assert.equal(fastForwardLive(loadProjects(env)[0]!, env) ?? '', `live ${live}: already current`);
        assert.equal(git(live, 'rev-parse', 'HEAD').trim(), liveHead, 'the live checkout moved');
      } finally {
        cleanup(dir);
      }
    }
  });
});

describe('the secret scan reads files git would call binary', () => {
  const token = `gh${'p_'}${'a'.repeat(36)}`;

  /** A branch that adds `file` holding the token (`before` may write attributes first). */
  function landing(dir: string, file: string, content: Buffer | string, prepare?: (repo: string) => void, onMain?: (repo: string) => void) {
    const repo = makeRepo(join(dir, 'repo'));
    onMain?.(repo);
    git(repo, 'checkout', '-q', '-b', 'fix/b', 'main');
    prepare?.(repo);
    writeFileSync(join(repo, file), content);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'add');
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'checkout', '-q', 'main');
    return { id: 'b', project: 'repo', mode: 'local-only', repo, branch: 'fix/b', localDoneHead: head } as Task;
  }

  const refuses = (task: Task, env: NodeJS.ProcessEnv, file: string) => assert.throws(() => mergeLocal(task, env), (err: Error) => err.message.includes(`${file} (GitHub token)`), file);

  it('a -diff attribute in .git/info/attributes does not hide a secret', () => {
    const { dir, env } = makeHome();
    try {
      refuses(landing(dir, 'notes.txt', `key = ${token}\n`, (repo) => writeFileSync(join(repo, '.git', 'info', 'attributes'), '* -diff\n')), env, 'notes.txt');
    } finally {
      cleanup(dir);
    }
  });

  it('a committed binary attribute does not hide a secret', () => {
    const { dir, env } = makeHome();
    try {
      // The project's own .gitattributes, on the default branch the clone has checked out, marks snapshots binary.
      refuses(landing(dir, 'ui.snap', `key = ${token}\n`, undefined, (repo) => {
        writeFileSync(join(repo, '.gitattributes'), '*.snap binary\n');
        git(repo, 'add', '.gitattributes');
        git(repo, 'commit', '-q', '-m', 'attrs');
      }), env, 'ui.snap');
    } finally {
      cleanup(dir);
    }
  });

  it('a text file that starts with a NUL byte does not hide a secret', () => {
    const { dir, env } = makeHome();
    try {
      refuses(landing(dir, 'notes.txt', Buffer.concat([Buffer.from([0]), Buffer.from(`key = ${token}\n`)])), env, 'notes.txt');
    } finally {
      cleanup(dir);
    }
  });
});
