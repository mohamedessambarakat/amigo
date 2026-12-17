import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config, Project } from './config.ts';
import { readJson, writeJsonAtomic } from './fsx.ts';
import { remoteRefsContaining, refreshRemote } from './landing.ts';
import { codeRoot, stateDir, taskDir } from './paths.ts';
import { HC_ROUTING_ENV, hcInvocation } from './terminal.ts';
import { run } from './proc.ts';
import { statusFile } from './status.ts';
import { FINISHED, beat, listTasks, mutateTask, requireTask, type RemoteInfo, type Task } from './tasks.ts';
import { roleFor } from './roles.ts';

/**
 * Remote crew members: a crew member that runs on another machine reached through hc (the Mac mini). mate is installed there too,
 * with a home of its own marked as a satellite (config/satellite.json, see remote-side.ts), and this machine stays in charge:
 *
 *   - The crew member's tab on the machine runs the satellite's own `mate _tab <id>`, so its hooks, `mate report`, the done
 *     gate, heartbeats and inbox all run unchanged, against the machine's paths. Every path in a remote task's `remote` is one ON
 *     THAT MACHINE.
 *   - This machine drives the satellite with `hc exec --on <machine> -- node <cli> _remote <command>` (one round trip, about
 *     0.13 s), and copies back the fields the satellite owns (importTask). It never copies a pid: the crew member's process is on
 *     the other machine, so killTree never runs for it.
 *   - Fields this machine owns, and never takes from the satellite: runs, followUps, queued, closing and closed, and endpoint.
 */

/** How long a machine may stay silent before its running crew members are failed with "machine <m> unreachable". */
export const REMOTE_UNREACHABLE_MS = 10 * 60_000;

/** A crew member whose tab opened this recently may not have beaten yet (squad.ts STARTUP_MS). */
const STARTUP_MS = 60_000;

/** The summary of a crew member whose tab is gone (squad.ts TAB_LOST): kept in step by test, and revived when its tab beats again. */
export const REMOTE_TAB_LOST = 'The crew member stopped without reporting: its tab closed or never opened (see mate attach).';

/** The satellite's exit status when it runs another mate version than the one asked for. */
export const EXIT_VERSION = 3;

/** mate's commit: what this machine's code folder is at (MATE_CODE_SHA stands in for it in tests). Empty when it cannot be read. */
export function codeSha(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MATE_CODE_SHA !== undefined) return env.MATE_CODE_SHA;
  const r = run('git', ['-C', codeRoot, 'rev-parse', 'HEAD']);
  return r.status === 0 ? r.stdout.trim() : '';
}

export class RemoteError extends Error {
  /** hc itself could not get an answer from the machine (it is down, asleep or unknown), as opposed to a command that ran and failed. */
  unreachable: boolean;
  constructor(message: string, unreachable: boolean) {
    super(message);
    this.unreachable = unreachable;
  }
}

// ---------- the machine's own record: what it is, and when it last answered ----------

interface Health {
  info?: { home: string; cli: string };
  lastOkAt?: number;
  /** When the machine first failed to answer in the present silence. */
  downSince?: number;
  lastError?: string;
  /** Scans in a row that got no answer from the machine in the present outage. */
  failedScans?: number;
}

const healthFile = (machine: string, env: NodeJS.ProcessEnv): string => join(stateDir(env), 'remote', `${machine}.json`);
const readHealth = (machine: string, env: NodeJS.ProcessEnv): Health => readJson<Health>(healthFile(machine, env), {});
const writeHealth = (machine: string, h: Health, env: NodeJS.ProcessEnv): void => writeJsonAtomic(healthFile(machine, env), h);

function noteAnswered(machine: string, env: NodeJS.ProcessEnv, now = Date.now()): void {
  const h = readHealth(machine, env);
  if (h.downSince === undefined && h.lastOkAt !== undefined && now - h.lastOkAt < 5_000) return;
  const { downSince: _s, lastError: _e, failedScans: _f, ...rest } = h;
  writeHealth(machine, { ...rest, lastOkAt: now }, env);
}

