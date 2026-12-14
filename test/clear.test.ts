import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { newChecklist, picked, press, render, type Checklist } from '../src/checklist.ts';
import { transcriptFolder } from '../src/claude.ts';
import { clearItems, leftovers, pickItems, size, type Group } from '../src/clear.ts';
import { holdForBoss } from '../src/holds.ts';
import { markSpawning, nextMemberNumber, type Task } from '../src/tasks.ts';
import { addOrigin, cleanup, cli, idFrom, makeHome, makeRepo, releaseHeld, startBacklog, waitFor } from './helpers.ts';

const old = new Date(Date.now() - 3 * 86_400_000);
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Write a file last changed three days ago. */
function put(file: string, text = 'x'): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  utimesSync(file, old, old);
  return file;
}

/** A home whose Claude folder is a temporary one too. */
function clearHome(): { dir: string; env: NodeJS.ProcessEnv; at: (...p: string[]) => string; claude: string } {
  const { dir, env: base } = makeHome();
  const env: NodeJS.ProcessEnv = { ...base, CLAUDE_CONFIG_DIR: join(dir, 'claude-home') };
  return { dir, env, at: (...p) => join(env.AMIGO_HOME as string, ...p), claude: join(dir, 'claude-home', 'projects') };
}

/** A task's record, brief and scratch folder. */
function task(at: (...p: string[]) => string, id: string, t: Partial<Task>): void {
  put(at('state', 'tasks', id, 'task.json'), JSON.stringify({ id, title: id, project: 'scratch', scratch: true, agent: 'fake', cwd: at('state', 'scratch', id), repo: null, worktree: null, branch: null, baseSha: null, createdAt: old.toISOString(), updatedAt: old.toISOString(), runs: 1, followUps: [], seen: true, status: 'closed', ...t }));
  put(at('data', id, 'brief.md'));
  put(at('state', 'scratch', id, 'out.txt'));
}

const labels = (groups: Group[], name: string): string[] => (groups.find((g) => g.name === name)?.items ?? []).map((i) => i.label).sort();

