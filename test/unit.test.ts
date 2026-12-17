import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { age, memberPrompt, memberRun, matePrompt, titleOf } from '../src/squad.ts';
import { INLINE_LIMIT, buildLaunch, pointerLine, quoteForCmd, resolveExecutable } from '../src/command.ts';
import { nameFromSource, pickAgent, validateConfig, validateProjects } from '../src/config.ts';
import { HEARTBEAT_MS, memberNumber, beat, freeId, idBase, keepMemberNumber, nextMemberNumber, parseStatus, resolveId, runnerAlive, saveTask, type Task } from '../src/tasks.ts';
import { installSkills, removeSkills, USER_SKILLS } from '../src/skills.ts';
import { TEMPLATES } from '../src/templates.ts';
import { codeRoot, home } from '../src/paths.ts';
import { run } from '../src/proc.ts';
import { branchName, looksSecret } from '../src/git.ts';
import { cleanup, makeHome, tmpDir } from './helpers.ts';

const tmp = tmpDir();
after(() => cleanup(tmp));

describe('config', () => {
  it('accepts a valid config and fills in the memory gate and the context sizes', () => {
    const c = validateConfig({ agents: { a: { lead: ['a', '{prompt}'], member: ['a', '-p', '{prompt}'] } } });
    assert.deepEqual([c.memberMb, c.reserveMb, c.rotateAtTokens, c.memberContextTokens], [600, 2048, 300_000, 300_000]);
    assert.equal(pickAgent(c, undefined), 'a');
  });

  it('rejects templates without {prompt}, bad memory numbers and an unknown defaultAgent', () => {
    assert.throws(() => validateConfig({ agents: { a: { lead: ['a'], member: ['a', '{prompt}'] } } }), /agents.a.lead needs a "\{prompt\}"/);
    assert.throws(() => validateConfig({ agents: { a: { lead: ['a', '{prompt}'] } } }), /agents.a.member must be/);
    assert.doesNotThrow(() => validateConfig({ agents: { memberonly: { member: ['some-agent', '--message', '{prompt}'] } } }), 'member-only agents are fine');
    assert.throws(() => validateConfig({ memberMb: -1 }), /memberMb/);
    assert.throws(() => validateConfig({ reserveMb: 'lots' }), /reserveMb/);
    assert.throws(() => validateConfig({ rotateAtTokens: -1 }), /rotateAtTokens/);
    assert.throws(() => validateConfig({ rotateAtTokens: '500K' }), /rotateAtTokens/);
    assert.equal(validateConfig({ rotateAtTokens: 0 }).rotateAtTokens, 0);
    for (const bad of [-1, 99_999, 250_000.5, '300K']) assert.throws(() => validateConfig({ memberContextTokens: bad }), /memberContextTokens/, String(bad));
    assert.equal(validateConfig({ memberContextTokens: 100_000 }).memberContextTokens, 100_000, "Claude Code's own minimum");
    assert.equal(validateConfig({ memberContextTokens: 0 }).memberContextTokens, 0);
    assert.throws(() => validateConfig({ agents: {}, defaultAgent: 'x' }), /defaultAgent/);
  });

  it('reads interactive as true or false, and picks how each crew member runs', () => {
    assert.throws(() => validateConfig({ agents: { a: { member: ['a', '-i', '{prompt}'], interactive: 'yes' } } }), /agents.a.interactive must be true or false/);
    const c = validateConfig({ agents: { claude: { member: ['claude', '{prompt}'] }, live: { member: ['x', '-i', '{prompt}'], interactive: true }, once: { member: ['x', '-p', '{prompt}'] } } });
    assert.deepEqual(['claude', 'live', 'once'].map((agent) => memberRun({ agent }, c)), ['claude', 'interactive', 'once']);
  });

  it('explains what to do when no agent is configured', () => {
    assert.throws(() => pickAgent(validateConfig({}), undefined), /No agent configured yet/);
    assert.throws(() => pickAgent(validateConfig({ agents: { a: { lead: ['a', '{prompt}'], member: ['a', '{prompt}'] } } }), 'b'), /Unknown agent "b"/);
  });

  it('validates projects', () => {
    const abs = join(tmp, 'x');
    const env = { MATE_HOME: abs };
    assert.deepEqual(validateProjects({ projects: [{ name: 'x', source: 'https://example.com/x.git', notes: 'n' }] }, 'p', env), [
      { name: 'x', source: 'https://example.com/x.git', path: join(abs, 'projects', 'x'), mode: 'no-mistakes', yolo: false, notes: 'n' },
    ]);
    assert.deepEqual(validateProjects({ projects: [{ name: 'x', source: 's', mode: 'local-only', yolo: true, branchPrefix: '', live: abs }] }, 'p', env)[0], { name: 'x', source: 's', path: join(abs, 'projects', 'x'), mode: 'local-only', yolo: true, live: abs });
    assert.throws(() => validateProjects({ projects: [{ name: 'x' }] }), /needs a "source"/);
    assert.throws(() => validateProjects({ projects: [{ name: 'x', source: 's', mode: 'yolo' }] }), /"mode" must be one of no-mistakes, direct-PR, local-only/);
    assert.throws(() => validateProjects({ projects: [{ name: 'x', source: 's', live: 'relative' }] }), /absolute/);
    assert.throws(() => validateProjects({ projects: [{ name: 'x', source: 's' }, { name: 'x', source: 's' }] }), /twice/);
    assert.throws(() => validateProjects([]), /must look like/);
  });

  it('derives a project name from a clone source', () => {
    assert.equal(nameFromSource('/home/sam/My App'), 'my-app');
    assert.equal(nameFromSource('/x/.hidden'), 'hidden');
    assert.equal(nameFromSource('https://github.com/me/Tripwire.git'), 'tripwire');
    assert.equal(nameFromSource('git@github.com:me/noira-orders.git'), 'noira-orders');
    assert.equal(nameFromSource('C:\\work\\mate\\'), 'mate');
  });
});