function noteSilent(machine: string, why: string, env: NodeJS.ProcessEnv, now = Date.now()): void {
  const h = readHealth(machine, env);
  writeHealth(machine, { ...h, downSince: h.downSince ?? now, lastError: why }, env);
}

/**
 * How long the present outage has lasted: ms since the machine first failed to answer after its last answer (0 while it answers). Not
 * since it last answered: a PC that slept for an hour finds the machine "silent for an hour" on waking, which it is not.
 */
export function silentFor(machine: string, env: NodeJS.ProcessEnv, now = Date.now()): number {
  const h = readHealth(machine, env);
  if (h.downSince === undefined) return 0;
  return now - h.downSince;
}

/** Failed scans in a row (each a whole round of questions that got no answer) before a silent machine fails its crew members. */
export const REMOTE_FAILED_SCANS = 3;

/** One more scan that got no answer; returns how many in a row. */
function noteFailedScan(machine: string, env: NodeJS.ProcessEnv): number {
  const h = readHealth(machine, env);
  const failedScans = (h.failedScans ?? 0) + 1;
  writeHealth(machine, { ...h, failedScans }, env);
  return failedScans;
}

// ---------- hc exec ----------

export interface Exec {
  code: number;
  stdout: string;
  stderr: string;
}

const decode = (v: unknown): string => (typeof v === 'string' ? Buffer.from(v, 'base64').toString('utf8') : '');

/** hc's own error text from what it printed: {"error":{"message":...}} or plain text. */
function hcSaid(text: string): string {
  const t = text.trim();
  try {
    const e = (JSON.parse(t) as { error?: string | { message?: string } }).error;
    const m = typeof e === 'string' ? e : e?.message;
    if (m) return m;
  } catch {
    // plain text
  }
  return t.split(/\r?\n/).find(Boolean) ?? 'no answer';
}

/**
 * Run one program on the machine (no shell: `argv` is the program and its arguments) and return what it printed and its exit code.
 * Throws RemoteError when hc cannot get an answer: that is the machine being unreachable, which the watcher counts (syncRemote).
 * hc is started directly, never through a shell: a path in an argument must reach the machine as it is.
 */
export function hcExec(machine: string, argv: string[], opts: { input?: string; timeoutSecs?: number } = {}, env: NodeJS.ProcessEnv = process.env): Exec {
  const secs = Math.min(600, Math.max(1, Math.round(opts.timeoutSecs ?? 60)));
  const { file, pre } = hcInvocation(env);
  const args = [...pre, 'exec', '--json', '--on', machine, '--timeout', String(secs), ...(opts.input !== undefined ? ['-i'] : []), '--', ...argv];
  // env goes to hc as well as to the lookup above: MATE_HC's own settings (the tests' fake hc) travel in it.
  const r = run(file, args, { timeoutMs: (secs + 10) * 1000, env, unset: HC_ROUTING_ENV, ...(opts.input !== undefined ? { input: opts.input } : {}) });
  if (r.error) {
    const why = `hc could not be run: ${r.error.message}`;
    noteSilent(machine, why, env);
    throw new RemoteError(why, true);
  }
  let body: { code?: unknown; stdout?: unknown; stderr?: unknown; timed_out?: unknown } | null = null;
  try {
    body = JSON.parse(r.stdout);
  } catch {
    body = null;
  }
  if (!body || typeof body.code !== 'number') {
    const why = `hc exec on ${machine} gave no answer: ${hcSaid(r.stderr || r.stdout)}`;
    noteSilent(machine, why, env);
    throw new RemoteError(why, true);
  }
  noteAnswered(machine, env);
  if (body.timed_out === true) {
    // A machine that took the connection and then did not answer in time is as silent as one that is down.
    const why = `${argv.slice(0, 4).join(' ')} on ${machine} did not finish within ${secs}s`;
    noteSilent(machine, why, env);
    throw new RemoteError(why, true);
  }
  return { code: body.code, stdout: decode(body.stdout), stderr: decode(body.stderr) };
}

