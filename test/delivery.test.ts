import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { classifyDone, dodBlock, parseBriefInput, renderBrief } from '../src/delivery.ts';
import { checksNotGreen, parsePrUrl, prLandedFiles, readProducers, requiredChecks, verifyMergeable, type PrView } from '../src/pr.ts';
import { declaredWait, describeStatus, formatStatusLine, openItems, parseStatusLine, readStatus, statusFile } from '../src/status.ts';
import { mergeLocal } from '../src/landing.ts';
import { inboxBody, pendingMessages, writeInbox } from '../src/steer.ts';
import { getTask, type Task } from '../src/tasks.ts';
import { scan } from '../src/watch.ts';
import { addOrigin, branchOf, cleanup, cli, cloneOf, fakeGhEnv, ghCalls, git, githubSource, idFrom, makeHome, makeRepo, releaseHeld, taskFilePath, waitFor } from './helpers.ts';

const BRIEF = "Title: Write the file\n## Intent\nwrite the member output file\n## mate spec\nKeep it to one file.\n";

describe('brief scaffold', () => {
  it('splits the two sections, refusing a missing one, text outside them, a placeholder and an addressed intent', () => {
    assert.deepEqual(parseBriefInput(BRIEF), { title: 'Write the file', intent: 'write the member output file', spec: 'Keep it to one file.' });
    assert.throws(() => parseBriefInput('Title: x\njust do it'), /needs both "## Intent" and "## mate spec"/);
    assert.throws(() => parseBriefInput("Title: x\nstray words\n## Intent\na\n## mate spec\nb"), /text before its sections/);
    assert.throws(() => parseBriefInput("## Intent\n{INTENT}\n## mate spec\nb"), /placeholder/);
    assert.throws(() => parseBriefInput("## Intent\nBoss, fix the footer\n## mate spec\nb"), /without a speaker label or address/);
    assert.equal(parseBriefInput("## Intent\na\n## mate spec\nb\nDelivery contract: mode=direct-PR").contractMode, 'direct-PR');
  });

  it('renders each mode with its contract line, branch, isolation check, inbox and status rules', () => {
    for (const mode of ['no-mistakes', 'direct-PR', 'local-only'] as const) {
      const text = renderBrief({ id: '3-x', project: 'web', mode, branch: 'fix/x', clone: '/home/projects/web', intent: 'the ask', spec: 'the spec', dataDir: '/d/3-x', statusFile: '/s/3-x/status', inboxDir: '/s/3-x/inbox' });
      assert.match(text, new RegExp(`^Delivery contract: mode=${mode}$`, 'm'));
      assert.match(text, /^Build branch: fix\/x$/m);
      assert.match(text, /## Intent\nthe ask\n## mate spec\nthe spec\n# Setup/);
      assert.match(text, /Verify isolation before anything else/);
      assert.match(text, /\/s\/3-x\/inbox/);
      assert.match(text, /report <state> "<one short line>"/);
      assert.match(text, /until <YYYY-MM-DDTHH:MMZ>/);
      assert.doesNotMatch(text, /[–—]/, 'no em or en dashes');
      assert.doesNotMatch(text, /captain|firstmate|first mate|crewmate|ahoy|shipshape|\baye\b/i, 'brand words only');
    }
    assert.match(dodBlock('no-mistakes', 'fix/one'), /NEVER pass `--yes`/);
    assert.match(dodBlock('no-mistakes', 'fix/one'), /done "PR <url> checks green"/);
    assert.match(dodBlock('direct-PR', 'fix/one'), /Do NOT run \/no-mistakes/);
    assert.match(dodBlock('local-only', 'fix/one'), /done "ready in branch fix\/one"/);
  });

  it('reads what a done line claims, per mode', () => {
    const url = 'https://github.com/o/r/pull/12';
    assert.deepEqual(classifyDone('no-mistakes', 'implemented the fix'), { kind: 'handoff' });
    assert.deepEqual(classifyDone('no-mistakes', `PR ${url} checks green`), { kind: 'pr', url });
    assert.deepEqual(classifyDone('direct-PR', `PR ${url}`), { kind: 'pr', url });
    assert.equal(classifyDone('direct-PR', 'opened PR 12').kind, 'unready');
    assert.deepEqual(classifyDone('local-only', 'ready in branch mate/1'), { kind: 'branch' });
  });
});

describe('status protocol', () => {
  it('formats and parses lines, tracks open decisions by key, and reads declared waits', () => {
    assert.equal(formatStatusLine('done', 'all\nset', { at: 5 }), 'done [at=5]: all set');
    assert.throws(() => formatStatusLine('celebrating', 'x'), /Unknown status/);
    assert.deepEqual(parseStatusLine('needs-decision [at=10] [key=nm-1-review]: pick one', 3), { state: 'needs-decision', at: 10, key: 'nm-1-review', text: 'pick one', line: 3 });
    assert.equal(parseStatusLine('blocked [at=soon]: x')?.at, null, 'a stamp that is not digits records no time');
    const events = ['needs-decision [at=1] [key=a]: which?', 'blocked [at=2]: stuck', 'done [at=3]: x', 'resolved [at=4] [key=a]: answered']
      .map((l, i) => parseStatusLine(l, i + 1)!);
    assert.deepEqual(openItems(events).map((e) => e.state), ['blocked'], 'a later done does not close anything; only the keyed resolved does');
    assert.match(describeStatus(events) ?? '', /^done: x \(also open: blocked\)/);
    const wait = declaredWait([parseStatusLine('paused [at=9]: CI running until 2026-11-22T10:30Z', 1)!]);
    assert.equal(wait?.until, Date.parse('2026-11-22T10:30Z'));
  });

  it('report is for crew members; a line appended by hand in UTF-16 is still read', () => {
    const { dir, env } = makeHome();
    try {
      assert.match(cli(env, ['report', 'done', 'x']).err, /report is for crew members/);
      const id = idFrom(cli(env, ['spawn', '--scratch'], 'Title: Scratch\nMODE:hold').out);
      writeFileSync(statusFile(id, env), Buffer.concat([Buffer.from('working [at=1]: one\n'), Buffer.from('﻿paused [at=2]: two\r\n', 'utf16le')]));
      assert.deepEqual(readStatus(id, env).map((e) => e.state), ['working', 'paused']);
      const r = cli({ ...env, MATE_TASK: id }, ['report', 'blocked', '--key', 'k1', 'need', 'help']);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /^reported: blocked \[at=\d+\] \[key=k1\]: need help/);
      const t = getTask(id, env)!;
      assert.equal(t.status, 'blocked');
      assert.equal(t.summary, 'need help');
    } finally {
      releaseHeld(env);
      cleanup(dir);
    }
  });
});

