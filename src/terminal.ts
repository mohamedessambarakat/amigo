import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import { quoteForCmd } from './command.ts';
import { processStartMs } from './fsx.ts';
import { home, stateDir } from './paths.ts';
import { killTree, run, type RunResult } from './proc.ts';
import { T3_TESTED_VERSION, t3Backend, t3Runner, type T3Runner } from './t3.ts';

/**
 * The terminal backend: every terminal action amigo takes goes through one TerminalBackend. There are three: the herdr desktop
 * app (`herdr-app`, driven through `herdr-app do` and herdr-core's `hc`), T3 Code (`t3`, see t3.ts: crew members are T3
 * threads), and `test`, a fake for the test suite that runs a crew member's command as a detached process. amigo runs only
 * inside herdr-app or a T3 Code thread: started anywhere else it refuses (see terminalBackend). AMIGO_TERMINAL is internal:
 * `test` selects the fake, and the backend found is carried into crew member runners so they do not detect it again.
 */
export type BackendName = 'herdr-app' | 't3' | 'test';

/** The herdr-app and hc versions this backend was tested against. The session-start briefing warns when another is installed. */
export const TESTED_VERSIONS = { 'herdr-app': '0.1.16', hc: '0.1.21' } as const;

/** Where a crew member's terminal lives. `task` and the home tag are checked against the terminal's labels before any input or close. */
export interface Endpoint {
  backend: BackendName;
  /** The crew member's task id. */
  task: string;
  /** herdr-app: the space and tab holding the terminal. */
  space: string | null;
  tab: string | null;
  /** herdr-core's terminal address (`t7`); for the test backend, its own id. */
  terminal: string;
}

/**
 * live: the terminal runs. finished: its program ended but the terminal is still known. absent: no such terminal. foreign: the
 * terminal exists but carries another task's (or another home's) labels, so amigo never types into it or closes it. unreadable:
 * the backend did not answer.
 */
export type Liveness = 'live' | 'finished' | 'absent' | 'foreign' | 'unreadable';
/** busy: the agent in the terminal is working on a turn. idle: it settled. unknown: no agent status is reported. */
export type Busy = 'busy' | 'idle' | 'unknown';
/** How long an agent's status word must stand before amigo types into it: see EndpointState.input. */
export const AGENT_SETTLE_MS = 3000;
/**
 * Whether typed input reaches the agent now. ready: its status word (working, idle, done or error) has stood for
 * AGENT_SETTLE_MS. settling: it said that word only a moment ago; Claude Code says idle, or briefly working, while it still
 * starts. dialog: it waits on a dialog (a permission or a question), which hc does not type into. no-status: the terminal
 * reports no agent status: its shell or an agent still starting, where text typed in is lost or left unsent and hc send waits
 * for the busy starting screen to go quiet, past amigo's timeout; or an agent herdr-app never recognises, which never says
 * more. The caller tells these two apart by how long ago the crew member started. Measured on herdr-app 0.1.16 with hc 0.1.21.
 */
export type InputState = 'ready' | 'settling' | 'dialog' | 'no-status';

export interface EndpointState {
  liveness: Liveness;
  busy: Busy;
  /** Whether typed input reaches the agent now (meaningful while live). The test backend's live terminals are ready. */
  input: InputState;
}

export interface ListedEndpoint {
  task: string;
  terminal: string;
  space: string | null;
  tab: string | null;
  liveness: Liveness;
}

export interface Placement {
  /** The tab's name: the task id and title, shortened. */
  label: string;
  /** A crew member with its own worktree gets a space of its own, which herdr-app closes when the crew member's tab does. */
  ownSpace: boolean;
  /** Otherwise a tab in the first of these spaces that still exists (the reviewed crew member's, then amigo's); none left means a new space. */
  spaces: string[];
}

export interface OpenRequest {
  /** The crew member's task id. */
  task: string;
  cwd: string;
  /** The command the tab runs: node, the CLI and its arguments. */
  argv: string[];
  /** Where the tab's script is written (the task folder). */
  dir: string;
  /** The environment the command runs with (the test backend only: a herdr-app tab gets its shell's environment). */
  env: NodeJS.ProcessEnv;
  placement: Placement;
  /**
   * The t3 backend starts the agent itself (T3 runs it): its folder, first prompt, and the dispatch profile's model and effort.
   * argv is then the crew member's runner, started detached beside the thread. Other backends ignore it.
   */
  agent?: { cwd: string; prompt: string; model?: string; effort?: string };
  /**
   * A remote crew member (see remote.ts): the hc machine its tab opens on. cwd is then a folder ON THAT MACHINE (its task folder, where
   * the tab script already is), `remoteLine` is the line its shell runs and `remoteArgv` the same command as an argv (the test
   * backend runs that through hc exec). argv, dir and env are not used.
   */
  machine?: string;
  remoteLine?: string;
  remoteArgv?: string[];
}

