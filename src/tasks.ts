import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, withLock, writeJsonAtomic } from './fsx.ts';
import { insidePath } from './git.ts';
import { lockPath, scratchDir, stateDir, taskDataDir, taskDir, tasksDir } from './paths.ts';
import type { DeliveryMode } from './config.ts';
import type { Endpoint } from './terminal.ts';
import { holderAlive } from './session.ts';
import { poolRoot } from './worktree.ts';

/**
 * queued   waiting for a free crew member
 * running  the agent is working
 * verifying  (no longer set: mate ran per-project checks here before the delivery modes replaced them)
 * done / blocked / question   the agent finished its turn (Claude) or run and said so (see parseStatus)
 * failed   the agent exited with an error, never started, or its tab closed mid-turn
 * closing  close is committing or cleaning up; nothing may start it again
 * closed   mate closed it (committed or discarded)
 */
export type Status = 'queued' | 'running' | 'verifying' | 'done' | 'blocked' | 'question' | 'failed' | 'closing' | 'closed';

/** Statuses where the crew member is waiting for mate. */
export const FINISHED: readonly Status[] = ['done', 'blocked', 'question', 'failed'];

/** A confirmed merge of a build's work: mate's merge, or one GitHub reported (authority "forge"). */
export interface MergeRecord {
  /** The PR that was merged; none for a local-only fast-forward. */
  url?: string;
  /** The head commit that landed (pinned at merge time). */
  head: string;
  at: string;
  /** user: the user said to merge it. yolo: the project's standing merge authority. forge: merged on GitHub, not by mate. */
  authority: 'user' | 'yolo' | 'forge' | 'boss';
  /** squash / merge / rebase, a local fast-forward, or merged on GitHub. */
  how: string;
  commit?: string;
}

/**
 * Where a remote crew member's work lives (see remote.ts): on another machine, in that machine's own mate home (a satellite). Every
 * path here is a path ON THAT MACHINE: nothing on this machine may read it, stat it, or give it to a process tree call.
 */
export interface RemoteInfo {
  /** The satellite's mate home (its ~/.mate). */
  home: string;
  /** Where the crew member runs on the machine (its worktree). */
  cwd: string;
  worktree: string;
  gitDir: string;
  /** The satellite's mate CLI (its `src/cli.ts`). */
  cli: string;
  /** The satellite fields last imported, so an unchanged record is never imported twice (see remote.ts importTask). */
  sig?: string;
  /** Inbox messages the machine's crew member has not acknowledged yet. */
  pending?: number;
}