describe('steering inbox and control', () => {
  it('send records numbered messages and rings a live terminal; control interrupts and exits; relaunch needs a note', async () => {
    const { dir, env } = makeHome();
    try {
      const id = idFrom(cli(env, ['spawn', '--scratch'], 'Title: Held\nMODE:hold').out);
      const t = getTask(id, env)!;
      const a = cli(env, ['send', id, 'first', 'message']);
      assert.equal(a.code, 0, a.err);
      assert.match(a.out, /Rang /);
      const b = cli(env, ['send', id, '--resolve-key', 'q1'], 'second\nmessage');
      assert.equal(b.code, 0, b.err);
      assert.match(b.out, /Closed the open item \[q1\]/);
      assert.deepEqual(pendingMessages(id, env).map((m) => [m.name, m.body]), [['001.msg', 'first message'], ['002.msg', 'second\nmessage']]);
      assert.equal(inboxBody('schema=x\nbody-terminator=1\n--\nkeep\n\n'), 'keep\n', 'only the one marked newline goes');
      const input = readFileSync(join(env.MATE_HOME as string, 'state', 'test-terminals', `${t.endpoint!.terminal}.input`), 'utf8');
      assert.equal(input.split('\n').filter((l) => l.startsWith('mate: an instruction is waiting')).length, 2, 'one constant doorbell per message');
      assert.match(readFileSync(statusFile(id, env), 'utf8'), /^resolved \[at=\d+\] \[key=q1\]: answered by mate: second/m);
      // The crew member acknowledges by moving a message into handled/; numbers are never reused.
      renameSync(join(env.MATE_HOME as string, 'state', 'tasks', id, 'inbox', '001.msg'), join(env.MATE_HOME as string, 'state', 'tasks', id, 'inbox', 'handled', '001.msg'));
      cli(env, ['send', id, 'third']);
      assert.deepEqual(pendingMessages(id, env).map((m) => m.name), ['002.msg', '003.msg']);

      assert.equal(cli(env, ['control', id, 'interrupt']).code, 0);
      assert.match(readFileSync(join(env.MATE_HOME as string, 'state', 'test-terminals', `${t.endpoint!.terminal}.input`), 'utf8'), /<interrupt>/);
      assert.match(cli(env, ['control', id, 'dance']).err, /Unknown control verb/);
      assert.match(cli(env, ['control', id, 'relaunch', '--note', 'x']).err, /still running/);
      const exited = cli(env, ['control', id, 'exit']);
      assert.equal(exited.code, 0, exited.err);
      const stopped = await waitFor(id, env, ['blocked']);
      assert.match(stopped.summary ?? '', /Stopped by mate \(control exit\)/);
      assert.match(cli({ ...env, MATE_TASK: id }, ['send', id, 'x']).err, /only mate can send/);
    } finally {
      releaseHeld(env);
      cleanup(dir);
    }
  });
});