/** Every terminal action amigo takes. */
export interface TerminalBackend {
  readonly name: BackendName;
  /** The space amigo itself runs in, where crew members without a worktree open. Null when it is not known. */
  amigoSpace(): string | null;
  /** Open a crew member's terminal running req.argv. Throws with the backend's own message when it cannot. */
  open(req: OpenRequest): Endpoint;
  /** Type one line into the endpoint and submit it. Throws unless the endpoint is this task's and live. */
  send(ep: Endpoint, text: string): void;
  /** Press the agent's stop key (its turn ends, the session stays). Throws unless the endpoint is this task's and live. */
  interrupt(ep: Endpoint): void;
  /** Whether the endpoint's terminal still runs, and whether its agent is busy. Never throws. */
  state(ep: Endpoint): EndpointState;
  /** End the endpoint's program and remove its terminal. Gone already is success; throws unless it is proven gone. */
  close(ep: Endpoint): void;
  /** The crew member terminals of this home. */
  list(): ListedEndpoint[];
}

export type Runner = (cmd: string, args: string[]) => RunResult;

/** How long a herdr-app or hc command may take before amigo gives up on it: a hung herdr must not hang amigo. */
export const HERDR_TIMEOUT_MS = 3000;
/**
 * hc routes by these variables: inherited from amigo's own terminal they would wrap every message amigo sends as coming
 * from that terminal (<hc from="tNN">), and HC_SOCKET could point at another core. herdr-app and hc never get them.
 */
export const HC_ROUTING_ENV = ['HC_TERMINAL_ID', 'HC_TERMINAL_SOCKET', 'HC_SCOPE', 'HC_SOCKET'] as const;
const quickRun: Runner = (cmd, args) => run(cmd, args, { timeoutMs: HERDR_TIMEOUT_MS, unset: HC_ROUTING_ENV });

/**
 * The program that runs hc: AMIGO_HC (a path or command name; a .js/.mjs script runs through Node: the tests' fake hc), else `hc`.
 * Returns the file and the arguments that go before hc's own.
 */
export function hcInvocation(env: NodeJS.ProcessEnv = process.env): { file: string; pre: string[] } {
  const set = env.AMIGO_HC?.trim();
  if (!set) return { file: 'hc', pre: [] };
  return /\.(m?js)$/i.test(set) ? { file: process.execPath, pre: [set] } : { file: set, pre: [] };
}

/** quickRun, with AMIGO_HC standing in for the hc program when it is set. */
function runnerFor(env: NodeJS.ProcessEnv): Runner {
  if (!env.AMIGO_HC?.trim()) return quickRun;
  const { file, pre } = hcInvocation(env);
  return (cmd, args) => (cmd === 'hc' ? quickRun(file, [...pre, ...args]) : quickRun(cmd, args));
}

const warnLine = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

/** The labels that tie a terminal to a task of this home, so a recorded address never steers input into someone else's terminal. */
export const TASK_LABEL = 'amigo.task';
export const HOME_LABEL = 'amigo.home';

/** A short tag for this home: two homes (a test home and the real one) may hold the same task id. */
export function homeTag(env: NodeJS.ProcessEnv): string {
  return `amigo-${createHash('sha256').update(home(env)).digest('hex').slice(0, 8)}`;
}

const REFUSAL = 'amigo runs only inside the herdr desktop app (herdr-app) or a T3 Code thread. Open a terminal in herdr-app and start amigo there, or type /amigo in a T3 Code thread';

/**
 * The backend for this process. AMIGO_TERMINAL=test is the fake; a carried herdr-app is trusted (a crew member's tab is a
 * herdr-app terminal); otherwise this process must run inside a herdr-app terminal, or amigo refuses with the reason.
 */
