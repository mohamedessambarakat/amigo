import { existsSync, readdirSync, renameSync, statSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { holderAlive, readSessionLock } from './session.ts';
import { listTasks } from './tasks.ts';
import { run } from './proc.ts';
import { projectsDir, worktreePoolDir } from './paths.ts';

/** Folders under `root` (a few levels down) that are linked git worktrees: their `.git` is a file. */
function gitWorktreesUnder(root: string, depth = 5): string[] {
  if (depth < 0 || !existsSync(root)) return [];
  const dotGit = join(root, '.git');
  if (existsSync(dotGit) && statSync(dotGit).isFile()) return [root];
  return readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== '.git').flatMap((e) => gitWorktreesUnder(join(root, e.name), depth - 1));
}

/** The default home before mate was called mate. */
export const formerHome = (userHome: string = os.homedir()): string => join(userHome, '.amigo');

/**
 * Move the default home from ~/.amigo to ~/.mate, once. Only the default home moves: a MATE_HOME someone chose stays where it is.
 * Task records and git worktrees hold absolute paths, so the move waits until no task is open and no session holds the old home;
 * it then reports what still runs and changes nothing. Returns a line for the user, or null when there was nothing to do.
 */
export function migrateHome(env: NodeJS.ProcessEnv = process.env, userHome: string = os.homedir()): string | null {
  if (env.MATE_HOME) return null;
  const from = formerHome(userHome);
  const to = join(userHome, '.mate');
  if (existsSync(to) || !existsSync(from)) return null;
  const oldEnv = { ...env, MATE_HOME: from };
  const open = listTasks(oldEnv).filter((t) => t.status !== 'closed');
  if (open.length) {
    throw new Error(`mate moves its home from ${from} to ${to}, but ${open.length} task${open.length === 1 ? ' is' : 's are'} still open there (${open.map((t) => t.id).join(', ')}). Finish or close them with the old amigo command first, then start mate again.`);
  }
  const lock = readSessionLock(oldEnv);
  if (lock && holderAlive(lock)) throw new Error(`mate moves its home from ${from} to ${to}, but an amigo session (pid ${lock.pid}) still runs there. Close it, then start mate again.`);
  try {
    renameSync(from, to);
  } catch (err) {
    throw new Error(`Could not move ${from} to ${to}: ${(err as Error).message}. Close anything that has a file or terminal open in it, then start mate again.`);
  }
  // The worktree pool moved with the clones: each pooled worktree and its clone still name each other by the old paths. git
  // worktree repair, given the new paths, rewrites both sides (a prune would instead drop them and leave the pool broken).
  const clones = existsSync(projectsDir({ MATE_HOME: to })) ? readdirSync(projectsDir({ MATE_HOME: to })).map((n) => join(projectsDir({ MATE_HOME: to }), n)) : [];
  const pooled = gitWorktreesUnder(worktreePoolDir({ MATE_HOME: to }));
  for (const clone of clones) if (pooled.length) run('git', ['-C', clone, 'worktree', 'repair', ...pooled], { timeoutMs: 60_000 });
  return `Moved your home from ${from} to ${to} (amigo is now mate).`;
}