/** Where mate lives on the machine, found once through its own shell: its home, its mate home and its CLI. */
export function machineInfo(machine: string, env: NodeJS.ProcessEnv = process.env): { home: string; cli: string } {
  const known = readHealth(machine, env).info;
  if (known) return known;
  const probe = 'printf "%s\\n%s\\n%s\\n" "$HOME" "${MATE_HOME:-$HOME/.mate}" "${MATE_REMOTE_CLI:-$HOME/mate/src/cli.ts}"';
  const r = hcExec(machine, ['sh', '-c', probe], {}, env);
  const [, home, cli] = r.stdout.split(/\r?\n/);
  if (r.code !== 0 || !home || !cli) throw new RemoteError(`could not ask ${machine} where mate lives (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim() || 'no output'}`, false);
  const info = { home, cli };
  writeHealth(machine, { ...readHealth(machine, env), info }, env);
  return info;
}

const firstLine = (s: string): string => s.trim().split(/\r?\n/).filter(Boolean).at(-1)?.replace(/^mate:\s*/, '') ?? '';

/** Bring the machine's mate folder to this machine's commit. A commit that is not on origin cannot be fetched: that is said plainly. */
function matchVersion(machine: string, root: string, want: string, env: NodeJS.ProcessEnv): void {
  const fetched = hcExec(machine, ['git', '-C', root, 'fetch', '-q', '--prune', 'origin'], { timeoutSecs: 180 }, env);
  if (fetched.code !== 0) throw new RemoteError(`${machine} could not fetch mate into ${root}: ${firstLine(fetched.stderr) || `exit ${fetched.code}`}`, false);
  // On origin means a branch of origin has it: an object that is merely in the folder (a local commit, a stash) is not a commit the machine may run.
  const has = hcExec(machine, ['git', '-C', root, 'branch', '-r', '--contains', want], {}, env);
  if (has.code !== 0 || !has.stdout.trim()) {
    throw new RemoteError(`mate's commit ${want.slice(0, 12)} on this machine is not on origin, so ${machine} cannot run it. Push it (git push), then try again.`, false);
  }
  const moved = hcExec(machine, ['git', '-C', root, 'checkout', '-q', '--detach', want], { timeoutSecs: 60 }, env);
  if (moved.code !== 0) throw new RemoteError(`${machine} could not check out mate ${want.slice(0, 12)} in ${root}: ${firstLine(moved.stderr) || `exit ${moved.code}`}`, false);
}

/** The machines whose mate commit this process has already checked, as "<machine> <commit>". */
const checked = new Set<string>();

/**
 * One `_remote <command>` on the machine: its JSON answer. The machine's mate folder is first brought to this machine's commit
 * (see matchVersion), read with plain git, because a machine on an older mate has no `_remote` to say so: that check is made once
 * per process and machine. Every call also carries the commit, so a satellite that moved meanwhile answers EXIT_VERSION and is moved
 * again. A failing command throws with the machine's own message.
 */
export function remoteCall<T = Record<string, unknown>>(machine: string, command: string, args: string[] = [], opts: { input?: string; timeoutSecs?: number } = {}, env: NodeJS.ProcessEnv = process.env): T {
  const info = machineInfo(machine, env);
  const sha = codeSha(env);
  if (sha && !checked.has(`${machine} ${sha}`)) {
    const root = dirname(dirname(info.cli));
    const there = hcExec(machine, ['git', '-C', root, 'rev-parse', 'HEAD'], { ...(opts.timeoutSecs ? { timeoutSecs: opts.timeoutSecs } : {}) }, env);
    // A folder that is not there, or not a repository, is the "mate is not installed" answer below.
    if (there.code === 0 && there.stdout.trim() !== sha) matchVersion(machine, root, sha, env);
    checked.add(`${machine} ${sha}`);
  }
  const once = (): Exec => hcExec(machine, ['node', info.cli, '_remote', command, ...(sha ? ['--mate', sha] : []), ...args], opts, env);
  let r = once();
  if (r.code === EXIT_VERSION && sha) {
    matchVersion(machine, dirname(dirname(info.cli)), sha, env);
    r = once();
  }
  if (r.code !== 0) {
    const said = firstLine(r.stderr) || firstLine(r.stdout);
    if (/Cannot find module|ERR_MODULE_NOT_FOUND|No such file/i.test(r.stderr)) {
      throw new RemoteError(`mate is not installed on ${machine}: ${info.cli} is missing. Clone mate there (git clone <mate's repository> ${dirname(dirname(info.cli))}); it needs no install step.`, false);
    }
    throw new RemoteError(`${machine}: ${said || `_remote ${command} exited ${r.code}`}`, false);
  }
  try {
    return JSON.parse(r.stdout) as T;
  } catch {
    throw new RemoteError(`${machine}: _remote ${command} printed something that is not JSON: ${r.stdout.trim().slice(0, 200)}`, false);
  }
}