export function terminalBackend(env: NodeJS.ProcessEnv, opts: { runner?: Runner; t3Runner?: T3Runner; platform?: NodeJS.Platform; insideApp?: (id: string) => boolean; warn?: (line: string) => void; now?: () => number } = {}): TerminalBackend {
  if (env.AMIGO_TERMINAL === 'test') return testBackend(env);
  // A T3 Code thread: T3 sets both for every command and hook its Claude Code session runs. A herdr-app terminal carries neither.
  if (env.AMIGO_TERMINAL === 't3' || (env.AMIGO_TERMINAL !== 'herdr-app' && env.T3CODE_THREAD_ID && env.T3CODE_CLI_PATH)) {
    if (!env.T3CODE_CLI_PATH) throw new Error(`${REFUSAL}: this T3 Code process has no T3CODE_CLI_PATH to reach T3 with.`);
    return t3Backend(env, opts.t3Runner);
  }
  const runner = opts.runner ?? runnerFor(env);
  const warn = opts.warn ?? warnLine;
  if (env.AMIGO_TERMINAL !== 'herdr-app') {
    const why: string[] = [];
    const inside = opts.insideApp ?? ((id: string) => insideAppTerminal(id, runner, process.pid, opts.platform ?? process.platform, (w) => why.push(w)));
    if (!env.HC_TERMINAL_ID) throw new Error(`${REFUSAL}: this terminal is not one of herdr-app's (no HC_TERMINAL_ID).`);
    // herdr-core calls every terminal ghostty: a terminal started from one keeps HC_TERMINAL_ID but sets its own TERM_PROGRAM.
    if (env.TERM_PROGRAM && env.TERM_PROGRAM !== 'ghostty') throw new Error(`${REFUSAL}: this terminal is ${env.TERM_PROGRAM}, started from a herdr-app terminal but not one itself.`);
    if (!inside(env.HC_TERMINAL_ID)) throw new Error(`${REFUSAL}: this process does not run in herdr-app terminal ${env.HC_TERMINAL_ID}${why.length ? ` (${why.join('; ')})` : ''}.`);
  }
  return herdrAppBackend(env, runner, warn, opts.now ?? Date.now);
}

/**
 * PowerShell that prints two lines about process `pid`: the ids of the processes attached to its console (or "none"), then its
 * own id and those of its ancestors. For the first it leaves its own console, attaches to that one, asks GetConsoleProcessList
 * and leaves again; its output goes to a pipe, not a console. The second walks one Win32_Process snapshot.
 */
const processScript = (pid: number): string => [
  "Add-Type -Name C -Namespace AmigoConsole -MemberDefinition '",
  '[DllImport("kernel32.dll")] public static extern bool FreeConsole();',
  '[DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);',
  '[DllImport("kernel32.dll")] public static extern uint GetConsoleProcessList(uint[] list, uint count);',
  "'",
  '[void][AmigoConsole.C]::FreeConsole()',
  "$cl = 'none'",
  `if ([AmigoConsole.C]::AttachConsole(${pid})) {`,
  "  $l = New-Object 'uint32[]' 1024",
  '  $n = [AmigoConsole.C]::GetConsoleProcessList($l, 1024)',
  '  [void][AmigoConsole.C]::FreeConsole()',
  "  if ($n -ge 1 -and $n -le 1024) { $cl = $l[0..($n - 1)] -join ' ' }",
  '}',
  '$cl',
  '$m = @{}',
  'foreach ($p in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId) { $m[[uint32]$p.ProcessId] = [uint32]$p.ParentProcessId }',
  `$c = [uint32]${pid}; $up = @()`,
  'while ($c -and $up.Count -lt 64 -and -not ($up -contains $c)) { $up += $c; if (-not $m.ContainsKey($c)) { break }; $c = $m[$c] }',
  "$up -join ' '",
].join('\n');

/** Every ancestor of pid (pid itself first), from a pid -> parent map. Stops at a loop or an unknown parent. */
export function ancestry(pid: number, parent: Map<number, number>): number[] {
  const up: number[] = [];
  for (let c: number | undefined = pid; c && up.length < 64 && !up.includes(c); c = parent.get(c)) up.push(c);
  return up;
}

/**
 * Whether this process runs in the terminal whose program is `program`: it shares that terminal (on Windows the same console, a
 * herdr-core terminal being a pseudo console; elsewhere the same controlling tty), or the program is one of its ancestors. The
 * second covers an agent's own shell tool, which runs commands in a console or tty of its own: Claude Code started in the
 * terminal runs `amigo spawn` that way. A window opened from the terminal also descends from it; it then still opens its crew
 * members in herdr-app, which is what matters.
 */
