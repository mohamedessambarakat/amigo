import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { closeMember } from './close.ts';
import { ensureHome, findProject, isSatellite, loadConfig, loadProjects, satellitePath } from './config.ts';
import { readJson, writeJsonAtomic } from './fsx.ts';
import { landedWork } from './landing.ts';
import { addProject } from './projects.ts';
import { cliPath, codeRoot, configPath, home, projectsPath, taskDataDir, taskDir } from './paths.ts';
import { takeNotices } from './notices.ts';
import { killTree } from './proc.ts';
import { EXIT_VERSION, codeSha, signature, type RemoteTaskState } from './remote.ts';
import { beginRun, buildBrief, failLostTab, memberRun, tabEnvArgs } from './squad.ts';
import { appendStatus, formatStatusLine, statusFile } from './status.ts';
import { inboxDir, pendingMessages, writeInbox } from './steer.ts';
import { tabShellLine, writeTabScript } from './terminal.ts';
import { briefFile, claimTaskDir, listTasks, mutateTask, requireTask, runnerAlive, saveTask, type MergeRecord, type Task } from './tasks.ts';
import { lastProgress } from './watch.ts';
import { leaseWorktree } from './worktree.ts';

/**
 * `mate _remote <command>`: the satellite side of a remote crew member (remote.ts). The PC runs it through `hc exec`; it answers with
 * one JSON object on stdout, or fails with a message on stderr. A satellite home is marked by config/satellite.json: it holds the
 * crew members that run on this machine, and never drains, refreshes or spawns on its own (squad.ts); the PC decides everything.
 *
 *   info            where this mate is and which commit it runs
 *   ensure-project  clone and register a project here (stdin: the project's fields)
 *   lease           lease a worktree on the task's branch, create the task's record and write its brief
 *   start           write the prompt and settings, trust the folder, record the run; answers with the command its tab runs
 *   export          every task's record, whether its tab beats, its progress, its status file and its inbox count
 *   inbox-put       write one message to a task's inbox (stdin) and close the named open items
 *   landed          the landed-work test for a task's worktree
 *   return          close a task here: landed test, then its worktree back to this machine's pool
 *   stop            end a task's agent (its worktree and changes stay)
 *
 * Every command carries the PC's mate commit (--mate); a different one here answers EXIT_VERSION and nothing else (the PC then
 * moves this folder to that commit).
 */
