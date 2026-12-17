import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { resolveExecutable } from './command.ts';
import { loadConfig } from './config.ts';
import { writeJsonAtomic } from './fsx.ts';
import { codeRoot, configPath, home } from './paths.ts';
import { TEMPLATES } from './templates.ts';

/**
 * mate's commands (/afk, /quiet, /catchup, /rundown, /remember, /updatemate, and /mate, which reloads the instructions) live in the
 * mate home, where the lead session runs: Claude Code reads <home>/.claude/skills and Codex <home>/.agents/skills only for a session
 * in that folder, so no other session lists them. The lead start writes them fresh each time; nothing goes into ~/.claude.
 */

/** Marks files mate wrote, so removal never deletes anything else. Files the old amigo wrote carry its marker. */
export const MARKER = 'installed by mate';
const MARKERS = [MARKER, 'installed by amigo'];

export const userSkillsDir = (root: string = codeRoot): string => join(root, 'skills', 'user');
export const USER_SKILLS: readonly string[] = ['catchup', 'rundown', 'remember', 'updatemate', 'afk', 'quiet'];
/** Every name mate's commands had in ~/.claude/skills before they moved to the home, including amigo's. */
const OLD_GLOBAL = ['mate', 'amigo', 'updateamigo', ...USER_SKILLS];

/** The skill folders of the home, one per agent that can lead. */
export const homeSkillDirs = (env: NodeJS.ProcessEnv = process.env): string[] => [join(home(env), '.claude', 'skills'), join(home(env), '.agents', 'skills')];

const RELOAD = `---\nname: mate\ndescription: Reload mate's instructions in the lead session. Use only when the user runs /mate.\n---\n\n<!-- ${MARKER} -->\n\nRun this shell command and follow the instructions it prints, exactly:\n\n    mate brief\n`;

/** A user skill's text with mate's marker after its front matter. */
export function userSkillContent(name: string, root: string = codeRoot): string {
  const src = readFileSync(join(userSkillsDir(root), name, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
  const end = src.indexOf('\n---\n', 4);
  if (!src.startsWith('---\n') || end < 0) throw new Error(`skills/user/${name}/SKILL.md has no front matter`);
  return `${src.slice(0, end + 5)}\n<!-- ${MARKER} -->\n${src.slice(end + 5)}`;
}

const ours = (file: string): boolean => existsSync(file) && MARKERS.some((m) => readFileSync(file, 'utf8').includes(m));

/** Write mate's commands into the home for both agents. A same-named file mate did not write is left alone and reported. */
export function installHomeSkills(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const dir of homeSkillDirs(env)) {
    for (const [name, text] of [['mate', RELOAD] as const, ...USER_SKILLS.map((n) => [n, userSkillContent(n)] as const)]) {
      const file = join(dir, name, 'SKILL.md');
      if (existsSync(file) && !ours(file)) {
        out.push(`skipped /${name}: ${file} was not written by mate`);
        continue;
      }
      mkdirSync(dirname(file), { recursive: true });
      if (!existsSync(file) || readFileSync(file, 'utf8') !== text) writeFileSync(file, text);
    }
  }
  return out;
}

/**
 * Only the default home (~/.mate) cleans up ~/.claude/skills: a home set with MATE_HOME (a second install, a test, a trial run)
 * must never change the commands another install, such as a running amigo, put there.
 */
export const isDefaultHome = (env: NodeJS.ProcessEnv, userHome: string): boolean => resolve(home(env)).toLowerCase() === resolve(join(userHome, '.mate')).toLowerCase();

/** Remove the commands mate (or amigo) once installed in the user's own ~/.claude/skills, where every session listed them. */
export function removeGlobalSkills(userHome: string = os.homedir()): string[] {
  const out: string[] = [];
  for (const name of OLD_GLOBAL) {
    const file = join(userHome, '.claude', 'skills', name, 'SKILL.md');
    if (!ours(file)) continue;
    rmSync(file);
    if (readdirSync(dirname(file)).length === 0) rmSync(dirname(file), { recursive: true });
    out.push(`removed ${file} (mate's commands now load only in mate sessions)`);
  }
  return out;
}

const commandOf = (agent: string): string => TEMPLATES[agent]?.member[0] ?? agent;

/** The known agents to set up: one named, or every one found on PATH. */
export function agentsFor(agent: string | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  if (agent) {
    if (!TEMPLATES[agent]) throw new Error(`No built-in template for "${agent}". Known: ${Object.keys(TEMPLATES).join(', ')} (add others to config.json by hand)`);
    return [agent];
  }
  return Object.keys(TEMPLATES).filter((a) => resolveExecutable(commandOf(a), env) !== null);
}

/** Add the agents' templates to config.json, write mate's commands into the home, and take the old global ones out. */
export function installSkills(agent: string | undefined, env: NodeJS.ProcessEnv = process.env, userHome: string = os.homedir()): string[] {
  const agents = agentsFor(agent, env);
  const out: string[] = [];
  if (!agents.length) out.push(`None of ${Object.keys(TEMPLATES).map(commandOf).join(', ')} is on PATH. Name one to add it anyway: mate install-skill <agent>`);
  const config = loadConfig(env);
  let changed = false;
  for (const name of agents) {
    const configured = Object.entries(config.agents).some(([n, a]) => n === name || a.member[0] === commandOf(name));
    if (configured) continue;
    config.agents[name] = TEMPLATES[name]!;
    changed = true;
    out.push(`${name}: added its template to ${configPath(env)} (${TEMPLATES[name]!.lead ? 'can lead; ' : ''}member: ${TEMPLATES[name]!.member.join(' ')})`);
  }
  if (changed) writeJsonAtomic(configPath(env), config);
  out.push(...installHomeSkills(env), `mate's commands are in ${homeSkillDirs(env).join(' and ')} (they load only in a mate session)`);
  if (isDefaultHome(env, userHome)) out.push(...removeGlobalSkills(userHome));
  return out;
}

/** Delete only files mate wrote: its commands in the home and any left in ~/.claude/skills. */
export function removeSkills(env: NodeJS.ProcessEnv = process.env, userHome: string = os.homedir()): string[] {
  const out: string[] = [];
  for (const dir of homeSkillDirs(env)) {
    for (const name of ['mate', ...USER_SKILLS]) {
      const file = join(dir, name, 'SKILL.md');
      if (!ours(file)) continue;
      rmSync(file);
      if (readdirSync(dirname(file)).length === 0) rmSync(dirname(file), { recursive: true });
      out.push(`removed ${file}`);
    }
  }
  if (isDefaultHome(env, userHome)) out.push(...removeGlobalSkills(userHome));
  return out.length ? out : ['Nothing to remove.'];
}
