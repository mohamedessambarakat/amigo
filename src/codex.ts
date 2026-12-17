import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join, resolve, sep, win32 } from 'node:path';
import { resolveExecutable, spawnSyncShim } from './command.ts';
import { withLock } from './fsx.ts';
import { cliPath, lockPath } from './paths.ts';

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

/**
 * Tables Codex writes into a profile itself: the hook approvals ([hooks.state...], keyed by this file's path) and its own UI notes.
 * They are kept when mate rewrites the file, so the user approves mate's hooks once, not at every start.
 */
function codexOwnTables(text: string): string {
  const out: string[] = [];
  let keep = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) keep = /^\s*\[(hooks\.state|tui)\b/.test(line);
    if (keep) out.push(line);
  }
  return out.join('\n').trim();
}

/** The trust entries a profile holds, as written (trustKey form). */
function trustedIn(text: string): string[] {
  return [...text.matchAll(/^\[projects\.("(?:[^"\\]|\\.)*")\]$/gm)].map((m) => JSON.parse(m[1] as string) as string);
}

export function writeProfile(name: string, p: ProfileInput, env: NodeJS.ProcessEnv = process.env): string {
  const file = profilePath(name, env);
  mkdirSync(codexHome(env), { recursive: true });
  const old = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const own = codexOwnTables(old);
  writeFileSync(file, `${profileText(p)}${own ? `\n${own}\n` : ''}`);
  return profileName(name);
}

/** The one crew profile every Codex crew member uses: hooks (approved once by the user) and the folders mate trusts for them. */
export const MEMBER_PROFILE = 'member';

/**
 * Add (or drop) folders in the crew profile's trust table, keeping what else it holds. Under a lock: crew members start in parallel.
 * Model and effort are not here: they differ per task and go on the command line.
 */
export function updateMemberProfile(change: { add?: string[]; remove?: string[] }, env: NodeJS.ProcessEnv = process.env): string {
  return withLock(lockPath('codex-member-profile', env), () => {
    const file = profilePath(MEMBER_PROFILE, env);
    const old = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const drop = new Set((change.remove ?? []).map((d) => trustKey(d)));
    const trust = [...new Set([...trustedIn(old), ...(change.add ?? []).map((d) => trustKey(d))])].filter((k) => !drop.has(k));
    return writeProfile(MEMBER_PROFILE, { hooks: memberHooks(), trust: trust.map(fromTrustKey) }, env);
  });
}

/** A trust key back to a folder path: trustKey of it gives the same key again. */
const fromTrustKey = (key: string): string => key;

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
export function codexTemplate(template: string[], o: { profile: string; cwd?: string; addDirs?: string[]; resume?: string; model?: string; effort?: string }): string[] {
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
    // Plain words, so the Windows .cmd shim needs no quoting for them (a model or effort with anything else is refused).
    ...(o.model ? ['-m', plainWord(o.model, 'model')] : []),
    ...(o.effort ? ['-c', `model_reasoning_effort=${plainWord(o.effort, 'effort')}`] : []),
    ...flags,
    ...prompt,
  ];
}

const plainWord = (v: string, what: string): string => {
  if (!/^[A-Za-z0-9._-]+$/.test(v)) throw new Error(`Codex ${what} "${v}" must be letters, digits, dot, dash or underscore`);
  return v;
};

/**
 * Wake an idle Codex session with one line through Codex itself (`codex queue`): it reaches the session whether or not its tab is
 * in front, and leaves whatever the user is typing in its input box alone (tested with Codex 0.177). cmd.exe cannot carry a double
 * quote or a percent sign in an argument, so those are replaced. Returns null when it was queued, else why not.
 */
export function queueMessage(session: string, text: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!validSessionId(session)) return `no Codex session id to queue for (${String(session)})`;
  const file = resolveExecutable('codex', env);
  if (!file) return 'codex is not on PATH';
  const line = text.replace(/\r?\n/g, ' | ').replace(/"/g, "'").replace(/%/g, ' percent');
  const r = spawnSyncShim(file, ['queue', '--thread', session, '--message', line], { encoding: 'utf8', env, timeout: 30_000, windowsHide: true });
  if (r.error) return r.error.message;
  return r.status === 0 ? null : (r.stderr || r.stdout || `codex queue exited ${r.status}`).trim().split(/\r?\n/).at(-1) ?? 'codex queue failed';
}

/** Codex's session ids are UUIDs; a hook's value is checked before it is ever put on a command line. */
export const validSessionId = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s);
