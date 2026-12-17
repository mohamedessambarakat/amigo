#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { recordClaudeUsage, userStatusLine } from './quota.ts';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { join } from 'node:path';
import { applyHook, attach, matePrompt, inbox, leadAgent, leadSessionProblem, runMate, runTab, spawnMember, statusText, waitForMembers } from './squad.ts';
import { controlTask } from './control.ts';
import { VALIDATE_MESSAGE } from './delivery.ts';
import { landTask, mergeTask, prCheck } from './merge.ts';
import { reportStatus } from './report.ts';
import { ringWhenReady, sendMessage } from './steer.ts';
import { localBriefing, runLiveChecks, startBriefing } from './briefing.ts';
import { addProject, removeProject, tangleBranch } from './projects.ts';
import { syncProjects } from './sync.ts';
import { closeMember } from './close.ts';
import { addNote, ensureHome, isSatellite, loadConfig, loadProjects } from './config.ts';
import { remoteCommand } from './remote-side.ts';
import { crewMember, resolveId } from './tasks.ts';
import { logHookError, readJson, sleepSync, writeJsonAtomic } from './fsx.ts';
import { codeRoot, configPath, home, stateDir } from './paths.ts';
import { installSkills, removeSkills } from './skills.ts';
import { terminalBackend, typeInto } from './terminal.ts';
import { runNetworkChecks, sessionDigest } from './digest.ts';
import { controlRefusal, identity, recordLeadSession } from './session.ts';
import { newLauncher, requestRotation, ROTATED_NOTE, takeRotation } from './rotate.ts';
import { autoArm, turnEndGuard, type HookPayload } from './supervise.ts';
import { ackWakes, describeDrain, drainWakes, readQueue } from './wakes.ts';
import { listChecks, registerCheck, removeCheck, supervisionNeed, watchCycle, watcherHealthy } from './watch.ts';
import { planCommand } from './plan-commands.ts';
import { describeTend, ensureDaemon, openPipelineBuilds } from './nmdaemon.ts';
import { AWAY_MODES, describeAway, enterAway, leaveAway, readAway, type AwayMode } from './away.ts';
import { clearInTerminal } from './checklist.ts';
import { allItems, clearItems, forgetListed, itemLine, leftovers, leftoversText, onlyListed, pickItems, rememberListed } from './clear.ts';
import { notify } from './notify.ts';
import { updateMate } from './update.ts';
import { migrateHome } from './migrate.ts';
import { queueMessage } from './codex.ts';
import { runSetup } from './setup.ts';

