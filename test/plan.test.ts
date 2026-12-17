import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { decodeReason, encodeReason, listItems, notDispatchable, parseList, toonCells, versionAtLeast, type BacklogItem } from '../src/backlog.ts';
import { laneVerdict, type Vitals } from '../src/capacity.ts';
import { validateConfig } from '../src/config.ts';
import { resolveDispatch } from '../src/dispatch.ts';
import { notify } from '../src/notify.ts';
import { scan } from '../src/watch.ts';
import { validateLaneCapacity, validateProjectCapacity } from '../src/settings.ts';
import { answerUser, holdForUser } from '../src/holds.ts';
import { resolveExecutable } from '../src/command.ts';
import { getTask, type Task } from '../src/tasks.ts';
import { addOrigin, cleanEnv, cleanup, cli, cloneOf, git, idFrom, makeHome, makeRepo, releaseHeld, startBacklog, tmpDir, waitFor } from './helpers.ts';

const home = (env: NodeJS.ProcessEnv): string => env.MATE_HOME as string;

function project(dir: string, env: NodeJS.ProcessEnv, mode?: string): { bare: string; clone: string } {
  const repo = makeRepo(join(dir, 'repo'));
  const bare = addOrigin(dir, repo);
  const added = cli(env, ['add', bare, '--name', 'repo', ...(mode ? ['--mode', mode] : [])]);
  assert.equal(added.code, 0, added.err);
  return { bare, clone: cloneOf(env, 'repo') };
}

const item = (env: NodeJS.ProcessEnv, id: string): BacklogItem | undefined => listItems(env).find((i) => i.id === id);

describe('backlog plumbing', () => {
  it('reads tasks-axi list output, quoted cells and all', () => {
    const out = [
      'count: 3',
      'tasks[3]{id,state,kind,repo,title,hold_kind,hold_reason,hold_until,blocked_by,closed,body}:',
      '  1-fix,in_flight,build,demo,fix footer,"-","-","-",none,"-",""',
      '  2-look,queued,survey,demo,look at x,captain,"user: a, or b",2026-12-01,"1-fix,3-x","-","user hold set: x\\nline \\"q\\", comma"',
      '  3-x,done,build,"-","title, with \\"quotes\\"","-","-","-",none,2026-11-22,""',
      'help[1]:',
    ].join('\n');
    const [a, b, c] = parseList(out);
    assert.deepEqual([a?.id, a?.state, a?.holdKind, a?.blockedBy, a?.body], ['1-fix', 'in_flight', null, [], '']);
    assert.deepEqual([b?.holdReason, b?.holdUntil, b?.blockedBy, b?.body], ['user: a, or b', '2026-12-01', ['1-fix', '3-x'], 'user hold set: x\nline "q", comma']);
    assert.deepEqual([c?.title, c?.repo, c?.closed], ['title, with "quotes"', null, '2026-11-22']);
    assert.deepEqual(toonCells('a,"b,c",,d'), ['a', 'b,c', '', 'd']);
  });

  it('encodes a hold reason tasks-axi would refuse, and decodes it back', () => {
    assert.equal(encodeReason('plain reason'), 'plain reason');
    const enc = encodeReason('pick (a) or (b)\nsecond line');
    assert.match(enc, /^mate-hold-v1:[A-Za-z0-9+/=]+$/);
    assert.equal(decodeReason(enc), 'pick (a) or (b)\nsecond line');
    assert.equal(decodeReason('mate-hold-v1:not base64!'), 'mate-hold-v1:not base64!');
  });

  it('compares versions and judges what is dispatchable', () => {
    assert.ok(versionAtLeast('0.2.6', '0.2.6') && versionAtLeast('0.2.10', '0.2.6') && versionAtLeast('1.0.0', '0.2.6'));
    assert.ok(!versionAtLeast('0.2.5', '0.2.6'));
    const base = { kind: 'build', repo: 'r', title: 't', blockedBy: [], holdKind: null, holdReason: null, holdUntil: null, closed: null, body: '' };
    const all: BacklogItem[] = [
      { ...base, id: 'a', state: 'queued' },
      { ...base, id: 'b', state: 'queued', blockedBy: ['a'] },
      { ...base, id: 'c', state: 'queued', holdKind: 'captain', holdReason: 'a or b?' },
      { ...base, id: 'd', state: 'queued', holdKind: 'parked', holdReason: 'later', holdUntil: '2026-01-01' },
      { ...base, id: 'e', state: 'done' },
    ];
    const why = (id: string) => notDispatchable(all.find((i) => i.id === id) as BacklogItem, all, '2026-06-01');
    assert.equal(why('a'), null);
    assert.match(why('b') ?? '', /blocked by a/);
    assert.match(why('c') ?? '', /held for the user: a or b\?/);
    assert.equal(why('d'), null, 'a hold whose date has passed no longer stops dispatch');
    assert.match(why('e') ?? '', /Done/);
  });
});