export async function remoteCommand(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, options: { mate: { type: 'string' }, force: { type: 'boolean' }, 'resolve-key': { type: 'string', multiple: true } }, allowPositionals: true, strict: true });
  // A crew member that ran this could manage its own machine's crew (and so, through it, the PC's records).
  if (env.MATE_TASK !== undefined) throw new Error('_remote is how the PC runs this machine\'s crew: a crew member must not run it');
  const [command = '', id = ''] = positionals;
  const want = values.mate;
  const have = codeSha(env);
  if (want && have && want !== have) {
    out({ mismatch: { have, want, root: codeRoot } });
    return EXIT_VERSION;
  }
  if (command === 'info') {
    out({ home: home(env), cli: cliPath, codeRoot, sha: have, satellite: isSatellite(env) });
    return 0;
  }
  claimSatellite(env);
  const input = (): string => (process.stdin.isTTY ? '' : readFileSync(0, 'utf8'));
  const json = <T>(): T => JSON.parse(input() || '{}') as T;
  switch (command) {
    case 'ensure-project': {
      const { project } = json<{ project: { name: string; source: string; mode: string; trustHooks?: boolean; notes?: string } }>();
      const done = addProject(project.source, { name: project.name, mode: project.mode, trustHooks: Boolean(project.trustHooks), notes: project.notes ?? '' }, env);
      out({ home: home(env), clone: done.project.path, cloned: done.cloned });
      return 0;
    }
    case 'lease': {
      requireId(id);
      const p = json<{ title: string; agent: string; project: string; branch: string; kind?: 'build'; model?: string; effort?: string; brief: string; issue: string | null }>();
      const project = findProject(loadProjects(env), p.project);
      if (!claimTaskDir(id, env)) throw new Error(`A task named ${id} already exists here`);
      try {
        const made = leaseWorktree(project.path, id, p.branch, env);
        const now = new Date().toISOString();
        const task: Task = {
          id,
          title: p.title,
          project: project.name,
          agent: p.agent,
          cwd: made.worktree,
          repo: project.path,
          worktree: made.worktree,
          branch: p.branch,
          baseSha: made.baseSha,
          gitDir: made.gitDir,
          leased: true,
          mode: project.mode,
          kind: 'build',
          status: 'queued',
          createdAt: now,
          updatedAt: now,
          runs: 0,
          followUps: [],
          seen: true,
          ...(p.model ? { model: p.model } : {}),
          ...(p.effort ? { effort: p.effort } : {}),
        };
        mkdirSync(taskDataDir(id, env), { recursive: true });
        const brief = buildBrief(task, p.brief, p.issue, env);
        writeFileSync(briefFile(id, env), brief.trim() + '\n');
        saveTask(task, env);
        out({ home: home(env), cli: cliPath, cwd: made.worktree, worktree: made.worktree, gitDir: made.gitDir, baseSha: made.baseSha, brief });
        return 0;
      } catch (err) {
        // The lease failed (it returned the worktree itself) or the record could not be written: leave nothing behind that blocks a retry.
        if (!existsSync(taskDir(id, env) + '/task.json')) {
          rmSync(taskDir(id, env), { recursive: true, force: true });
          rmSync(taskDataDir(id, env), { recursive: true, force: true });
        }
        throw err;
      }
    }
    case 'start': {
      requireId(id);
      const p = json<{ project: { name: string; source: string; mode: string; trustHooks?: boolean; notes?: string }; agent: string; template: string[]; followUps: string[]; contextTokens: number; model?: string; effort?: string; roleText?: string }>();
      const t = requireTask(id, env);
      if (t.status === 'closing' || t.status === 'closed') throw new Error(`${id} is ${t.status} here`);
      addProject(p.project.source, { name: p.project.name, mode: p.project.mode, trustHooks: Boolean(p.project.trustHooks), notes: p.project.notes ?? '' }, env);
      setAgentTemplate(p.agent, p.template, env);
      const prepared = mutateTask(id, () => ({ agent: p.agent, followUps: p.followUps, ...(p.model ? { model: p.model } : {}), ...(p.effort ? { effort: p.effort } : {}), ...(p.roleText ? { roleText: p.roleText } : {}) }), env);
      if (memberRun(prepared, loadConfig(env)) !== 'claude') throw new Error(`remote crew members run Claude Code only, and "${p.agent}" is not`);
      const now = beginRun(prepared, 'claude', p.contextTokens, env);
      const tab = [process.execPath, cliPath, '_tab', id, '--run', String(now.runs), '--home', home(env), ...tabEnvArgs(env)];
      const script = writeTabScript(taskDir(id, env), tab, process.platform);
      out({ runs: now.runs, line: tabShellLine(script, process.platform), argv: tab, dir: taskDir(id, env), sig: signature(now), notices: takeNotices(env).map((n) => ({ title: n.title, text: n.text })) });
      return 0;
    }
    case 'export': {
      const tasks = listTasks(env).map((task) => ({
        id: task.id,
        task,
        alive: runnerAlive(task.id, env),
        progressMs: lastProgress(task, env),
        statusText: existsSync(statusFile(task.id, env)) ? readFileSync(statusFile(task.id, env), 'utf8') : '',
        pending: pendingMessages(task.id, env).length,
      })) satisfies (RemoteTaskState & { id: string })[];
      out({ now: Date.now(), sha: have, tasks });
      return 0;
    }
    case 'inbox-put': {
      requireId(id);
      const message = input().replace(/\r?\n$/, '');
      const file = writeInbox(id, message, env);
      for (const key of values['resolve-key'] ?? []) appendStatus(id, formatStatusLine('resolved', `answered by mate: ${message.split(/\r?\n/)[0]!.slice(0, 120)}`, { key }), env);
      out({ file, dir: inboxDir(id, env), pending: pendingMessages(id, env).length });
      return 0;
    }
    case 'stop': {
      requireId(id);
      const { summary } = json<{ summary?: string }>();
      failLostTab(id, env);
      // The PC's control exit: this machine records the same stop before the session dies, so its end is not read as a crash.
      if (summary) mutateTask(id, (cur) => (cur.status === 'closing' || cur.status === 'closed' ? null : { status: 'blocked', seen: true, summary }), env);
      const t = requireTask(id, env);
      const running = Boolean(t.pid) && runnerAlive(id, env);
      if (running) killTree(t.pid as number);
      out({ stopped: running });
      return 0;
    }
    case 'landed': {
      requireId(id);
      const { merge, prHead } = json<{ merge: MergeRecord | null; prHead: string | null }>();
      // A record still "running" whose tab is gone is failed first (nothing on this machine would do it): close then judges the work.
      failLostTab(id, env);
      const t = mutateTask(id, () => ({ ...(merge ? { merge } : {}), ...(prHead ? { prHead } : {}) }), env);
      out(landedWork(t));
      return 0;
    }
    case 'return': {
      requireId(id);
      const { merge, prHead } = json<{ merge: MergeRecord | null; prHead: string | null }>();
      const t = requireTask(id, env);
      if (t.status === 'closed') {
        out({ lines: [`${id} was already closed on this machine.`], ...(t.committed ? { committed: t.committed } : {}) });
        return 0;
      }
      failLostTab(id, env);
      mutateTask(id, () => ({ ...(merge ? { merge } : {}), ...(prHead ? { prHead } : {}) }), env);
      const lines = closeMember(id, { force: Boolean(values.force) }, env);
      const closed = requireTask(id, env);
      out({ lines, ...(closed.committed ? { committed: closed.committed } : {}) });
      return 0;
    }
    default:
      throw new Error(`Unknown _remote command "${command}"`);
  }
}