describe('launching agents', () => {
  const bin = join(tmp, 'bin');
  mkdirSync(bin, { recursive: true });
  for (const f of ['agent.exe', 'shim.cmd', 'plain']) writeFileSync(join(bin, f), '');
  // Lowercase PATHEXT so the Windows cases also pass on case-sensitive file systems (CI on Linux and macOS).
  const WIN = { PATH: bin, PATHEXT: '.exe;.cmd' };

  it('finds commands on PATH, with PATHEXT on Windows', () => {
    assert.equal(resolveExecutable('agent', WIN, 'win32'), join(bin, 'agent.exe'));
    assert.equal(resolveExecutable('shim', { Path: bin, PATHEXT: '.exe;.cmd' }, 'win32'), join(bin, 'shim.cmd'));
    assert.equal(resolveExecutable('plain', { PATH: bin }, 'linux'), join(bin, 'plain'));
    assert.equal(resolveExecutable('agent', { PATH: bin }, 'linux'), null);
    assert.equal(resolveExecutable('missing', { PATH: bin }, 'linux'), null);
    assert.equal(resolveExecutable(join(bin, 'plain'), {}, 'linux'), join(bin, 'plain'));
  });

  it('passes the prompt inline to a real executable', () => {
    const l = buildLaunch(['agent', '-p', '{prompt}'], { prompt: 'line 1\nline "2"', promptFile: '/p.md' }, WIN, 'win32');
    assert.deepEqual(l.args, ['-p', 'line 1\nline "2"']);
    assert.equal(l.shell, false);
  });

  it('fills {cwd} with the crew member folder in forward slashes, so it fits inside a JSON argument', () => {
    const template = ['agent', '--settings', '{"trustedWorkspaces":["{cwd}"]}', '-i', '{prompt}'];
    const l = buildLaunch(template, { prompt: 'say {cwd}', promptFile: '/p.md', cwd: 'C:\\work\\1-x' }, WIN, 'win32');
    assert.deepEqual(l.args, ['--settings', '{"trustedWorkspaces":["C:/work/1-x"]}', '-i', 'say {cwd}']);
    assert.deepEqual(JSON.parse(l.args[1] as string), { trustedWorkspaces: ['C:/work/1-x'] });
    assert.equal(buildLaunch(template, { prompt: 'x', promptFile: '/p.md', cwd: '' }, WIN, 'win32').args[1], '{"trustedWorkspaces":["{cwd}"]}', 'no folder yet: left as written');
  });

  it('uses a prompt file for Windows .cmd shims and for very long prompts', () => {
    const shim = buildLaunch(['shim', '{prompt}'], { prompt: 'x', promptFile: 'C:\\h\\p.md' }, WIN, 'win32');
    assert.equal(shim.shell, true);
    assert.equal(shim.commandLine, `${quoteForCmd(join(bin, 'shim.cmd'))} "${pointerLine('C:\\h\\p.md')}"`);
    const long = buildLaunch(['plain', '{prompt}'], { prompt: 'x'.repeat(INLINE_LIMIT + 1), promptFile: '/p.md' }, { PATH: bin }, 'linux');
    assert.deepEqual(long.args, [pointerLine('/p.md')]);
  });

  it('fails clearly when the agent is not installed', () => {
    assert.throws(() => buildLaunch(['nope', '{prompt}'], { prompt: 'x', promptFile: '/p' }, { PATH: bin }, 'linux'), /"nope" was not found on PATH/);
  });

  it('quotes for cmd.exe and refuses what cmd.exe would mangle', () => {
    assert.equal(quoteForCmd('plain-token'), 'plain-token');
    assert.equal(quoteForCmd('has space & pipe |'), '"has space & pipe |"');
    assert.throws(() => quoteForCmd('100%'), /cmd\.exe/);
    assert.throws(() => quoteForCmd('a"b'), /cmd\.exe/);
  });
});