export interface Task {
  id: string;
  title: string;
  project: string;
  agent: string;
  /** Where the agent runs: a worktree for git projects, else the project folder. */
  cwd: string;
  /** Builds only: mate's clone of the project, the worktree, its branch and the commit it started from. */
  repo: string | null;
  worktree: string | null;
  branch: string | null;
  baseSha: string | null;
  /** A remote crew member (spawn --on): the machine it runs on (hc machine name). Its `pid` is never set and killTree never runs for it. */
  machine?: string;
  remote?: RemoteInfo;
  /** The worktree was leased from treehouse's pool (every build since projects became clones): close returns it to the pool. */
  leased?: boolean;
  /** The worktree's git dir under the repo (recorded when the worktree is made): git runs against it, never against <worktree>/.git. Missing on older tasks. */
  gitDir?: string;
  /** The messaging address (`uds:<socket>`) of the Claude session that spawned this crew member; it gets the crew member's results. */
  mateAddress?: string;
  /** A scratch task (spawn --scratch): works in its own folder under the home, not a project and not git. */
  scratch?: boolean;
  /** The startup briefing's own crew member (see briefing.ts): one open at a time, and its scratch folder goes when it is closed. */
  briefing?: boolean;
  /** Set for a reviewer: the task whose folder it reads. */
  reviewOf?: string;
  /** Starts only once this task (same project) is closed with a commit, from that commit. */
  after?: string;
  /** The GitHub issue this task came from (spawn --issue). */
  issue?: { number: number; url: string; title: string };
  /** Set at close when the build's branch holds commits: the commit a task started --after it builds on. */
  committed?: string;
  /** A build's delivery mode, from the registry when it was spawned (see delivery.ts). */
  mode?: DeliveryMode;
  /** The PR a build's accepted ready line named (full URL, as GitHub printed it). */
  pr?: string;
  /** The PR's head commit as GitHub last reported it. */
  prHead?: string;
  /** local-only builds: the head of the latest accepted done, the one commit mate merge may land. */
  localDoneHead?: string;
  /** While closing: the mate close that runs the teardown, so a close killed midway can be taken over once its process is gone. */
  closer?: { pid: number; started: string | null; previous: Status };
  /** Set once close gave the worktree back to the pool (`worktree` is then null): where it was, for the record. */
  returnedWorktree?: string;
  /** Set once the build's work is confirmed merged. */
  merge?: MergeRecord;
  /** How many status-file lines this record has taken in (see report.ts). */
  statusSeen?: number;
  /** When the crew member's current turn began (Claude Code's prompt hook): a status line after it reports this turn. */
  turnStartedAt?: string;
  status: Status;
  createdAt: string;
  updatedAt: string;
  /** How many times the agent was started (1 + follow-ups). */
  runs: number;
  /** Follow-up messages from mate, oldest first. */
  followUps: string[];
  /** How many follow-ups the crew member has been given (a resumed Claude session gets only the rest). */
  followUpsSent?: number;
  /** The agent process in the crew member's tab. */
  pid?: number | null;
  /** When the crew member's tab was last opened. */
  startedAt?: string | null;
  /** Claude Code crew members: the session id, resumed when a follow-up reopens the tab once the session has started. */
  sessionId?: string | null;
  /** An interactive session (Claude Code, or an `interactive` template) is running or ran for this task: it stays open after reporting. */
  sessionStarted?: boolean;
  /** Claude Code crew members: the session's transcript, as its hooks report it; a --resume needs it to exist. */
  transcriptPath?: string | null;
  /** mate added the ~/.claude.json trust entry for cwd (removed again on close). */
  trustAdded?: boolean;
  /** The terminal of the crew member's latest tab (see terminal.ts); its space is where a reviewer's tab goes. */
  endpoint?: Endpoint | null;
  exitCode?: number | null;
  /** The agent's STATUS line (or its last output line) from the latest run. */
  summary?: string;
  /** False until mate has seen this result in `inbox`. */
  seen: boolean;
  /** What the task delivers: a build (the default) changes a project; a survey writes `report` and never pushes (see survey.ts). */
  kind?: TaskKind;
  /** A survey's report: data/<id>/report.md, the one thing that outlives it. */
  report?: string;
  /** The category it was dispatched as (see dispatch.ts). */
  category?: string;
  /** The role it was spawned as (see roles.ts): its instructions and notes go into the prompt. */
  role?: string;
  /** The role section as rendered at spawn (and, on a remote machine, as the PC sent it: the role notes live on the PC). Used when
   * the role cannot be rendered fresh here. */
  roleText?: string;
  /** The model and effort it was dispatched with; passed to a Claude Code crew member, recorded for other agents. */
  model?: string;
  effort?: string;
  /** The backlog item this task owns (same id), when the home keeps a backlog (see backlog.ts). */
  backlogItem?: boolean;
  /** A survey's completion gate (mate complete): its open user calls were inventoried, and these held items carry them. */
  decisions?: { holds: string[]; at: string };
}

export type TaskKind = 'build' | 'survey';

const ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

export function assertValidId(id: string): void {
  if (!ID_RE.test(id)) throw new Error(`Invalid task id "${id}"`);
}

/** A new id: the crew member's number, then a few words of its title (`7-fix-footer`). The number alone is enough in every command. */
/** A task id from its title: its first words, up to 24 letters (`fix-the-footer-link`); `task` when the title has no Latin words. */
export function idBase(title: string): string {
  const words = title.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  let slug = (words[0] ?? '').slice(0, 24);
  for (const w of words.slice(1)) {
    if (slug.length + 1 + w.length > 24) break;
    slug += `-${w}`;
  }
  return slug || 'task';
}

/** Every id a task ever had, cleared ones included: an id is never given twice, so old records and branches stay unambiguous. */
const usedIdsPath = (env: NodeJS.ProcessEnv): string => join(stateDir(env), 'used-ids.json');