function runsInTerminal(program: number, pid: number, platform: NodeJS.Platform, runner: Runner, unchecked: (why: string) => void): boolean {
  if (platform === 'win32') {
    const r = runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', processScript(pid)]);
    if (r.error) unchecked(r.error.message);
    else if (r.status !== 0) unchecked(`the process query exited ${r.status}: ${firstOutputLine(r)}`);
    if (r.error || r.status !== 0) return false;
    const [consoleLine = '', ancestorLine = ''] = r.stdout.trim().split(/\r?\n/);
    const ids = (line: string) => line.trim().split(/\s+/).map(Number);
    if (ids(consoleLine).includes(program) || ids(ancestorLine).includes(program)) return true;
    unchecked(`its program ${program} is neither on this process's console (${consoleLine.trim() || 'none'}) nor among its ancestors (${ancestorLine.trim() || 'none'})`);
    return false;
  }
  const r = runner('ps', ['-A', '-o', 'pid=,ppid=,tty=']);
  if (r.error) unchecked(r.error.message);
  else if (r.status !== 0) unchecked(`ps exited ${r.status}: ${firstOutputLine(r)}`);
  if (r.error || r.status !== 0) return false;
  const rows = r.stdout.split('\n').map((l) => l.trim().split(/\s+/)).filter((f) => f.length === 3);
  const parent = new Map(rows.map(([p, pp]) => [Number(p), Number(pp)]));
  const tty = new Map(rows.map(([p, , t]) => [Number(p), t!]));
  const mine = tty.get(pid);
  const sharedTty = Boolean(mine) && !/^\?+$/.test(mine!) && tty.get(program) === mine;
  if (sharedTty || ancestry(pid, parent).includes(program)) return true;
  unchecked(`its program ${program} shares no tty with this process and is not among its ancestors (${ancestry(pid, parent).join(' ')})`);
  return false;
}

const firstOutputLine = (r: { stdout: string; stderr: string }): string => (r.stderr || r.stdout).trim().split(/\r?\n/)[0] || 'no output';

/** A JSON object as herdr-app and hc print it; fields are read through str/num/obj, which narrow what they find. */
type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/**
 * Whether this process runs inside the herdr-app terminal `id`: herdr-core knows it as live, the app shows it (it carries a
 * herdr.space label, which the app stamps on every terminal it makes), and this process runs in it (see runsInTerminal).
 * HC_TERMINAL_ID alone proves nothing: it leaks into anything that copies an environment. A command that fails or times out
 * means no. Every no tells `unchecked` why, so a refusal names its cause.
 */
export function insideAppTerminal(id: string, runner: Runner = quickRun, pid: number = process.pid, platform: NodeJS.Platform = process.platform, unchecked: (why: string) => void = () => {}): boolean {
  const r = hcCli(runner, ['get', id, '--json']);
  if ('error' in r) {
    unchecked(`hc get ${id}: ${r.error}`);
    return false;
  }
  const program = r.result.pid;
  if (r.result.state !== 'live' || typeof program !== 'number') {
    unchecked(`hc says terminal ${id} is ${str(r.result.state) ?? 'in no known state'}${typeof program === 'number' ? '' : ', with no program'}`);
    return false;
  }
  if (!str(obj(r.result.labels)['herdr.space'])) {
    unchecked(`terminal ${id} has no herdr.space label, so herdr-app does not show it`);
    return false;
  }
  return runsInTerminal(program, pid, platform, runner, unchecked);
}

/** "<id> · <title>", cut to about 40 characters so it fits a tab. */
export function herdrLabel(id: string, title: string, max = 40): string {
  const head = `${id} · `;
  const room = Math.max(8, max - head.length);
  const t = title.replace(/\s+/g, ' ').trim();
  return head + (t.length > room ? `${t.slice(0, room - 1).trimEnd()}…` : t);
}

const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const psQuote = (s: string): string => `'${s.replace(/'/g, "''")}'`;

/**
 * The tab runs a small script, so the shell never parses the command line itself. The tab always closes when the crew member
 * ends, error or not: nothing waits for a key. Errors stay visible in `amigo status`, `inbox` and `attach`.
 */
export function tabScript(argv: string[], platform: NodeJS.Platform): string {
  // The file is UTF-8; without chcp, cmd.exe reads it in the OEM code page and mangles non-ASCII paths.
  if (platform === 'win32') return `@echo off\r\nchcp 65001 >nul\r\n${argv.map(quoteForCmd).join(' ')}\r\n`;
  return `#!/bin/sh\n${argv.map(shQuote).join(' ')}\n`;
}

