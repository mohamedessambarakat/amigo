import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, it } from 'node:test';
import { codeRoot, cliPath } from '../src/paths.ts';
import * as remote from '../src/remote.ts';
import { REMOTE_UNREACHABLE_MS, silentFor, syncRemote } from '../src/remote.ts';
import { terminalBackend } from '../src/terminal.ts';
import { stoppedResponding } from '../src/watch.ts';
import { scan } from '../src/watch.ts';
import { getTask, listTasks, mutateTask } from '../src/tasks.ts';
import { hcInvocation } from '../src/terminal.ts';
import { cleanup, cli, waitForTabExit, fakeGhEnv, fakeTreehouseEnv, git, idFrom, makeHome, makeRepo, addOrigin, githubSource, cloneOf, taskFilePath, tmpDir } from './helpers.ts';

const win = process.platform === 'win32';
const fakeHc = join(codeRoot, 'test', 'fake-hc.mjs');
const fakeClaudeMember = join(codeRoot, 'test', 'fake-claude-member.mjs');
const PR_URL = 'https://github.com/example/repo/pull/7';

/** A program named claude that runs the fake Claude Code crew member. */
function claudeShim(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const shim = join(dir, win ? 'claude.cmd' : 'claude');
  writeFileSync(shim, win ? `@echo off\r\n"${process.execPath}" "${fakeClaudeMember}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${fakeClaudeMember}" "$@"\n`, { mode: 0o755 });
  return shim;
}

/**
 * A PC home, a bare "GitHub" origin with a project registered from it, and a second temporary home that plays the Mac mini: the PC's
 * hc is test/fake-hc.mjs, which runs what the PC asks for there (its own HOME, AMIGO_HOME, treehouse pool and gh).
 */
function world(opts: { project?: boolean; mode?: string; satSha?: string; env?: NodeJS.ProcessEnv } = {}) {
  const shimDir = join(tmpDir('amigo-remote-shim-'), 'bin');
  const { dir, env: home } = makeHome(0, [claudeShim(shimDir), '{prompt}']);
  const gh = fakeGhEnv(dir);
  const macHome = join(dir, 'mac');
  const macTools = join(dir, 'mac-tools');
  mkdirSync(macTools, { recursive: true });
  const prFile = join(dir, 'pr.json');
  const repo = makeRepo(join(dir, 'repo'));
  const bare = addOrigin(dir, repo);
  const source = githubSource(bare);
  const hcLog = join(dir, 'hc.log');
  const down = join(dir, 'hc.down');
  const satelliteEnv = {
    AMIGO_TERMINAL: 'test',
    AMIGO_CLAUDE_JSON: join(dir, 'mac-claude.json'),
    AMIGO_FREE_MB: '4096',
    AMIGO_TASKS_AXI: home.AMIGO_TASKS_AXI,
    AMIGO_NO_MISTAKES: join(dir, 'no-mistakes-not-installed'),
    NM_HOME: join(dir, 'nm-home'),
    ...fakeTreehouseEnv(macTools),
    ...gh.env,
    FAKE_GH_PR: prFile,
    FAKE_GH_ORIGIN: bare,
    PATH: `${shimDir}${delimiter}${process.env.PATH}`,
  };
  const env: NodeJS.ProcessEnv = {
    ...home,
    ...gh.env,
    FAKE_GH_PR: prFile,
    FAKE_GH_ORIGIN: bare,
    AMIGO_MERGE_RETRY_MS: '50',
    AMIGO_HC: fakeHc,
    FAKE_HC_LOG: hcLog,
    FAKE_HC_DOWN: down,
    FAKE_HC_MAC_HOME: macHome,
    FAKE_HC_CLI: cliPath,
    FAKE_HC_ENV: JSON.stringify(satelliteEnv),
    ...(opts.satSha ? { FAKE_HC_SAT_SHA: opts.satSha } : {}),
    ...opts.env,
  };
  if (opts.project !== false) {
    const added = cli(env, ['add', source, '--name', 'repo', '--mode', opts.mode ?? 'direct-PR', ...(opts.mode && opts.mode !== 'direct-PR' ? [] : ['--machine', 'fake-mac'])]);
    assert.equal(added.code, 0, added.err);
  }
  return { dir, env, macHome, satHome: join(macHome, '.amigo'), bare, source, prFile, hcLog, down, satelliteEnv, repo, clone: cloneOf(env, 'repo') };
}

type World = ReturnType<typeof world>;

/** Lets every MODE:hold crew member go: the PC's own, and the Mac's (its fake agent reads the gate beside the Mac's home). */
function release(w: World): void {
  mkdirSync(w.macHome, { recursive: true });
  for (const home of [w.env.AMIGO_HOME as string, w.satHome]) writeFileSync(`${home}.release-held`, '');
}