export const HELP = `mate: your right hand. Runs the crew.

  mate [--agent <name>] [--dry-run]                start mate in this terminal: a briefing first, then you just talk to it
  mate setup [--yes] [--name <name>] [--memory-dir <folder>] [--lead <agent:model:effort>]
                                                    the install questions: your name, your memory folder, the lead's and each crew category's
                                                    agent, model and effort (run again to change them; --yes takes the defaults)
  mate install-skill [<agent>] [--remove]          add your agent CLIs to config.json and write mate's commands into the home
  mate brief [--agent <name>]                      print mate's instructions and the briefing (what /mate runs; only inside a session mate started)
  mate add <git url or path> [--name <name>] [--mode no-mistakes|direct-PR|local-only] [--yolo | --no-yolo] [--no-ci | --ci]
            [--trust-hooks | --no-trust-hooks] [--live <folder>] [--notes <text>] [--live-command <cmd>]... [--watch <text>]...
            [--machine <hc machine>] [--risky-path <path prefix>]...
                                                    clone a project into projects/<name> and register it; the same name and source again updates it
                                                    (--machine: its builds run on that machine, direct-PR only; --machine "" clears it;
                                                    --risky-path: files under it never self-merge, they wait for your yes; --risky-path "" clears them)
  mate projects                                    list registered projects
  mate remove <project> [--delete-clone [--force]] unregister a project; refused while it has open tasks. Its clone stays on disk (path printed) unless --delete-clone,
                                                    which refuses a clone with uncommitted changes or commits no remote has unless --force
  mate sync [<project>]                            refresh the clones from origin (fast-forward only; anything unsafe is reported, never touched)
  mate note <project> <text>                       add a line to a project's notes (every later crew member gets it)
  mate spawn (--project <name> | --review <id> | --scratch) [--type <t>] [--title <t>] [--agent <name>] [--after <id>] [--issue <n>] [--brief-file <file>] [--dry-run]
            [--on <hc machine>]
                                                    start a crew member; the brief comes from stdin unless --brief-file is given. A build's
                                                    brief is "## Intent" and "## mate spec"; mate adds the rules and the definition of done.
                                                    A build needs --type feat|fix|refactor|docs|style|test|chore|perf|build|ci: its
                                                    branch is <type>/<title words>, as fix/sidebar-alignment
            [--category simple|normal|hard|premium] [--role <name>] [--survey] [--task <backlog id>] [--model <m>] [--effort low|medium|high|xhigh|max] [--approved-max]
                                                    --category takes agent, model and effort from config.json (--agent or --model picks another of its models);
                                                    --role gives the crew member a role's instructions and notes, and its category when none is named
                                                    (mate dispatch lists the roles; a reviewer is one by default);
                                                    a survey writes data/<id>/report.md and never pushes; --task dispatches a backlog item;
                                                    --on runs a direct-PR build on another machine (not with --survey, --review, --scratch or --after)
  mate status [<id>]                               tasks by station, or one in detail (status, inbox, PR, uncommitted files)
  mate inbox                                       crew members that finished since you last looked, and background results
  mate wait [<id>...] [--timeout-min <n>]          wait until a crew member finishes a turn (default 60 min)
  mate send <id> [--resolve-key <key>]... [--validate | --file <file> | <message>]
                                                    steer a crew member: the message goes to its durable inbox and its tab is rung
                                                    (--validate: tell a no-mistakes build to run its pipeline; --resolve-key closes that open decision)
  mate control <id> interrupt|exit|relaunch [--note <text> | --note-file <file>]
                                                    lifecycle: stop its turn, stop its agent (worktree kept), or start it again with a note
  mate report <state> [--key <key>] [--task <id>] <text>
                                                    (crew members; mate passes --task <id>) append a status line: working, needs-decision, blocked, paused, done, failed, resolved, note
  mate attach <id>                                 print a crew member's results and follow it while it runs
  mate pr-check <id> [<pr url>] [--watch [--timeout-min <n>]]
                                                    read a build's PR live (CI, merge state); a merge on GitHub is recorded and cleaned up after
  mate merge <id> [--approved] [--pr <url>] [--expected-head <sha>] [--allow-red <check>] [--allow-missing <check>] [--method squash|merge|rebase]
                                                    land a build: a PR only when open, not a draft, mergeable and green at its pinned head;
                                                    local-only by a guarded fast-forward. Without --approved (the user said "merge it") only a yolo project's work is merged:
                                                    no-mistakes + yolo also needs a passed no-mistakes run for that exact head (else ask the user, or --approved);
                                                    direct-PR + yolo merges on green CI alone, with no review
  mate land <id>                                   finish after a merge: refresh the clone, fast-forward the live folder, clean up once landed
  mate close <id> [--force]                        tear a crew member down; a build only once its work has landed (--force: the user said discard it)
  mate clear [--dry-run] | clear (tasks | worktrees | scratch | chats | reports | unknown)... [--keep <item>]... --yes
                                                    delete what finished work left on disk. In a terminal it shows a checklist and asks once;
                                                    --dry-run only lists, and --yes deletes nothing that listing did not show. Open tasks, unmerged work, settings and sessions outside the crew's folders are never offered
  mate digest [--again]                            the session-start digest: take the session lock, drain wakes, show the fleet (once per session)
  mate rotate                                      (mate itself) restart mate's session fresh at this turn end, to free context
  mate wake (drain | ack --through <seq> --generation <n> | status)
                                                    the durable wake queue: show it, acknowledge what was handled, or count it
  mate watch                                       run one watcher cycle here and print the wake it closes on (the Stop hook does this itself)
  mate daemon                                      read the shared no-mistakes daemon; on Windows start it only when it is positively down
  mate check (add <name> [--every <s>] [--cwd <dir>] -- <command>... | rm <name> | list)
                                                    commands the watcher runs on an interval; anything they print wakes mate
  mate backlog [<tasks-axi command> [args...]]     the work queue (data/backlog.md) through tasks-axi: list, ready, add, show, update...
  mate hold <id> --reason <text> [--until YYYY-MM-DD] [--title <t> [--project <p>]] [--origin <survey id>]
                                                    hold a backlog item for the user's call (--title creates it); --until defers it to a date
  mate answer <id> [--release] (<the user's words> | --file <file>)
                                                    record the user's exact answer: closes the call, or --release lets the held work go on
  mate complete <survey id> (--none | <held item id>...)
                                                    attest a survey's open user calls (or none), so close may tear it down
  mate dispatch                                    the categories (simple, normal, hard, premium) and the models config.json gives each
  mate notify (decision | failed | pr) <text>      one line to the user's phone through ntfy; sends nothing while ENABLE_NOTIFICATIONS is not true
  mate capacity                                    lanes in use, open lanes and host headroom, and project caps
  mate away (afk | quiet) [--words-file <file> | --words <text>] [--expected-return <time>] | away (return | off | status)
                                                    record the user's /afk or /quiet posture and their words verbatim; return (or off) archives it
  mate update                                      fast-forward mate's own code folder (a project's live folder) from origin
  mate help                                        this text (-h or --help anywhere in a command prints it too)
  mate --version                                   print the version

Data lives in ${'$'}MATE_HOME (default ~/.mate): config/, data/, state/ and projects/.`;

/** Every command the help lists, for the tests that keep the help and the dispatch below in step. */
export const COMMANDS: readonly string[] = ['setup', 'install-skill', 'brief', 'add', 'projects', 'remove', 'sync', 'note', 'spawn', 'status', 'inbox', 'wait', 'send', 'control', 'report', 'attach', 'pr-check', 'merge', 'land', 'close', 'digest', 'rotate', 'wake', 'watch', 'daemon', 'check', 'backlog', 'hold', 'answer', 'complete', 'dispatch', 'notify', 'capacity', 'away', 'clear', 'update', 'help'];

/**
 * A lead hook's result in Codex's terms. The guard blocks the turn end with a JSON decision. The watcher's hook runs in the
 * background (Codex cannot rewake a session from a hook), so a wake is typed into the lead's own tab as one line.
 */