/** What the tab's shell runs: on Windows PowerShell (herdr-core's default shell there), elsewhere sh. `exit` closes the tab once the script is done. */
export function tabShellLine(script: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? `& ${psQuote(script)}; exit` : `sh ${shQuote(script)}; exit`;
}

/** Writes the tab script into dir and returns its path. */
export function writeTabScript(dir: string, argv: string[], platform: NodeJS.Platform): string {
  const win = platform === 'win32';
  const script = (win ? win32 : posix).join(dir, win ? 'tab.cmd' : 'tab.sh');
  mkdirSync(dir, { recursive: true });
  writeFileSync(script, tabScript(argv, platform));
  return script;
}

type CliAnswer = { result: Json } | { error: string; answered: boolean; status: number | null };

/**
 * Runs herdr-app or hc and reads its JSON answer. A failure, also one reported on stdout as {"error":"..."} or
 * {"error":{"message":...}}, gives its real message; `answered` says the tool itself said no, so nothing was done.
 */
function herdrCli(runner: Runner, bin: string, args: string[]): CliAnswer {
  const r = runner(bin, args);
  // No answer at all (it timed out or did not start): the command may still have done its work.
  if (r.error) return { error: r.error.message, answered: false, status: null };
  let json: unknown = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    // not JSON: the message below comes from the raw output
  }
  const body = obj(json);
  const err = body.error;
  const message = str(err) ?? str(obj(err).message);
  if (r.status !== 0 || err) return { error: message ?? ((r.stderr || r.stdout).trim() || `exit ${r.status}`), answered: Boolean(err), status: r.status };
  // An array answer (a list) is kept whole under `items`.
  return { result: Array.isArray(json) ? { items: json } : body };
}

const hcCli = (runner: Runner, args: string[]): CliAnswer => herdrCli(runner, 'hc', args);
/** hc's exit status for a terminal it does not know. */
const HC_NOT_FOUND = 3;

/** The installed herdr-app and hc versions (null when a binary does not answer `--version`). */
export function installedVersions(runner: Runner = quickRun): Record<keyof typeof TESTED_VERSIONS, string | null> {
  const version = (bin: string): string | null => {
    const r = runner(bin, ['--version']);
    if (r.error || r.status !== 0) return null;
    return new RegExp(`^${bin}\\s+v?(\\d+\\.\\d+\\.\\d+\\S*)`).exec(r.stdout.trim())?.[1] ?? null;
  };
  return { 'herdr-app': version('herdr-app'), hc: version('hc') };
}

/** One line per herdr-app or hc binary whose version is not the tested one; empty when both match. For the session-start briefing. */
export function versionWarnings(runner: Runner = quickRun): string[] {
  const found = installedVersions(runner);
  return (Object.keys(TESTED_VERSIONS) as (keyof typeof TESTED_VERSIONS)[]).flatMap((bin) => {
    const want = TESTED_VERSIONS[bin];
    const have = found[bin];
    if (have === want) return [];
    return [have ? `${bin} ${have} is installed, but amigo was tested with ${want}: crew member tabs may misbehave until amigo is checked against it.` : `${bin} did not report its version (${bin} --version); amigo was tested with ${want}.`];
  });
}

/** The version warnings for this process's backend: none for the test fake. */
export function backendVersionWarnings(env: NodeJS.ProcessEnv, runner: Runner = quickRun, t3: T3Runner = t3Runner(env)): string[] {
  if (env.AMIGO_TERMINAL === 'test') return [];
  let backend: BackendName;
  try {
    backend = terminalBackend(env, { insideApp: () => true }).name;
  } catch {
    backend = 'herdr-app';
  }
  if (backend !== 't3') return versionWarnings(runner);
  const r = t3(['--version']);
  const have = r.error || r.status !== 0 ? null : (/^t3\s+v?(\d+\.\d+\.\d+\S*)/.exec(r.stdout.trim())?.[1] ?? null);
  if (have === T3_TESTED_VERSION) return [];
  return [have ? `t3 ${have} is installed, but amigo was tested with ${T3_TESTED_VERSION}: crew member threads may misbehave until amigo is checked against it.` : `t3 did not report its version (t3 --version); amigo was tested with ${T3_TESTED_VERSION}.`];
}

const livenessOf = (state: unknown): Liveness => (state === 'live' ? 'live' : state === 'finished' ? 'finished' : 'unreadable');