// ---------- what this machine asks the satellite to do ----------

export interface RemoteProject {
  name: string;
  source: string;
  mode: string;
  trustHooks?: boolean;
  notes?: string;
}

const projectFields = (p: Project): RemoteProject => ({ name: p.name, source: p.source, mode: p.mode, ...(p.trustHooks ? { trustHooks: true } : {}), ...(p.notes ? { notes: p.notes } : {}) });

/** Make sure the machine is reachable and has mate, before a spawn claims anything. Throws with why not. */
export function assertMachine(machine: string, env: NodeJS.ProcessEnv = process.env): void {
  remoteCall(machine, 'info', [], {}, env);
}

export interface Leased {
  remote: RemoteInfo;
  baseSha: string;
  /** The brief the crew member was given, as the machine wrote it (its paths, its report command). */
  brief: string;
}

/** Register the project on the machine, lease a worktree there on the task's branch and write its brief: what a local spawn does with treehouse. */
export function remoteLease(machine: string, project: Project, t: Pick<Task, 'id' | 'title' | 'agent' | 'branch' | 'kind' | 'model' | 'effort'>, brief: string, issue: string | null, env: NodeJS.ProcessEnv = process.env): Leased {
  remoteCall(machine, 'ensure-project', [], { input: JSON.stringify({ project: projectFields(project) }), timeoutSecs: 600 }, env);
  const got = remoteCall<{ home: string; cli: string; cwd: string; worktree: string; gitDir: string; baseSha: string; brief: string }>(
    machine,
    'lease',
    [t.id],
    { input: JSON.stringify({ ...t, project: project.name, brief, issue }), timeoutSecs: 600 },
    env,
  );
  return { remote: { home: got.home, cli: got.cli, cwd: got.cwd, worktree: got.worktree, gitDir: got.gitDir }, baseSha: got.baseSha, brief: got.brief };
}

export interface RemoteStart {
  runs: number;
  /** What the crew member's shell on the machine runs, and the same command as an argv. */
  line: string;
  argv: string[];
  /** Its task folder on the machine: where the tab's shell sits. */
  dir: string;
  sig: string;
  notices: { title: string; text: string }[];
}

/** The agent's template for the machine: Claude Code by its bare command name, which that machine finds on its own PATH. */
function machineTemplate(template: string[]): string[] {
  const [cmd, ...rest] = template as [string, ...string[]];
  return [/^claude(\.(exe|cmd))?$/i.test(cmd.replace(/^.*[\\/]/, '')) ? 'claude' : cmd, ...rest];
}

/** Start (or resume) the crew member on the machine: its prompt, settings and trust are written there, and the command for its tab is returned. */
export function remoteStart(t: Task, project: Project, config: Config, env: NodeJS.ProcessEnv = process.env): RemoteStart {
  const agent = config.agents[t.agent];
  if (!agent) throw new Error(`Agent "${t.agent}" is no longer in config.json`);
  const input = JSON.stringify({ project: projectFields(project), agent: t.agent, template: machineTemplate(agent.member), followUps: t.followUps, contextTokens: config.memberContextTokens, ...(t.model ? { model: t.model } : {}), ...(t.effort ? { effort: t.effort } : {}), ...(t.role ? { roleText: roleFor(t, env) } : {}) });
  return remoteCall<RemoteStart>(t.machine as string, 'start', [t.id], { input, timeoutSecs: 300 }, env);
}