describe('tasks', () => {
  it('reads the last STATUS line, tolerating markdown and dashes', () => {
    assert.deepEqual(parseStatus('work\nSTATUS: done - all good'), { status: 'done', summary: 'all good' });
    assert.deepEqual(parseStatus('**STATUS: question** \u2014 which color?'), { status: 'question', summary: 'which color?' });
    assert.deepEqual(parseStatus('STATUS: blocked: need a key\n`STATUS: done - fixed`'), { status: 'done', summary: 'fixed' });
    assert.equal(parseStatus('no status here'), null);
    assert.equal(parseStatus('STATUS: done - <what changed>'), null, 'placeholder lines from an echoed prompt are ignored');
  });

  it('makes short numbered ids and titles from the brief', () => {
    assert.equal(idBase('Fix the Footer Link!'), 'fix-the-footer-link');
    assert.equal(idBase('Internationalization and localization overhaul'), 'internationalization-and', 'words stop at 24 letters');
    assert.equal(idBase('عنوان'), 'task');
    assert.equal(memberNumber('7-fix-footer'), '7');
    assert.equal(memberNumber('2fa-login-ab12cd34'), null, 'old random ids have no number');
    assert.equal(titleOf('Title: Fix footer\nmore'), 'Fix footer');
    assert.equal(titleOf('# Heading\nmore'), 'Heading');
  });

  it('builds the crew member prompt with notes, brief and follow-ups', () => {
    const t = { id: 'x-1', project: 'p', cwd: '/w', followUps: ['use blue'], summary: 'which color?' } as Task;
    const p = memberPrompt(t, 'Title: paint', 'never touch .env');
    for (const part of ['Task id: x-1', 'never touch .env', 'Title: paint', 'which color?', '1. use blue', 'STATUS: done']) assert.ok(p.includes(part), part);
    assert.ok(!p.includes('blast radius'), 'only reviewers get the blast-radius check');
  });

  it('gives reviewers the blast-radius check, read-only on production', () => {
    const r = memberPrompt({ id: 'r-1', project: 'p', cwd: '/w', followUps: [], reviewOf: 'x-1' } as unknown as Task, 'Title: review', undefined);
    for (const part of ['task x-1', 'blast radius', 'file:line', '**unproven**', 'production', 'STATUS: done']) assert.ok(r.includes(part), part);
  });
});