/**
 * The herdr-app backend. A crew member's tab is made with `herdr-app do space.new | tab.new` (never focused), labelled with
 * its task and home through `hc label`, and its shell is given the tab script's line with `hc send`. The app closes the tab when
 * that shell exits, and a space with its last tab. Reads and input go through `hc` against the recorded terminal address.
 */
function herdrAppBackend(env: NodeJS.ProcessEnv, runner: Runner, warn: (line: string) => void, now: () => number): TerminalBackend {
  const tag = homeTag(env);
  const app = (args: string[]) => herdrCli(runner, 'herdr-app', ['do', ...args]);
  const read = (ep: Pick<Endpoint, 'terminal' | 'task'>): { liveness: Liveness; terminal: Json } => {
    const r = hcCli(runner, ['get', ep.terminal, '--json']);
    if ('error' in r) return { liveness: r.status === HC_NOT_FOUND ? 'absent' : 'unreadable', terminal: {} };
    const labels = obj(r.result.labels);
    if (labels[HOME_LABEL] !== tag || labels[TASK_LABEL] !== ep.task) return { liveness: 'foreign', terminal: r.result };
    return { liveness: livenessOf(r.result.state), terminal: r.result };
  };
  return {
    name: 'herdr-app',
    amigoSpace() {
      if (env.AMIGO_HERDR_SPACE) return env.AMIGO_HERDR_SPACE;
      if (!env.HC_TERMINAL_ID) return null;
      const r = hcCli(runner, ['get', env.HC_TERMINAL_ID, '--json']);
      if ('error' in r) {
        if (!r.answered) warn(`amigo: could not find the herdr-app space of terminal ${env.HC_TERMINAL_ID} (${r.error}); crew members without a worktree get a space of their own`);
        return null;
      }
      return str(obj(r.result.labels)['herdr.space']);
    },
    open(req) {
      const place = req.placement;
      const line = req.machine ? (req.remoteLine as string) : tabShellLine(writeTabScript(req.dir, req.argv, process.platform), process.platform);
      /**
       * The ids of the tab one app call made. Only the app's own "no" (such as a space that is gone) returns refused, so the next
       * place is tried. Anything else stops at once: after a timeout or an answer of the wrong shape the tab may exist, and trying
       * elsewhere would open a second one.
       */
      const make = (what: string, args: string[]): { space: string; tab: string; terminal: string } | { refused: string } => {
        const r = app(args);
        if ('error' in r) {
          if (r.answered) return { refused: r.error };
          throw new Error(`Could not open a herdr-app ${what} for the crew member: ${r.error}`);
        }
        const [space, tab, terminal] = [str(r.result.space), str(r.result.tab), str(r.result.terminal)];
        if (!space || !tab || !terminal) throw new Error(`Could not open a herdr-app ${what} for the crew member: unexpected answer ${JSON.stringify(r.result)}`);
        return { space, tab, terminal };
      };
      let made: { space: string; tab: string; terminal: string } | null = null;
      if (req.machine) {
        // A remote tab is always a space of its own on that machine (herdr-app prefixes its addresses with the machine's name).
        const r = make('space', ['space.new', '--name', place.label, '--tab', place.label, '--machine', req.machine, '--folder', req.cwd, '--focus', 'false']);
        if ('refused' in r) throw new Error(`Could not open a herdr-app space on ${req.machine} for the crew member: ${r.refused}`);
        made = r;
      } else if (!place.ownSpace) {
        for (const space of place.spaces) {
          const r = make('tab', ['tab.new', '--space', space, '--name', place.label, '--folder', req.cwd, '--focus', 'false']);
          if (!('refused' in r)) {
            made = r;
            break;
          }
        }
      }
      if (!made) {
        const r = make('space', ['space.new', '--name', place.label, '--tab', place.label, '--folder', req.cwd, '--focus', 'false']);
        if ('refused' in r) throw new Error(`Could not open a herdr-app space for the crew member: ${r.refused}`);
        made = r;
      }
      const tab = made.tab;
      const fail = (step: string, why: string): never => {
        app(['tab.close', '--id', tab, '--confirmed', 'true']);
        throw new Error(`Could not start the crew member in its herdr-app tab (${step}): ${why}`);
      };
      const labelled = hcCli(runner, ['label', '--json', made.terminal, `${TASK_LABEL}=${req.task}`, `${HOME_LABEL}=${tag}`]);
      if ('error' in labelled) fail('hc label', labelled.error);
      const typed = hcCli(runner, ['send', '--json', made.terminal, line]);
      if ('error' in typed) fail('hc send', typed.error);
      return { backend: 'herdr-app', task: req.task, ...made };
    },
    send(ep, text) {
      const s = read(ep);
      if (s.liveness !== 'live') throw new Error(`Cannot send to ${ep.task}: its terminal ${ep.terminal} is ${s.liveness}`);
      // `--` keeps text that looks like a flag from being read as one. hc pastes it and presses Enter.
      const r = hcCli(runner, ['send', '--json', ep.terminal, '--', text]);
      if ('error' in r) throw new Error(`Could not send to ${ep.task} (terminal ${ep.terminal}): ${r.error}`);
    },
    interrupt(ep) {
      const s = read(ep);
      if (s.liveness !== 'live') throw new Error(`Cannot interrupt ${ep.task}: its terminal ${ep.terminal} is ${s.liveness}`);
      const r = hcCli(runner, ['interrupt', '--json', ep.terminal]);
      if ('error' in r) throw new Error(`Could not interrupt ${ep.task} (terminal ${ep.terminal}): ${r.error}`);
    },
    state(ep) {
      const s = read(ep);
      const status = obj(s.terminal.status).state;
      const busy: Busy = s.liveness !== 'live' ? 'unknown' : status === 'working' ? 'busy' : status === 'idle' || status === 'done' ? 'idle' : 'unknown';
      // hc's status_ms is when the status word last changed; without it the word is taken as settled.
      const since = typeof s.terminal.status_ms === 'number' ? s.terminal.status_ms : 0;
      const input: InputState = s.liveness !== 'live' || typeof status !== 'string' || !status ? 'no-status' : status === 'blocked' ? 'dialog' : now() - since >= AGENT_SETTLE_MS ? 'ready' : 'settling';
      return { liveness: s.liveness, busy, input };
    },
    close(ep) {
      const before = read(ep).liveness;
      if (before === 'absent') return;
      if (before === 'foreign') throw new Error(`Terminal ${ep.terminal} does not carry ${ep.task}'s labels: amigo does not close it`);
      if (before === 'unreadable') throw new Error(`Terminal ${ep.terminal} of ${ep.task} could not be read, so it was not closed`);
      // The app closes the tab and ends its terminal; when the tab is already gone, hc ends and removes the terminal.
      if (ep.tab) app(['tab.close', '--id', ep.tab, '--confirmed', 'true']);
      if (read(ep).liveness === 'live') hcCli(runner, ['kill', '--json', ep.terminal]);
      if (read(ep).liveness === 'finished') hcCli(runner, ['rm', '--json', ep.terminal]);
      const after = read(ep).liveness;
      if (after !== 'absent') throw new Error(`Terminal ${ep.terminal} of ${ep.task} is ${after} after closing it`);
    },
    list() {
      const r = hcCli(runner, ['ls', '--all', '--json', '--label', `${HOME_LABEL}=${tag}`]);
      if ('error' in r) throw new Error(`Could not list the crew member terminals (hc ls): ${r.error}`);
      const items = Array.isArray(r.result.items) ? r.result.items : Array.isArray(r.result.terminals) ? r.result.terminals : [];
      // hc ls filters by label but does not print labels: each terminal's task comes from its own hc get.
      return items.map(obj).flatMap((t) => {
        const terminal = str(t.address);
        if (!terminal) return [];
        const got = hcCli(runner, ['get', terminal, '--json']);
        const labels = 'result' in got ? obj(got.result.labels) : {};
        const task = str(labels[TASK_LABEL]);
        if (!task || labels[HOME_LABEL] !== tag) return [];
        return [{ task, terminal, space: str(labels['herdr.space']), tab: str(labels['herdr.tab']), liveness: livenessOf(obj('result' in got ? got.result : t).state) }];
      });
    },
  };
}

