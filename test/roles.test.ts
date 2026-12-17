import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { listRoles, loadRole, NOTES_FILE_BYTES, roleFor, roleNotesLine, roleSection } from '../src/roles.ts';
import { memberPrompt } from '../src/squad.ts';
import type { Task } from '../src/tasks.ts';
import { DEFAULT_CATEGORIES } from '../src/setup.ts';
import { getTask } from '../src/tasks.ts';
import { cleanup, cli, idFrom, makeHome, makeRepo, waitFor } from './helpers.ts';

const homeOf = (env: NodeJS.ProcessEnv): string => env.MATE_HOME as string;

function writeNotes(env: NodeJS.ProcessEnv, role: string, file: string, text: string): void {
  const dir = join(homeOf(env), 'data', 'roles', role);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), text);
}

/** A home whose categories each run the fake agent on a model named after the category. */
function homeWithCategories(): { dir: string; env: NodeJS.ProcessEnv } {
  const made = makeHome();
  const file = join(homeOf(made.env), 'config', 'config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  const categories = Object.fromEntries(Object.entries(DEFAULT_CATEGORIES).map(([k, c]) => [k, { ...c, use: [{ agent: 'fake', model: `${k}-model` }] }]));
  writeFileSync(file, JSON.stringify({ ...config, categories }));
  return made;
}

describe('roles', () => {
  it('ships the built-in roles, and a user role of the same name replaces the built-in whole', () => {
    const { dir, env } = makeHome();
    try {
      assert.deepEqual(listRoles(env).map((r) => r.name), ['backend', 'debugger', 'designer', 'devops', 'enduser', 'frontend', 'researcher', 'reviewer', 'security', 'tester']);
      assert.equal(loadRole('designer', env).category, 'hard');
      assert.deepEqual(loadRole('designer', env).skills, ['design']);

      mkdirSync(join(homeOf(env), 'roles'), { recursive: true });
      writeFileSync(join(homeOf(env), 'roles', 'designer.md'), '---\ndescription: our designer\ncategory: premium\n---\nUse the brand kit.\n');
      writeFileSync(join(homeOf(env), 'roles', 'writer.md'), '---\ndescription: docs and copy\n---\nPlain words.\n');
      const own = loadRole('designer', env);
      assert.equal(own.category, 'premium');
      assert.deepEqual(own.skills, [], 'nothing of the built-in is kept');
      assert.ok(listRoles(env).some((r) => r.name === 'writer'), 'a new role is listed');
    } finally {
      cleanup(dir);
    }
  });

  it('refuses an unknown role, naming the ones there are, and a role file without a description or category it knows', () => {
    const { dir, env } = makeHome();
    try {
      assert.throws(() => loadRole('painter', env), /Unknown role "painter"\. Roles: backend, debugger, designer, devops, enduser, frontend, researcher, reviewer, security, tester/);
      mkdirSync(join(homeOf(env), 'roles'), { recursive: true });
      writeFileSync(join(homeOf(env), 'roles', 'odd.md'), '---\ncategory: hard\n---\nBody.\n');
      assert.throws(() => loadRole('odd', env), /needs a description/);
      writeFileSync(join(homeOf(env), 'roles', 'odd.md'), '---\ndescription: x\ncategory: huge\n---\nBody.\n');
      assert.throws(() => loadRole('odd', env), /category "huge" is not one of/);
    } finally {
      cleanup(dir);
    }
  });

  it("gives a crew member the role's instructions, its skills and its general notes plus only this project's", () => {
    const { dir, env } = makeHome();
    try {
      writeNotes(env, 'designer', '_general.md', 'The user dislikes loud themes.\n');
      writeNotes(env, 'designer', 'shop.md', 'The design system lives in src/ui/tokens.ts.\n');
      writeNotes(env, 'designer', 'blog.md', 'The blog uses serif headings.\n');
      const text = roleSection('designer', 'shop', env);
      assert.match(text, /^## Your role: designer\n\nYou own how the work looks and feels\./);
      assert.match(text, /Load these skills before the work: design\./);
      assert.match(text, /## designer notes [^\n]*\n\nThe user dislikes loud themes\.\nThe design system lives in src\/ui\/tokens\.ts\.$/);
      assert.doesNotMatch(text, /serif/, "another project's notes stay out");
      assert.doesNotMatch(roleSection('designer', undefined, env), /tokens\.ts/, 'a scratch task gets the general notes only');
      assert.doesNotMatch(roleSection('backend', 'shop', env), /notes|Load these skills/, 'no notes and no skills: no empty sections');
    } finally {
      cleanup(dir);
    }
  });

  it('cuts a notes file over its budget on a line, says so, and the digest line flags it', () => {
    const { dir, env } = makeHome();
    try {
      assert.match(roleNotesLine(env), /role notes: .*0 files ---$/);
      const lines = Array.from({ length: 80 }, (_, i) => `Note number ${i} about how this project is styled.`);
      writeNotes(env, 'designer', '_general.md', lines.join('\n'));
      const text = roleSection('designer', undefined, env);
      const notes = text.slice(text.indexOf('## designer notes'));
      assert.match(notes, /\nNote number 0 about/);
      assert.doesNotMatch(notes, /Note number 79/);
      assert.match(notes, /\(more notes were cut here: this file is over its budget\)$/);
      assert.ok(Buffer.byteLength(notes) < NOTES_FILE_BYTES + 200, 'the cut keeps the notes within budget');
      assert.match(roleNotesLine(env), /1 file; OVER BUDGET \(trim with \/remember\): designer\/_general\.md ---$/);
      assert.match(cli(env, ['digest']).out, /--- role notes: /);
    } finally {
      cleanup(dir);
    }
  });
});

describe('spawn --role', () => {
  it("takes the role's category when the lead names none, and the lead's own choice when it does", () => {
    const { dir, env } = homeWithCategories();
    try {
      const byRole = cli(env, ['spawn', '--scratch', '--role', 'designer', '--dry-run'], 'Title: Restyle\nDone when: it looks right');
      assert.equal(byRole.code, 0, byRole.err);
      assert.match(byRole.out, /\(role designer, hard, model hard-model/);
      const chosen = cli(env, ['spawn', '--scratch', '--role', 'designer', '--category', 'normal', '--dry-run'], 'Title: Restyle\nDone when: it looks right');
      assert.equal(chosen.code, 0, chosen.err);
      assert.match(chosen.out, /\(role designer, normal, model normal-model/);
      const unknown = cli(env, ['spawn', '--scratch', '--role', 'painter', '--dry-run'], 'Title: x');
      assert.notEqual(unknown.code, 0);
      assert.match(unknown.err, /Unknown role "painter"/);
      assert.match(cli(env, ['dispatch']).out, /Roles: [^\n]*\n  backend \(normal\): [^\n]*\n  debugger \(hard\): [^\n]*\n  designer \(hard\): /);
    } finally {
      cleanup(dir);
    }
  });

  it("writes the role and its project notes into the crew member's prompt, and a reviewer is the reviewer role", async () => {
    const { dir, env } = makeHome();
    try {
      cli(env, ['add', makeRepo(join(dir, 'shop')), '--mode', 'local-only']);
      writeNotes(env, 'designer', 'shop.md', 'Buttons use the pill shape.\n');
      const spawned = cli(env, ['spawn', '--project', 'shop', '--survey', '--role', 'designer'], 'Title: Audit the buttons\n## Intent\nAudit.\n## mate spec\nDone when: a report exists');
      assert.equal(spawned.code, 0, spawned.err);
      const id = idFrom(spawned.out);
      assert.equal(getTask(id, env)?.role, 'designer');
      await waitFor(id, env, ['done', 'failed']);
      const prompt = readFileSync(join(homeOf(env), 'state', 'tasks', id, 'prompt.md'), 'utf8');
      assert.match(prompt, /## Your role: designer[\s\S]*Buttons use the pill shape\.[\s\S]*## Project notes \(hard rules\)/, 'the role sits before the project notes');

      const review = cli(env, ['spawn', '--review', id], 'Check the audit.');
      assert.equal(review.code, 0, review.err);
      const rid = idFrom(review.out);
      assert.equal(getTask(rid, env)?.role, 'reviewer');
      await waitFor(rid, env, ['done', 'failed']);
      const reviewPrompt = readFileSync(join(homeOf(env), 'state', 'tasks', rid, 'prompt.md'), 'utf8');
      assert.match(reviewPrompt, /## You are a reviewer[\s\S]*The verdict must be the first word[\s\S]*## Your role: reviewer\n\nYou are the last check before the work lands/);
    } finally {
      cleanup(dir);
    }
  });

  it('a reviewer or survey of any role keeps its no-change rules, and --agent alone ignores the role category', () => {
    const { dir, env } = homeWithCategories();
    try {
      const own = cli(env, ['spawn', '--scratch', '--role', 'designer', '--agent', 'fake', '--dry-run'], 'Title: Restyle\nDone when: done');
      assert.equal(own.code, 0, own.err);
      assert.doesNotMatch(own.out, /hard/, 'the lead chose the agent: no role category');
      const review = memberPrompt({ id: 'r-1', project: 'p', cwd: '/w', followUps: [], reviewOf: 'x-1', role: 'designer' } as unknown as Task, 'Title: review', undefined, undefined, env);
      assert.match(review, /do not edit, commit[\s\S]*The verdict must be the first word[\s\S]*## Your role: designer[\s\S]*Your role is a lens for this task/);
      const build = memberPrompt({ id: 'b-1', project: 'p', cwd: '/w', followUps: [], kind: 'build', role: 'designer' } as unknown as Task, 'Title: build', undefined, undefined, env);
      assert.doesNotMatch(build, /a lens for this task/, 'a build may change things');
    } finally {
      cleanup(dir);
    }
  });
});

describe('a role that breaks after spawn', () => {
  it('falls back to the snapshot taken at spawn, and dispatch names the broken file but still lists the others', () => {
    const { dir, env } = makeHome();
    try {
      mkdirSync(join(homeOf(env), 'roles'), { recursive: true });
      writeFileSync(join(homeOf(env), 'roles', 'writer.md'), '---\ndescription: docs\n---\nPlain words.\n');
      const t = { project: 'p', role: 'writer', roleText: roleSection('writer', 'p', env) };
      writeFileSync(join(homeOf(env), 'roles', 'writer.md'), 'no front matter\n');
      assert.match(roleFor(t, env), /## Your role: writer\n\nPlain words\./);
      assert.match(roleFor({ project: 'p', reviewOf: 'x-1' }, env), /## Your role: reviewer/, 'a reviewer from before roles is the reviewer');
      const out = cli(env, ['dispatch']).out;
      assert.match(out, /  writer: BROKEN, cannot be used until fixed: .*front matter/);
      assert.match(out, /  designer \(hard\): /, 'no categories in config: roles are still listed');
    } finally {
      cleanup(dir);
    }
  });

  it('measures the budget the same way in the prompt and the digest, CRLF or not', () => {
    const { dir, env } = makeHome();
    try {
      const line = 'Ünïcode note that fits.';
      const lines = Array.from({ length: Math.floor(NOTES_FILE_BYTES / (Buffer.byteLength(line) + 2)) }, () => line);
      writeNotes(env, 'designer', '_general.md', lines.join('\r\n') + '\r\n');
      assert.doesNotMatch(roleSection('designer', undefined, env), /were cut/);
      assert.doesNotMatch(roleNotesLine(env), /OVER BUDGET/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('the enduser role', () => {
  it('is a reviewer judged by its role: no code-review checks, the no-change rule, an evidence folder and the verdict', () => {
    const { dir, env } = makeHome();
    try {
      const prompt = memberPrompt({ id: 'e-1', project: 'p', cwd: '/w', followUps: [], reviewOf: 'b-1', role: 'enduser' } as unknown as Task, 'Title: use it', undefined, undefined, env);
      assert.match(prompt, /do not edit, commit, stage, reset or delete anything\. Running the app is fine/);
      assert.doesNotMatch(prompt, /blast radius|\*\*unproven\*\*/);
      assert.match(prompt, /Files you make as evidence \(screenshots, logs\) go in [^\n]*\/data\/e-1\./);
      assert.match(prompt, /PASS - <findings> only if your role finds nothing that should stop this work from landing/);
      assert.match(prompt, /## Your role: enduser[\s\S]*non-technical first-timer[\s\S]*A breaker[\s\S]*Load these skills before the work: agent-browser\./);
      const review = memberPrompt({ id: 'r-1', project: 'p', cwd: '/w', followUps: [], reviewOf: 'b-1', role: 'reviewer' } as unknown as Task, 'Title: review', undefined, undefined, env);
      assert.match(review, /blast radius[\s\S]*no risk is left unproven/, 'the code reviewer keeps its checks');
    } finally {
      cleanup(dir);
    }
  });
});