const hcCalls = (w: World): { on: string; argv: string[]; input?: string }[] => (existsSync(w.hcLog) ? readFileSync(w.hcLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const remoteCalls = (w: World, command: string) => hcCalls(w).filter((c) => c.argv[2] === '_remote' && c.argv[3] === command);

/** The Mac's amigo, run the way hc would run it. */
function onMac(w: World, args: string[], extra: NodeJS.ProcessEnv = {}) {
  const { AMIGO_TASK: _t, ...base } = w.env;
  const env = { ...base, ...JSON.parse(w.env.FAKE_HC_ENV as string), HOME: w.macHome, AMIGO_HOME: w.satHome, ...extra };
  const r = spawnSync(process.execPath, [cliPath, ...args], { env, encoding: 'utf8' });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** Sync the PC from the Mac until the task reaches one of the statuses. */
async function pull(w: World, id: string, statuses: string[], timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    syncRemote(w.env);
    const t = getTask(id, w.env);
    if (t && statuses.includes(t.status)) return t;
    if (Date.now() > end) throw new Error(`${id} did not reach ${statuses.join('/')} (now ${t?.status}: ${t?.summary})`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

const BRIEF = 'Title: Remote thing\nMODE:echo\nMake the change.';

describe('remote crew members: refusals and guards', () => {
  it('refuses --on with local-only and no-mistakes delivery, --survey, --review, --scratch and --after, before it asks any machine', () => {
    const w = world({ mode: 'local-only' });
    try {
      const localOnly = cli(w.env, ['spawn', '--project', 'repo', '--on', 'fake-mac'], BRIEF);
      assert.notEqual(localOnly.code, 0);
      assert.match(localOnly.err, /Cannot run repo on fake-mac: repo delivers local-only: its branch would exist only on fake-mac/);
      assert.equal(cli(w.env, ['add', w.source, '--name', 'repo', '--mode', 'no-mistakes']).code, 0);
      assert.match(cli(w.env, ['spawn', '--project', 'repo', '--on', 'fake-mac'], BRIEF).err, /Cannot run repo on fake-mac: repo delivers through no-mistakes/);
      assert.equal(cli(w.env, ['add', w.source, '--name', 'repo', '--mode', 'direct-PR']).code, 0);
      assert.match(cli(w.env, ['spawn', '--project', 'repo', '--on', 'fake-mac', '--survey'], 'Title: Look\nLook at it.').err, /--on and --survey cannot go together/);
      assert.match(cli(w.env, ['spawn', '--scratch', '--on', 'fake-mac'], 'Title: Scratch\nthink').err, /--on and --scratch cannot go together/);
      // A local task of the same repository to name for --review and --after.
      assert.equal(cli(w.env, ['add', w.source, '--name', 'local', '--mode', 'direct-PR']).code, 0);
      const local = idFrom(cli(w.env, ['spawn', '--project', 'local'], 'Title: Local\nMODE:hold').out);
      assert.match(cli(w.env, ['spawn', '--review', local, '--on', 'fake-mac'], 'Title: Review\nlook').err, /--on and --review cannot go together/);
      assert.match(cli(w.env, ['spawn', '--project', 'repo', '--on', 'fake-mac', '--after', local], BRIEF).err, /--on and --after cannot go together/);
      assert.match(cli(w.env, ['spawn', '--project', 'repo', '--on', 'bad name!'], BRIEF).err, /--on takes the name of a machine/);
      assert.equal(hcCalls(w).length, 0, 'no machine was asked about any of these');
      assert.deepEqual(listTasks(w.env).map((t) => t.id), [local], 'and no task was made');
    } finally {
      release(w);
      cleanup(w.dir);
    }
  });

  it('keeps a project\'s machine to builds, and refuses a machine for a project it cannot serve (amigo add --machine)', () => {
    const w = world({ project: false });
    try {
      assert.match(cli(w.env, ['add', w.source, '--name', 'repo', '--mode', 'local-only', '--machine', 'fake-mac']).err, /--machine fake-mac: repo delivers local-only/);
      assert.match(cli(w.env, ['add', join(w.dir, 'repo'), '--name', 'path', '--mode', 'direct-PR', '--machine', 'fake-mac']).err, /a path on this machine, which fake-mac cannot clone/);
      assert.equal(cli(w.env, ['add', w.source, '--name', 'repo', '--mode', 'direct-PR', '--machine', 'fake-mac']).code, 0);
      assert.match(cli(w.env, ['projects']).out, /machine: fake-mac/);
      assert.match(cli(w.env, ['add', w.source, '--name', 'repo', '--mode', 'local-only']).err, /--machine fake-mac: repo delivers local-only/, 'the mode cannot change under a machine');
      assert.equal(cli(w.env, ['add', w.source, '--name', 'repo', '--machine', '']).code, 0);
      assert.doesNotMatch(cli(w.env, ['projects']).out, /machine:/);
      assert.equal(cli(w.env, ['add', w.source, '--name', 'repo', '--mode', 'local-only']).code, 0, 'once the machine is cleared the mode may change');
    } finally {
      cleanup(w.dir);
    }
  });

  it('a local spawn is unchanged: no machine, a worktree here, and no hc call', async () => {
    const w = world({ project: false });
    try {
      assert.equal(cli(w.env, ['add', w.source, '--name', 'repo', '--mode', 'direct-PR']).code, 0);
      const out = cli(w.env, ['spawn', '--project', 'repo'], BRIEF);
      assert.equal(out.code, 0, out.err);
      const id = idFrom(out.out);
      const t = getTask(id, w.env)!;
      assert.equal(t.machine, undefined);
      assert.equal(t.remote, undefined);
      assert.ok(t.worktree && existsSync(t.worktree), 'its worktree is a folder here');
      assert.equal(hcCalls(w).length, 0);
      assert.doesNotMatch(out.out, /machine:/);
    } finally {
      cleanup(w.dir);
    }
  });

  it('--dry-run on a machine says so, and makes nothing', () => {
    const w = world();
    try {
      const out = cli(w.env, ['spawn', '--project', 'repo', '--on', 'fake-mac', '--dry-run'], BRIEF);
      assert.equal(out.code, 0, out.err);
      assert.match(out.out, /DRY RUN/);
      assert.match(out.out, /leased on fake-mac/);
      assert.match(out.out, /machine: fake-mac/);
      assert.equal(hcCalls(w).length, 0);
    } finally {
      cleanup(w.dir);
    }
  });

  it('_remote refuses a crew member (AMIGO_TASK set), and a home that is a PC\'s amigo', () => {
    const w = world();
    try {
      const refused = onMac(w, ['_remote', 'export'], { AMIGO_TASK: '3-x' });
      assert.notEqual(refused.code, 0);
      assert.match(refused.err, /a crew member must not run it/);
      const empty = onMac(w, ['_remote', 'export'], { AMIGO_TASK: '' });
      assert.notEqual(empty.code, 0, 'an empty AMIGO_TASK counts too');
      // The PC's own home holds projects: it is never turned into a satellite.
      const pc = spawnSync(process.execPath, [cliPath, '_remote', 'export'], { env: w.env, encoding: 'utf8' });
      assert.notEqual(pc.status, 0);
      assert.match(pc.stderr, /is an amigo home that holds projects.*not a satellite/);
      assert.equal(existsSync(join(w.env.AMIGO_HOME as string, 'config', 'satellite.json')), false);
      // A fresh home becomes a satellite on its first call, and a satellite home refuses the PC's commands.
      // A satellite on another commit than the one asked for answers that and nothing else.
      const other = onMac(w, ['_remote', 'info', '--amigo', 'e'.repeat(40)]);
      assert.equal(other.code, 3);
      assert.deepEqual(Object.keys(JSON.parse(other.out).mismatch).sort(), ['have', 'root', 'want']);
      assert.equal(onMac(w, ['_remote', 'export']).code, 0);
      assert.equal(existsSync(join(w.satHome, 'config', 'satellite.json')), true);
      assert.match(onMac(w, ['spawn', '--scratch'], {}).err, /satellite home of another machine's amigo/);
      assert.match(onMac(w, ['close', 'x']).err, /satellite home/);
    } finally {
      cleanup(w.dir);
    }
  });
});

describe('remote crew members: a build on the machine, end to end', () => {
  it('runs on the machine, reports to the PC (status, PR, head, wake), takes steering through its inbox, and closes only once landed', async () => {
    const w = world();
    try {
      const pcConfig = join(w.env.AMIGO_HOME as string, 'config', 'config.json');
      writeFileSync(pcConfig, JSON.stringify({ ...JSON.parse(readFileSync(pcConfig, 'utf8')), memberContextTokens: 250_000 }));
      const spawned = cli(w.env, ['spawn', '--project', 'repo'], BRIEF);
      assert.equal(spawned.code, 0, spawned.err);
      const id = idFrom(spawned.out);
      const first = getTask(id, w.env)!;
      assert.equal(first.machine, 'fake-mac');
      const settings = JSON.parse(readFileSync(join(w.satHome, 'state', 'tasks', id, 'claude-settings.json'), 'utf8'));
      assert.equal(settings.autoCompactWindow, 250_000, "the PC's crew context size, not the machine's own");
      assert.equal(first.worktree, null, 'no worktree path of the machine is recorded as a local one');
      assert.equal(first.cwd, '');
      assert.ok(first.remote!.worktree.startsWith(w.satHome), `its worktree is in the Mac's pool (${first.remote!.worktree}), not the PC's`);
      assert.equal(first.pid ?? null, null, 'never a pid of the other machine');
      assert.equal(first.endpoint?.backend, 'test');
      assert.ok(existsSync(first.remote!.worktree), 'the worktree is a folder (here the Mac is a folder too)');
      assert.equal(readFileSync(taskFilePath(w.env, id, 'task.json'), 'utf8').includes('"worktree": null'), true);
      assert.deepEqual(remoteCalls(w, 'ensure-project').length, 1);
      assert.ok(remoteCalls(w, 'lease').length === 1 && remoteCalls(w, 'start').length === 1);
      assert.equal(JSON.parse(readFileSync(join(w.satHome, 'state', 'tasks', id, 'task.json'), 'utf8')).status !== 'closed', true);
      assert.match(readFileSync(join(w.satHome, 'data', id, 'brief.md'), 'utf8'), /Delivery contract: mode=direct-PR/);

      // The crew member works on the machine and reports done there; the PC takes it in.
      const done = await pull(w, id, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      assert.equal(done.pr, PR_URL);
      const head = git(w.clone, 'ls-remote', w.bare, `refs/heads/${done.branch}`).split(/\s/)[0]!;
      assert.equal(done.prHead, head, 'the head the machine accepted is the one pushed to origin');
      assert.equal(done.seen, false, 'a finished turn the lead has not read');
      assert.match(cli(w.env, ['status', id]).out, new RegExp(`pr:\\s+${PR_URL.replaceAll('/', '\\/')}\\s+head ${head.slice(0, 12)}`));
      assert.match(cli(w.env, ['status', id]).out, /folder:\s+.*on fake-mac/);

      // The watcher's scan wakes the lead for it, once.
      const wakes = scan(w.env);
      assert.ok(wakes.some((x) => x.reason.startsWith(`signal: ${id} done`)), wakes.map((x) => x.reason).join('\n'));
      assert.equal(scan(w.env).filter((x) => x.kind === 'signal').length, 0, 'surfaced once');

      // Steering: the message is written on the machine, and the doorbell names the machine's inbox.
      const sent = cli(w.env, ['send', id, 'please also add a line to the notes']);
      assert.equal(sent.code, 0, sent.err);
      assert.match(sent.out, /Recorded for .* on fake-mac: /);
      const inboxDir = join(w.satHome, 'state', 'tasks', id, 'inbox');
      const messages = (await import('node:fs')).readdirSync(inboxDir).filter((f) => f.endsWith('.msg'));
      assert.equal(messages.length, 1);
      assert.match(readFileSync(join(inboxDir, messages[0]!), 'utf8'), /please also add a line to the notes/);
      assert.equal(existsSync(join(w.env.AMIGO_HOME as string, 'state', 'tasks', id, 'inbox')), false, 'nothing is written to the PC\'s own inbox');
      assert.equal(getTask(id, w.env)!.remote!.pending, 1);
      const input = (await import('node:fs')).readdirSync(join(w.env.AMIGO_HOME as string, 'state', 'test-terminals')).filter((f) => f.endsWith('.input'));
      if (input.length) assert.match(readFileSync(join(w.env.AMIGO_HOME as string, 'state', 'test-terminals', input[0]!), 'utf8'), new RegExp(`${w.satHome.replaceAll('\\', '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/state/tasks/${id}/inbox`));
      // The crew member acknowledges on the machine; the PC sees the inbox empty.
      mkdirSync(join(inboxDir, 'handled'), { recursive: true });
      (await import('node:fs')).renameSync(join(inboxDir, messages[0]!), join(inboxDir, 'handled', messages[0]!));
      syncRemote(w.env);
      assert.equal(getTask(id, w.env)!.remote!.pending, 0);

      // Merge it on green, then close: the Mac's worktree goes back to its pool.
      writeFileSync(w.prFile, JSON.stringify(prState(head, done.branch as string)));
      assert.equal(cli(w.env, ['add', w.source, '--name', 'repo', '--yolo']).code, 0);
      const merged = cli(w.env, ['merge', id, '--boss']);
      assert.equal(merged.code, 0, merged.err + merged.out);
      assert.match(merged.out, /merged https:\/\/github.com\/example\/repo\/pull\/7/);
      assert.equal(getTask(id, w.env)!.status, 'closed', merged.out);
      assert.match(merged.out, /Closed /);
      assert.doesNotMatch(cli(w.env, ['status', id]).out, /session open/, 'no heartbeat is left for a closed crew member');
      const treehouse = readFileSync(join(w.dir, 'mac-tools', 'treehouse.log'), 'utf8');
      assert.match(treehouse, /"return"/, 'the machine returned the worktree to its own pool');
    } finally {
      cleanup(w.dir);
    }
  });
});

describe('remote crew members: closing', () => {
  it('refuses to close while the work has not landed (the machine\'s own test), and --force discards it on the Boss\'s word', async () => {
    const w = world();
    try {
      // A crew member that commits and reports its PR without pushing: its done is refused on the machine, and the work exists only there.
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Unpushed\nMODE:nopush').out);
      const blocked = await pull(w, id, ['done', 'blocked', 'failed']);
      assert.notEqual(blocked.status, 'done', 'its done was refused on the machine');
      assert.equal(blocked.pr, undefined);
      const worktree = blocked.remote!.worktree;
      const refused = cli(w.env, ['close', id]);
      assert.notEqual(refused.code, 0);
      assert.match(refused.err, /was not torn down: its work has not landed \(.*is on no remote branch/);
      assert.ok(existsSync(worktree), 'the worktree on the machine stays');
      assert.equal(getTask(id, w.env)!.status, blocked.status, 'and the task is as it was');
      assert.equal(remoteCalls(w, 'return').length, 0, 'nothing was torn down on the machine');
      const forced = cli(w.env, ['close', id, '--force']);
      assert.equal(forced.code, 0, forced.err);
      assert.match(forced.out, /Discarded the worktree on the Boss's word/);
      assert.equal(getTask(id, w.env)!.status, 'closed');
      assert.equal(getTask(id, w.env)!.returnedWorktree, worktree);
      assert.equal(JSON.parse(readFileSync(join(w.satHome, 'state', 'tasks', id, 'task.json'), 'utf8')).status, 'closed', 'closed on the machine too');
    } finally {
      cleanup(w.dir);
    }
  });
});

describe('remote crew members: liveness and the process of another machine', () => {
  it('fails a crew member whose machine is silent only after REMOTE_UNREACHABLE_MS, and revives it when the machine answers again', async () => {
    const w = world({ env: { AMIGO_POLL_SECS: '0.05' } });
    try {
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Hold\nMODE:hold').out);
      const running = await pull(w, id, ['running']);
      assert.equal(running.status, 'running');
      const t0 = Date.now();
      writeFileSync(w.down, '');
      // Silent, but not for long enough: nothing changes.
      const early = syncRemote(w.env, t0 + 1000);
      assert.equal(early[0]!.ok, false);
      assert.match(early[0]!.error ?? '', /not connected/);
      assert.equal(getTask(id, w.env)!.status, 'running');
      syncRemote(w.env, t0 + 2000);
      const nearly = syncRemote(w.env, Date.now() + REMOTE_UNREACHABLE_MS - 30_000);
      assert.deepEqual(nearly[0]!.failed, []);
      assert.equal(getTask(id, w.env)!.status, 'running', 'just under the limit, though three scans in a row failed');
      // Past it: failed, and the lead is told it stopped responding.
      const late = syncRemote(w.env, Date.now() + REMOTE_UNREACHABLE_MS + 60_000);
      assert.deepEqual(late[0]!.failed, [id]);
      const failed = getTask(id, w.env)!;
      assert.equal(failed.status, 'failed');
      assert.match(failed.summary ?? '', /^machine fake-mac unreachable/);
      assert.equal(stoppedResponding(failed), true);
      assert.ok(scan(w.env).some((x) => x.kind === 'stale' && x.reason.includes(`stale: ${id} (stopped responding: machine fake-mac unreachable`)));
      // The machine is back, and the crew member is still at work there: it is running again.
      (await import('node:fs')).rmSync(w.down);
      syncRemote(w.env);
      assert.equal(getTask(id, w.env)!.status, 'running');
      assert.equal(silentFor('fake-mac', w.env), 0);
    } finally {
      release(w);
      cleanup(w.dir);
    }
  });

  it('never signals a pid for a remote crew member: control exit, a follow-up and close --force leave a process of that number alone', async () => {
    const w = world();
    // A process whose pid the PC's record is made to hold: if amigo ever killed "the crew member's pid", this would die.
    const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], BRIEF).out);
      await pull(w, id, ['done', 'blocked', 'failed']);
      mutateTask(id, () => ({ pid: bystander.pid }), w.env);
      const alive = () => {
        try {
          process.kill(bystander.pid as number, 0);
          return true;
        } catch {
          return false;
        }
      };
      const exit = cli(w.env, ['control', id, 'exit']);
      assert.equal(exit.code, 0, exit.err);
      assert.match(exit.out, /on fake-mac/);
      assert.ok(alive(), 'control exit did not signal the pid');
      assert.equal(remoteCalls(w, 'stop').length, 1, 'the machine was asked to stop it');
      mutateTask(id, () => ({ status: 'done' }), w.env);
      cli(w.env, ['send', id, 'one more thing']);
      assert.ok(alive(), 'a send did not either');
      const follow = cli(w.env, ['control', id, 'relaunch', '--note', 'go on']);
      assert.equal(follow.code, 0, follow.err);
      assert.ok(alive(), 'a relaunch (stop, then start again) did not either');
      assert.ok(remoteCalls(w, 'stop').length >= 2);
      await pull(w, id, ['done', 'blocked', 'failed']);
      const forced = cli(w.env, ['close', id, '--force']);
      assert.equal(forced.code, 0, forced.err);
      assert.ok(alive(), 'close --force did not either');
      assert.equal(getTask(id, w.env)!.status, 'closed');
    } finally {
      bystander.kill();
      cleanup(w.dir);
    }
  });
});

describe('remote crew members: what the PC re-checks, and the version it runs', () => {
  it('refuses a PR head the machine reported that is not on origin in the PC\'s own clone', async () => {
    const w = world();
    try {
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Hold\nMODE:hold').out);
      await pull(w, id, ['running']);
      const bogus = 'a'.repeat(40);
      // The machine's record says done with a head nobody pushed: written the way its own report would have.
      const file = join(w.satHome, 'state', 'tasks', id, 'task.json');
      const sat = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...sat, status: 'done', summary: `PR ${PR_URL}`, pr: PR_URL, prHead: bogus, statusSeen: 99, seen: false }));
      syncRemote(w.env);
      const t = getTask(id, w.env)!;
      assert.equal(t.status, 'blocked');
      assert.match(t.summary ?? '', /reported PR head aaaaaaaaaaaa, but it is on no remote branch in amigo's own clone/);
      assert.equal(t.pr, undefined, 'the PR is not recorded');
      assert.equal(t.prHead, undefined);
      assert.equal(t.seen, false);
      // The same report is not judged again on every sync.
      mutateTask(id, () => ({ seen: true }), w.env);
      syncRemote(w.env);
      assert.equal(getTask(id, w.env)!.seen, true);
    } finally {
      release(w);
      cleanup(w.dir);
    }
  });

  it('moves a machine that runs another amigo commit to the PC\'s (fetch, then checkout --detach), and says so when that commit is not on origin', () => {
    const want = 'c'.repeat(40);
    const w = world({ satSha: 'd'.repeat(40), env: { AMIGO_CODE_SHA: want } });
    try {
      const spawned = cli(w.env, ['spawn', '--project', 'repo', '--dry-run'], BRIEF);
      assert.equal(spawned.code, 0, spawned.err);
      const real = cli(w.env, ['spawn', '--project', 'repo'], 'Title: Hold\nMODE:hold');
      assert.equal(real.code, 0, real.err);
      const git = hcCalls(w).filter((c) => c.argv[0] === 'git');
      assert.deepEqual(git.map((c) => c.argv.slice(3, 5).join(' ')), ['rev-parse HEAD', 'fetch -q', 'branch -r', 'checkout -q'], 'read its commit, fetch, check a branch of origin has it, check it out');
      assert.deepEqual(git[2]!.argv.slice(5), ['--contains', want]);
      assert.equal(git[3]!.argv.at(-1), want);
      assert.ok(git[3]!.argv.includes('--detach'));
      const calls = hcCalls(w).filter((c) => c.argv[2] === '_remote');
      assert.ok(calls.every((c) => c.argv.includes('--amigo') && c.argv[c.argv.indexOf('--amigo') + 1] === want), 'every _remote call carried the PC\'s commit');
      assert.equal(calls.filter((c) => c.argv[3] === 'info').length, 1, 'the machine was moved before it was asked anything');
      const id = idFrom(real.out);
      release(w);
      void id;
    } finally {
      release(w);
      cleanup(w.dir);
    }
    const lost = world({ satSha: 'd'.repeat(40), env: { AMIGO_CODE_SHA: want, FAKE_HC_NO_SHA: '1' } });
    try {
      const refused = cli(lost.env, ['spawn', '--project', 'repo'], BRIEF);
      assert.notEqual(refused.code, 0);
      assert.match(refused.err, /amigo's commit cccccccccccc on this machine is not on origin, so fake-mac cannot run it. Push it/);
      assert.equal(getTask('1', lost.env), null);
    } finally {
      cleanup(lost.dir);
    }
  });

  it('says plainly when the machine does not answer, before anything is made', () => {
    const w = world();
    try {
      writeFileSync(w.down, '');
      const refused = cli(w.env, ['spawn', '--project', 'repo'], BRIEF);
      assert.notEqual(refused.code, 0);
      assert.match(refused.err, /hc exec on fake-mac gave no answer: machine "fake-mac" is not connected/);
      assert.equal(getTask('1', w.env), null);
    } finally {
      cleanup(w.dir);
    }
  });
});

describe('remote crew members: the terminal', () => {
  it('opens a herdr-app space on the machine (space.new --machine, the machine\'s folder) and types the machine\'s tab command into it', () => {
    const calls: string[][] = [];
    const runner = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      const answer = cmd === 'herdr-app' ? { space: 'fake-mac/sp1', tab: 'fake-mac/tb1', terminal: 'fake-mac/t7' } : {};
      return { status: 0, stdout: JSON.stringify(answer), stderr: '' };
    };
    const env = { AMIGO_TERMINAL: 'herdr-app', AMIGO_HOME: tmpDir() };
    const backend = terminalBackend(env, { runner });
    const ep = backend.open({
      task: '4-x',
      cwd: '/Users/mac/.amigo/state/tasks/4-x',
      argv: [],
      dir: '/Users/mac/.amigo/state/tasks/4-x',
      env,
      placement: { label: '4-x · Remote', ownSpace: true, spaces: ['sp-lead'] },
      machine: 'fake-mac',
      remoteLine: "sh '/Users/mac/.amigo/state/tasks/4-x/tab.sh'; exit",
      remoteArgv: ['node', 'cli.ts'],
    });
    assert.deepEqual(ep, { backend: 'herdr-app', task: '4-x', space: 'fake-mac/sp1', tab: 'fake-mac/tb1', terminal: 'fake-mac/t7' });
    assert.deepEqual(calls[0], ['herdr-app', 'do', 'space.new', '--name', '4-x · Remote', '--tab', '4-x · Remote', '--machine', 'fake-mac', '--folder', '/Users/mac/.amigo/state/tasks/4-x', '--focus', 'false']);
    assert.ok(!calls.some((c) => c.includes('tab.new')), 'never a tab in the lead\'s own space');
    assert.deepEqual(calls.at(-1), ['hc', 'send', '--json', 'fake-mac/t7', "sh '/Users/mac/.amigo/state/tasks/4-x/tab.sh'; exit"]);
    assert.ok(calls.some((c) => c[0] === 'hc' && c[1] === 'label' && c.includes('fake-mac/t7') && c.includes('amigo.task=4-x')));
  });

  it('runs hc through AMIGO_HC: a script through Node, any other file as it is', () => {
    assert.deepEqual(hcInvocation({}), { file: 'hc', pre: [] });
    assert.deepEqual(hcInvocation({ AMIGO_HC: '/x/fake-hc.mjs' }), { file: process.execPath, pre: ['/x/fake-hc.mjs'] });
    assert.deepEqual(hcInvocation({ AMIGO_HC: '/usr/bin/hc2' }), { file: '/usr/bin/hc2', pre: [] });
  });
});

describe('remote crew members: review fixes', () => {
  it('closes a crew member whose tab died on the machine without --force: the machine fails the dead record itself, then the normal landed test runs', async () => {
    const w = world();
    try {
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Dies\nMODE:hold').out);
      const running = await pull(w, id, ['running']);
      // The tab goes away (a closed tab, a reboot): nothing on the machine notices, because a satellite never runs refresh.
      terminalBackend(w.env).close(running.endpoint!);
      const satFile = join(w.satHome, 'state', 'tasks', id, 'task.json');
      const sat = JSON.parse(readFileSync(satFile, 'utf8'));
      writeFileSync(satFile, JSON.stringify({ ...sat, startedAt: new Date(Date.now() - 3_600_000).toISOString() }));
      (await import('node:fs')).rmSync(join(w.satHome, 'state', 'tasks', id, 'heartbeat'), { force: true });
      syncRemote(w.env, Date.now() + 120_000);
      assert.equal(getTask(id, w.env)!.status, 'failed', 'the PC judged it lost');
      assert.equal(JSON.parse(readFileSync(satFile, 'utf8')).status, 'running', 'the machine still says running');
      const closed = cli(w.env, ['close', id]);
      assert.equal(closed.code, 0, closed.err);
      assert.match(closed.out, /Landed: /, 'the landed-work test ran (no --force)');
      assert.equal(getTask(id, w.env)!.status, 'closed');
      assert.equal(JSON.parse(readFileSync(satFile, 'utf8')).status, 'closed');
      // A second dead tab: stop and landed fail the record too, whatever the PC thinks.
      const two = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Dies again\nMODE:hold').out);
      terminalBackend(w.env).close((await pull(w, two, ['running'])).endpoint!);
      const twoFile = join(w.satHome, 'state', 'tasks', two, 'task.json');
      writeFileSync(twoFile, JSON.stringify({ ...JSON.parse(readFileSync(twoFile, 'utf8')), startedAt: new Date(Date.now() - 3_600_000).toISOString() }));
      (await import('node:fs')).rmSync(join(w.satHome, 'state', 'tasks', two, 'heartbeat'), { force: true });
      assert.equal(onMac(w, ['_remote', 'landed', two], {}).code, 0);
      assert.equal(JSON.parse(readFileSync(twoFile, 'utf8')).status, 'failed', 'landed fails the dead record');
      writeFileSync(twoFile, JSON.stringify({ ...JSON.parse(readFileSync(twoFile, 'utf8')), status: 'running' }));
      assert.equal(onMac(w, ['_remote', 'stop', two], {}).code, 0);
      assert.equal(JSON.parse(readFileSync(twoFile, 'utf8')).status, 'failed', 'stop does too');
    } finally {
      release(w);
      cleanup(w.dir);
    }
  });

  it('does not fail a crew member on one failed scan after a long silence, and needs three failed scans in a row measured from the start of the outage', async () => {
    const w = world();
    try {
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Quiet\nMODE:hold').out);
      await pull(w, id, ['running']);
      // The PC was asleep for an hour: the machine last answered then.
      const healthFile = join(w.env.AMIGO_HOME as string, 'state', 'remote', 'fake-mac.json');
      writeFileSync(healthFile, JSON.stringify({ ...JSON.parse(readFileSync(healthFile, 'utf8')), lastOkAt: Date.now() - 3_600_000 }));
      writeFileSync(w.down, '');
      const first = syncRemote(w.env);
      assert.equal(first[0]!.ok, false);
      assert.deepEqual(first[0]!.failed, [], 'the first scan after waking never fails anyone');
      assert.equal(getTask(id, w.env)!.status, 'running');
      const later = Date.now() + REMOTE_UNREACHABLE_MS + 60_000;
      assert.deepEqual(syncRemote(w.env, later)[0]!.failed, [], 'two failed scans are not enough');
      assert.deepEqual(syncRemote(w.env, later)[0]!.failed, [id], 'the third in a row, ten minutes after the outage began, is');
      // An answer in between starts the count again.
      (await import('node:fs')).rmSync(w.down);
      syncRemote(w.env);
      writeFileSync(w.down, '');
      syncRemote(w.env, later * 2);
      syncRemote(w.env, later * 2);
      assert.notEqual(getTask(id, w.env)!.status, 'failed', 'a new outage counts from its own start');
    } finally {
      release(w);
      cleanup(w.dir);
    }
  });

  it('checks a PR head again when the machine reports a new finished turn, even the same head that was refused before', async () => {
    const w = world();
    try {
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Hold\nMODE:hold').out);
      await pull(w, id, ['running']);
      // A commit that is on no branch of origin yet (a fetch that failed a moment ago looks the same).
      writeFileSync(join(w.repo, 'later.txt'), 'later\n');
      git(w.repo, 'add', '.');
      git(w.repo, 'commit', '-q', '-m', 'feat: later');
      const head = git(w.repo, 'rev-parse', 'HEAD').trim();
      const file = join(w.satHome, 'state', 'tasks', id, 'task.json');
      const report = (seen: number) => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'done', summary: `PR ${PR_URL}`, pr: PR_URL, prHead: head, statusSeen: seen }));
      report(10);
      syncRemote(w.env);
      assert.equal(getTask(id, w.env)!.status, 'blocked');
      assert.equal(getTask(id, w.env)!.prHead, undefined);
      // The head reaches origin, and the crew member reports done again with the same head.
      git(w.repo, 'push', '-q', 'origin', `HEAD:refs/heads/${getTask(id, w.env)!.branch}`);
      syncRemote(w.env);
      assert.equal(getTask(id, w.env)!.status, 'blocked', 'an unchanged report is not judged again');
      report(11);
      syncRemote(w.env);
      const t = getTask(id, w.env)!;
      assert.equal(t.status, 'done', t.summary);
      assert.equal(t.prHead, head, 'the same head is accepted now that origin has it');
      assert.equal(t.pr, PR_URL);
    } finally {
      release(w);
      cleanup(w.dir);
    }
  });

  it('keeps local commands off the machine: a task that is not remote never syncs, the export call is short, and wait syncs at most every 15 s', async () => {
    const w = world();
    try {
      assert.equal(cli(w.env, ['add', w.source, '--name', 'local', '--mode', 'direct-PR']).code, 0);
      const local = idFrom(cli(w.env, ['spawn', '--project', 'local'], 'Title: Local\nMODE:hold').out);
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Remote\nMODE:hold').out);
      await pull(w, id, ['running']);
      writeFileSync(w.down, '');
      writeFileSync(w.hcLog, '');
      for (const args of [['send', local, 'hello'], ['status', local], ['control', local, 'interrupt'], ['merge', local], ['close', local]]) cli(w.env, args);
      assert.deepEqual(hcCalls(w), [], 'no command about a local task asked the machine anything');
      cli(w.env, ['status', id]);
      const asked = hcCalls(w) as unknown as { timeout: number }[];
      assert.ok(asked.length >= 1, 'a remote task is asked about');
      assert.ok(asked.every((c) => c.timeout <= 8), `every call of a sync is short: ${asked.map((c) => c.timeout).join(', ')}`);
      // wait's loop: a second sync within 15 s is skipped.
      writeFileSync(w.hcLog, '');
      const throttled = (remote as unknown as { syncRemoteThrottled: (env: NodeJS.ProcessEnv, minMs: number, now: number) => unknown }).syncRemoteThrottled;
      assert.equal(typeof throttled, 'function');
      const t0 = Date.now() + 1_000_000;
      throttled(w.env, 15_000, t0);
      const calls = hcCalls(w).length;
      throttled(w.env, 15_000, t0 + 2_000);
      assert.equal(hcCalls(w).length, calls, 'not again after 2 s');
      throttled(w.env, 15_000, t0 + 16_000);
      assert.ok(hcCalls(w).length > calls, 'again after 16 s');
    } finally {
      release(w);
      cleanup(w.dir);
    }
  });

  it('ignores the exit of an older run: a tab that records its end after a new run began does not fail the new run', async () => {
    const w = world();
    try {
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Race\nMODE:hold\nMODE:fail').out);
      const running = await pull(w, id, ['running']);
      const file = join(w.satHome, 'state', 'tasks', id, 'task.json');
      // A new run has begun on the machine (beginRun bumps runs) while the old session is still ending.
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), runs: 2 }));
      release(w);
      await waitForTabExit(id, w.env);
      await new Promise((r) => setTimeout(r, 500));
      const after = JSON.parse(readFileSync(file, 'utf8'));
      assert.equal(after.status, 'running', after.summary);
      void running;
    } finally {
      release(w);
      cleanup(w.dir);
    }
  });

  it('control exit stays what the PC recorded: the machine records the same stop, so the dying session does not turn it into failed', async () => {
    const w = world();
    try {
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Stop\nMODE:hold\nMODE:fail').out);
      await pull(w, id, ['running']);
      const exit = cli(w.env, ['control', id, 'exit']);
      assert.equal(exit.code, 0, exit.err);
      await waitForTabExit(id, w.env);
      await new Promise((r) => setTimeout(r, 1000));
      const wakesBefore = scan(w.env).length;
      syncRemote(w.env);
      const t = getTask(id, w.env)!;
      assert.equal(t.status, 'blocked', t.summary);
      assert.match(t.summary ?? '', /^Stopped by amigo \(control exit\)/);
      assert.equal(JSON.parse(readFileSync(join(w.satHome, 'state', 'tasks', id, 'task.json'), 'utf8')).status, 'blocked');
      assert.equal(scan(w.env).filter((x) => x.reason.includes(id)).length, 0, `no wake for it (${wakesBefore} before)`);
    } finally {
      release(w);
      cleanup(w.dir);
    }
  });

  it('only checks a commit out on the machine once a branch of origin has it (git branch -r --contains), and refuses otherwise', () => {
    const want = 'c'.repeat(40);
    const w = world({ satSha: 'd'.repeat(40), env: { AMIGO_CODE_SHA: want, FAKE_HC_NO_SHA: '1' } });
    try {
      const refused = cli(w.env, ['spawn', '--project', 'repo'], BRIEF);
      assert.notEqual(refused.code, 0);
      assert.match(refused.err, /is not on origin, so fake-mac cannot run it/);
      const git = hcCalls(w).filter((c) => c.argv[0] === 'git').map((c) => c.argv.slice(3).join(' '));
      assert.ok(git.some((g) => g.startsWith(`branch -r --contains ${want}`)));
      assert.ok(!git.some((g) => g.startsWith('checkout')), 'never checked out');
    } finally {
      cleanup(w.dir);
    }
  });
});

function prState(head: string, branch: string) {
  return {
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    headRefOid: head,
    headRefName: branch,
    baseRefName: 'main',
    baseRefOid: 'b'.repeat(40),
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-11-22T10:00:00Z' }],
  };
}
void appendFileSync;