/** True when the process now holding pid started after the record was written, so the pid was reused. Unknown counts as not reused. */
function pidReused(pid: number, openedAt: number | undefined): boolean {
  if (openedAt === undefined) return false;
  const started = processStartMs(pid);
  return started !== null && started > openedAt + 2000;
}

interface FakeRecord {
  task: string;
  home: string;
  pid: number | null;
  cwd: string;
  /** When the process was spawned (epoch ms), so close never kills a process that later reused its pid. */
  openedAt?: number;
  /** Its process was seen gone: the terminal stays finished, even when Windows hands the pid to a new process soon after. */
  finished?: boolean;
}

// A test fake kept in production on purpose: tests spawn the real CLI, which can only select it through AMIGO_TERMINAL=test.
/**
 * The test backend: a crew member's "tab" is its command run as a detached process. Its records live in <home>/test-terminals
 * (one JSON file per terminal, and the lines sent to it in <terminal>.input), so any amigo process of the test home sees them.
 */
function testBackend(env: NodeJS.ProcessEnv): TerminalBackend {
  const dir = join(stateDir(env), 'test-terminals');
  const tag = homeTag(env);
  const recordFile = (terminal: string) => join(dir, `${terminal}.json`);
  const load = (terminal: string): FakeRecord | null => {
    try {
      return JSON.parse(readFileSync(recordFile(terminal), 'utf8')) as FakeRecord;
    } catch {
      return null;
    }
  };
  const alive = (pid: number | null): boolean => {
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  };
  /** Whether the terminal's process still runs. The first time it is seen gone, the record says so for good. */
  const running = (terminal: string, rec: FakeRecord): boolean => {
    if (rec.finished) return false;
    if (alive(rec.pid)) return true;
    try {
      writeFileSync(recordFile(terminal), JSON.stringify({ ...rec, finished: true }), { flag: 'r+' });
    } catch {
      // closed meanwhile
    }
    return false;
  };
  const liveness = (ep: Pick<Endpoint, 'terminal' | 'task'>): Liveness => {
    const rec = load(ep.terminal);
    if (!rec) return 'absent';
    if (rec.task !== ep.task || rec.home !== tag) return 'foreign';
    return running(ep.terminal, rec) ? 'live' : 'finished';
  };
  return {
    name: 'test',
    amigoSpace: () => null,
    open(req) {
      const terminal = `tt${randomBytes(4).toString('hex')}`;
      // A remote crew member's "tab" is the machine's command run through hc exec (test/fake-hc.mjs): killing this process ends it.
      const hc = hcInvocation(req.env);
      const [cmd, ...args] = (req.machine ? [hc.file, ...hc.pre, 'exec', '--on', req.machine, '--timeout', '600', '--', ...(req.remoteArgv as string[])] : req.argv) as [string, ...string[]];
      const openedAt = Date.now();
      const child = spawn(cmd, args, { cwd: req.cwd, detached: true, stdio: 'ignore', windowsHide: true, env: req.env });
      child.on('error', () => {});
      child.unref();
      mkdirSync(dir, { recursive: true });
      const rec: FakeRecord = { task: req.task, home: tag, pid: child.pid ?? null, cwd: req.cwd, openedAt };
      writeFileSync(recordFile(terminal), JSON.stringify(rec));
      return { backend: 'test', task: req.task, space: null, tab: null, terminal };
    },
    send(ep, text) {
      const l = liveness(ep);
      if (l !== 'live') throw new Error(`Cannot send to ${ep.task}: its terminal ${ep.terminal} is ${l}`);
      appendFileSync(join(dir, `${ep.terminal}.input`), `${text}\n`);
    },
    interrupt(ep) {
      const l = liveness(ep);
      if (l !== 'live') throw new Error(`Cannot interrupt ${ep.task}: its terminal ${ep.terminal} is ${l}`);
      appendFileSync(join(dir, `${ep.terminal}.input`), '<interrupt>\n');
    },
    state: (ep) => {
      const l = liveness(ep);
      return { liveness: l, busy: 'unknown', input: l === 'live' ? 'ready' : 'no-status' };
    },
    close(ep) {
      const l = liveness(ep);
      if (l === 'absent') return;
      if (l === 'foreign') throw new Error(`Terminal ${ep.terminal} does not carry ${ep.task}'s labels: amigo does not close it`);
      const rec = load(ep.terminal);
      if (rec?.pid && running(ep.terminal, rec) && !pidReused(rec.pid, rec.openedAt)) killTree(rec.pid);
      rmSync(recordFile(ep.terminal), { force: true });
      rmSync(join(dir, `${ep.terminal}.input`), { force: true });
    },
    list() {
      let files: string[];
      try {
        files = readdirSync(dir).filter((f) => f.endsWith('.json'));
      } catch {
        return [];
      }
      return files.flatMap((f) => {
        const terminal = f.slice(0, -'.json'.length);
        const rec = load(terminal);
        return rec && rec.home === tag ? [{ task: rec.task, terminal, space: null, tab: null, liveness: running(terminal, rec) ? ('live' as const) : ('finished' as const) }] : [];
      });
    },
  };
}