/** Put a message in the crew member's inbox on its machine (and close the named open items there). Returns the file there and how many wait. */
export function remoteInboxPut(t: Task, message: string, resolveKeys: string[], env: NodeJS.ProcessEnv = process.env): { file: string; pending: number } {
  const keys = resolveKeys.flatMap((k) => ['--resolve-key', k]);
  const got = remoteCall<{ file: string; pending: number }>(t.machine as string, 'inbox-put', [t.id, ...keys], { input: message }, env);
  mutateTask(t.id, (cur) => (cur.remote ? { remote: { ...cur.remote, pending: got.pending } } : null), env);
  return got;
}

/** End the crew member's agent on its machine (its worktree and changes stay). False when it was not running. */
export function remoteStop(t: Task, env: NodeJS.ProcessEnv = process.env, summary?: string): boolean {
  // With a summary the machine records the stop first (blocked, that summary), so the session ending is not read as a crash there.
  return remoteCall<{ stopped: boolean }>(t.machine as string, 'stop', [t.id], { input: JSON.stringify(summary ? { summary } : {}) }, env).stopped;
}

/** The landed-work test, run where the worktree is: the same one a local close applies. */
export function remoteLanded(t: Task, env: NodeJS.ProcessEnv = process.env): { landed: boolean; why: string; head?: string } {
  return remoteCall(t.machine as string, 'landed', [t.id], { input: JSON.stringify({ merge: t.merge ?? null, prHead: t.prHead ?? null }), timeoutSecs: 300 }, env);
}

/** Close the crew member on its machine: its landed-work test, then its worktree back to that machine's pool. Throws with the refusal. */
export function remoteReturn(t: Task, force: boolean, env: NodeJS.ProcessEnv = process.env): { lines: string[]; committed?: string } {
  return remoteCall(t.machine as string, 'return', [t.id, ...(force ? ['--force'] : [])], { input: JSON.stringify({ merge: t.merge ?? null, prHead: t.prHead ?? null }), timeoutSecs: 600 }, env);
}

// ---------- pulling the satellite's state in ----------

export interface RemoteTaskState {
  task: Task;
  /** The satellite's own heartbeat for the crew member is fresh. */
  alive: boolean;
  /** The latest sign of progress on the machine (its record, transcript, log or status file), epoch ms. */
  progressMs: number;
  /** The satellite's status file, whole. */
  statusText: string;
  pending: number;
}

/** The file whose modification time is the crew member's latest progress on its machine (watch.ts lastProgress reads it). */
export const progressFile = (id: string, env: NodeJS.ProcessEnv = process.env): string => join(taskDir(id, env), 'remote-progress');

/** What the satellite's record says, as one string: a change in it is what an import is for. */
export function signature(s: Task): string {
  return JSON.stringify([s.status, s.summary ?? null, s.statusSeen ?? 0, s.turnStartedAt ?? null, s.pr ?? null, s.prHead ?? null, s.exitCode ?? null, s.sessionStarted ?? false, s.transcriptPath ?? null]);
}

const IMPORTABLE: readonly Task['status'][] = ['running', 'verifying', ...FINISHED];