const out = (v: unknown): void => {
  process.stdout.write(`${JSON.stringify(v)}\n`);
};

function requireId(id: string): void {
  if (!id) throw new Error('this _remote command needs a task id');
}

/**
 * Take this home as a satellite: the first `_remote` call on a home that holds nothing writes the marker. A home that already holds
 * projects, tasks or agents is a PC's mate, never turned into a satellite (it would stop draining its own queue).
 */
function claimSatellite(env: NodeJS.ProcessEnv): void {
  if (isSatellite(env)) return;
  const projects = existsSync(projectsPath(env)) ? loadProjects(env).length : 0;
  const agents = existsSync(configPath(env)) ? Object.keys(loadConfig(env).agents).length : 0;
  if (projects || agents || listTasks(env).length) {
    throw new Error(`${home(env)} is an mate home that holds ${[projects ? 'projects' : '', agents ? 'agents' : '', listTasks(env).length ? 'tasks' : ''].filter(Boolean).join(', ')}: it is not a satellite and is not turned into one`);
  }
  ensureHome(env);
  writeJsonAtomic(satellitePath(env), { since: new Date().toISOString(), note: "A satellite of another machine's mate: its crew members are started, watched and closed from there (mate _remote)." });
}

/** The agent's crew member template on this machine: the PC's, kept exactly. */
function setAgentTemplate(name: string, template: string[], env: NodeJS.ProcessEnv): void {
  const config = readJson<ReturnType<typeof loadConfig>>(configPath(env), loadConfig(env));
  const cur = config.agents?.[name];
  if (cur && JSON.stringify(cur.member) === JSON.stringify(template)) return;
  writeJsonAtomic(configPath(env), { ...config, agents: { ...(config.agents ?? {}), [name]: { ...cur, member: template } } });
}
