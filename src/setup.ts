import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { agentKind, leadKind, loadConfig, validateConfig, type Config } from './config.ts';
import { writeJsonAtomic } from './fsx.ts';
import { configPath } from './paths.ts';
import { CATEGORIES, effortsFor, type Categories, type CategoryName, type LeadSettings, type Profile } from './settings.ts';
import { installSkills } from './skills.ts';

/**
 * `mate setup`: the questions an install asks once, all changeable later by running it again or editing config.json. Every answer
 * has a default (the current setting, else a built-in one), so Enter keeps it. A profile is written `agent:model:effort`; a
 * category takes several, comma-separated, best first.
 */

/** Built-in categories: Claude first, Codex beside it. bestFor is how the lead tells equally possible models apart. */
export const DEFAULT_CATEGORIES: Categories = {
  simple: {
    when: 'trivial, mechanical work with no judgment: rewording a commit, PR or doc, a rename, a typo, running one command and reporting its output',
    use: [
      { agent: 'claude', model: 'haiku', effort: 'medium', bestFor: 'quick, high-volume work: renames, rewording, pulling facts out of text' },
      { agent: 'codex', model: 'gpt-6-luna', effort: 'medium', bestFor: 'quick mechanical edits and shell chores' },
    ],
  },
  normal: {
    when: 'a well-specified build: the brief names the change, the files or area and checkable Done-when criteria, and no open design question is left',
    use: [
      { agent: 'claude', model: 'sonnet', effort: 'medium', bestFor: 'most builds: speed and intelligence when the brief already holds the thinking' },
      { agent: 'codex', model: 'gpt-6.1-terra', effort: 'medium', bestFor: 'well-specified builds, tests and refactors' },
    ],
  },
  hard: {
    when: 'a bug whose cause is not known, work touching auth, payments, migrations, concurrency or data loss, a change across several modules, UI and design work that needs taste, or a survey, plan or review with open questions',
    use: [
      { agent: 'claude', model: 'opus', effort: 'medium', bestFor: 'long agentic coding and knowledge work, and design that needs taste' },
      { agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', bestFor: 'hard debugging and careful multi-module changes' },
    ],
  },
  premium: {
    when: 'the hardest work: architecture where a wrong call is expensive, or a problem a hard attempt did not solve',
    use: [
      { agent: 'claude', model: 'fable', effort: 'medium', bestFor: 'demanding reasoning over a long task' },
      { agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium', bestFor: 'deep reasoning on a problem other models did not crack' },
    ],
  },
};

export const describeProfile = (p: { agent?: string; model?: string; effort?: string }): string => [p.agent, p.model, p.effort].filter(Boolean).join(':');

/** `agent[:model[:effort]]`, checked against the configured agents and the efforts each takes. */
export function parseProfile(text: string, config: Pick<Config, 'agents'>, role: 'lead' | 'member' = 'member'): Required<Pick<Profile, 'agent'>> & Profile {
  const [agent = '', model = '', effort = '', ...extra] = text.trim().split(':').map((x) => x.trim());
  if (!agent || extra.length) throw new Error(`"${text}" is not agent:model:effort`);
  if (!config.agents[agent]) throw new Error(`"${agent}" is not a configured agent (${Object.keys(config.agents).join(', ') || 'none yet'})`);
  const takes = effortsFor(role === 'lead' ? leadKind(config.agents[agent]) : agentKind(config.agents[agent]));
  if (effort && !takes.includes(effort as never)) throw new Error(`${agent} takes effort ${takes.join(', ')}, not "${effort}"`);
  return { agent, ...(model ? { model } : {}), ...(effort ? { effort: effort as Profile['effort'] } : {}) };
}

/** A category's models from a comma-separated answer; bestFor notes are kept for models the category already listed. */
export function parseUse(text: string, config: Pick<Config, 'agents'>, before: Profile[]): Profile[] {
  const use = text
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const p = parseProfile(x, config);
      const note = before.find((b) => b.agent === p.agent && b.model === p.model)?.bestFor;
      return note ? { ...p, bestFor: note } : p;
    });
  if (!use.length) throw new Error('name at least one model');
  return use;
}

/** The folder of the user's agent memory Claude Code is set to use, if any (autoMemoryDirectory in ~/.claude/settings.json). */
export function detectMemoryDir(userHome: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  try {
    const s = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR || join(userHome, '.claude'), 'settings.json'), 'utf8')) as { autoMemoryDirectory?: unknown };
    return typeof s.autoMemoryDirectory === 'string' && existsSync(s.autoMemoryDirectory) ? s.autoMemoryDirectory : '';
  } catch {
    return '';
  }
}