/** Change config.json in the home. */
const setConfig = (env: NodeJS.ProcessEnv, change: Record<string, unknown>): void => {
  const file = join(home(env), 'config', 'config.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...change }));
};

describe('capacity settings', () => {
  const lanes = (v: unknown) => validateLaneCapacity(v, 'laneCapacity');

  it('validates laneCapacity strictly', () => {
    assert.deepEqual(lanes({ cap: 12, minAvailGb: 5, admitSpawns: true }), { cap: 12, minAvailGb: 5, reserveFlags: [], admitSpawns: true });
    assert.equal(lanes({ cap: 'auto', maxLanes: 16 }).maxLanes, 16);
    assert.throws(() => lanes({}), /laneCapacity\.cap must be a whole number or "auto"/);
    assert.throws(() => lanes({ cap: 4, maxLanes: 3 }), /maxLanes only goes with "cap": "auto"/);
    assert.throws(() => lanes({ cap: 4, minDiskGb: '1' }), /minDiskGb must be a number/);
    assert.throws(() => lanes({ cap: 4, pressureFile: 'x' }), /unknown field "pressureFile"/);
    assert.throws(() => lanes({ cap: 4, reserveFlags: [{ path: 'relative/path' }] }), /absolute or ~\/ path/);
  });

  it('validates projectCapacity', () => {
    assert.deepEqual(validateProjectCapacity({ 'my project': 2 }, 'projectCapacity'), { 'my project': 2 });
    assert.throws(() => validateProjectCapacity({ repo: 0 }, 'projectCapacity'), /projectCapacity\.repo must be a whole number, 1 or more/);
  });

  it('judges a fixed cap and an auto budget', () => {
    const v: Vitals = { availMb: 32_000, totalMb: 64_000, cores: 8, load1: 1, load5: 1, diskFreeMb: 200_000 };
    const lane = (status: Task['status'], startedAt?: string) => ({ status, startedAt }) as Task;
    const fixed = validateLaneCapacity({ cap: 2 }, 'x');
    assert.deepEqual(laneVerdict(fixed, [lane('running')], v), { admit: true, freeLanes: 1, reasons: [] });
    assert.match(laneVerdict(fixed, [lane('running'), lane('done'), lane('queued')], v).reasons.join(), /full: 2 of 2/);
    assert.match(laneVerdict(fixed, [], { ...v, load1: 9 }).reasons.join(), /cpu/);
    assert.match(laneVerdict(fixed, [], { ...v, diskFreeMb: 1000 }).reasons.join(), /disk/);

    const auto = validateLaneCapacity({ cap: 'auto' }, 'x');
    // memory: (32000 - 6400 kept) / 2048 = 12; cpu: 8 * 0.85 - 1 = 5; disk: (200000 - 10240) / 3072 = 61 -> 5 open
    assert.deepEqual(laneVerdict(auto, [], v), { admit: true, freeLanes: 5, reasons: [] });
    const now = Date.now();
    assert.equal(laneVerdict(auto, [lane('running', new Date(now - 1000).toISOString())], v, now).freeLanes, 4, 'a young lane reserves a full lane');
    assert.match(laneVerdict(auto, [], { ...v, availMb: 7000 }).reasons.join(), /memory: no room/);
    assert.equal(laneVerdict(validateLaneCapacity({ cap: 'auto', maxLanes: 1 }, 'x'), [lane('running')], v).admit, false);
    assert.match(laneVerdict(auto, [], { ...v, availMb: null }).reasons.join(), /memory: unmeasurable/);
  });
});

const agents = { fake: { member: ['x', '{prompt}'] }, codex: { member: ['codex', '{prompt}'] } };

/** Four categories on the fake agent, and codex as a second choice for hard work. */
const categories = {
  simple: { when: 'mechanical work', use: [{ agent: 'fake', model: 'small', effort: 'low' }] },
  normal: { when: 'a specified build', use: [{ agent: 'fake', model: 'mid', effort: 'medium', bestFor: 'most builds' }] },
  hard: { when: 'an unknown cause', use: [{ agent: 'codex', model: 'sol', effort: 'high' }, { agent: 'fake', model: 'big', effort: 'xhigh' }] },
  premium: { when: 'the hardest work', use: [{ agent: 'fake', model: 'top', effort: 'max' }] },
};

describe('config.json settings', () => {
  it('refuses what it does not know or cannot use, naming the field', () => {
    const c = validateConfig({ agents, ENABLE_NOTIFICATIONS: true, ntfyTopic: 'my-topic', lead: { agent: 'fake', model: 'opus', effort: 'medium' }, categories });
    assert.deepEqual([c.ENABLE_NOTIFICATIONS, c.ntfyTopic, c.lead, c.categories], [true, 'my-topic', { agent: 'fake', model: 'opus', effort: 'medium' }, categories]);
    assert.deepEqual(validateConfig(c), c, 'what is read can be saved and read again unchanged');
    assert.equal(validateConfig({ agents }).ENABLE_NOTIFICATIONS, false, 'off unless it is turned on');
    assert.throws(() => validateConfig({ agents, enable_notifications: true }), /unknown setting "enable_notifications"/);
    assert.throws(() => validateConfig({ agents, ENABLE_NOTIFICATIONS: 'true' }), /"ENABLE_NOTIFICATIONS" must be true or false/);
    assert.doesNotThrow(() => validateConfig({ agents, checkTimeoutMin: 10 }), 'an older mate wrote this one itself');
    assert.throws(() => validateConfig({ agents: { fake: agents.fake }, categories }), /categories\.hard\.use\[0\]\.agent "codex" is not in "agents"/);
    assert.throws(() => validateConfig({ agents, lead: { agent: 'nope' } }), /lead\.agent "nope" is not in "agents"/);
    assert.throws(() => validateConfig({ agents, categories: { simple: categories.simple } }), /categories\.normal is missing/);
    assert.throws(() => validateConfig({ agents, categories: { ...categories, hard: { when: 'x', use: [] } } }), /categories\.hard\.use must be a list with at least one model/);
    assert.throws(() => validateConfig({ agents, categories: { ...categories, hard: { when: 'x', use: [{ agent: 'a', effort: 'huge' }] } } }), /categories\.hard\.use\[0\]\.effort must be one of/);
    assert.throws(() => validateConfig({ agents, ntfyTopic: 'https://ntfy.sh/secret-name' }), (e: Error) => /ntfyTopic must be an ntfy topic name/.test(e.message) && !e.message.includes('secret-name'));
  });

  it('a broken file refuses a command before it acts, wakes mate once, and never shows the topic', async () => {
    const { dir, env } = makeHome();
    try {
      const id = idFrom(cli(env, ['spawn', '--scratch'], 'note').out);
      await waitFor(id, env, ['done']);
      writeFileSync(join(home(env), 'config', 'config.json'), '{ "ntfyTopic": SECRETTOPIC }');
      const closed = cli(env, ['close', id]);
      assert.equal(closed.code, 1);
      assert.match(closed.err, /config\.json is not valid JSON/);
      assert.doesNotMatch(closed.err, /SECRET/);
      assert.equal(getTask(id, env)?.status, 'done', 'nothing was closed');
      assert.equal(cli(env, ['help']).code, 0);
      const about = () => scan(env).filter((w) => w.key === 'config').length;
      assert.deepEqual([about(), about()], [1, 0]);
    } finally {
      cleanup(dir);
    }
  });

  it('reports a settings file that config.json replaced instead of ignoring it', () => {
    const { dir, env } = makeHome();
    try {
      writeFileSync(join(home(env), 'config', 'crew-dispatch.json'), '{}');
      assert.match(cli(env, ['spawn', '--scratch'], 'x').err, /crew-dispatch\.json is no longer read: move its settings to "categories"/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('dispatch categories', () => {
  const config = validateConfig({ agents, categories });

  it('resolves a category to its first available model, and lets explicit flags win', () => {
    assert.deepEqual(resolveDispatch({ category: 'simple' }, config), { category: 'simple', agent: 'fake', model: 'small', effort: 'low' });
    assert.equal(resolveDispatch({ category: 'hard' }, config).agent, 'codex');
    assert.equal(resolveDispatch({ category: 'hard', model: 'big' }, config).agent, 'fake', 'a model name alone is enough');
    assert.deepEqual(resolveDispatch({ category: 'hard', agent: 'fake' }, config), { category: 'hard', agent: 'fake', model: 'big', effort: 'xhigh' });
    assert.equal(resolveDispatch({ category: 'simple', effort: 'high' }, config).effort, 'high');
    assert.deepEqual(resolveDispatch({ category: 'simple', agent: 'fake', model: 'other' }, config), { category: 'simple', agent: 'fake', model: 'other' });
    assert.throws(() => resolveDispatch({ category: 'simple', agent: 'codex' }, config), /Category "simple" has no codex model/);
    const two = validateConfig({ agents, categories: { ...categories, hard: { when: 'x', use: [{ agent: 'fake', model: 'opus' }, { agent: 'fake', model: 'sonnet' }] } } });
    assert.equal(resolveDispatch({ category: 'hard', model: 'sonnet' }, two).model, 'sonnet');
    assert.throws(() => resolveDispatch({ category: 'hard', agent: 'fake' }, two), /has several of those: fake:opus \| fake:sonnet/, 'never quietly the first');
    assert.throws(() => resolveDispatch({ category: 'huge' }, config), /Unknown category "huge"/);
  });

  it('keeps max for the user: his word, or a category that declares it', () => {
    assert.equal(resolveDispatch({ category: 'premium' }, config).effort, 'max');
    assert.throws(() => resolveDispatch({ category: 'simple', effort: 'max' }, config), /--effort max needs the user/);
    assert.throws(() => resolveDispatch({ agent: 'fake', effort: 'max' }, config), /--effort max needs the user/);
    assert.equal(resolveDispatch({ agent: 'fake', effort: 'max', approvedMax: true }, config).effort, 'max');
  });

  it('an edited model changes the next launch, for crew members and for mate itself', () => {
    const { dir, env } = makeHome();
    try {
      const claude = join(dir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
      const agents = { claude: { lead: [claude, '{prompt}'], member: [claude, '{prompt}'] } };
      const on = (model: string, effort: string) => Object.fromEntries(Object.entries(categories).map(([k, c]) => [k, { when: c.when, use: [{ agent: 'claude', model, effort }] }]));
      setConfig(env, { agents, categories: on('haiku', 'medium'), lead: { agent: 'claude', model: 'opus', effort: 'medium' } });
      const spawn = () => cli(env, ['spawn', '--scratch', '--category', 'simple', '--dry-run'], 'do it').out;
      assert.match(spawn(), /--model haiku --effort medium --name mate-/);
      assert.match(cli(env, ['--dry-run']).out, /--model opus --effort medium --name mate /);
      setConfig(env, { categories: on('sonnet', 'high'), lead: { agent: 'claude', model: 'fable' } });
      assert.match(spawn(), /--model sonnet --effort high --name mate-/);
      assert.match(cli(env, ['--dry-run']).out, /--model fable --name mate /);
      assert.match(cli(env, ['spawn', '--scratch'], 'do it').err, /Name the task's category/);
      const listed = cli(env, ['dispatch']).out;
      assert.match(listed, /simple: mechanical work\n {4}- claude:sonnet effort=high/);
    } finally {
      cleanup(dir);
    }
  });

  it('a task records its category and status shows it', async () => {
    const { dir, env } = makeHome();
    try {
      setConfig(env, { agents: { ...JSON.parse(readFileSync(join(home(env), 'config', 'config.json'), 'utf8')).agents, codex: agents.codex }, categories });
      const id = idFrom(cli(env, ['spawn', '--scratch', '--category', 'normal'], 'note').out);
      await waitFor(id, env, ['done']);
      assert.equal(getTask(id, env)?.category, 'normal');
      assert.match(cli(env, ['status', id]).out, /agent: {3}fake normal mid medium/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('phone notifications', () => {
  it('sends only while the switch is on, and never shows the topic', async () => {
    const { dir, env: base } = makeHome();
    const got: { url?: string; title?: string; body: string }[] = [];
    let answer = 200;
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        got.push({ url: req.url, title: req.headers.title as string, body });
        res.writeHead(answer).end();
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const env = { ...base, MATE_NTFY_SERVER: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, NTFY_TOPIC: 'from-env' };
    try {
      assert.match(await notify('failed', 'x', env), /Notifications are off/);
      assert.equal(got.length, 0);
      setConfig(env, { ENABLE_NOTIFICATIONS: true });
      await notify('failed', 'The footer fix failed', env);
      setConfig(env, { ntfyTopic: 'secret-topic' });
      const said = await notify('pr', 'Footer fix waits:\n https://example.com/pull/1', env);
      assert.deepEqual(got, [
        { url: '/from-env', title: 'mate: failed or stuck', body: 'The footer fix failed' },
        { url: '/secret-topic', title: 'mate: PR waiting for your yes', body: 'Footer fix waits: https://example.com/pull/1' },
      ]);
      assert.doesNotMatch(said, /secret-topic/);
      await assert.rejects(notify('gossip', 'x', env), /notify needs a kind: decision, failed, pr/);
      await assert.rejects(notify('pr', ' ', env), /needs a message/);
      answer = 500;
      await assert.rejects(notify('pr', 'x', env), (e: Error) => /was not sent: .* answered 500/.test(e.message) && !e.message.includes('secret-topic'));
      setConfig(env, { ntfyTopic: '' });
      await assert.rejects(notify('pr', 'x', { ...env, NTFY_TOPIC: '' }), /no topic/);
      const crew = cli({ ...env, MATE_TASK: '1-x' }, ['notify', 'pr', 'x']);
      assert.equal(crew.code, 1);
      assert.match(crew.err, /only mate can notify/);
    } finally {
      server.closeAllConnections();
      server.close();
      cleanup(dir);
    }
  });
});

describe('backlog transitions', () => {
  it('a home without data/backlog.md keeps no backlog: spawn and close move nothing', async () => {
    const { dir, env } = makeHome();
    try {
      const id = idFrom(cli(env, ['spawn', '--scratch'], 'note').out);
      await waitFor(id, env, ['done']);
      assert.ok(!getTask(id, env)?.backlogItem);
      assert.equal(cli(env, ['close', id]).code, 0);
      assert.ok(!existsSync(join(home(env), 'data', 'backlog.md')));
    } finally {
      cleanup(dir);
    }
  });

  it('spawn adds and starts the item; close moves it to Done with what it delivered', async () => {
    const { dir, env } = makeHome();
    try {
      project(dir, env, 'local-only');
      startBacklog(env);
      const id = idFrom(cli(env, ['spawn', '--project', 'repo'], 'Title: fix it\nMODE:hold').out);
      await waitFor(id, env, ['running']);
      assert.deepEqual([item(env, id)?.state, item(env, id)?.kind, item(env, id)?.repo], ['in_flight', 'build', 'repo']);
      releaseHeld(env);
      await waitFor(id, env, ['done']);
      assert.match(cli(env, ['close', id]).err, /its work has not landed/, 'unlanded work is not torn down');
      assert.equal(item(env, id)?.state, 'in_flight');
      // The merge lands the branch and its cleanup closes the task, which moves the item.
      const merged = cli(env, ['merge', id, '--approved']);
      assert.equal(merged.code, 0, merged.err);
      assert.match(merged.out, new RegExp(`Backlog: ${id} is Done`));
      assert.equal(item(env, id)?.state, 'done');
      assert.match(item(env, id)?.body ?? '', /committed [0-9a-f]{12} on feat\/fix-it/);
    } finally {
      cleanup(dir);
    }
  });

  it('spawn --task dispatches a queued item and refuses a held or blocked one', async () => {
    const { dir, env } = makeHome();
    try {
      project(dir, env);
      startBacklog(env);
      assert.equal(cli(env, ['backlog', 'add', 'readme-fix', 'fix the readme', '--kind', 'build', '--repo', 'repo']).code, 0);
      assert.equal(cli(env, ['backlog', 'add', 'later-one', 'later', '--kind', 'build', '--repo', 'repo', '--blocked-by', 'readme-fix']).code, 0);
      assert.match(cli(env, ['backlog', 'add', 'x', 'y', '--start']).err, /add --start would put an item In flight/);
      assert.match(cli(env, ['backlog', 'list', '--file', 'other.md']).err, /drop --file/);
      assert.match(cli(env, ['spawn', '--task', 'later-one'], 'go').err, /cannot be dispatched: it is blocked by readme-fix/);
      const held = cli(env, ['hold', 'readme-fix', '--reason', 'which readme (old or new)?']);
      assert.equal(held.code, 0, held.err);
      assert.match(cli(env, ['spawn', '--task', 'readme-fix'], 'go').err, /held for the user: which readme \(old or new\)\?/);
      const listed = cli(env, ['backlog', 'list', '--fields', 'hold_reason']);
      assert.match(listed.out, /"which readme \(old or new\)\?"/, 'the list shows the decoded reason');
      assert.equal(cli(env, ['answer', 'readme-fix', '--release', 'the new one']).code, 0);
      const spawned = cli(env, ['spawn', '--task', 'readme-fix'], 'MODE:nocommit go');
      assert.equal(spawned.code, 0, spawned.err);
      assert.equal(idFrom(spawned.out), 'readme-fix');
      assert.match(spawned.out, /"fix the readme"/);
      await waitFor('readme-fix', env, ['done']);
      assert.equal(item(env, 'readme-fix')?.state, 'in_flight');
      assert.match(cli(env, ['spawn', '--task', 'readme-fix'], 'again').err, /already In flight/);
      assert.equal(cli(env, ['close', 'readme-fix', '--force']).code, 0);
      assert.equal(item(env, 'readme-fix')?.state, 'done');
      assert.match(item(env, 'readme-fix')?.body ?? '', /discarded/);
      assert.equal(notDispatchable(item(env, 'later-one') as BacklogItem, listItems(env)), null, 'its dependant is ready now');
    } finally {
      cleanup(dir);
    }
  });

  it('a close whose backlog half fails says so loudly and is replayed later', async () => {
    const { dir, env } = makeHome();
    try {
      startBacklog(env);
      const id = idFrom(cli(env, ['spawn', '--scratch'], 'note').out);
      await waitFor(id, env, ['done']);
      const closed = cli({ ...env, FAKE_TASKS_AXI_FAIL: 'done' }, ['close', id]);
      assert.equal(closed.code, 0, closed.err);
      assert.match(closed.out, new RegExp(`FAILED to update the backlog item ${id}: .*fake failure of done.*retried`));
      assert.equal(item(env, id)?.state, 'in_flight');
      const next = idFrom(cli(env, ['spawn', '--scratch'], 'note').out);
      assert.equal(item(env, id)?.state, 'done', 'the next spawn finished it');
      await waitFor(next, env, ['done']);
    } finally {
      cleanup(dir);
    }
  });

  it('refuses a tasks-axi older than 0.2.6', () => {
    const { dir, env } = makeHome();
    try {
      startBacklog(env);
      const r = cli({ ...env, FAKE_TASKS_AXI_VERSION: '0.2.5' }, ['spawn', '--scratch'], 'note');
      assert.equal(r.code, 1);
      assert.match(r.err, /tasks-axi 0\.2\.5 is too old: mate needs 0\.2\.6 or newer/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('user holds', () => {
  it('hold creates or holds an item, keeps its stamp, defers with --until, and answer records their words', () => {
    const { dir, env } = makeHome();
    try {
      assert.match(cli(env, ['hold', 'pick-db', '--reason', 'postgres or sqlite?']).err, /pass --title/);
      const made = cli(env, ['hold', 'pick-db', '--reason', 'postgres or sqlite?', '--title', 'choose the database', '--project', 'repo']);
      assert.equal(made.code, 0, made.err);
      const first = item(env, 'pick-db') as BacklogItem;
      assert.deepEqual([first.kind, first.repo, first.holdKind, first.holdReason], ['boss', 'repo', 'captain', 'postgres or sqlite?']);
      const stamp = first.body.split('\n')[0];
      assert.match(stamp ?? '', /^User hold set: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      assert.equal(cli(env, ['hold', 'pick-db', '--reason', 'later', '--until', '2099-01-01']).code, 0);
      assert.equal(item(env, 'pick-db')?.body.split('\n')[0], stamp, 'repeating an active hold keeps its stamp');
      assert.equal(item(env, 'pick-db')?.holdUntil, '2099-01-01');
      assert.match(cli(env, ['hold', 'pick-db', '--reason', 'x', '--until', 'soon']).err, /YYYY-MM-DD/);
      assert.match(cli(env, ['answer', 'pick-db']).err, /The answer is empty/);
      const answered = cli(env, ['answer', 'pick-db', 'sqlite, keep it simple']);
      assert.equal(answered.code, 0, answered.err);
      const done = item(env, 'pick-db') as BacklogItem;
      assert.equal(done.state, 'done');
      assert.match(done.body, /Resolution recorded by mate\.\nDecision digest: [0-9a-f]{16}\nResolution mode: answered\nAnswered: .*\n\nUser decision:\nsqlite, keep it simple/);
      assert.match(cli(env, ['answer', 'pick-db', 'sqlite, keep it simple']).out, /already records this answer/);
      assert.match(cli(env, ['answer', 'pick-db', 'postgres']).err, /already records a different answer/);
      assert.match(cli(env, ['hold', 'pick-db', '--reason', 'again?']).err, /is Done; a closed item is never reopened/);
      assert.equal(cli(env, ['backlog', 'add', 'plain', 'plain work']).code, 0);
      assert.match(cli(env, ['answer', 'plain', 'yes']).err, /never held for the user/);
      assert.throws(() => holdForUser('plain', { reason: 'x', origin: 'plain' }, env), /cannot name itself as its origin/);
      assert.throws(() => answerUser('plain', 'x'.repeat(9000), {}, env), /over 8192 bytes/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('surveys', () => {
  it('writes its report, never pushes, attests no open call itself, and closes with its report as the deliverable', async () => {
    const { dir, env } = makeHome();
    try {
      const { bare, clone } = project(dir, env);
      startBacklog(env);
      const spawned = cli(env, ['spawn', '--project', 'repo', '--survey'], 'Title: why slow\nMODE:survey');
      assert.equal(spawned.code, 0, spawned.err);
      assert.match(spawned.out, /kind: {4}survey: writes .*report\.md, never pushes/);
      const id = idFrom(spawned.out);
      const t = await waitFor(id, env, ['done']);
      assert.equal(item(env, id)?.kind, 'survey');
      const report = readFileSync(join(home(env), 'data', id, 'report.md'), 'utf8');
      assert.match(report, /push exit [1-9]\d*: .*this is a survey: it never pushes/);
      assert.doesNotMatch(git(bare, 'branch', '--list'), /survey-leak/, 'nothing reached origin');
      assert.match(t.summary ?? '', /complete: exit 0 .*no open user call/);
      assert.deepEqual(getTask(id, env)?.decisions?.holds, []);
      assert.notEqual(cli(env, ['close', id, '--commit']).code, 0, 'close takes no --commit');
      const closed = cli(env, ['close', id]);
      assert.equal(closed.code, 0, closed.err);
      assert.match(closed.out, /Removed the survey's scratch branch survey\/why-slow/);
      assert.equal(git(clone, 'branch', '--list', 'survey/why-slow').trim(), '', 'the scratch branch is gone');
      assert.equal(item(env, id)?.state, 'done');
      assert.ok(existsSync(join(home(env), 'data', id, 'report.md')), 'the report outlives the survey');
    } finally {
      cleanup(dir);
    }
  });

  it('is not torn down until its open user calls are held and attested; a held work item survives close', async () => {
    const { dir, env } = makeHome();
    try {
      startBacklog(env);
      const id = idFrom(cli(env, ['spawn', '--scratch', '--survey'], 'Title: compare\nMODE:survey MODE:surveycall').out);
      await waitFor(id, env, ['done']);
      assert.equal(getTask(id, env)?.decisions, undefined, 'the survey did not attest an open call');
      assert.match(cli(env, ['close', id]).err, /has not passed the user-call completion gate: its open user calls were never inventoried/);
      // a crew member may attest only its own empty inventory
      assert.match(cli({ ...env, MATE_TASK: id }, ['complete', id, 'x']).err, /you may only run "complete/);
      assert.match(cli({ ...env, MATE_TASK: id }, ['hold', 'x', '--reason', 'y']).err, /only mate can hold work/);
      assert.match(cli(env, ['complete', id, 'nope']).err, /nope: there is no such backlog item/);
      assert.match(cli(env, ['complete', id, id]).err, /it is the survey itself/);
      // the call gates the survey's own follow-up work: hold that item
      assert.equal(cli(env, ['hold', 'ab-call', '--reason', 'a or b?', '--title', 'a or b', '--origin', id]).code, 0);
      assert.equal(cli(env, ['hold', 'other', '--reason', 'c?', '--title', 'c', '--origin', 'elsewhere']).code, 1, 'an origin must be a task');
      const attested = cli(env, ['complete', id, 'ab-call']);
      assert.equal(attested.code, 0, attested.err);
      assert.match(attested.out, /carried by ab-call/);
      assert.equal(cli(env, ['hold', id, '--reason', 'ship the fix?']).code, 0, 'the survey item itself held for the user');
      const closed = cli(env, ['close', id]);
      assert.equal(closed.code, 0, closed.err);
      assert.match(closed.out, new RegExp(`Backlog: ${id} stays open, still held for the user`));
      const kept = item(env, id) as BacklogItem;
      assert.deepEqual([kept.state, kept.holdKind], ['queued', 'captain']);
      assert.ok(item(env, 'ab-call')?.holdKind === 'captain', 'the call stays open after the survey is gone');
    } finally {
      cleanup(dir);
    }
  });

  it('--force discards a survey without its report', async () => {
    const { dir, env } = makeHome();
    try {
      startBacklog(env);
      const id = idFrom(cli(env, ['spawn', '--scratch', '--survey'], 'MODE:nocommit nothing').out);
      await waitFor(id, env, ['done']);
      assert.match(cli(env, ['close', id]).err, /is a survey with no report at/);
      assert.equal(cli(env, ['close', id, '--force']).code, 0);
      assert.match(item(env, id)?.body ?? '', /discarded/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('capacity holds spawns back', () => {
  it('a project at its cap keeps the next task queued until a place frees', async () => {
    const { dir, env } = makeHome();
    try {
      project(dir, env);
      setConfig(env, { projectCapacity: { repo: 1 } });
      const a = idFrom(cli(env, ['spawn', '--project', 'repo'], 'MODE:hold MODE:nocommit').out);
      await waitFor(a, env, ['running']);
      const second = cli(env, ['spawn', '--project', 'repo'], 'MODE:nocommit b');
      assert.match(second.out, /Queued \(repo is at its capacity of 1 \(held by .*\); it starts when a place frees\)/);
      const b = idFrom(second.out);
      assert.match(cli(env, ['capacity']).out, new RegExp(`project repo: 1 of 1 \\(${a}\\)`));
      releaseHeld(env);
      await waitFor(a, env, ['done']);
      assert.equal(getTask(b, env)?.status, 'queued', 'a finished task still holds its place until it is closed');
      assert.equal(cli(env, ['close', a, '--force']).code, 0);
      await waitFor(b, env, ['done']);
      setConfig(env, { projectCapacity: { repo: 'many' } });
      assert.match(cli(env, ['spawn', '--project', 'repo'], 'x').err, /projectCapacity\.repo must be a whole number/);
      assert.equal(cli(env, ['capacity']).code, 1);
    } finally {
      cleanup(dir);
    }
  });

  it('lane capacity with admit-spawns keeps a crew member queued beyond the cap', async () => {
    const { dir, env: base } = makeHome();
    const env = { ...base, MATE_LOAD1: '0', MATE_CORES: '8', MATE_DISK_FREE_MB: '500000', MATE_FREE_MB: '60000' };
    try {
      setConfig(env, { laneCapacity: { cap: 1, admitSpawns: true } });
      const a = idFrom(cli(env, ['spawn', '--scratch'], 'MODE:hold').out);
      await waitFor(a, env, ['running']);
      const second = cli(env, ['spawn', '--scratch'], 'b');
      assert.match(second.out, /Queued \(lane capacity: full: 1 of 1 lanes in use; it starts when a place frees\)/);
      assert.match(cli(env, ['capacity']).out, /^capacity: free_lanes=0 reason=full lanes=1 target=1 load1=0\.00 cores=8 /);
      releaseHeld(env);
      await waitFor(a, env, ['done']);
      assert.equal(cli(env, ['close', a]).code, 0);
      await waitFor(idFrom(second.out), env, ['done']);
      setConfig(env, { laneCapacity: { cap: 1, bogus: 1 } });
      assert.match(cli(env, ['spawn', '--scratch'], 'x').err, /laneCapacity: unknown field "bogus"/);
    } finally {
      cleanup(dir);
    }
  });
});

const realAxi = resolveExecutable('tasks-axi', cleanEnv());

describe('against the real tasks-axi', { skip: realAxi ? false : 'tasks-axi is not installed' }, () => {
  it('reads, holds, answers and closes through the installed tool', () => {
    const dir = tmpDir();
    const env = { ...cleanEnv(), MATE_HOME: join(dir, 'home') };
    try {
      mkdirSync(join(dir, 'home', 'data'), { recursive: true });
      holdForUser('db-call', { reason: 'pick (a) or "b"?\nsecond line', title: 'title, with "quotes"', project: 'repo' }, env);
      const it = listItems(env).find((i) => i.id === 'db-call') as BacklogItem;
      assert.deepEqual([it.title, it.state, it.kind, it.repo, it.holdKind, it.holdReason], ['title, with "quotes"', 'queued', 'boss', 'repo', 'captain', 'pick (a) or "b"?\nsecond line']);
      assert.match(it.body, /^User hold set: /);
      answerUser('db-call', 'b, "obviously"', {}, env);
      const done = listItems(env).find((i) => i.id === 'db-call') as BacklogItem;
      assert.equal(done.state, 'done');
      assert.match(done.body, /User decision:\nb, "obviously"/);
      assert.match(readFileSync(join(dir, 'home', 'data', 'backlog.md'), 'utf8'), /## Done/);
    } finally {
      cleanup(dir);
    }
  });
});
