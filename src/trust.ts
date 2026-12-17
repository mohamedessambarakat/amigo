import { lstatSync, readFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { defaultBranch } from './projects.ts';
import { run } from './proc.ts';

/** Per agent, the project files whose hooks (and other commands) run unprompted in a trusted folder. */
const SETTINGS_FILES = { claude: ['.claude/settings.json', '.claude/settings.local.json'], codex: ['.codex/config.toml', '.codex/hooks.json'] } as const;

/** Settings keys that name a command Claude Code runs on its own. */
const COMMAND_KEYS = ['hooks', 'statusLine', 'apiKeyHelper'];

const lf = (s: string): string => s.replace(/\r\n/g, '\n');

/** Does this settings file define a command (hooks, a status line, an API key helper)? An unreadable file counts as one. */
function definesCommands(text: string, file: string): boolean {
  // A Codex project layer can set hooks, rules and commands in several ways: any such file counts as one that needs the user's yes.
  if (file.startsWith('.codex/')) return true;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | null;
    return Boolean(parsed && typeof parsed === 'object' && COMMAND_KEYS.some((k) => parsed[k] !== undefined && parsed[k] !== null));
  } catch {
    return true;
  }
}

/**
 * Why a crew member's folder must not be auto-trusted in ~/.claude.json, or null when it may be. Trust makes Claude Code run
 * the hooks in the folder's .claude/settings.json and .claude/settings.local.json without asking, in the crew member's and any
 * reviewer's session. The rule, for each of the two files:
 *   - it must read the same in the folder as on the clone's origin default branch (origin/<default>), absent on both sides
 *     counting as the same: a crew member that added or edited one, or deleted the project's, is not trusted;
 *   - when the default branch's own file defines commands (hooks, statusLine, apiKeyHelper), the project must be one the user
 *     confirmed with `mate add --trust-hooks`.
 * Not trusting is not failing: the session still opens, and Claude Code asks the user itself.
 */
export function settingsTrustProblem(repo: string, dir: string, trustHooks: boolean, agent: 'claude' | 'codex' = 'claude'): string | null {
  const def = defaultBranch(repo);
  if (!def) return `the default branch of ${repo} is unknown, so its .claude settings cannot be compared`;
  const base = `origin/${def}`;
  if (run('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `${base}^{commit}`]).status !== 0) return `${base} does not exist in ${repo}, so the .claude settings cannot be compared`;
  const unconfirmed: string[] = [];
  for (const file of SETTINGS_FILES[agent]) {
    const shown = run('git', ['-C', repo, 'show', `${base}:${file}`]);
    const original = shown.status === 0 ? lf(shown.stdout) : null;
    const path = join(dir, file);
    let current: string | null = null;
    const stat = lstatSyncOrNull(path);
    if (stat) {
      if (stat.isSymbolicLink()) return `${file} is a link, which is not the ${base} version`;
      current = lf(readFileSync(path, 'utf8'));
    }
    if (current !== original) {
      return `${file} differs from ${base}'s (${original === null ? 'it is not on the default branch' : current === null ? 'it was deleted' : 'it was edited'}): its hooks would run unprompted`;
    }
    if (original !== null && definesCommands(original, file)) unconfirmed.push(file);
  }
  if (unconfirmed.length && !trustHooks) return `${unconfirmed.join(' and ')} defines hooks (or another command) and the user has not confirmed this project's hooks (if they are fine, confirm them once: mate add <its source> --trust-hooks)`;
  return null;
}

function lstatSyncOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}