describe('amigo clear', () => {
  it('offers only what finished work left: never open tasks, what they need, settings or other sessions', () => {
    const { dir, env, at, claude } = clearHome();
    try {
      task(at, '1-old', { sessionId: uuid(1) });
      task(at, '2-open', { status: 'blocked', sessionId: uuid(2), after: '3-base' });
      task(at, '3-base', { sessionId: uuid(3) });
      task(at, '4-survey', { kind: 'survey' });
      put(at('data', '4-survey', 'report.md'));
      for (const f of ['boss.md', 'learnings.md']) put(at('data', f));
      put(at('data', 'mystery', 'x.txt'));
      put(at('state', 'drafts', 'old.md'));
      writeFileSync(at('state', 'drafts', 'new.md'), 'being written');
      const scratchFolder = (id: string): string => join(claude, transcriptFolder(at('state', 'scratch', id)));
      const ran = (cwd: string): string => `{"type":"user","cwd":${JSON.stringify(cwd)}}\n`;
      put(join(scratchFolder('1-old'), `${uuid(1)}.jsonl`));
      put(join(scratchFolder('1-old'), 'memory', 'keep.md'));
      put(join(scratchFolder('2-open'), `${uuid(2)}.jsonl`));
      put(join(scratchFolder('gone-earlier'), `${uuid(5)}.jsonl`), ran(at('state', 'scratch', 'gone-earlier')));
      put(join(claude, transcriptFolder(at('state', 'scratch', 'look-alike')), `${uuid(8)}.jsonl`), ran(at('state-scratch-look-alike'))); // another folder, same transcript name
      put(join(claude, transcriptFolder(at()), `${uuid(6)}.jsonl`)); // amigo's own session
      put(join(claude, 'C--my-project', `${uuid(7)}.jsonl`)); // the Boss's own

      const { groups } = leftovers(env);
      assert.deepEqual(labels(groups, 'tasks'), ['1-old', '4-survey']);
      assert.deepEqual(labels(groups, 'scratch'), ['drafts/old.md', 'scratch/1-old', 'scratch/4-survey']);
      assert.deepEqual(labels(groups, 'reports'), ['4-survey']);
      assert.deepEqual(labels(groups, 'unknown'), ['data/mystery']);
      assert.deepEqual(labels(groups, 'chats'), [scratchFolder('1-old'), scratchFolder('gone-earlier')].map((p) => p.slice(claude.length + 1)).sort());
      assert.deepEqual(groups.filter((g) => g.ticked).map((g) => g.name), ['tasks', 'scratch'], 'chats, reports and unknown folders start unticked');

      const before = cli(env, ['clear', '--dry-run']);
      assert.match(before.out, /tasks: Finished tasks, 2 item\(s\)/);
      assert.equal(cli(env, ['clear']).out, before.out, 'without a terminal it only lists');
      assert.match(cli(env, ['clear', 'tasks']).err, /needs --yes/);
      assert.match(cli(env, ['clear', 'taks', '--yes']).err, /Unknown group "taks"/);
      assert.match(cli(env, ['clear', 'tasks', '--keep', 'nope', '--yes']).err, /no such item/);
      assert.match(cli({ ...env, AMIGO_TASK: '2-open' }, ['clear', 'tasks', '--yes']).err, /only amigo can clear/);
      assert.ok(existsSync(at('state', 'tasks', '1-old')), 'nothing was deleted so far');

      task(at, '5-later', {});
      put(join(scratchFolder('gone-earlier'), `${uuid(9)}.jsonl`), ran(at('state', 'scratch', 'gone-earlier')));
      const done = cli(env, ['clear', 'tasks', 'scratch', 'chats', '--keep', 'scratch/4-survey', '--yes']);
      assert.equal(done.code, 0, done.err);
      assert.match(done.out, /Left alone, new or changed since the listing[^]*tasks: 5-later/);
      assert.equal(readdirSync(scratchFolder('gone-earlier')).length, 2, 'a folder that got another chat since is not what he saw');
      assert.match(cli(env, ['clear', 'tasks', '--yes']).err, /List first/, 'a listing is good for one clear');
      assert.deepEqual(readdirSync(at('state', 'tasks')).sort(), ['2-open', '3-base', '5-later'], 'a task that finished after the listing was not on it');
      assert.deepEqual(readdirSync(at('data', '4-survey')), ['report.md'], 'a report outlives its task');
      assert.deepEqual(labels(leftovers(env).groups, 'reports'), ['4-survey'], 'and is still offered as a report');
      assert.ok(!existsSync(at('data', '1-old')) && existsSync(at('data', '2-open', 'brief.md')) && existsSync(at('data', 'boss.md')) && existsSync(at('config', 'config.json')));
      assert.deepEqual(readdirSync(at('state', 'scratch')).sort(), ['2-open', '3-base', '4-survey', '5-later']);
      assert.deepEqual(readdirSync(scratchFolder('1-old')), ['memory'], 'only sessions go');
      for (const f of [join(scratchFolder('2-open'), `${uuid(2)}.jsonl`), join(claude, 'C--my-project', `${uuid(7)}.jsonl`), join(claude, transcriptFolder(at()), `${uuid(6)}.jsonl`)]) assert.ok(existsSync(f), f);
      assert.equal(cli(env, ['clear', '--dry-run']).code, 0);
      assert.equal(cli(env, ['clear', 'tasks', '--yes']).code, 0);
      assert.equal(nextMemberNumber(env), 6, 'numbers keep counting up after the highest was cleared');
    } finally {
      cleanup(dir);
    }
  });

  it('judges a task again when it is removed', () => {
    const { dir, env, at } = clearHome();
    try {
      task(at, '1-old', {});
      const chosen = pickItems(leftovers(env).groups, ['tasks'], []);
      task(at, '2-next', { status: 'queued', after: '1-old' });
      const r = clearItems(chosen);
      assert.equal(r.ok, false);
      assert.match(r.text, /1-old: it is in use again/);
      assert.ok(existsSync(at('data', '1-old', 'brief.md')));
    } finally {
      cleanup(dir);
    }
  });

  it('leaves a crew member being set up, the task it follows, and a task whose backlog item is open', () => {
    const { dir, env, at } = clearHome();
    try {
      task(at, '1-parent', {});
      task(at, 'db-call', {});
      put(at('data', '2-starting', 'brief.md'));
      put(at('state', 'scratch', '2-starting', 'out.txt'));
      mkdirSync(at('state', 'scratch', 'just-made'));
      const before = leftovers(env).groups;
      assert.deepEqual(labels(before, 'unknown'), ['data/2-starting', 'scratch/2-starting'], 'an empty new folder is not old');
      mkdirSync(at('state', 'tasks', '2-starting'), { recursive: true });
      markSpawning('2-starting', { project: null, repo: null, branch: null, started: null, after: '1-parent' }, env);
      startBacklog(env);
      holdForBoss('db-call', { reason: 'a or b?', title: 'db call' }, env);
      const now = leftovers(env).groups;
      assert.deepEqual([labels(now, 'tasks'), labels(now, 'unknown')], [[], []]);
      const r = clearItems(before.flatMap((g) => g.items.map((item) => ({ group: g.name, item }))));
      assert.match(r.text, /^Cleared 0 item\(s\)/, 'nor does an earlier listing get to delete them');
      for (const p of [at('data', '2-starting', 'brief.md'), at('state', 'scratch', '2-starting', 'out.txt'), at('data', '1-parent', 'brief.md'), at('data', 'db-call', 'brief.md')]) assert.ok(existsSync(p), p);
    } finally {
      cleanup(dir);
    }
  });

  it('removes an idle worktree, and leaves a leased one and a dirty one', async () => {
    const { dir, env } = clearHome();
    try {
      assert.equal(cli(env, ['add', addOrigin(dir, makeRepo(join(dir, 'repo'))), '--name', 'repo']).code, 0);
      const id = idFrom(cli(env, ['spawn', '--project', 'repo'], 'MODE:hold MODE:nocommit').out);
      await waitFor(id, env, ['running']);
      assert.deepEqual(labels(leftovers(env).groups, 'worktrees'), [], 'leased to a running task');
      releaseHeld(env);
      await waitFor(id, env, ['done']);
      const path = (JSON.parse(readFileSync(join(env.AMIGO_HOME as string, 'state', 'tasks', id, 'task.json'), 'utf8')) as Task).worktree as string;
      assert.equal(cli(env, ['close', id, '--force']).code, 0);
      const found = leftovers(env);
      assert.deepEqual(labels(found.groups, 'worktrees'), ['repo']);
      put(join(path, 'unsaved.txt'));
      const now = leftovers(env);
      assert.deepEqual(labels(now.groups, 'worktrees'), []);
      assert.match(now.notes.join(), /Kept a worktree of repo: .*dirty/);
      assert.match(clearItems(pickItems(found.groups, ['worktrees'], [])).text, /repo: treehouse did not remove it: .*dirty/, 'it turned dirty after it was listed');
      assert.ok(existsSync(path));
      rmSync(join(path, 'unsaved.txt'));
      assert.match(cli(env, ['clear', 'worktrees', '--yes']).err, /List first/);
      cli(env, ['clear', '--dry-run']);
      assert.match(cli(env, ['clear', 'worktrees', '--yes']).out, /Cleared 1 item\(s\), 1\.5 MB/);
      assert.ok(!existsSync(path));
      const again = idFrom(cli(env, ['spawn', '--project', 'repo'], 'MODE:nocommit').out);
      await waitFor(again, env, ['done']);
    } finally {
      cleanup(dir);
    }
  });
});

