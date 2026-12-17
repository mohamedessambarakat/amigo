import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { codexTemplate, profileText, trustKey, writeProfile } from '../src/codex.ts';
import { validateConfig } from '../src/config.ts';
import { pickByUsage, resolveDispatch } from '../src/dispatch.ts';
import { decodeReason } from '../src/backlog.ts';
import { contextTokens } from '../src/rotate.ts';
import { headroom } from '../src/quota.ts';
import { riskyChanges } from '../src/risky.ts';
import { parseUse, setupConfig, DEFAULT_CATEGORIES } from '../src/setup.ts';
import { getTask } from '../src/tasks.ts';
import { cleanup, cli, idFrom, makeHome, tmpDir, waitFor } from './helpers.ts';

const fakeCodex = join(import.meta.dirname, 'fake-codex.mjs');

/** A `codex` command on this OS that runs the fake. */
function codexShim(dir: string): string {
  const win = process.platform === 'win32';
  const shim = join(dir, win ? 'codex.cmd' : 'codex');
  writeFileSync(shim, win ? `@echo off\r\n"${process.execPath}" "${fakeCodex}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${fakeCodex}" "$@"\n`, { mode: 0o755 });
  return shim;
}

const agents = { claude: { lead: ['claude', '{prompt}'], member: ['claude', '{prompt}'] }, codex: { lead: ['codex', '{prompt}'], member: ['codex', '{prompt}'] } };

