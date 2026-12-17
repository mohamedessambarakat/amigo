import { existsSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { DELIVERY_MODES, DEFAULT_MODE, MACHINE_RE, findProject, loadProjects, nameFromSource, remoteDeliveryProblem, sameSource, saveProjects, validProjectName, type DeliveryMode, type Project } from './config.ts';
import { withLock } from './fsx.ts';
import { liveProblem } from './git.ts';
import { clonePath, lockPath, taskDir } from './paths.ts';
import { run } from './proc.ts';
import { crewNow } from './tasks.ts';

export interface ProjectFields {
  name?: string;
  mode?: string;
  yolo?: boolean;
  /** The project has no CI (see Project.noCi). */
  noCi?: boolean;
  /** The user confirmed the project's own Claude hooks (see Project.trustHooks). */
  trustHooks?: boolean;
  /** An hc machine new builds run on (see remote.ts); "" clears it. */
  machine?: string;
  /** A folder path; "" clears it. */
  live?: string;
  notes?: string;
  /** A list replaces the project's list; an empty list clears it. Left out, the old list stays. */
  liveCommands?: string[];
  watch?: string[];
  riskyPaths?: string[];
}

/** How long one clone may take. */
const CLONE_TIMEOUT_MS = 30 * 60_000;

/** A local path as given to git clone is made absolute (the clone's origin must not depend on the caller's folder); a URL stays as it is. */
export function normalizeSource(source: string): string {
  const s = source.trim();
  if (!s) throw new Error('add needs a git URL or a folder to clone');
  if (isAbsolute(s) || existsSync(s)) return resolve(s);
  return s;
}

function checkMode(mode: string | undefined): DeliveryMode | undefined {
  if (mode === undefined) return undefined;
  if (!DELIVERY_MODES.includes(mode as DeliveryMode)) throw new Error(`--mode must be one of ${DELIVERY_MODES.join(', ')}`);
  return mode as DeliveryMode;
}

function checkLive(live: string | undefined): string | undefined {
  if (live === undefined || live === '') return live;
  const abs = resolve(live);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`--live ${abs} is not a folder`);
  return abs;
}


/** What deleting a clone would lose: uncommitted changes, or commits that no remote branch has (a local-only project lands work only in its clone). */
function unlandedWork(clone: string): string[] {
  const problems: string[] = [];
  const status = run('git', ['-C', clone, 'status', '--porcelain']);
  if (status.error || status.status !== 0) problems.push(`git could not read it (${(status.error?.message || status.stderr).trim()})`);
  else if (status.stdout.trim()) problems.push(`uncommitted changes (${status.stdout.trim().split(/\r?\n/).length} paths)`);
  const ahead = run('git', ['-C', clone, 'rev-list', '--all', '--not', '--remotes']);
  if (!ahead.error && ahead.status === 0 && ahead.stdout.trim()) problems.push(`${ahead.stdout.trim().split(/\r?\n/).length} commits that are on no remote branch`);
  return problems;
}

/**
 * Unregister a project. Refused while it has an open (not closed) task. The clone stays on disk, and its path is returned, unless
 * `deleteClone` is set; then it is refused while the clone holds work no remote has, unless `force`. The live folder is never touched.
 * Runs under the queue lock, which a spawn holds while it claims its crew member's number, so a spawn cannot slip in between the check and the unregister.
 */