function codexHookAnswer(name: string, r: { code: number; stdout?: string; stderr?: string }, env: NodeJS.ProcessEnv, session?: string): number {
  const reason = (r.stderr ?? '').trim();
  if (r.code !== 2 || !reason) {
    process.stdout.write('{}');
    return 0;
  }
  if (name === 'guard') {
    process.stdout.write(JSON.stringify({ decision: 'block', reason }));
    return 0;
  }
  // Codex's own queue first: it wakes the idle session and never touches what the user is typing. Typing into the tab is the fallback.
  const queued = session ? queueMessage(session, reason, env) : 'the hook gave no session id';
  if (queued === null) {
    process.stdout.write('{}');
    return 0;
  }
  logHookError(env, `mate stop: codex queue failed (${queued}); typing the wake into the lead's tab instead`);
  const terminal = env.MATE_LEAD_TERMINAL;
  if (!terminal) throw new Error(`no terminal to type the wake into (MATE_LEAD_TERMINAL is not set): ${reason.split('\n')[0]}`);
  // The wake is already queued; a failed delivery is retried, since nothing else wakes an idle Codex lead until its next turn end.
  const line = reason.split(/\r?\n/).filter(Boolean).join(' | ');
  for (let attempt = 1; ; attempt++) {
    try {
      typeInto(terminal, line);
      break;
    } catch (err) {
      if (attempt >= 5) throw err;
      sleepSync(15_000 * attempt);
    }
  }
  process.stdout.write('{}');
  return 0;
}

/** The herdr-app spaces mate has named already: each is named once, so a name the user gives it later stays. */
function namedSpaces(env: NodeJS.ProcessEnv): { has(space: string): boolean; add(space: string): void } {
  const file = join(stateDir(env), 'named-spaces.json');
  const list = readJson<string[]>(file, []);
  return { has: (s) => list.includes(s), add: (s) => writeJsonAtomic(file, [...list, s]) };
}

function readStdin(what: string): string {
  if (process.stdin.isTTY) throw new Error(`Pass the ${what} on stdin or as a file (see mate help)`);
  return readFileSync(0, 'utf8');
}

function parse(argv: string[], options: ParseArgsOptionsConfig) {
  return parseArgs({ args: argv, options, allowPositionals: true, strict: true });
}

/** `--timeout-min` in milliseconds (default 60 minutes). */
function timeoutMs(values: { 'timeout-min'?: unknown }): number {
  const minutes = Number(values['timeout-min'] ?? 60);
  if (!(minutes > 0)) throw new Error('--timeout-min must be a positive number');
  return minutes * 60_000;
}

/** Whether to hint at the setup. A config.json that cannot be read must not stop the help. */
function noAgents(env: NodeJS.ProcessEnv): boolean {
  try {
    return Object.keys(loadConfig(env).agents).length === 0;
  } catch {
    return false;
  }
}

/** Commands that act and then start queued work (or read a setting): a broken config.json refuses them before they act, not halfway. */
const NEEDS_CONFIG = new Set(['spawn', 'send', 'control', 'merge', 'land', 'close', 'hold']);