describe('Codex profiles', () => {
  it('carry the model, effort, instructions, hooks and folder trust, with nothing that needs quoting on the command line', () => {
    const text = profileText({ model: 'gpt-x', effort: 'high', instructions: 'line one\n"quoted"', trust: ['C:\\work\\repo'], hooks: { Stop: [{ command: '_hook', name: 'stop', timeout: 15 }, { command: '_mate-hook', name: 'stop', timeout: 99, async: true }] } });
    assert.match(text, /^model = "gpt-x"$/m);
    assert.match(text, /^model_reasoning_effort = "high"$/m);
    assert.match(text, /^developer_instructions = "line one\\n\\"quoted\\""$/m);
    if (process.platform === 'win32') assert.match(text, /^\[projects\."c:\\\\work\\\\repo"\]\ntrust_level = "trusted"$/m);
    else assert.match(text, /trust_level = "trusted"/);
    assert.equal(trustKey('D:/Work/Repo', 'win32'), 'd:\\work\\repo');
    assert.match(text, /^\[features\]\nhooks = true$/m);
    assert.match(text, /\[\[hooks\.Stop\]\]\n\[\[hooks\.Stop\.hooks\]\]\ntype = "command"\ncommand = "node \\"[^"]+cli\.ts\\" _hook stop"\ntimeout = 15\n\[\[hooks\.Stop\.hooks\]\][\s\S]*timeout = 99\nasync = true/);
    assert.deepEqual(codexTemplate(['codex', 'exec', '--sandbox', 'workspace-write', '{prompt}'], { profile: 'mate-1-x', cwd: '/w', addDirs: ['/t'], resume: 'abc' }), ['codex', 'resume', 'abc', '-p', 'mate-1-x', '-C', '/w', '--add-dir', '/t', '--sandbox', 'workspace-write', '{prompt}']);
  });

  it("keeps the hook approvals Codex saves in a profile when mate rewrites it", () => {
    const { dir, env } = makeHome();
    try {
      writeProfile('lead', { hooks: { Stop: [{ command: '_mate-hook', name: 'guard', timeout: 60 }] }, instructions: 'one' }, env);
      const file = join(env.MATE_CODEX_HOME as string, 'mate-lead.config.toml');
      writeFileSync(file, `${readFileSync(file, 'utf8')}\n[hooks.state]\n\n[hooks.state.'x:stop:0:0']\ntrusted_hash = "sha256:abc"\n`);
      writeProfile('lead', { hooks: { Stop: [{ command: '_mate-hook', name: 'guard', timeout: 60 }] }, instructions: 'two' }, env);
      const text = readFileSync(file, 'utf8');
      assert.match(text, /developer_instructions = "two"/);
      assert.match(text, /\[hooks\.state\.'x:stop:0:0'\]\ntrusted_hash = "sha256:abc"/);
      assert.equal(text.match(/\[hooks\.state\]/g)?.length, 1);
    } finally {
      cleanup(dir);
    }
  });

  it('a Codex crew member runs live on its category model and effort, reports through its hooks, and resumes its own session', async () => {
    const { dir, env } = makeHome();
    try {
      const codex = codexShim(dir);
      const home = env.MATE_HOME as string;
      const config = JSON.parse(readFileSync(join(home, 'config', 'config.json'), 'utf8'));
      const categories = Object.fromEntries(Object.entries(DEFAULT_CATEGORIES).map(([k, c]) => [k, { ...c, use: [{ agent: 'codex', model: `${k}-model`, effort: 'ultra' }] }]));
      writeFileSync(join(home, 'config', 'config.json'), JSON.stringify({ ...config, agents: { ...config.agents, codex: { lead: [codex, '{prompt}'], member: [codex, '--approve-for-me', '{prompt}'] } }, categories }));
      const spawned = cli(env, ['spawn', '--scratch', '--category', 'hard'], 'Title: Codex task\nDone when: it reports');
      assert.equal(spawned.code, 0, spawned.err);
      const id = idFrom(spawned.out);
      const done = await waitFor(id, env, ['done', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      assert.match(done.summary ?? '', /fake codex started/);
      const runs = () => readFileSync(join(home, 'codex-runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const first = runs()[0];
      assert.equal(first.task, id);
      assert.equal(first.profile, 'mate-member', 'one crew profile, so its hooks are approved once');
      assert.equal(first.cwd, getTask(id, env)!.cwd);
      assert.ok(first.argv.includes('--approve-for-me') && first.argv.includes('--add-dir'), first.argv.join(' '));
      assert.deepEqual(first.argv.slice(first.argv.indexOf('-m'), first.argv.indexOf('-m') + 4), ['-m', 'hard-model', '-c', 'model_reasoning_effort=ultra']);
      assert.match(first.profileText, /_hook stop"/);
      assert.match(first.profileText, /trust_level = "trusted"/);
      // The task is done inside the Stop hook; the fake records the hook's answer only after it returns.
      for (const end = Date.now() + 10_000; !runs().some((r) => 'stopOut' in r) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
      assert.equal(runs().find((r) => 'stopOut' in r)?.stopOut.trim(), '{}', 'a Stop hook answers Codex in JSON');
      assert.equal(getTask(id, env)!.sessionId, '0190a3c4-1111-7222-8333-944455556666', 'the session id from the first hook is kept');

      // A relaunch resumes that session with only the new message.
      const relaunched = cli(env, ['control', id, 'relaunch', '--note', 'one more thing']);
      assert.equal(relaunched.code, 0, relaunched.err);
      for (const end = Date.now() + 30_000; (getTask(id, env)!.runs < 2 || !['done', 'failed'].includes(getTask(id, env)!.status)) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
      const again = getTask(id, env)!;
      assert.match(again.summary ?? '', /fake codex resumed/);
      assert.equal(runs().find((r) => r.resume)?.resume, '0190a3c4-1111-7222-8333-944455556666');

      assert.equal(cli(env, ['close', id]).code, 0);
      const profile = readFileSync(join(env.MATE_CODEX_HOME as string, 'mate-member.config.toml'), 'utf8');
      assert.ok(!profile.toLowerCase().includes(JSON.stringify(trustKey(getTask(id, env)!.cwd)).slice(1, -1).toLowerCase()), 'close drops its folder from the trust table');
    } finally {
      cleanup(dir);
    }
  });
});

describe('model choice', () => {
  it('efforts are checked per agent, and the old "amigo" key still reads as the lead', () => {
    assert.deepEqual(validateConfig({ agents, amigo: { agent: 'claude', model: 'opus' } }).lead, { agent: 'claude', model: 'opus' });
    assert.deepEqual(validateConfig({ agents: { claude: { amigo: ['claude', '{prompt}'], member: ['claude', '{prompt}'] } } }).agents.claude?.lead, ['claude', '{prompt}']);
    const cats = (effort: string) => Object.fromEntries(Object.entries(DEFAULT_CATEGORIES).map(([k, c]) => [k, { ...c, use: [{ agent: 'claude', effort }] }]));
    assert.throws(() => validateConfig({ agents, categories: cats('ultra') }), /effort "ultra" is not one claude takes/);
    assert.doesNotThrow(() => validateConfig({ agents, lead: { agent: 'codex', effort: 'ultra' } }));
    assert.throws(() => resolveDispatch({ agent: 'claude', effort: 'ultra' }, validateConfig({ agents })), /--effort ultra is not one claude takes/);
  });

  it('among equally fitting models, the agent with the most usage left wins; unknown usage spreads the work', () => {
    const opts = [{ agent: 'claude' }, { agent: 'codex' }];
    const load = (left: Record<string, number | null>, running: Record<string, number> = {}) => ({ headroom: (a: string) => left[a] ?? null, running: (a: string) => running[a] ?? 0 });
    assert.equal(pickByUsage(opts, load({ claude: 30, codex: 70 })).agent, 'codex');
    assert.equal(pickByUsage(opts, load({ claude: 70, codex: 70 })).agent, 'claude', 'a tie keeps the category order');
    assert.equal(pickByUsage(opts, load({ claude: null, codex: 90 }, { claude: 0, codex: 2 })).agent, 'claude', 'unknown: fewest running');
    assert.equal(pickByUsage(opts, load({ claude: 5, codex: null }, { claude: 0, codex: 3 })).agent, 'codex', 'a nearly used-up agent is passed over');
    const cats = Object.fromEntries(Object.entries(DEFAULT_CATEGORIES).map(([k, c]) => [k, { ...c, use: [{ agent: 'claude', model: 'opus' }, { agent: 'codex', model: 'sol' }] }]));
    const config = validateConfig({ agents, categories: cats });
    assert.equal(resolveDispatch({ category: 'hard' }, config, load({ claude: 10, codex: 80 })).agent, 'codex');
    assert.equal(resolveDispatch({ category: 'hard', agent: 'claude' }, config, load({ claude: 10, codex: 80 })).agent, 'claude', 'a named agent wins');
  });

  it('usage readings count only unexpired windows, and go stale', () => {
    const now = Date.now();
    assert.equal(headroom({ at: now, windows: [{ usedPercent: 40, resetsAt: now + 1000 }, { usedPercent: 77, resetsAt: now + 9000 }] }, now), 23);
    assert.equal(headroom({ at: now, windows: [{ usedPercent: 95, resetsAt: now - 1 }] }, now), 100);
    assert.equal(headroom({ at: now - 7 * 3600_000, windows: [{ usedPercent: 1, resetsAt: null }] }, now), null);
  });
});

describe('setup', () => {
  it('asks for the name, memory folder, lead and every category, re-asking until an answer is valid', async () => {
    const config = validateConfig({ agents });
    const answers = ['Sam', '~/notes/memory', 'other:x', 'codex:gpt-x:low', 'claude:haiku:ultra', 'claude:haiku:low', '', 'codex:sol:ultra, claude:opus:high', ''];
    const asked: string[] = [];
    const said: string[] = [];
    const next = await setupConfig(config, async (q, fallback) => (asked.push(`${q} [${fallback}]`), answers.shift() ?? ''), (s) => said.push(s), { memoryDir: '' });
    assert.equal(next.userName, 'Sam');
    assert.equal(next.memoryDir, '~/notes/memory');
    assert.deepEqual(next.lead, { agent: 'codex', model: 'gpt-x', effort: 'low' });
    assert.deepEqual(next.categories!.simple.use, [{ agent: 'claude', model: 'haiku', effort: 'low', bestFor: DEFAULT_CATEGORIES.simple.use[0]!.bestFor }]);
    assert.deepEqual(next.categories!.hard.use.map((p) => p.agent), ['codex', 'claude']);
    assert.ok(said.some((s) => /other" is not a configured agent/.test(s)) && said.some((s) => /claude takes effort low, medium, high, xhigh, max, not "ultra"/.test(s)), said.join('\n'));
    assert.throws(() => parseUse('', { agents }, []), /at least one model/);
  });
});

describe('risky changes', () => {
  it('dependencies, CI, hooks and deploy files are risky; code and docs are not', () => {
    const files = ['package.json', 'web/pnpm-lock.yaml', '.github/workflows/ci.yml', '.husky/pre-commit', 'Dockerfile', 'infra/main.tf', 'src/app.ts', 'README.md', 'docs/package.json.md'];
    assert.deepEqual(riskyChanges(files).map((r) => r.file), ['package.json', 'web/pnpm-lock.yaml', '.github/workflows/ci.yml', '.husky/pre-commit', 'Dockerfile', 'infra/main.tf']);
    const own = riskyChanges(['core/hooks/sync.js', 'core/hooksmith.js', 'installer', 'src/a.ts'], ['core/hooks/', 'installer']);
    assert.deepEqual(own, [{ file: 'core/hooks/sync.js', why: 'marked risky for this project' }, { file: 'installer', why: 'marked risky for this project' }], 'a prefix matches whole folder names only');
  });
});

describe('records from before the rename', () => {
  it('old hold reasons and Codex context sizes read correctly', () => {
    assert.equal(decodeReason(`amigo-hold-v1:${Buffer.from('pick (a)').toString('base64')}`), 'pick (a)');
    const dir = tmpDir();
    try {
      mkdirSync(dir, { recursive: true });
      const f = join(dir, 'rollout.jsonl');
      writeFileSync(f, `${JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 123456, cached_input_tokens: 100000 } } } })}\n`);
      assert.equal(contextTokens(f), 123456);
    } finally {
      cleanup(dir);
    }
  });
});

describe('risky paths of a project', () => {
  it('add records them, normalized; an empty value clears them', () => {
    const { dir, env } = makeHome();
    try {
      const repo = join(dir, 'repo');
      mkdirSync(repo);
      const g = (...a: string[]) => cli(env, a);
      execFileSync('git', ['init', '-q', '-b', 'main', repo]);
      execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init']);
      assert.equal(g('add', repo, '--name', 'r', '--mode', 'local-only', '--risky-path', 'core\\hooks\\', '--risky-path', './installer').code, 0);
      const stored = JSON.parse(readFileSync(join(env.MATE_HOME as string, 'data', 'projects.json'), 'utf8')).projects[0];
      assert.deepEqual(stored.riskyPaths, ['core/hooks/', 'installer']);
      assert.match(g('projects').out, /risky paths \(merge asks you\): core\/hooks\/ \| installer/);
      assert.equal(g('add', repo, '--name', 'r', '--risky-path', '').code, 0);
      assert.equal(JSON.parse(readFileSync(join(env.MATE_HOME as string, 'data', 'projects.json'), 'utf8')).projects[0].riskyPaths, undefined);
    } finally {
      cleanup(dir);
    }
  });
});