/** The first free id for a title: its words, then `-2`, `-3`... when a task (open, closed or cleared) already had it. */
export function freeId(title: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = idBase(title);
  const used = new Set(readJson<string[]>(usedIdsPath(env), []));
  const taken = (id: string): boolean => used.has(id) || existsSync(join(tasksDir(env), id));
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    if (!taken(id)) return id;
  }
}

const NUMBER_RE = /^(\d+)(?:-|$)/;

/** The number an id starts with (`7` for `7-fix-footer`); ids from before numbering have none. */
export function memberNumber(id: string): string | null {
  return NUMBER_RE.exec(id)?.[1] ?? null;
}

/** One more than the highest crew member number used so far, closed crew members included: a number is never reused. */
export function nextMemberNumber(env: NodeJS.ProcessEnv = process.env): number {
  const dir = tasksDir(env);
  const used = existsSync(dir) ? readdirSync(dir).map((d) => Number(memberNumber(d) ?? 0)) : [];
  return Math.max(0, readJson<number>(lastNumberPath(env), 0), ...used) + 1;
}

/** The highest number mate clear removed: numbers keep counting up, so a new task never takes the id of a cleared one. */
const lastNumberPath = (env: NodeJS.ProcessEnv): string => join(stateDir(env), 'last-number.json');

/** Before a task's record is removed: remember its id (and, for an id from before, its number), so neither is given again. */
export function keepMemberNumber(id: string, env: NodeJS.ProcessEnv): void {
  const n = Number(memberNumber(id) ?? 0);
  if (n > readJson<number>(lastNumberPath(env), 0)) writeJsonAtomic(lastNumberPath(env), n);
  const used = readJson<string[]>(usedIdsPath(env), []);
  if (!used.includes(id)) writeJsonAtomic(usedIdsPath(env), [...used, id]);
}

/**
 * The task a person means: its exact id, its number (`7`), or the start of its id. When several match, the one crew member that
 * is still open wins.
 */