describe('queued ring', () => {
  it('mate _ring rings a ready crew member once and removes only the marker that holds its token', () => {
    const { dir, env } = makeHome();
    try {
      const id = idFrom(cli(env, ['spawn', '--scratch'], 'Title: Held\nMODE:hold').out);
      const t = getTask(id, env)!;
      const marker = join(env.MATE_HOME as string, 'state', 'tasks', id, 'ring.pending');
      const input = join(env.MATE_HOME as string, 'state', 'test-terminals', `${t.endpoint!.terminal}.input`);
      writeInbox(id, 'look again', env);
      writeFileSync(marker, `${process.pid} other`);
      const kept = cli(env, ['_ring', id, '--token', 'mine']);
      assert.equal(kept.code, 0, kept.err);
      assert.equal(readFileSync(marker, 'utf8'), `${process.pid} other`, "another worker's marker stays");
      assert.equal(readFileSync(input, 'utf8').split('\n').filter((l) => l.startsWith('mate: an instruction is waiting')).length, 1);
      writeFileSync(marker, `${process.pid} mine`);
      assert.equal(cli(env, ['_ring', id, '--token', 'mine']).code, 0);
      assert.ok(!existsSync(marker), 'its own marker is removed');
      assert.match(readFileSync(join(env.MATE_HOME as string, 'state', 'tasks', id, 'output.log'), 'utf8'), /queued doorbell for the inbox: rang the terminal once its agent was ready/);
    } finally {
      releaseHeld(env);
      cleanup(dir);
    }
  });
});

function prState(head: string, more: Partial<PrView> = {}): PrView {
  return {
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    headRefOid: head,
    headRefName: 'feat/write-the-file', // the branch BRIEF's title makes
    baseRefName: 'main',
    baseRefOid: 'b'.repeat(40),
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-11-22T10:00:00Z' }],
    ...more,
  };
}

describe('merge checks', () => {
  it('judges a check by its current run and reports every failing condition', () => {
    const run = (conclusion: string, startedAt: string) => ({ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion, startedAt });
    assert.deepEqual(checksNotGreen([run('FAILURE', '2026-01-01T00:00:00Z'), run('SUCCESS', '2026-01-01T00:05:00Z')]), [], 'a newer green run supersedes a red one');
    assert.deepEqual(checksNotGreen([run('SUCCESS', '2026-01-01T00:00:00Z'), run('FAILURE', '2026-01-01T00:05:00Z')]), ['ci']);
    assert.deepEqual(checksNotGreen([{ __typename: 'StatusContext', context: 'deploy', state: 'PENDING' }]), ['deploy']);
    const head = 'a'.repeat(40);
    const all = verifyMergeable(prState(head, { isDraft: true, mergeStateStatus: 'DIRTY', mergeable: 'CONFLICTING' }), { names: ['lint'], errors: [] }, { expectedHead: 'b'.repeat(40) });
    assert.equal(all.refusals.length, 5, all.refusals.join('\n'));
    assert.ok(verifyMergeable(prState(head, { mergeable: 'UNKNOWN' }), { names: [], errors: [] }).unknownOnly);
    assert.deepEqual(verifyMergeable(prState(head), { names: ['test'], errors: [] }).refusals, []);
  });
});