describe('the clear checklist', () => {
  const item = (label: string, bytes = 1024) => ({ label, bytes, at: Date.now(), remove: () => {} });
  const groups: Group[] = [
    { name: 'tasks', title: 'Finished tasks', note: 'n', ticked: true, items: [item('a'), item('b')] },
    { name: 'chats', title: 'Chats', note: 'n', ticked: false, items: [item('c')] },
  ];
  const keys = (c: Checklist, ...names: string[]): Checklist => names.reduce(press, c);
  const names = (c: Checklist): string[] => picked(c).map((p) => p.item.label);

  it('ticks whole groups and single items', () => {
    const c = newChecklist(groups);
    assert.deepEqual(names(c), ['a', 'b']);
    assert.deepEqual(names(keys(c, 'space')), []);
    assert.deepEqual(names(keys(c, 'down', 'space')), ['a', 'b', 'c']);
    const one = keys(c, 'right', 'down', 'space');
    assert.deepEqual(names(one), ['b']);
    assert.match(render(one, 100, 24)[1] ?? '', /^ {2}\[-\] Finished tasks/, 'a partly ticked group says so');
    assert.deepEqual(names(keys(one, 'left', 'space')), ['a', 'b'], 'a partly ticked group is ticked whole');
    assert.equal(keys(c, 'up').cursor, 1, 'up from the top wraps');
    assert.equal(keys(c, 'return').end, 'go');
    assert.equal(keys(c, 'q').end, 'quit');
  });

  it('fits a small screen and keeps the cursor in view', () => {
    const many = newChecklist([{ ...groups[0]!, items: Array.from({ length: 80 }, (_, i) => item(`item-${i}-${'x'.repeat(200)}`)) }]);
    const lines = render(keys(many, 'right', ...Array(60).fill('down')), 60, 20);
    assert.ok(lines.length <= 20 && lines.every((l) => l.length < 60));
    assert.ok(lines.some((l) => l.startsWith('>') && l.includes('item-59-')));
  });

  it('prints sizes people can read', () => {
    assert.deepEqual([0, 900, 1536, 35 * 1024 ** 2, 1.25 * 1024 ** 3].map(size), ['0 B', '900 B', '1.5 KB', '35 MB', '1.3 GB']);
  });
});