export function removeProject(name: string, opts: { deleteClone?: boolean; force?: boolean } = {}, env: NodeJS.ProcessEnv = process.env): { project: Project; clone: 'kept' | 'deleted' | 'missing' } {
  return withLock(lockPath('queue', env), () => {
    const projects = loadProjects(env);
    const project = findProject(projects, name);
    // A spawn holds this lock only to claim its number; its worktree is leased after, so its crew member is open before it has a task record.
    const { claims, tasks } = crewNow(env);
    const open = tasks.filter((t) => t.project === name && t.status !== 'closed');
    const spawning = claims.filter((c) => c.project === name);
    if (open.length || spawning.length) {
      const parts = [
        ...open.map((t) => `${t.id} (${t.status})`),
        ...spawning.map((c) => `${c.id} (spawning)`),
      ];
      const advice = [
        ...(open.length ? ['Close them first.'] : []),
        ...(spawning.length ? [`${spawning.map((c) => c.id).join(', ')} ${spawning.length > 1 ? 'are' : 'is'} still being set up by a spawn: wait for that spawn to finish, then close ${spawning.length > 1 ? 'them' : 'it'}. If no spawn is running, delete ${spawning.map((c) => taskDir(c.id, env)).join(', ')}.`] : []),
      ];
      throw new Error(`Cannot remove ${name} while it has open tasks: ${parts.join(', ')}. ${advice.join(' ')}`);
    }
    const exists = existsSync(project.path);
    if (exists && opts.deleteClone && !opts.force) {
      const lost = unlandedWork(project.path);
      if (lost.length) throw new Error(`Cannot delete the clone of ${name} (${project.path}): it has ${lost.join(' and ')}. Land or keep that work, or add --force to delete it anyway. Nothing was changed.`);
    }
    saveProjects(projects.filter((p) => p.name !== name), env);
    if (!exists) return { project, clone: 'missing' as const };
    if (!opts.deleteClone) return { project, clone: 'kept' as const };
    rmSync(project.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    return { project, clone: 'deleted' as const };
  });
}

/**
 * Register a project: clone `source` into projects/<name> and record it with its delivery posture (default no-mistakes, yolo
 * off). The same name and source again updates the fields given and keeps the rest, without cloning.
 * Never overwrites or repurposes an existing path; a registry write that fails after the clone removes the clone it just made.
 */
export function addProject(source: string, opts: ProjectFields, env: NodeJS.ProcessEnv = process.env): { project: Project; updated: boolean; cloned: boolean } {
  const src = normalizeSource(source);
  const name = opts.name ?? nameFromSource(src);
  if (!validProjectName(name)) throw new Error(`"${name}" is not a valid project name (letters, digits, . _ -); pick one with --name`);
  const mode = checkMode(opts.mode);
  const live = checkLive(opts.live);
  if (opts.machine && !MACHINE_RE.test(opts.machine)) throw new Error(`--machine "${opts.machine}" is not a machine name (see hc machine ls); --machine "" clears it`);
  const projects = loadProjects(env);
  const old = projects.find((p) => p.name === name);
  if (old && !sameSource(old.source, src)) throw new Error(`A project named "${name}" already exists, cloned from ${old.source}; pick another name with --name`);
  const machine = opts.machine === '' ? undefined : (opts.machine ?? old?.machine);
  const remoteProblem = machine ? remoteDeliveryProblem({ name, mode: mode ?? old?.mode ?? DEFAULT_MODE, source: src }, machine) : null;
  if (remoteProblem) throw new Error(`--machine ${machine}: ${remoteProblem}`);
  const dest = clonePath(name, env);
  let cloned = false;
  if (!old || !existsSync(dest)) {
    if (existsSync(dest)) throw new Error(`${dest} already exists and is not a registered project; mate never overwrites a folder. Move it away, or pick another name with --name.`);
    const r = run('git', ['clone', '--quiet', src, dest], { timeoutMs: CLONE_TIMEOUT_MS });
    if (r.error || r.status !== 0) {
      if (existsSync(dest)) rmSync(dest, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      throw new Error(`git clone ${src} failed: ${(r.error?.message || r.stderr || r.stdout).trim()}`);
    }
    cloned = true;
  }
  const project: Project = {
    name,
    source: src,
    path: dest,
    mode: mode ?? old?.mode ?? DEFAULT_MODE,
    yolo: opts.yolo ?? old?.yolo ?? true,
    ...((opts.noCi ?? old?.noCi) ? { noCi: true } : {}),
    ...((opts.trustHooks ?? old?.trustHooks) ? { trustHooks: true } : {}),
    ...(machine ? { machine } : {}),
    addedAt: old?.addedAt ?? new Date().toISOString().slice(0, 10),
    ...(live === '' ? {} : (live ?? old?.live) ? { live: live ?? old?.live } : {}),
    ...((opts.notes ?? old?.notes) ? { notes: opts.notes ?? old?.notes } : {}),
    ...((opts.liveCommands ?? old?.liveCommands) ? { liveCommands: opts.liveCommands ?? old?.liveCommands } : {}),
    ...((opts.watch ?? old?.watch) ? { watch: opts.watch ?? old?.watch } : {}),
    ...((opts.riskyPaths ?? old?.riskyPaths)?.length ? { riskyPaths: opts.riskyPaths ?? old?.riskyPaths } : {}),
  };
  try {
    const bad = project.live ? liveProblem(dest, project.live, env) : null;
    if (bad) throw new Error(`--live ${project.live} cannot be used: ${bad}`);
    const next = saveProjects(old ? projects.map((p) => (p.name === name ? project : p)) : [...projects, project], env);
    return { project: findProject(next, name), updated: Boolean(old), cloned };
  } catch (err) {
    if (cloned) rmSync(dest, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    throw err;
  }
}

/** The default branch of a clone: origin/HEAD, else a local main or master. Null when none is found. */
export function defaultBranch(dir: string): string | null {
  const ref = run('git', ['-C', dir, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).stdout.trim();
  if (ref) return ref.replace(/^origin\//, '');
  for (const b of ['main', 'master']) if (run('git', ['-C', dir, 'show-ref', '--verify', '--quiet', `refs/heads/${b}`]).status === 0) return b;
  return null;
}

/**
 * The branch a clone is tangled on: a named branch other than its default one. Null for every
 * healthy state: not a work tree, a detached HEAD, or the default branch.
 */
export function tangleBranch(dir: string): string | null {
  if (run('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree']).stdout.trim() !== 'true') return null;
  const cur = run('git', ['-C', dir, 'symbolic-ref', '--quiet', '--short', 'HEAD']).stdout.trim();
  if (!cur) return null;
  const def = defaultBranch(dir);
  if (!def || cur === def) return null;
  return cur;
}