/** Commands that start, change or close crew members. A crew member must never run them on other crew members. */
// Commands only mate may run. inbox, wait and brief count too: a crew member running them marks results seen or starts the briefing's checks. So does the bare start.
const MANAGING = new Set(['setup', 'clear', 'notify', 'away', 'update', 'spawn', 'send', 'control', 'merge', 'land', 'pr-check', 'close', 'install-skill', 'add', 'remove', 'sync', 'note', 'inbox', 'wait', 'brief', 'wake', 'watch', 'daemon', 'check', 'digest', 'rotate']);
/** Managing commands a read-only session (another session holds the session lock) may still run; the digest says read-only itself. */
const READ_ONLY_OK = new Set(['digest', 'install-skill', 'brief', 'setup']);
const readOnlyOk = (cmd: string, sub: string | undefined): boolean => READ_ONLY_OK.has(cmd) || (cmd === 'wake' && sub === 'status') || (cmd === 'check' && sub === 'list') || (cmd === 'away' && sub === 'status');

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const internal = argv[0]?.startsWith('_') ?? false;
  // -h or --help anywhere asks for the help; nothing else runs.
  const wantsHelp = !internal && argv.some((a) => a === '--help' || a === '-h');
  // No command, or only flags (mate --agent claude, mate --dry-run): start mate in this terminal.
  const bare = !wantsHelp && argv[0] !== '--version' && (argv.length === 0 || argv[0]!.startsWith('-'));
  const [cmd = '', ...rest] = wantsHelp ? ['help'] : bare ? ['', ...argv] : argv;
  const out = (s: string) => {
    if (s) process.stdout.write(s.endsWith('\n') ? s : `${s}\n`);
  };
  // Internal: the command a crew member's tab runs, and the Claude Code hooks inside a crew member.
  if (cmd === '_tab') {
    const { values, positionals } = parse(rest, { home: { type: 'string' }, run: { type: 'string' }, env: { type: 'string', multiple: true } });
    const extra = Object.fromEntries(
      ((values.env as string[] | undefined) ?? []).filter((kv) => kv.startsWith('MATE_') && kv.includes('=')).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]),
    );
    const tabEnv = { ...env, ...extra, ...(values.home ? { MATE_HOME: values.home as string } : {}) };
    return await runTab(positionals[0] ?? '', tabEnv, values.run === undefined ? undefined : Number(values.run));
  }
  if (cmd === '_live') {
    // The briefing's detached process: it runs the projects' live commands and fills in the inbox notice.
    await runLiveChecks(rest[0] ?? '', env);
    return 0;
  }
  if (cmd === '_mate-hook') {
    // mate's own hooks (supervise.ts, digest.ts). Exit 2 carries a wake or a block; any error is logged and the session goes on.
    try {
      const raw = process.stdin.isTTY ? '' : readFileSync(0, 'utf8');
      const payload = (raw.trim() ? JSON.parse(raw) : {}) as HookPayload;
      const name = rest[0] ?? '';
      if (name === 'session-start') {
        recordLeadSession(env, payload.session_id);
        // Once per session, except after a compaction: the compacted summary is no substitute for the fleet's current state.
        if (!env.MATE_TASK) out(sessionDigest(env, { payloadSession: payload.session_id, once: payload.source !== 'compact' }));
        return 0;
      }
      const r = name === 'guard' ? await turnEndGuard(payload, env) : name === 'stop' || name === 'stop-failure' ? await autoArm(payload, env, name) : null;
      if (!r) throw new Error(`unknown mate hook "${name}"`);
      if (env.MATE_LEAD_AGENT === 'codex') return codexHookAnswer(name, r, env, payload.session_id);
      if (r.stdout) process.stdout.write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      return r.code;
    } catch (err) {
      logHookError(env, `mate ${rest[0]}: ${(err as Error).message}`);
      return 0;
    }
  }
  if (cmd === '_statusline') {
    // Claude Code's status line in mate's sessions: keep the usage reading, then print the user's own status line, if any.
    const raw = process.stdin.isTTY ? '' : readFileSync(0, 'utf8');
    try {
      recordClaudeUsage(JSON.parse(raw), env);
    } catch (err) {
      logHookError(env, `statusline: ${(err as Error).message}`);
    }
    const own = userStatusLine(env, os.homedir());
    if (own) process.stdout.write(spawnSync(own, { shell: true, input: raw, encoding: 'utf8', timeout: 5000, env }).stdout ?? '');
    return 0;
  }
  if (cmd === '_remote') {
    // The satellite side of a remote crew member (remote-side.ts): the PC runs it through hc exec.
    return await remoteCommand(rest, env);
  }
  if (cmd === '_ring') {
    // mate send's detached worker: rings a crew member that was still starting once its agent is up.
    const { values, positionals } = parse(rest, { token: { type: 'string' } });
    await ringWhenReady(positionals[0] ?? '', env, values.token ? { token: values.token as string } : {});
    return 0;
  }
  if (cmd === '_netcheck') {
    // The session-start digest's detached network worker.
    await runNetworkChecks(rest[0] ?? '', env);
    return 0;
  }
  if (cmd === '_hook') {
    // A hook must never break the session: errors go to a log and the exit code stays 0.
    try {
      const raw = process.stdin.isTTY ? '' : readFileSync(0, 'utf8');
      // A Stop hook must answer in JSON for Codex: `{}` says there is nothing to add (Claude Code reads it the same way).
      if (env.MATE_TASK) out((await applyHook(rest[0] ?? '', raw.trim() ? JSON.parse(raw) : {}, env.MATE_TASK, env)) || (rest[0] === 'stop' ? '{}' : ''));
    } catch (err) {
      logHookError(env, `${rest[0]}: ${(err as Error).message}`);
    }
    return 0;
  }
  // A satellite home (config/satellite.json) is another machine's crew: its crew members report here, and the PC runs everything else.
  if (isSatellite(env) && !['report', 'help', '--version', 'status'].includes(cmd)) {
    throw new Error(`This is a satellite home of another machine's mate: its crew members are started, watched and closed from there, so "${cmd || 'mate'}" does not run here. (mate report and mate status do.)`);
  }
  const crew = bare || MANAGING.has(cmd) ? crewMember(env) : null;
  if (crew) {
    throw new Error(`You are running inside ${crew.id ? `crew member ${crew.id}` : "a crew member's session"}: only mate can ${bare ? 'start a session' : cmd}. Report back with mate report instead.`);
  }
  if (MANAGING.has(cmd) && !readOnlyOk(cmd, rest[0])) {
    // One controlling session per home: another Claude session that does not hold the session lock is read-only.
    const refusal = controlRefusal(env);
    if (refusal) throw new Error(refusal);
  }
  if (cmd === '--version') {
    out(String((JSON.parse(readFileSync(join(codeRoot, 'package.json'), 'utf8')) as { version?: string }).version));
    return 0;
  }
  const helping = cmd === 'help';
  if (!helping) {
    const moved = migrateHome(env);
    if (moved) process.stderr.write(`${moved}\n`);
  }
  const removing = cmd === 'install-skill' && rest.includes('--remove');
  if (!removing && !helping && ensureHome(env)) {
    process.stderr.write(
      `Created ${home(env)} (config/, data/, state/, projects/).\nNext: mate setup (a few questions: your name, your memory folder, which agents and models to use), then: mate add <git url or path>\n\n`,
    );
  }
  if (NEEDS_CONFIG.has(cmd)) loadConfig(env);
  switch (cmd) {
    case 'help':
      out(HELP);
      if (noAgents(env)) out(`\nNo agent configured yet: run mate setup, or edit ${configPath(env)}.`);
      return 0;

    case '': {
      const { values } = parse(rest, { agent: { type: 'string' }, 'dry-run': { type: 'boolean' } });
      const dryRun = Boolean(values['dry-run']);
      // mate starts only inside herdr-app: this throws with the reason anywhere else, before the briefing starts anything.
      const backend = terminalBackend(env).name;
      const agent = leadAgent(loadConfig(env), values.agent as string | undefined, env);
      if (!dryRun) for (const w of terminalBackend(env).settleLead(namedSpaces(env))) process.stderr.write(`${w}\n`);
      const briefing = startBriefing(agent, env, { dryRun });
      const launcher = newLauncher();
      let code = await runMate(agent, { dryRun, briefing: briefing.text, live: briefing.live, backend, launcher }, env);
      // A session stopped for a context rotation (rotate.ts) is followed by a fresh one in this terminal.
      while (!dryRun && takeRotation(env, launcher)) {
        process.stderr.write('\nmate: starting a fresh session (context rotation)...\n');
        code = await runMate(agent, { briefing: `${ROTATED_NOTE}\n\n${localBriefing(env)}`, backend, launcher }, env);
      }
      return code;
    }

    case 'rotate': {
      out(requestRotation(identity(env), env));
      return 0;
    }

    case 'brief': {
      const { values } = parse(rest, { agent: { type: 'string' } });
      const notLead = leadSessionProblem(env);
      if (notLead) throw new Error(notLead);
      terminalBackend(env);
      const agent = leadAgent(loadConfig(env), values.agent as string | undefined, env);
      const briefing = startBriefing(agent, env);
      out(matePrompt(agent, env, briefing.text, { live: briefing.live }));
      return 0;
    }

    case 'setup': {
      const { values } = parse(rest, { yes: { type: 'boolean' }, name: { type: 'string' }, 'memory-dir': { type: 'string' }, lead: { type: 'string' } });
      for (const line of await runSetup(env, { yes: Boolean(values.yes), name: values.name as string | undefined, memoryDir: values['memory-dir'] as string | undefined, lead: values.lead as string | undefined })) out(line);
      return 0;
    }

    case 'install-skill': {
      const { values, positionals } = parse(rest, { remove: { type: 'boolean' } });
      const lines = values.remove ? removeSkills(env) : installSkills(positionals[0], env);
      for (const line of lines) out(line);
      return 0;
    }

    case 'add': {
      const { values, positionals } = parse(rest, {
        name: { type: 'string' },
        mode: { type: 'string' },
        yolo: { type: 'boolean' },
        'no-yolo': { type: 'boolean' },
        'no-ci': { type: 'boolean' },
        ci: { type: 'boolean' },
        'trust-hooks': { type: 'boolean' },
        'no-trust-hooks': { type: 'boolean' },
        live: { type: 'string' },
        notes: { type: 'string' },
        'live-command': { type: 'string', multiple: true },
        watch: { type: 'string', multiple: true },
        'risky-path': { type: 'string', multiple: true },
        machine: { type: 'string' },
      });
      if (!positionals[0]) throw new Error('add needs a git URL or a folder to clone: mate add <git url or path>');
      if (values.yolo && values['no-yolo']) throw new Error('--yolo and --no-yolo contradict each other');
      if (values.ci && values['no-ci']) throw new Error('--ci and --no-ci contradict each other');
      if (values['trust-hooks'] && values['no-trust-hooks']) throw new Error('--trust-hooks and --no-trust-hooks contradict each other');
      // A repeated flag replaces the whole list; an empty value (--watch "") clears it.
      const list = (v: unknown): string[] | undefined => (v === undefined ? undefined : (v as string[]).filter((x) => x.trim() !== ''));
      const { project: p, updated, cloned } = addProject(
        positionals[0],
        {
          name: values.name as string | undefined,
          mode: values.mode as string | undefined,
          yolo: values.yolo ? true : values['no-yolo'] ? false : undefined,
          noCi: values['no-ci'] ? true : values.ci ? false : undefined,
          trustHooks: values['trust-hooks'] ? true : values['no-trust-hooks'] ? false : undefined,
          live: values.live as string | undefined,
          notes: values.notes as string | undefined,
          liveCommands: list(values['live-command']),
          watch: list(values.watch),
          riskyPaths: list(values['risky-path']),
          machine: values.machine as string | undefined,
        },
        env,
      );
      out(`${updated ? 'Updated' : 'Added'} ${p.name}: ${cloned ? 'cloned' : 'clone of'} ${p.source} ${cloned ? 'into' : 'at'} ${p.path}`);
      out(`delivery: ${p.mode}${p.yolo ? ' +yolo (mate merges green, reviewed work itself; risky changes still ask)' : ', yolo off (every merge waits for the user)'}${p.noCi ? ', no CI (a PR with no check reported may merge)' : ''}; branches <type>/<task title>`);
      if (p.machine) out(`machine: builds run on ${p.machine} (hc exec; its own mate there)`);
      if (p.trustHooks) out('trust-hooks: crew worktrees are trusted although the default branch defines Claude hooks (the user confirmed them)');
      if (p.live) out(`live install: ${p.live} (fast-forwarded after a confirmed merge)`);
      if (p.liveCommands) out(p.liveCommands.length ? `live commands (briefing): ${p.liveCommands.join(' | ')}` : 'live commands (briefing): none');
      if (p.watch?.length) out(`watch (briefing): ${p.watch.join(' | ')}`);
      return 0;
    }

    case 'note': {
      const { positionals } = parse(rest, {});
      const [name, ...words] = positionals;
      if (!name) throw new Error('note needs a project: mate note <project> <text>');
      const text = words.length ? words.join(' ') : readStdin('note');
      addNote(name, text, env);
      out(`Added to the notes of ${name}: every crew member started from now on gets it.`);
      return 0;
    }

    case 'remove': {
      const { values, positionals } = parse(rest, { 'delete-clone': { type: 'boolean' }, force: { type: 'boolean' } });
      if (!positionals[0]) throw new Error('remove needs a project: mate remove <project> [--delete-clone [--force]]');
      const { project: p, clone } = removeProject(positionals[0], { deleteClone: Boolean(values['delete-clone']), force: Boolean(values.force) }, env);
      out(`Removed ${p.name} from the registry.`);
      out(clone === 'deleted' ? `Deleted its clone ${p.path}.` : clone === 'missing' ? `Its clone ${p.path} was already gone.` : `Its clone is still on disk at ${p.path} (delete the folder yourself if you no longer need it).`);
      return 0;
    }

    case 'projects': {
      parse(rest, {});
      const projects = loadProjects(env);
      if (!projects.length) {
        out('No projects yet: mate add <git url or path>');
        return 0;
      }
      for (const p of projects) {
        const tangled = existsSync(p.path) ? tangleBranch(p.path) : null;
        const state = !existsSync(p.path) ? 'CLONE MISSING' : tangled ? `CLONE ON BRANCH ${tangled}, not its default` : 'clone';
        const extra = [
          p.live ? `live install: ${p.live}` : '',
          p.machine ? `machine: ${p.machine}` : '',
          p.notes ? `notes: ${p.notes.replace(/\n/g, '\n           ')}` : '',
          p.liveCommands ? `live commands: ${p.liveCommands.length ? p.liveCommands.join(' | ') : '(none)'}` : '',
          p.watch?.length ? `watch: ${p.watch.join(' | ')}` : '',
          p.riskyPaths?.length ? `risky paths (merge asks you): ${p.riskyPaths.join(' | ')}` : '',
        ].filter(Boolean);
        out([`${p.name}  [${p.mode}${p.yolo ? ' +yolo' : ''}]  ${p.path}  (${state}, from ${p.source})`, ...extra.map((l) => `    ${l}`)].join('\n'));
      }
      return 0;
    }

    case 'sync': {
      const { positionals } = parse(rest, {});
      for (const line of syncProjects(positionals[0], env)) out(line);
      return 0;
    }

    case 'spawn': {
      const { values } = parse(rest, {
        project: { type: 'string' },
        review: { type: 'string' },
        scratch: { type: 'boolean' },
        type: { type: 'string' },
        title: { type: 'string' },
        agent: { type: 'string' },
        after: { type: 'string' },
        issue: { type: 'string' },
        'brief-file': { type: 'string' },
        'dry-run': { type: 'boolean' },
        survey: { type: 'boolean' },
        task: { type: 'string' },
        category: { type: 'string' },
        role: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        'approved-max': { type: 'boolean' },
        on: { type: 'string' },
      });
      const file = values['brief-file'] as string | undefined;
      const issue = values.issue === undefined ? undefined : Number(values.issue);
      if (issue !== undefined && !/^\d+$/.test(values.issue as string)) throw new Error('--issue takes an issue number');
      // An issue is a brief by itself: with no brief file and nothing piped in, it is used alone.
      const brief = file && file !== '-' ? readFileSync(file, 'utf8') : issue !== undefined && process.stdin.isTTY ? '' : readStdin('brief');
      const { text } = spawnMember(
        {
          brief,
          project: values.project as string | undefined,
          review: values.review === undefined ? undefined : resolveId(values.review as string, env),
          scratch: Boolean(values.scratch),
          type: values.type as string | undefined,
          title: values.title as string | undefined,
          agent: values.agent as string | undefined,
          after: values.after === undefined ? undefined : resolveId(values.after as string, env),
          issue,
          ...(values.survey ? { kind: 'survey' as const } : {}),
          task: values.task as string | undefined,
          category: values.category as string | undefined,
          ...(values.role !== undefined ? { role: values.role as string } : {}),
          model: values.model as string | undefined,
          effort: values.effort as string | undefined,
          approvedMax: Boolean(values['approved-max']),
          ...(values.on !== undefined ? { on: values.on as string } : {}),
        },
        { dryRun: Boolean(values['dry-run']) },
        env,
      );
      out(text);
      return 0;
    }

    case 'status': {
      const { positionals } = parse(rest, {});
      out(statusText(positionals[0] === undefined ? undefined : resolveId(positionals[0], env), env));
      return 0;
    }

    case 'inbox':
      parse(rest, {});
      out(inbox(env));
      return 0;

    case 'wait': {
      const { values, positionals } = parse(rest, { 'timeout-min': { type: 'string' } });
      out(await waitForMembers(positionals.map((r) => resolveId(r, env)), timeoutMs(values), env));
      return 0;
    }

    case 'send': {
      const { values, positionals } = parse(rest, { file: { type: 'string' }, 'resolve-key': { type: 'string', multiple: true }, validate: { type: 'boolean' } });
      const [id, ...words] = positionals;
      if (!id) throw new Error('send needs a task id');
      const file = values.file as string | undefined;
      if (values.validate && (file || words.length)) throw new Error('--validate is the whole message: give no other text');
      const message = values.validate ? VALIDATE_MESSAGE : file && file !== '-' ? readFileSync(file, 'utf8') : words.length ? words.join(' ') : readStdin('message');
      for (const line of sendMessage(resolveId(id, env), message, { resolveKeys: values['resolve-key'] as string[] | undefined }, env)) out(line);
      return 0;
    }

    case 'control': {
      const { values, positionals } = parse(rest, { note: { type: 'string' }, 'note-file': { type: 'string' } });
      const [id, verb] = positionals;
      if (!id || !verb) throw new Error('control needs a task id and a verb: mate control <id> interrupt|exit|relaunch');
      const noteFile = values['note-file'] as string | undefined;
      const note = noteFile ? readFileSync(noteFile, 'utf8') : (values.note as string | undefined);
      for (const line of controlTask(resolveId(id, env), verb, { note }, env)) out(line);
      return 0;
    }

    case 'report': {
      const { values, positionals } = parse(rest, { key: { type: 'string' }, task: { type: 'string' } });
      const [state, ...words] = positionals;
      const id = env.MATE_TASK ?? (values.task as string | undefined);
      if (!id) throw new Error('report is for crew members (it runs inside one, where MATE_TASK names the task); mate itself passes --task <id>');
      if (!state) throw new Error('report needs a state: mate report <state> "<one short line>"');
      // With MATE_TASK unset, a process running in a crew folder is a crew member whose variable was dropped: it reports for the task that
      // owns that folder, never another. (A blank MATE_TASK is refused above; an unset one from outside any crew folder is the lead.)
      const crew = env.MATE_TASK === undefined ? crewMember(env) : null;
      if (crew && crew.id !== resolveId(id, env)) {
        throw new Error(`You are running inside ${crew.id ? `crew member ${crew.id}` : "a crew member's session"}: it may report only its own task, not ${resolveId(id, env)}.`);
      }
      out(reportStatus(env.MATE_TASK ? id : resolveId(id, env), state, words.join(' '), { key: values.key as string | undefined }, env));
      return 0;
    }

    case 'pr-check': {
      const { values, positionals } = parse(rest, { watch: { type: 'boolean' }, 'timeout-min': { type: 'string' } });
      if (!positionals[0]) throw new Error('pr-check needs a task id');
      const timeout = timeoutMs(values);
      for (const line of await prCheck(resolveId(positionals[0], env), { url: positionals[1], watchMs: values.watch ? timeout : 0 }, env)) out(line);
      return 0;
    }

    case 'merge': {
      const { values, positionals } = parse(rest, {
        approved: { type: 'boolean' },
        pr: { type: 'string' },
        'expected-head': { type: 'string' },
        'allow-red': { type: 'string' },
        'allow-missing': { type: 'string' },
        method: { type: 'string' },
      });
      if (!positionals[0]) throw new Error('merge needs a task id');
      const method = values.method as string | undefined;
      if (method && !['squash', 'merge', 'rebase'].includes(method)) throw new Error('--method is squash, merge or rebase');
      const head = values['expected-head'] as string | undefined;
      if (head && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) throw new Error('--expected-head takes one full lowercase commit id');
      const lines = mergeTask(
        resolveId(positionals[0], env),
        {
          approved: Boolean(values.approved),
          url: values.pr as string | undefined,
          expectedHead: head,
          allowRed: values['allow-red'] as string | undefined,
          allowMissing: values['allow-missing'] as string | undefined,
          method: method as 'squash' | 'merge' | 'rebase' | undefined,
        },
        env,
      );
      for (const line of lines) out(line);
      return 0;
    }

    case 'land': {
      const { positionals } = parse(rest, {});
      if (!positionals[0]) throw new Error('land needs a task id');
      for (const line of landTask(resolveId(positionals[0], env), env)) out(line);
      return 0;
    }

    case 'attach': {
      const { positionals } = parse(rest, {});
      if (!positionals[0]) throw new Error('attach needs a task id');
      await attach(resolveId(positionals[0], env), env);
      return 0;
    }

    case 'close': {
      const { values, positionals } = parse(rest, { force: { type: 'boolean' } });
      if (!positionals[0]) throw new Error('close needs a task id');
      for (const line of closeMember(resolveId(positionals[0], env), { force: Boolean(values.force) }, env)) out(line);
      return 0;
    }

    case 'backlog':
    case 'hold':
    case 'answer':
    case 'complete':
    case 'dispatch':
    case 'capacity':
      return await planCommand(cmd, rest, env, out);

    case 'away': {
      const { values, positionals } = parse(rest, { words: { type: 'string' }, 'words-file': { type: 'string' }, 'expected-return': { type: 'string' } });
      const sub = positionals[0] ?? 'status';
      if (sub === 'status') {
        const r = readAway(env);
        out(r ? describeAway(r) : 'Not away: no /afk or /quiet posture is recorded.');
        return 0;
      }
      if (sub === 'return' || sub === 'off') {
        const r = leaveAway(env);
        if (!r) {
          out('Not away: nothing to end.');
          return 0;
        }
        out(['Ended. The record is archived.', describeAway(r), '', 'Since then:', localBriefing(env, false), '', 'Next: mate wake drain, handle every wake and open blocker, then give the user the return brief.'].join('\n'));
        return 0;
      }
      if (!AWAY_MODES.includes(sub as AwayMode)) throw new Error(`Unknown away command "${sub}": afk, quiet, return or status`);
      if (values.words !== undefined && values['words-file'] !== undefined) throw new Error('Pass --words or --words-file, not both');
      const words = values['words-file'] !== undefined ? readFileSync(values['words-file'] as string, 'utf8') : ((values.words as string | undefined) ?? null);
      const { record, refreshed } = enterAway(sub as AwayMode, words, { expectedReturn: values['expected-return'] as string | undefined }, env);
      out(`${refreshed ? 'Refreshed' : 'Entered'} ${record.mode} mode.\n${describeAway(record)}`);
      return 0;
    }

    case 'clear': {
      const { values, positionals } = parse(rest, { 'dry-run': { type: 'boolean' }, keep: { type: 'string', multiple: true }, yes: { type: 'boolean' } });
      const keep = (values.keep as string[] | undefined) ?? [];
      if (!positionals.length && (values.yes || keep.length)) throw new Error('Name the groups to clear: mate clear <group>... --yes (mate clear --dry-run lists them)');
      if (positionals.length && !values.yes && !values['dry-run']) throw new Error('Deleting named groups needs --yes (or --dry-run to only list). In a terminal, a bare mate clear asks first.');
      const found = leftovers(env);
      const asked = positionals.length ? pickItems(found.groups, positionals, keep) : null;
      if (asked && values['dry-run']) {
        rememberListed(asked, env);
        out([...asked.map((p) => `${p.group}: ${itemLine(p.item)}`), `${asked.length} item(s) would be deleted. Nothing was.`].join('\n'));
        return 0;
      }
      if (!asked && (values['dry-run'] || !found.groups.length || !process.stdin.isTTY || !process.stdout.isTTY)) {
        rememberListed(allItems(found.groups), env);
        out(leftoversText(found));
        return 0;
      }
      if (asked) {
        const { listed, changed } = onlyListed(asked, env);
        const r = clearItems(listed);
        forgetListed(env);
        out(r.text);
        if (changed.length) out(`Left alone, new or changed since the listing (mate clear --dry-run shows them):\n${changed.map((p) => `  ${p.group}: ${itemLine(p.item)}`).join('\n')}`);
        return r.ok ? 0 : 1;
      }
      const r = await clearInTerminal(found.groups, found.notes);
      out(r.text);
      return r.ok ? 0 : 1;
    }

    case 'notify': {
      const { positionals } = parse(rest, {});
      const [kind = '', ...words] = positionals;
      out(await notify(kind, words.join(' '), env));
      return 0;
    }

    case 'update': {
      parse(rest, {});
      for (const line of updateMate(env)) out(line);
      return 0;
    }

    case 'digest': {
      const { values } = parse(rest, { again: { type: 'boolean' } });
      out(sessionDigest(env, { once: !values.again }));
      return 0;
    }

    case 'wake': {
      const { values, positionals } = parse(rest, { through: { type: 'string' }, generation: { type: 'string' } });
      const sub = positionals[0];
      if (sub === 'drain') {
        out(describeDrain(drainWakes(env)));
        return 0;
      }
      if (sub === 'ack') {
        if (values.through === undefined || values.generation === undefined) throw new Error('wake ack needs --through <seq> --generation <n>, exactly as mate wake drain printed them');
        out(ackWakes(Number(values.through), Number(values.generation), env));
        return 0;
      }
      if (sub === 'status') {
        const q = readQueue(env);
        const need = supervisionNeed(env);
        out(`${q.rows.length} queued wake(s), generation ${q.generation}. Watcher ${watcherHealthy(env) ? 'running' : 'not running'}; supervision ${need.length ? `needed (${need.join(', ')})` : 'not needed'}.`);
        return 0;
      }
      throw new Error('wake needs drain, ack or status (see mate help)');
    }

    case 'watch': {
      parse(rest, {});
      const r = await watchCycle(env);
      out(r.text);
      return r.kind === 'reason' ? 0 : 1;
    }

    case 'daemon': {
      parse(rest, {});
      const r = ensureDaemon(env);
      out(describeTend(r, openPipelineBuilds(env)));
      return r.kind === 'failed' || r.kind === 'keeps-dying' ? 1 : 0;
    }

    case 'check': {
      const dash = rest.indexOf('--');
      const head = dash < 0 ? rest : rest.slice(0, dash);
      const argv = dash < 0 ? [] : rest.slice(dash + 1);
      const { values, positionals } = parse(head, { every: { type: 'string' }, cwd: { type: 'string' } });
      const [sub, name] = positionals;
      if (sub === 'list') {
        const checks = listChecks(env);
        out(checks.length ? checks.map((c) => `${c.name}  every ${c.every ?? 'default'}s  ${c.argv.join(' ')}${c.cwd ? `  (in ${c.cwd})` : ''}`).join('\n') : 'No checks registered.');
        return 0;
      }
      if (!name) throw new Error('check add|rm needs a name (see mate help)');
      if (sub === 'rm') {
        out(removeCheck(name, env) ? `Removed check ${name}.` : `No check named ${name}.`);
        return 0;
      }
      if (sub === 'add') {
        if (!argv.length) throw new Error('check add needs the command after --: mate check add <name> -- <command>...');
        const every = values.every === undefined ? undefined : Number(values.every);
        if (every !== undefined && !(every > 0)) throw new Error('--every takes a number of seconds');
        registerCheck({ name, argv, ...(values.cwd ? { cwd: values.cwd as string } : {}), ...(every ? { every } : {}) }, env);
        out(`Check ${name} registered: the watcher runs it${every ? ` every ${every}s` : ''}, and anything it prints wakes mate.`);
        return 0;
      }
      throw new Error('check needs add, rm or list (see mate help)');
    }

    default:
      throw new Error(`Unknown command "${cmd}". Run: mate help`);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: Error) => {
      process.stderr.write(`mate: ${err.message}\n`);
      process.exit(1);
    },
  );
}
