import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join, resolve, sep, win32 } from 'node:path';
import { cliPath } from './paths.ts';

/**
 * Codex crew members (and a Codex lead) run as live interactive sessions in their tab, like Claude Code ones. What differs:
 *
 *   - Hooks, model, effort and folder trust go in a profile file, $CODEX_HOME/mate-<name>.config.toml, chosen with `-p`. Codex on
 *     Windows is an npm .cmd shim, so nothing that needs quoting goes on its command line.
 *   - Codex picks the session id itself; it arrives in the first hook (session_id) and is resumed with `codex resume <id>`.
 *   - Its hooks carry the same payload as Claude Code's (session_id, transcript_path, stop_hook_active, last_assistant_message), so
 *     `mate _hook prompt|stop` serves both. A Stop hook must print JSON: `{}` when it has nothing to say.
 *   - The workspace-write sandbox blocks commits in a linked worktree and git over https; `--approve-for-me` sends those actions to
 *     Codex's automatic reviewer with the sandbox still on (tested with Codex 0.177).
 */

/** A template whose command is Codex. */
export function isCodex(template: string[]): boolean {
  return /^codex(\.(exe|cmd|ps1))?$/i.test(win32.basename(template[0] ?? ''));
}

/**
 * $CODEX_HOME, else ~/.codex. With MATE_HOME in the temp folder (tests) MATE_CODEX_HOME is required, so a test can never write the
 * user's real Codex settings.
 */
export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MATE_CODEX_HOME) return env.MATE_CODEX_HOME;
  const tmp = resolve(os.tmpdir()).toLowerCase();
  if (env.MATE_HOME && (resolve(env.MATE_HOME).toLowerCase() + sep).startsWith(tmp + sep)) {
    throw new Error('MATE_HOME is in the temp folder but MATE_CODEX_HOME is not set; refusing to touch the real Codex settings');
  }
  return env.CODEX_HOME || join(os.homedir(), '.codex');
}

export const profileName = (name: string): string => `mate-${name}`;
const profilePath = (name: string, env: NodeJS.ProcessEnv): string => join(codexHome(env), `${profileName(name)}.config.toml`);

/** A TOML basic string. */
const str = (s: string): string => JSON.stringify(s);

export interface ProfileInput {
  model?: string;
  effort?: string;
  /** Hooks to run as `mate <command> <name>`, by Codex event. */
  hooks: Record<string, { command: string; name: string; timeout: number; async?: boolean }[]>;
  /** Instructions added to the session's own (developer_instructions): the lead's contract. */
  instructions?: string;
  /** Folders Codex should trust (load their .codex/ layer without the trust dialog). */
  trust?: string[];
}

/**
 * How Codex names a folder in its trust table. On Windows it lowercases the path and uses backslashes (`d:\\work\\repo`); another
 * spelling is not matched and the trust question still shows (tested with Codex 0.177).
 */
export function trustKey(dir: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? win32.resolve(dir).toLowerCase() : resolve(dir);
}

/** The profile file's text. */
export function profileText(p: ProfileInput): string {
  const node = `node "${cliPath.replaceAll('\\', '/')}"`;
  const lines = ['# Written by mate for one session; mate removes it when the task closes.'];
  if (p.model) lines.push(`model = ${str(p.model)}`);
  if (p.effort) lines.push(`model_reasoning_effort = ${str(p.effort)}`);
  if (p.instructions) lines.push(`developer_instructions = ${str(p.instructions)}`);
  lines.push('', '[features]', 'hooks = true');
  for (const dir of p.trust ?? []) lines.push('', `[projects.${str(trustKey(dir))}]`, 'trust_level = "trusted"');
  for (const [event, list] of Object.entries(p.hooks)) {
    lines.push('', `[[hooks.${event}]]`);
    for (const h of list) {
      lines.push(`[[hooks.${event}.hooks]]`, 'type = "command"', `command = ${str(`${node} ${h.command} ${h.name}`)}`, `timeout = ${h.timeout}`);
      if (h.async) lines.push('async = true');
    }
  }
  return `${lines.join('\n')}\n`;
}

export function writeProfile(name: string, p: ProfileInput, env: NodeJS.ProcessEnv = process.env): string {
  const file = profilePath(name, env);
  mkdirSync(codexHome(env), { recursive: true });
  writeFileSync(file, profileText(p));
  return profileName(name);
}

export function removeProfile(name: string, env: NodeJS.ProcessEnv = process.env): void {
  rmSync(profilePath(name, env), { force: true });
}

/** Profiles of tasks that no longer exist (a close that died midway): mate clear offers them. */
export function strayProfiles(open: Set<string>, env: NodeJS.ProcessEnv = process.env): string[] {
  const dir = codexHome(env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((f) => /^mate-(.+)\.config\.toml$/.exec(f)?.[1])
    .filter((id): id is string => Boolean(id) && id !== 'lead' && !open.has(id as string))
    .map((id) => profilePath(id, env));
}

/** A crew member's hooks: the turn start and the turn end, the same commands Claude crew members run. */
export function memberHooks(stopTimeoutSeconds = 15): ProfileInput['hooks'] {
  return {
    UserPromptSubmit: [{ command: '_hook', name: 'prompt', timeout: 15 }],
    Stop: [{ command: '_hook', name: 'stop', timeout: Math.max(15, stopTimeoutSeconds) }],
  };
}

/**
 * The full Codex command for a crew member or the lead: the template's own flags (sandbox and approval, the user's choice), the
 * profile, the working folder and the extra writable folders. A resumed session is `codex resume <id> ...`.
 */
export function codexTemplate(template: string[], o: { profile: string; cwd?: string; addDirs?: string[]; resume?: string }): string[] {
  const [cmd, ...rest] = template as [string, ...string[]];
  const own = rest.filter((a) => a !== 'exec' && a !== 'e');
  const prompt = own.filter((a) => a.includes('{prompt}'));
  const flags = own.filter((a) => !a.includes('{prompt}'));
  return [
    cmd,
    ...(o.resume ? ['resume', o.resume] : []),
    '-p',
    o.profile,
    ...(o.cwd ? ['-C', o.cwd] : []),
    ...(o.addDirs ?? []).flatMap((d) => ['--add-dir', d]),
    ...flags,
    ...prompt,
  ];
}

/** Codex's session ids are UUIDs; a hook's value is checked before it is ever put on a command line. */
export const validSessionId = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s);