/** Write `text` to `file` only when it differs, so its modification time keeps meaning something. */
function writeIfChanged(file: string, text: string): void {
  try {
    if (readFileSync(file, 'utf8') === text) return;
  } catch {
    // not there yet
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** A reported PR head must be on a remote branch in THIS machine's clone too (the satellite checked its own): a reason it is not, or null. */
function headProblem(t: Task, head: string, env: NodeJS.ProcessEnv): string | null {
  if (!t.repo) return null;
  const fetched = refreshRemote(t.repo, env);
  if (remoteRefsContaining(t.repo, head).length) return null;
  return `${t.machine} reported PR head ${head.slice(0, 12)}, but it is on no remote branch in mate's own clone${fetched ? ` (could not refresh from origin: ${fetched})` : ''}, so it was not accepted. Have the crew member push it and report done again.`;
}

/**
 * Take in what the satellite owns of one remote task, once per change: status and summary while this record is at work or finished,
 * statusSeen, pr, prHead (checked against this machine's clone), sessionStarted, transcriptPath, turnStartedAt and exitCode. Never
 * pid. A finished turn it had not shown yet is unseen again, so the watcher wakes mate for it.
 */
export function importTask(id: string, s: RemoteTaskState, env: NodeJS.ProcessEnv): void {
  const before = requireTask(id, env);
  if (!before.remote) return;
  writeIfChanged(statusFile(id, env), s.statusText);
  if (s.progressMs > 0) {
    const file = progressFile(id, env);
    try {
      if (!existsSync(file) || Math.abs(statSync(file).mtimeMs - s.progressMs) > 1000) {
        writeFileSync(file, '');
        utimesSync(file, new Date(s.progressMs), new Date(s.progressMs));
      }
    } catch {
      // progress is a hint for the stale rules, never a reason to fail a sync
    }
  }
  const sig = signature(s.task);
  const sat = s.task;
  const atWork = (x: Task) => IMPORTABLE.includes(x.status);
  // A tab that came back after this machine had failed the crew member for it (asleep, or silent for a while) is at work again.
  const revive = before.status === 'failed' && (before.summary === REMOTE_TAB_LOST || /^machine \S+ unreachable/.test(before.summary ?? '')) && s.alive && sat.status === 'running';
  if (atWork(before) && (before.remote.sig !== sig || revive) && IMPORTABLE.includes(sat.status)) {
    // The check reads the network: before the record is locked.
    // Every changed record is checked again, the same head included: a head refused before (a fetch that failed, a push not yet there)
    // may be on origin now. An unchanged record never gets here.
    const newHead = sat.prHead && sat.prHead !== before.prHead ? sat.prHead : null;
    const problem = newHead ? headProblem(before, newHead, env) : null;
    mutateTask(
      id,
      (cur) => {
        if (!cur.remote || !atWork(cur) || (cur.remote.sig === sig && !revive)) return null;
        const finished = FINISHED.includes(sat.status);
        const changed = cur.status !== sat.status || cur.summary !== sat.summary || (cur.statusSeen ?? 0) !== (sat.statusSeen ?? 0);
        const refused = problem !== null && finished;
        return {
          status: refused ? 'blocked' : sat.status,
          summary: refused ? problem : sat.summary,
          statusSeen: sat.statusSeen,
          sessionStarted: sat.sessionStarted,
          transcriptPath: sat.transcriptPath ?? null,
          turnStartedAt: sat.turnStartedAt,
          exitCode: sat.exitCode ?? null,
          ...(newHead && !problem ? { pr: sat.pr, prHead: sat.prHead } : {}),
          ...(sat.pr && !newHead && !cur.pr ? { pr: sat.pr } : {}),
          ...(finished && (changed || refused) ? { seen: false } : {}),
          remote: { ...cur.remote, sig, pending: s.pending },
        };
      },
      env,
    );
  } else if (before.remote.pending !== s.pending) {
    mutateTask(id, (cur) => (cur.remote && cur.remote.pending !== s.pending ? { remote: { ...cur.remote, pending: s.pending }, updatedAt: cur.updatedAt } : null), env);
  }
  // The crew member's tab is alive on its machine: this machine's heartbeat for it says so (runnerAlive, the watcher's stale rules).
  if (s.alive) beat(id, env);
}

/** How long one export call may take. */
export const EXPORT_TIMEOUT_SECS = 6;

let lastThrottled = 0;

/** syncRemote for a loop (wait): the machines are asked at most once per minMs in this process. */
export function syncRemoteThrottled(env: NodeJS.ProcessEnv, minMs: number, now: number = Date.now()): SyncReport[] {
  if (now - lastThrottled < minMs) return [];
  lastThrottled = now;
  return syncRemote(env, now);
}

export interface SyncReport {
  machine: string;
  ok: boolean;
  error?: string;
  /** Crew members failed by this sync. */
  failed: string[];
}

/**
 * Pull every remote task's state from its machine: one `_remote export` per machine. A machine that does not answer leaves its
 * crew members alone until REMOTE_UNREACHABLE_MS has passed, then fails the ones still at work with "machine <m> unreachable". A crew
 * member whose tab on a reachable machine is gone fails the way a local one does (squad.ts refresh). Never throws: a watcher
 * cycle and a status read go on with what is recorded.
 */
export function syncRemote(env: NodeJS.ProcessEnv = process.env, now: number = Date.now(), onlyId?: string): SyncReport[] {
  // A command about one task asks only that task's machine, and nobody when the task is not remote: local work never waits on a machine.
  const tasks = listTasks(env).filter((t) => t.remote && t.machine && t.status !== 'closed' && (onlyId === undefined || t.id === onlyId));
  const machines = [...new Set(tasks.map((t) => t.machine as string))];
  return machines.map((machine): SyncReport => {
    const mine = tasks.filter((t) => t.machine === machine);
    const failed: string[] = [];
    let exported: { now: number; tasks: (RemoteTaskState & { id: string })[] };
    try {
      // Short: a machine that is slow to answer must not hold up a command about something else.
      exported = remoteCall(machine, 'export', [], { timeoutSecs: EXPORT_TIMEOUT_SECS }, env);
    } catch (err) {
      const message = (err as Error).message;
      if (err instanceof RemoteError && err.unreachable) {
        // Silence counts from the start of this outage, and over several scans in a row: one scan that finds the network not up yet
        // (a PC just woken from sleep) never fails anyone.
        const scans = noteFailedScan(machine, env);
        const silent = silentFor(machine, env, now);
        if (silent >= REMOTE_UNREACHABLE_MS && scans >= REMOTE_FAILED_SCANS) {
          for (const t of mine.filter((x) => x.status === 'running' || x.status === 'verifying')) {
            mutateTask(
              t.id,
              (cur) => (cur.status === 'running' || cur.status === 'verifying' ? { status: 'failed', seen: false, summary: `machine ${machine} unreachable: no answer for ${Math.round(silent / 60_000)} min (${message})` } : null),
              env,
            );
            failed.push(t.id);
          }
        }
      }
      return { machine, ok: false, error: message, failed };
    }
    for (const t of mine) {
      const s = exported.tasks.find((x) => x.id === t.id);
      if (!s) {
        if (t.status === 'running' || t.status === 'verifying') {
          mutateTask(t.id, (cur) => (cur.status === 'running' || cur.status === 'verifying' ? { status: 'failed', seen: false, summary: `${machine} has no record of ${t.id} (its mate home was reset?): its tab closed or never opened` } : null), env);
          failed.push(t.id);
        }
        continue;
      }
      importTask(t.id, s, env);
      const cur = requireTask(t.id, env);
      if ((cur.status === 'running' || cur.status === 'verifying') && !s.alive && now - Date.parse(cur.startedAt ?? cur.updatedAt) >= STARTUP_MS) {
        mutateTask(t.id, (c) => ((c.status === 'running' || c.status === 'verifying') ? { status: 'failed', seen: false, summary: REMOTE_TAB_LOST } : null), env);
        failed.push(t.id);
      }
    }
    return { machine, ok: true, failed };
  });
}

/** One line per machine that did not answer, for the commands that print (status): empty when every machine did. */
export function syncWarnings(reports: SyncReport[], env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): string[] {
  return reports.filter((r) => !r.ok).map((r) => `machine ${r.machine} did not answer (${r.error}); silent for ${Math.round(silentFor(r.machine, env, now) / 1000)}s - its crew members fail after ${REMOTE_UNREACHABLE_MS / 60_000} min`);
}