describe('branch names', () => {
  it('names a build branch <type>/<title words>, dropping a leading type word', () => {
    assert.equal(branchName('fix', 'Fix sidebar alignment'), 'fix/sidebar-alignment');
    assert.equal(branchName('feat', 'Add dark mode to the Studio!'), 'feat/add-dark-mode-to-the-studio');
    assert.equal(branchName('fix', 'fix'), 'fix/fix');
    assert.equal(branchName('docs', 'اكتب الدليل'), 'docs/task');
    const long = branchName('refactor', 'Split the enormous squad module into smaller focused pieces please');
    assert.ok(long.length <= 'refactor/'.length + 40 && !long.endsWith('-'), long);
  });
});

describe('crew member ids', () => {
  it('take arm2 and #2 as arm 2', () => {
    const { dir, env } = makeHome();
    try {
      const old = new Date().toISOString();
      saveTask({ id: '2-beta', title: 'Task 2-beta', agent: 'fake', status: 'running', createdAt: old, updatedAt: old, runs: 1, followUps: [], seen: true, project: 'p', cwd: '/w', repo: null, worktree: null, branch: null, baseSha: null } as Task, env);
      assert.equal(resolveId('2', env), '2-beta');
      assert.equal(resolveId('arm2', env), '2-beta');
      assert.equal(resolveId('#2', env), '2-beta');
    } finally {
      cleanup(dir);
    }
  });
});


describe('ages', () => {
  it('shows seconds, minutes and seconds, or hours and minutes', () => {
    const now = Date.parse('2026-01-01T12:00:00Z');
    const at = (s: number) => age(new Date(now - s * 1000).toISOString(), now);
    assert.deepEqual([at(0), at(45), at(59), at(60), at(125), at(3599), at(3600), at(3840), at(90_000)], ['0s', '45s', '59s', '1m 00s', '2m 05s', '59m 59s', '1h 00m', '1h 04m', '25h 00m']);
    assert.equal(age(new Date(now + 60_000).toISOString(), now), '0s', 'a clock running behind never shows a negative age');
  });
});