export type Ask = (question: string, fallback: string) => Promise<string>;

/** Ask until the answer parses. An empty answer takes the fallback. */
async function askUntil<T>(ask: Ask, question: string, fallback: string, parse: (s: string) => T, say: (s: string) => void): Promise<T> {
  for (;;) {
    const answer = (await ask(question, fallback)).trim() || fallback;
    try {
      return parse(answer);
    } catch (err) {
      say(`  ${(err as Error).message}. Try again.`);
    }
  }
}

/** Every answer, from the current config. The result is validated as a whole before anything is written. */
export async function setupConfig(current: Config, ask: Ask, say: (s: string) => void, defaults: { memoryDir: string }): Promise<Config> {
  const userName = (await ask('Your first name (mate uses it now and then)', current.userName)).trim() || current.userName;
  const memoryFallback = current.memoryDir || defaults.memoryDir;
  const memoryDir = (await ask('Your agent memory folder (mate saves your preferences there; "-" for none)', memoryFallback)).trim() || memoryFallback;
  const leaders = Object.keys(current.agents).filter((a) => leadKind(current.agents[a]) !== 'other');
  if (!leaders.length) throw new Error('No agent that can lead is configured: install Claude Code or Codex, then run mate setup again.');
  say(`\nThe lead is the session you talk to. Agents that can lead: ${leaders.join(', ')}.`);
  const leadDefault = describeProfile(current.lead?.agent ? current.lead : { agent: leaders[0], ...(leaders[0] === 'claude' ? { model: 'opus', effort: 'medium' } : {}) });
  const lead = await askUntil(ask, 'Lead (agent:model:effort)', leadDefault, (s) => {
    const p = parseProfile(s, current, 'lead');
    if (!leaders.includes(p.agent)) throw new Error(`${p.agent} cannot lead (only ${leaders.join(', ')})`);
    return p as LeadSettings;
  }, say);
  say('\nCrew categories: list the models for each, best first, as agent:model:effort, comma-separated. Enter keeps what is shown.');
  const base = current.categories ?? DEFAULT_CATEGORIES;
  const categories = {} as Categories;
  for (const name of CATEGORIES as readonly CategoryName[]) {
    const cat = base[name];
    // Built-in profiles for an agent that is not configured are left out of the default.
    const offered = cat.use.filter((p) => current.agents[p.agent]);
    const use = await askUntil(ask, `${name} (${cat.when.split(':')[0]})`, offered.map(describeProfile).join(', '), (s) => parseUse(s, current, cat.use), say);
    categories[name] = { when: cat.when, use };
  }
  return validateConfig({ ...current, userName, memoryDir: memoryDir === '-' ? '' : memoryDir, lead, categories }, configPath());
}

/** Run the questions in this terminal (or take every default with --yes) and write config.json. Returns lines to print. */
export async function runSetup(env: NodeJS.ProcessEnv, opts: { yes?: boolean; name?: string; memoryDir?: string; lead?: string } = {}): Promise<string[]> {
  const out = installSkills(undefined, env);
  const current = loadConfig(env);
  const preset = { ...current, ...(opts.name !== undefined ? { userName: opts.name } : {}), ...(opts.memoryDir !== undefined ? { memoryDir: opts.memoryDir } : {}), ...(opts.lead ? { lead: parseProfile(opts.lead, current, 'lead') as LeadSettings } : {}) };
  const interactive = !opts.yes && process.stdin.isTTY;
  if (!interactive && !opts.yes) throw new Error('mate setup asks its questions in a terminal: run it there, or pass --yes to take the defaults (with --name, --memory-dir and --lead to set those).');
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  const ask: Ask = async (q, fallback) => (rl ? rl.question(`${q}${fallback ? ` [${fallback}]` : ''}: `) : fallback);
  try {
    const next = await setupConfig(preset, ask, (s) => process.stdout.write(`${s}\n`), { memoryDir: detectMemoryDir(os.homedir(), env) });
    writeJsonAtomic(configPath(env), next);
    out.push(`Saved ${configPath(env)}: lead ${describeProfile(next.lead ?? {})}${next.userName ? `, name ${next.userName}` : ''}${next.memoryDir ? `, memory ${next.memoryDir}` : ''}. Run mate setup again, or edit that file, to change any of it.`);
    return out;
  } finally {
    rl?.close();
  }
}