export function resolveId(ref: string, env: NodeJS.ProcessEnv = process.env): string {
  const all = listTasks(env);
  if (all.some((t) => t.id === ref)) return ref;
  // `arm3` and `#3` still mean task 3 (an old habit). An id from before numbering that starts with such a word (arm12-deadbeef) wins over the shorthand.
  const shorthand = ref && !all.some((t) => memberNumber(t.id) === null && t.id.startsWith(ref));
  if (shorthand) ref = ref.replace(/^(arm|#)(?=\d+$)/i, '');
  if (all.some((t) => t.id === ref)) return ref;
  const matches = /^\d+$/.test(ref) ? all.filter((t) => memberNumber(t.id) === ref) : all.filter((t) => ref && t.id.startsWith(ref));
  const open = matches.filter((t) => t.status !== 'closed');
  const pick = matches.length === 1 ? matches : open;
  if (pick.length === 1) return pick[0]!.id;
  if (!matches.length) throw new Error(`No crew member matches "${ref}" (see mate status)`);
  throw new Error(`"${ref}" matches several crew members: ${(open.length ? open : matches).map((t) => t.id).join(', ')}`);
}

export const taskFile = (id: string, env: NodeJS.ProcessEnv = process.env): string => join(taskDir(id, env), 'task.json');
/** The brief is a durable record: data/<id>/brief.md, beside a survey's report. */
export const briefFile = (id: string, env: NodeJS.ProcessEnv = process.env): string => join(taskDataDir(id, env), 'brief.md');
export const promptFile = (id: string, env: NodeJS.ProcessEnv = process.env): string => join(taskDir(id, env), 'prompt.md');
export const logFile = (id: string, env: NodeJS.ProcessEnv = process.env): string => join(taskDir(id, env), 'output.log');
const heartbeatFile = (id: string, env: NodeJS.ProcessEnv = process.env): string => join(taskDir(id, env), 'heartbeat');

/** Create the task folder, failing if the id is already taken (mkdir is atomic). */
export function claimTaskDir(id: string, env: NodeJS.ProcessEnv = process.env): boolean {
  mkdirSync(tasksDir(env), { recursive: true });
  try {
    mkdirSync(taskDir(id, env));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

const spawningFile = (id: string, env: NodeJS.ProcessEnv = process.env): string => join(taskDir(id, env), 'spawning.json');

/**
 * How long a spawn marker counts, however alive its process looks. Setting a crew member up is a worktree lease and a fetch, whose
 * slowest git steps time out at 5 minutes each (worktree.ts TOOL_TIMEOUT_MS), so a spawn that is still working finishes in minutes.
 * Half an hour is several times that, and short enough that a marker whose spawner died and whose pid was reused by a process
 * that cannot be told apart (its start time unreadable) stops blocking `mate remove` the same day.
 */
export const SPAWN_CLAIM_MAX_MS = 30 * 60_000;

/** What a spawn that has claimed a folder but not yet written its task.json has settled so far. */
interface SpawnClaim {
  project: string | null;
  /** The project's clone and the branch chosen for the crew member, for a build; null otherwise. */
  repo: string | null;
  branch: string | null;
  /** The task it will follow (spawn --after): its record and commit are needed until this one's record is saved. */
  after?: string;
  pid: number;
  /** The spawner's start time (session.ts processStarted), to tell a reused pid apart; null when it could not be read. */
  started: string | null;
  /** When the claim was made (ms since the epoch). */
  at: number;
}

/**
 * Record, in a folder spawn has claimed but not yet given a task.json, which project the crew member is for, which branch it
 * takes and which process is setting it up. Setting up (leasing a worktree, fetching) is too slow to do under the queue lock, so
 * this is how `mate remove` still sees the crew member as open and a second spawn sees its branch as taken (see crewNow).
 * Cleared once the task record exists. `started` is read by the caller before it takes the queue lock: reading it can take
 * seconds on Windows.
 */
export function markSpawning(id: string, claim: Pick<SpawnClaim, 'project' | 'repo' | 'branch' | 'started' | 'after'>, env: NodeJS.ProcessEnv = process.env): void {
  writeJsonAtomic(spawningFile(id, env), { ...claim, pid: process.pid, at: Date.now() });
}

export function clearSpawning(id: string, env: NodeJS.ProcessEnv = process.env): void {
  rmSync(spawningFile(id, env), { force: true });
}

/** A spawn that failed before it wrote its task: its claimed folder goes, so nothing is left to count and the id can be spawned again. After the task exists only the marker goes. */
export function abandonSpawn(id: string, env: NodeJS.ProcessEnv = process.env): void {
  if (existsSync(taskFile(id, env))) clearSpawning(id, env);
  else {
    rmSync(taskDir(id, env), { recursive: true, force: true });
    rmSync(taskDataDir(id, env), { recursive: true, force: true });
  }
}

/** The crews being set up right now: a claimed folder with no task.json yet, its spawner still running and not older than SPAWN_CLAIM_MAX_MS. */
export function spawningClaims(env: NodeJS.ProcessEnv = process.env): (SpawnClaim & { id: string })[] {
  const dir = tasksDir(env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((d) => {
    if (!ID_RE.test(d) || existsSync(taskFile(d, env))) return [];
    const mark = readJson<SpawnClaim | null>(spawningFile(d, env), null);
    return mark !== null && Date.now() - mark.at < SPAWN_CLAIM_MAX_MS && holderAlive(mark) ? [{ ...mark, id: d }] : [];
  });
}

/**
 * The tasks, and the crew members still being set up. The claims are read first: a spawn writes task.json and then clears its
 * marker, so a reader that lists the tasks first and the claims after can see neither of a crew member that finishes in between.
 * Read the other way round, it sees the claim, or (the claim read before the task was written) the task, which exists by the time
 * the tasks are listed.
 */
export function crewNow(env: NodeJS.ProcessEnv = process.env): { claims: (SpawnClaim & { id: string })[]; tasks: Task[] } {
  const claims = spawningClaims(env);
  return { claims, tasks: listTasks(env) };
}

export const HEARTBEAT_MS = 5_000;

/** The crew member's tab touches this file while it is open; pids alone are not trusted (they get reused after a reboot). */
export function beat(id: string, env: NodeJS.ProcessEnv = process.env): void {
  writeFileSync(heartbeatFile(id, env), String(Date.now()));
}

export function clearBeat(id: string, env: NodeJS.ProcessEnv = process.env): void {
  rmSync(heartbeatFile(id, env), { force: true });
}

/** True while the tab's heartbeat is recent. */
export function runnerAlive(id: string, env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): boolean {
  try {
    return now - statSync(heartbeatFile(id, env)).mtimeMs < HEARTBEAT_MS * 4;
  } catch {
    return false;
  }
}

export function getTask(id: string, env: NodeJS.ProcessEnv = process.env): Task | null {
  assertValidId(id);
  return readJson<Task | null>(taskFile(id, env), null);
}

export function requireTask(id: string, env: NodeJS.ProcessEnv = process.env): Task {
  const t = getTask(id, env);
  if (!t) throw new Error(`No task "${id}" (see mate status)`);
  return t;
}

export function saveTask(task: Task, env: NodeJS.ProcessEnv = process.env): void {
  writeJsonAtomic(taskFile(task.id, env), task);
}

/** Read-modify-write one task under a lock, so the runner and the CLI never overwrite each other. updatedAt becomes now unless the patch carries its own (a migration keeps a record's age). */
export function mutateTask(id: string, fn: (t: Task) => Partial<Task> | null, env: NodeJS.ProcessEnv = process.env): Task {
  return withLock(lockPath(`task-${id}`, env), () => {
    const t = requireTask(id, env);
    const patch = fn(t);
    if (!patch) return t;
    const next = { ...t, updatedAt: new Date().toISOString(), ...patch };
    saveTask(next, env);
    return next;
  });
}

export function listTasks(env: NodeJS.ProcessEnv = process.env): Task[] {
  const dir = tasksDir(env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((d) => ID_RE.test(d))
    .map((d) => readJson<Task | null>(taskFile(d, env), null))
    .filter((t): t is Task => t !== null)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

const STATUS_RE = /^[\s>*_`#-]*STATUS:?[\s*_`]*(done|blocked|question)\b[\s*_`]*(?:[-:–—]+)?[\s]*(.*?)[\s*_`]*$/gim;

/** The last `STATUS: done|blocked|question - ...` line the agent printed, tolerating markdown around it. */
export function parseStatus(output: string): { status: 'done' | 'blocked' | 'question'; summary: string } | null {
  let last: RegExpExecArray | null = null;
  // Skip the placeholder lines of the instructions, in case an agent echoes its prompt.
  for (const m of output.matchAll(STATUS_RE)) if (!/^<.*>$/.test((m[2] ?? '').trim())) last = m;
  if (!last) return null;
  return { status: (last[1] as string).toLowerCase() as 'done' | 'blocked' | 'question', summary: (last[2] ?? '').trim() };
}

export function lastLines(text: string, n: number): string {
  return text.split(/\r?\n/).filter((l) => l.trim() !== '').slice(-n).join('\n');
}

/**
 * The crew member this process runs as (id null when it is not named), or null when it is none. MATE_TASK names it, set or empty:
 * a crew member controls its own environment, so a blank or missing variable proves nothing. A process running in an open task's
 * worktree or scratch folder, or anywhere in the worktree pool, is a crew member too.
 *
 * This guard is advisory, a guard against a crew member's mistakes and shortcuts, not a sandbox. A crew member that unsets
 * MATE_TASK and runs mate from a folder outside its worktree is not caught (mate does not trace process ancestry), and it holds
 * the user's gh login and git credentials anyway, so it could do on GitHub what mate merge does. What the gates in merge and
 * close protect is the record, not the credentials.
 */
export function crewMember(env: NodeJS.ProcessEnv, cwd: string = process.cwd()): { id: string | null } | null {
  if (env.MATE_TASK !== undefined) return { id: env.MATE_TASK || null };
  if (insidePath(cwd, poolRoot(env))) return { id: null };
  for (const t of listTasks(env)) {
    if (t.status === 'closed') continue;
    if ((t.worktree && insidePath(cwd, t.worktree)) || (t.scratch && insidePath(cwd, scratchDir(t.id, env)))) return { id: t.id };
  }
  return null;
}