describe('required checks', () => {
  const ref = { url: 'https://github.com/example/repo/pull/7', owner: 'example', repo: 'repo', number: 7 };
  const head = 'a'.repeat(40);
  it('only GitHub plan-gated 403 means there are no branch rules; a 404 is unreadable and refuses the merge', () => {
    const { dir, env: base } = makeHome();
    try {
      const env = { ...base, ...fakeGhEnv(dir).env };
      const notFound = requiredChecks(ref, 'main', dir, { ...env, FAKE_GH_RULES_ERR: 'gh: Not Found (HTTP 404)' });
      assert.deepEqual(notFound.errors, ['the branch rules for base branch main could not be read']);
      assert.ok(verifyMergeable(prState(head, { statusCheckRollup: [] }), notFound).refusals.some((r) => /branch rules/.test(r)));
      const gated = requiredChecks(ref, 'main', dir, { ...env, FAKE_GH_RULES_ERR: 'gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)' });
      assert.deepEqual(gated.errors, []);
    } finally {
      cleanup(dir);
    }
  });

  it('a required check bound to an app is satisfied only by a check run from that app', () => {
    const { dir, env: base } = makeHome();
    try {
      const rules = JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'test', integration_id: 15368 }] } }]);
      const env = { ...base, ...fakeGhEnv(dir).env, FAKE_GH_RULES: rules };
      const req = requiredChecks(ref, 'main', dir, env);
      assert.deepEqual(req.bound, [{ context: 'test', appId: 15368 }]);
      const other = readProducers(ref, head, req, dir, { ...env, FAKE_GH_CHECK_RUNS: JSON.stringify({ name: 'test', app: 99, head_sha: head }) });
      assert.deepEqual(verifyMergeable(prState(head), other).unreported, ['test'], 'a same-named run from another app does not count');
      const right = readProducers(ref, head, req, dir, { ...env, FAKE_GH_CHECK_RUNS: JSON.stringify({ name: 'test', app: 15368, head_sha: head }) });
      assert.deepEqual(verifyMergeable(prState(head), right).refusals, []);
      const failed = readProducers(ref, head, req, dir, { ...env, FAKE_GH_CHECK_RUNS: 'fail' });
      assert.ok(verifyMergeable(prState(head), failed).refusals.some((r) => /check runs at head/.test(r)));
    } finally {
      cleanup(dir);
    }
  });
});