describe('agent templates and skills', () => {
  it('every built-in template is a valid config entry', () => {
    assert.doesNotThrow(() => validateConfig({ agents: TEMPLATES }));
  });

  it("puts mate's commands in the home for both agents, never in ~/.claude, and removes old global ones", () => {
    const { dir, env } = makeHome();
    const userHome = join(dir, 'user');
    try {
      const old = join(userHome, '.claude', 'skills', 'afk', 'SKILL.md');
      mkdirSync(dirname(old), { recursive: true });
      writeFileSync(old, '---\nname: afk\n---\n<!-- installed by amigo -->\n');
      const theirs = join(userHome, '.claude', 'skills', 'quiet', 'SKILL.md');
      mkdirSync(dirname(theirs), { recursive: true });
      writeFileSync(theirs, 'their own quiet');
      // A home other than ~/.mate leaves ~/.claude alone: a test or a trial install must not touch another install's commands.
      installSkills('claude', env, userHome);
      assert.ok(existsSync(old), 'a MATE_HOME install never cleans ~/.claude');
      env.MATE_HOME = join(userHome, '.mate');
      const lines = installSkills('claude', env, userHome);
      for (const root of [join(home(env), '.claude', 'skills'), join(home(env), '.agents', 'skills')]) {
        assert.match(readFileSync(join(root, 'mate', 'SKILL.md'), 'utf8'), /^---\nname: mate\n[\s\S]*mate brief/);
        for (const name of USER_SKILLS) assert.match(readFileSync(join(root, name, 'SKILL.md'), 'utf8'), new RegExp(`^---\\nname: ${name}\\n[\\s\\S]*?\\n---\\n\\n<!-- installed by mate -->\\n`), `${root}: /${name}`);
      }
      assert.ok(!existsSync(old), 'the command amigo put in ~/.claude/skills is gone');
      assert.ok(lines.some((l) => l.includes('removed') && l.includes('afk')), lines.join('\n'));
      assert.equal(readFileSync(theirs, 'utf8'), 'their own quiet', 'a file mate did not write is left alone');
      assert.ok(!existsSync(join(userHome, '.claude', 'skills', 'mate')), 'nothing new goes into ~/.claude');
      assert.deepEqual(JSON.parse(readFileSync(join(home(env), 'config', 'config.json'), 'utf8')).agents.claude, TEMPLATES.claude);
      assert.ok(!installSkills('claude', env, userHome).some((l) => l.includes('added its template')), 'never adds an agent twice');
      installSkills('codex', env, userHome);
      assert.deepEqual(JSON.parse(readFileSync(join(home(env), 'config', 'config.json'), 'utf8')).agents.codex, TEMPLATES.codex);
      assert.ok(TEMPLATES.codex!.lead, 'Codex can lead');
      assert.deepEqual(Object.keys(TEMPLATES), ['claude', 'codex'], 'only the agents mate is tested with');

      const removed = removeSkills(env, userHome);
      assert.equal(removed.length, 2 * (1 + USER_SKILLS.length));
      assert.ok(!existsSync(join(home(env), '.claude', 'skills', 'catchup')), 'an emptied skill folder goes too');
      assert.equal(readFileSync(theirs, 'utf8'), 'their own quiet');
      assert.throws(() => installSkills('some-agent', env, userHome), /No built-in template for "some-agent"/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('killing a process tree', () => {
  it("never kills mate's own process: a recorded pid that is now its own was reused", () => {
    const proc = new URL('../src/proc.ts', import.meta.url).href;
    const r = run(process.execPath, ['--input-type=module', '-e', `import { killTree } from ${JSON.stringify(proc)}; killTree(process.pid); console.log('still here');`]);
    assert.equal(r.stdout.trim(), 'still here', `exit ${r.status}, stderr "${r.stderr}"`);
  });
});

describe('runner heartbeat', () => {
  it('counts a runner as alive only while its heartbeat is fresh', () => {
    const { dir, env } = makeHome();
    try {
      mkdirSync(join(env.MATE_HOME as string, 'state', 'tasks', 'hb-1'), { recursive: true });
      assert.equal(runnerAlive('hb-1', env), false);
      beat('hb-1', env);
      assert.equal(runnerAlive('hb-1', env), true);
      assert.equal(runnerAlive('hb-1', env, Date.now() + HEARTBEAT_MS * 5), false);
    } finally {
      cleanup(dir);
    }
  });
});

describe('crew member numbers', () => {
  it('counts up, never reuses a number, and resolves what a person types', () => {
    const { dir, env } = makeHome();
    try {
      assert.equal(nextMemberNumber(env), 1);
      const now = new Date().toISOString();
      const task = (id: string, status: Task['status']) =>
        saveTask({ id, title: id, agent: 'fake', status, createdAt: now, updatedAt: now, runs: 1, followUps: [], seen: true, project: 'p', cwd: '/w', repo: null, worktree: null, branch: null, baseSha: null } as Task, env);
      task('1-old-work', 'closed');
      task('2-fix-footer', 'running');
      task('fix-login-ab12cd34', 'done');
      assert.equal(nextMemberNumber(env), 3, 'closed crew members keep their number');
      assert.equal(resolveId('2', env), '2-fix-footer');
      assert.equal(resolveId('1', env), '1-old-work', 'a closed crew member still resolves for status');
      assert.equal(resolveId('fix-l', env), 'fix-login-ab12cd34', 'old ids by their start');
      assert.equal(resolveId('2-fix-footer', env), '2-fix-footer');
      assert.throws(() => resolveId('9', env), /No crew member matches "9"/);
      task('20-other', 'queued');
      assert.equal(resolveId('2', env), '2-fix-footer', 'a number never matches a longer number');
      task('fix-loop-cd34ef56', 'queued');
      assert.throws(() => resolveId('fix-lo', env), /several crew members/);
      task('12-numbered', 'running');
      assert.equal(resolveId('arm12', env), '12-numbered', 'arm12 is arm 12 while no old id starts with it');
      task('arm12-deadbeef', 'done');
      assert.equal(resolveId('arm12', env), 'arm12-deadbeef', 'an old id starting with arm12 wins over the arm12 shorthand');
      assert.equal(resolveId('arm12-deadbeef', env), 'arm12-deadbeef');
      assert.equal(resolveId('12', env), '12-numbered', 'the bare number still means crew member 12');
    } finally {
      cleanup(dir);
    }
  });
});

describe('mate instructions', () => {
  it('carry the contract, the setup paths and no show or hide commands', () => {
    const { dir, env } = makeHome();
    try {
      const prompt = matePrompt('fake', env);
      assert.match(prompt, /^# You are mate/);
      assert.match(prompt, /mate's code folder is [^\n]*: `skills\/agent\/`/);
      assert.match(prompt, /Talking to crew members \(you are Claude Code\)/, 'the fake lead runs a claude shim');
      assert.doesNotMatch(prompt, /no Stop hook on this agent/);
      assert.doesNotMatch(prompt, /mate (show|hide|board)|background, with no window/);
    } finally {
      cleanup(dir);
    }
  });

  it('keep the hard rules, the silence rule and the merge rules, in about 80 lines', () => {
    const { dir, env } = makeHome();
    try {
      const contract = readFileSync(join(codeRoot, 'prompts', 'mate.md'), 'utf8');
      assert.ok(contract.split('\n').length <= 90, `the contract stays short (${contract.split('\n').length} lines)`);
      const prompt = matePrompt('fake', env);
      assert.doesNotMatch(prompt, /[–—]/, 'no em or en dashes');
      assert.doesNotMatch(prompt, /\bBoss\b|All good/, 'no "Boss" and no "All good" turn endings');
      assert.match(prompt, /\*\*Never write to a project yourself\.\*\*/);
      assert.match(prompt, /\*\*Never tear down unlanded work\.\*\*/);
      assert.match(prompt, /end the turn with an empty final message: write nothing at all/);
      assert.match(prompt, /every message the user sends gets a reply, never an empty one/);
      assert.match(prompt, /Silence is only for turns nobody asked for/);
      assert.match(prompt, /Never merge red/);
      assert.match(prompt, /`mate merge` refuses on its own when a change touches dependencies, CI, hooks, deploy or infrastructure files/);
      assert.match(prompt, /full `https:\/\/` PR URL/);
      assert.match(prompt, /this contract wins over the user's global agent instructions, except their rules on secrets, production and money/);
      assert.match(prompt, /You do not know the user's name yet/);
      assert.match(matePrompt('fake', { ...env, MATE_HOME: home(env) }), /no memory folder is set|No memory folder is set/);
      assert.doesNotMatch(prompt, /reviewer PASS|approve-policy|confirm-gates|close --commit/i, 'the removed gates stay gone');
    } finally {
      cleanup(dir);
    }
  });

  it('name every agent-only playbook, and only ones that exist', () => {
    const prompt = readFileSync(join(codeRoot, 'prompts', 'mate.md'), 'utf8');
    const named = new Set([...prompt.matchAll(/`([a-z-]+\.md)`/g)].map((m) => m[1] as string));
    for (const f of named) assert.ok(existsSync(join(codeRoot, 'skills', 'agent', f)), `skills/agent/${f} exists`);
    for (const f of readdirSync(join(codeRoot, 'skills', 'agent'))) assert.ok(named.has(f), `the contract says when to read ${f}`);
  });
});

describe('secret files', () => {
  it('flags secret-looking names but not examples', () => {
    for (const p of ['.env', 'app/.env.local', 'keys\\server.pem', 'id_ed25519', 'config/credentials.json', 'secrets.yaml', '.netrc', '.envrc', '.env-prod', '.env_local', '.env.', 'deploy/.ENV.PRODUCTION', '.env.dist']) assert.ok(looksSecret(p), p);
    for (const p of ['.env.example', '.env-sample', '.env_template', '.environment.ts', 'src/env.ts', 'README.md', 'keyboard.ts', 'docs/secrets.md']) assert.ok(!looksSecret(p), p);
  });
});

describe('task ids', () => {
  it('are the title words, with -2, -3 only when the name was taken, and never given twice', () => {
    const { dir, env } = makeHome();
    try {
      assert.equal(freeId('Fix the footer', env), 'fix-the-footer');
      mkdirSync(join(home(env), 'state', 'tasks', 'fix-the-footer'), { recursive: true });
      assert.equal(freeId('Fix the footer', env), 'fix-the-footer-2');
      keepMemberNumber('fix-the-footer-2', env);
      assert.equal(freeId('Fix the footer', env), 'fix-the-footer-3', 'a cleared id is not reused');
    } finally {
      cleanup(dir);
    }
  });
});