describe('direct-PR delivery, merge and cleanup', () => {
  it('gates the PR ready line on a pushed head, merges green work with the head pinned under yolo, then refreshes, fast-forwards live and cleans up', async () => {
    const { dir, env: base } = makeHome();
    const gh = fakeGhEnv(dir);
    const prFile = join(dir, 'pr.json');
    try {
      const repo = makeRepo(join(dir, 'repo'));
      const bare = addOrigin(dir, repo);
      const live = join(dir, 'live');
      git(dir, 'clone', '-q', bare, live);
      const env = { ...base, ...gh.env, FAKE_GH_PR: prFile, FAKE_GH_ORIGIN: bare, MATE_MERGE_RETRY_MS: '50' };
      const source = githubSource(bare);
      assert.equal(cli(env, ['add', source, '--name', 'repo', '--mode', 'direct-PR', '--no-yolo', '--live', live]).code, 0);
      const clone = cloneOf(env, 'repo');

      // A crew member that reports its PR without pushing is refused, and reads blocked with the reason.
      const unpushed = idFrom(cli(env, ['spawn', '--project', 'repo'], 'Title: Unpushed\nMODE:nopush').out);
      const refused = await waitFor(unpushed, env, ['done', 'blocked', 'failed']);
      if (refused.status !== 'blocked') assert.fail(`${unpushed} is ${refused.status}, not blocked: ${refused.summary}\n--- its output.log ---\n${readFileSync(taskFilePath(env, unpushed, 'output.log'), 'utf8').slice(-1500)}`);
      assert.match(refused.summary ?? '', /done refused: your HEAD \w+ exists only in this copy, not on any remote branch/);
      assert.equal(refused.pr, undefined);
      assert.match(cli(env, ['close', unpushed]).err, /has not landed/);
      assert.equal(cli(env, ['close', unpushed, '--force']).code, 0);

      const id = idFrom(cli(env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      assert.equal(done.pr, 'https://github.com/example/repo/pull/7');
      const head = git(clone, 'rev-parse', branchOf(env, id)).trim();
      assert.equal(git(bare, 'rev-parse', branchOf(env, id)).trim(), head, 'the crew member pushed its branch');

      // Red, then green: no merge without yolo or the user, red refused, a waiver only on the user's word.
      writeFileSync(prFile, JSON.stringify(prState(head, { statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-11-22T10:00:00Z' }] })));
      assert.match(cli(env, ['merge', id]).err, /merges only when the user says "merge it"/);
      assert.match(cli(env, ['merge', id, '--approved']).err, /refusing to merge [\s\S]*check 'test' is not green/);
      assert.match(cli(env, ['merge', id, '--allow-red', 'test']).err, /needs a current, explicit instruction from the user/);
      assert.equal(cli(env, ['add', source, '--name', 'repo', '--yolo']).code, 0);
      assert.match(cli(env, ['merge', id, '--approved', '--expected-head', 'f'.repeat(40)]).err, /not the expected f{40}/);
      assert.equal(getTask(id, env)?.merge, undefined, 'nothing was recorded');

      writeFileSync(prFile, JSON.stringify(prState(head)));
      assert.match(cli(env, ['pr-check', id]).out, /open, CI green, mergeable MERGEABLE/);
      // Secret-looking files refuse the merge even on the user's word, and so does a list that cannot be read.
      const files = (...f: [string, string][]) => f.map(([filename, status]) => JSON.stringify({ filename, status })).join('\n');
      const envFile = cli({ ...env, FAKE_GH_PR_FILES: files(['member-output.txt', 'added'], ['.env', 'added']) }, ['merge', id, '--approved']);
      assert.match(envFile.err, /refusing to land .*it adds or changes files that may hold secrets: \.env\. .*not waivable, not even with --approved; the user can still merge by hand on GitHub/);
      assert.match(cli({ ...env, FAKE_GH_PR_FILES: files(['config/credentials.json', 'modified']) }, ['merge', id, '--approved']).err, /may hold secrets: config\/credentials\.json\./);
      // Added lines that look like a secret refuse too (built by concatenation: no literal secret in this repository), in the final diff and in a commit a later one reverts.
      const token = `gh${'p_'}${'a'.repeat(36)}`;
      const patched = (patch: string) => JSON.stringify({ filename: 'notes.txt', status: 'modified', patch });
      const inFinal = cli({ ...env, FAKE_GH_PR_FILES: patched(`@@ -1 +1,2 @@\n a\n+const t = '${token}';`) }, ['merge', id, '--approved']);
      assert.match(inFinal.err, /refusing to land .*lines it adds look like secrets .*: notes\.txt \(GitHub token\)\. .*not waivable, not even with --approved/);
      assert.ok(!inFinal.err.includes(token), 'the secret is never printed');
      const inCommit = JSON.stringify({ ['c'.repeat(40)]: [{ filename: 'old.txt', status: 'added', patch: `@@ -0,0 +1 @@\n+${token}` }], [head]: [{ filename: 'old.txt', status: 'removed' }] });
      assert.match(cli({ ...env, FAKE_GH_PR_FILES: files(['member-output.txt', 'added']), FAKE_GH_PR_COMMITS: inCommit }, ['merge', id, '--approved']).err, /old\.txt \(GitHub token\)/);
      // A PR with a merge commit the clone cannot read (its conflict resolution could hold a secret) refuses: it fails closed.
      assert.match(cli({ ...env, FAKE_GH_PR_MERGES: JSON.stringify([head]) }, ['merge', id, '--approved']).err, /Could not read the merge commits of the PR/);
      // A changed file GitHub sent no patch for (a very large one) cannot be scanned, so it refuses too.
      assert.match(cli({ ...env, FAKE_GH_PR_FILES: JSON.stringify({ filename: 'dump.sql', status: 'added', changes: 9000 }) }, ['merge', id, '--approved']).err, /dump\.sql could not be scanned for secrets/);
      assert.match(cli({ ...env, FAKE_GH_PR_FILES: 'fail' }, ['merge', id, '--approved']).err, /could not read the files and commits of https:\/\/github\.com\/example\/repo\/pull\/7 .*: gh: Server Error/);
      const baseSha = 'b'.repeat(40);
      assert.ok(ghCalls(gh.log).some((c) => c.args.includes(`repos/example/repo/compare/${baseSha}...${head}`)), 'the read is pinned to the base and head commits');
      // Every commit is read, whatever the method (a merge queue picks its own): a .env added and deleted again refuses, though
      // the PR's final files are clean.
      const first = 'c'.repeat(40);
      const history = JSON.stringify({ [first]: [{ filename: 'member-output.txt', status: 'added' }, { filename: '.env', status: 'added' }], [head]: [{ filename: '.env', status: 'removed' }] });
      const viaHistory = { ...env, FAKE_GH_PR_FILES: files(['member-output.txt', 'added']), FAKE_GH_PR_COMMITS: history };
      for (const method of ['squash', 'rebase', 'merge']) {
        assert.match(cli(viaHistory, ['merge', id, '--approved', '--method', method]).err, /its history contains files that may hold secrets, even where a later commit deletes them: \.env\. .*not waivable, not even with --approved/, method);
      }
      assert.match(cli({ ...viaHistory, FAKE_GH_PR_COMMITS: 'fail' }, ['merge', id]).err, /could not read the files and commits of .*pull\/7 .*: gh: Server Error/);
      assert.match(cli({ ...viaHistory, FAKE_GH_PR_COMMITS: JSON.stringify({ [first]: [] }) }, ['merge', id]).err, new RegExp(`the head ${head} is not among the listed commits`));
      const many = Object.fromEntries([...Array.from({ length: 249 }, (_, i) => [i.toString(16).padStart(40, '0'), []]), [head, []]]);
      assert.match(cli({ ...viaHistory, FAKE_GH_PR_COMMITS: JSON.stringify(many) }, ['merge', id]).err, /GitHub lists at most 250 commits/);
      const wide = files(...Array.from({ length: 300 }, (_, i): [string, string] => [`f${i}.txt`, 'added']));
      assert.match(cli({ ...env, FAKE_GH_PR_FILES: wide }, ['merge', id]).err, /GitHub lists at most 300 files/);
      const clean = prLandedFiles(parsePrUrl('https://github.com/example/repo/pull/7'), baseSha, head, dir, { ...viaHistory, FAKE_GH_PR_FILES: files(['a.txt', 'added'], ['b.txt', 'added']), FAKE_GH_PR_COMMITS: JSON.stringify({ [first]: [{ filename: 'a.txt', status: 'added' }, { filename: 'old.key', status: 'removed' }], [head]: [{ filename: 'b.txt', status: 'modified' }] }) });
      assert.deepEqual(clean, { files: ['a.txt', 'b.txt'], touched: ['a.txt', 'b.txt'], history: ['a.txt', 'b.txt'], added: [], unscanned: [], merges: [] }, 'a clean history reads every commit, deletions left out');
      // The PR is read again after the lists: a moved base commit or a retargeted base refuses, as does an unknown base commit.
      assert.match(cli({ ...env, FAKE_GH_AFTER_COMPARE: JSON.stringify({ baseRefOid: 'd'.repeat(40) }) }, ['merge', id]).err, new RegExp(`its base main moved from ${baseSha} to d{40} while its files were read`));
      writeFileSync(prFile, JSON.stringify(prState(head)));
      assert.match(cli({ ...env, FAKE_GH_AFTER_COMPARE: JSON.stringify({ baseRefName: 'release' }) }, ['merge', id]).err, /its base branch changed from main to release while its files were read/);
      writeFileSync(prFile, JSON.stringify(prState(head, { baseRefOid: '' })));
      assert.match(cli(env, ['merge', id]).err, /its base or head commit is unknown/);
      writeFileSync(prFile, JSON.stringify(prState(head)));
      assert.equal(ghCalls(gh.log).find((c) => c.args[1] === 'merge'), undefined, 'gh pr merge never ran');
      assert.equal(getTask(id, env)?.merge, undefined, 'nothing was recorded');
      git(repo, 'checkout', '-q', 'main');
      // An example env file and a removed key are fine.
      const merged = cli({ ...env, FAKE_GH_UNKNOWN_READS: '1', FAKE_GH_PR_FILES: files(['.env.example', 'added'], ['id_rsa', 'removed'], ['member-output.txt', 'added']) }, ['merge', id]);
      assert.equal(merged.code, 0, merged.err);
      assert.match(merged.out, new RegExp(`verified: .* green at head ${head}, and no secret-looking files in it or any of its commits`));
      assert.match(merged.out, /authority: yolo/);
      assert.match(merged.out, /clone: repo: synced/);
      assert.match(merged.out, /live .*: fast-forwarded/);
      assert.match(merged.out, new RegExp(`Closed ${id}\\.`));
      const mergeCall = ghCalls(gh.log).find((c) => c.args[1] === 'merge');
      assert.deepEqual(mergeCall?.args.slice(2), ['https://github.com/example/repo/pull/7', '--squash', '--match-head-commit', head]);
      assert.equal(git(clone, 'rev-parse', 'main').trim(), head, 'the clone was refreshed');
      assert.equal(git(live, 'rev-parse', 'HEAD').trim(), head, 'the live folder was fast-forwarded');
      assert.ok(existsSync(join(live, 'member-output.txt')));
      const t = getTask(id, env)!;
      assert.equal(t.status, 'closed');
      assert.deepEqual([t.merge?.authority, t.merge?.head], ['yolo', head]);
      assert.match(cli(env, ['merge', id]).err, /already merged/);
    } finally {
      cleanup(dir);
    }
  });

  it('a PR merged on GitHub is picked up by pr-check; a dirty live folder is skipped and reported', async () => {
    const { dir, env: base } = makeHome();
    const gh = fakeGhEnv(dir);
    const prFile = join(dir, 'pr.json');
    try {
      const repo = makeRepo(join(dir, 'repo'));
      const bare = addOrigin(dir, repo);
      const live = join(dir, 'live');
      git(dir, 'clone', '-q', bare, live);
      writeFileSync(join(live, 'a.txt'), 'local edit\n');
      const env = { ...base, ...gh.env, FAKE_GH_PR: prFile };
      cli(env, ['add', githubSource(bare), '--name', 'repo', '--mode', 'direct-PR', '--live', live]);
      const id = idFrom(cli(env, ['spawn', '--project', 'repo'], BRIEF).out);
      assert.equal((await waitFor(id, env, ['done', 'blocked', 'failed'])).status, 'done');
      const head = git(cloneOf(env, 'repo'), 'rev-parse', branchOf(env, id)).trim();
      // Someone squash-merges it on GitHub: main gets the same content in a new commit, and the branch is deleted.
      const other = join(dir, 'other');
      git(dir, 'clone', '-q', bare, other);
      git(other, 'merge', '-q', '--squash', `origin/${branchOf(env, id)}`);
      git(other, 'commit', '-q', '-m', 'feat: squashed');
      git(other, 'push', '-q', 'origin', 'main', `:${branchOf(env, id)}`);
      writeFileSync(prFile, JSON.stringify(prState(head, { state: 'MERGED' })));
      const r = cli(env, ['pr-check', id]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /merged/);
      assert.match(r.out, /live .*: skipped: uncommitted changes - needs attention/);
      assert.match(r.out, /Landed: /);
      assert.equal(getTask(id, env)?.merge?.authority, 'forge');
      assert.equal(getTask(id, env)?.status, 'closed');
    } finally {
      cleanup(dir);
    }
  });

  it('the watcher reads a recorded PR: running CI is absorbed, red and green wake once each, a merge on GitHub is landed', async () => {
    const { dir, env: base } = makeHome();
    const gh = fakeGhEnv(dir);
    const prFile = join(dir, 'pr.json');
    try {
      const repo = makeRepo(join(dir, 'repo'));
      const bare = addOrigin(dir, repo);
      const env = { ...base, ...gh.env, FAKE_GH_PR: prFile, MATE_PR_POLL_SECS: '0', MATE_SIGNAL_GRACE_SECS: '0' };
      cli(env, ['add', githubSource(bare), '--name', 'repo', '--mode', 'direct-PR', '--no-yolo']);
      const id = idFrom(cli(env, ['spawn', '--project', 'repo'], BRIEF).out);
      assert.equal((await waitFor(id, env, ['done', 'blocked', 'failed'])).status, 'done');
      const head = git(cloneOf(env, 'repo'), 'rev-parse', branchOf(env, id)).trim();
      // scan runs in this process, so the fake gh it starts inherits this process's environment.
      process.env.FAKE_GH_PR = prFile;
      const prWakes = () => scan(env).filter((w) => w.key === `pr:${id}`).map((w) => w.reason);
      const run = { __typename: 'CheckRun', name: 'test', startedAt: '2026-11-22T10:00:00Z' };
      writeFileSync(prFile, JSON.stringify(prState(head, { statusCheckRollup: [{ ...run, status: 'IN_PROGRESS' }] })));
      assert.deepEqual(prWakes(), [], 'CI still running wakes nobody');
      writeFileSync(prFile, JSON.stringify(prState(head, { statusCheckRollup: [{ ...run, status: 'COMPLETED', conclusion: 'FAILURE' }] })));
      assert.match(prWakes()[0] ?? '', new RegExp(`^check: ${id} PR https://github.com/example/repo/pull/7: open, CI red \\(test\\)`));
      assert.deepEqual(prWakes(), [], 'the same red state wakes once');
      writeFileSync(prFile, JSON.stringify(prState(head)));
      assert.match(prWakes()[0] ?? '', /CI green, mergeable MERGEABLE, .* - ready for the user's "merge it"/);
      assert.deepEqual(prWakes(), []);
      // Merged on GitHub: the watcher records it, runs the after-merge steps and the task is closed once landed.
      git(cloneOf(env, 'repo'), 'push', '-q', 'origin', `${branchOf(env, id)}:main`);
      writeFileSync(prFile, JSON.stringify(prState(head, { state: 'MERGED' })));
      assert.match(prWakes()[0] ?? '', new RegExp(`merged on GitHub\\. .*Closed ${id}\\.`));
      assert.equal(getTask(id, env)?.merge?.authority, 'forge');
      assert.equal(getTask(id, env)?.status, 'closed');
      assert.deepEqual(prWakes(), [], 'a closed task is no longer read');
    } finally {
      delete process.env.FAKE_GH_PR;
      cleanup(dir);
    }
  });
});

describe('local-only landing', () => {
  it('refuses commits that add a secret-looking file, even one deleted again, and lands clean work', () => {
    const { dir, env } = makeHome();
    try {
      const repo = makeRepo(join(dir, 'repo'));
      const main = git(repo, 'rev-parse', 'main').trim();
      const build = (id: string, files: string[], deleteAgain = false): Task => {
        git(repo, 'checkout', '-q', '-b', `fix/${id}`, 'main');
        for (const f of files) {
          mkdirSync(dirname(join(repo, f)), { recursive: true });
          writeFileSync(join(repo, f), 'x\n');
        }
        git(repo, 'add', '-A');
        git(repo, 'commit', '-q', '-m', 'add files');
        if (deleteAgain) {
          git(repo, 'rm', '-q', files[0] as string);
          git(repo, 'commit', '-q', '-m', 'remove it');
        }
        const head = git(repo, 'rev-parse', 'HEAD').trim();
        git(repo, 'checkout', '-q', 'main');
        return { id, project: 'repo', mode: 'local-only', repo, branch: `fix/${id}`, localDoneHead: head } as Task;
      };
      assert.throws(() => mergeLocal(build('1-key', ['notes.txt', 'keys/id_rsa']), env), /refusing to land fix\/1-key: .*may hold secrets: keys\/id_rsa\. .*not waivable, not even with --approved/);
      assert.throws(() => mergeLocal(build('2-env', ['app/.env.local'], true), env), /its history contains files that may hold secrets, even where a later commit deletes them: app\/\.env\.local\./);
      // A replace ref that shows an innocent commit in place of the real one hides nothing: the real objects are read.
      const hidden = build('4-hidden', ['keys/id_rsa']);
      const innocent = build('5-innocent', ['notes.txt']).localDoneHead as string;
      git(repo, 'replace', hidden.localDoneHead as string, innocent);
      assert.match(git(repo, 'log', '--name-only', '--format=', `main..${hidden.localDoneHead}`), /notes\.txt/, 'plain git log is fooled');
      assert.throws(() => mergeLocal(hidden, env), /may hold secrets: keys\/id_rsa\./);
      git(repo, 'replace', '-d', hidden.localDoneHead as string);
      // A grafts file rewrites history too, so it refuses outright.
      writeFileSync(join(repo, '.git', 'info', 'grafts'), '');
      assert.throws(() => mergeLocal(build('6-graft', ['notes.txt']), env), /has a grafts file/);
      rmSync(join(repo, '.git', 'info', 'grafts'));
      assert.equal(git(repo, 'rev-parse', 'main').trim(), main, 'main did not move');
      assert.match(mergeLocal(build('3-clean', ['.env.example', 'src/env.ts']), env), /merged fix\/3-clean into local main/);
    } finally {
      cleanup(dir);
    }
  });
});
