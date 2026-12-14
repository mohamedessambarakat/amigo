import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';
import { sleepSync } from './fsx.ts';

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export interface RunOptions {
  cwd?: string;
  /** Added to this process's environment. */
  env?: NodeJS.ProcessEnv;
  /** Kill the command after this long; the result then carries a "timed out" error. */
  timeoutMs?: number;
  /** Variables removed from the environment the command gets. */
  unset?: readonly string[];
  /** A git repository that is the Boss's own (a project's live folder): git runs there as it is configured, hooks and all. */
  ownCheckout?: boolean;
  /** Text written to the command's standard input. */
  input?: string;
}

/**
 * Where git looks for hooks when amigo runs it: nowhere. A crew member can write the clone's shared config from any of its
 * worktrees (git config core.hooksPath ...), so a hook folder it names must never run in amigo's own process.
 */
const NO_HOOKS = process.platform === 'win32' ? 'NUL' : '/dev/null';

/**
 * Config every git call amigo makes carries: no hooks, no file system monitor (a program named in config), and an allowlist of
 * transports: only https, http, ssh and file remotes. Any other `<x>::` remote helper (`ext::sh ...`, or `foo::` with a git alias for
 * its helper) runs a program, so it is refused at run time, whatever config says. `-c` outranks every config file, so config a crew
 * member writes cannot turn them back on.
 */
export const SAFE_GIT_CONFIG: readonly (readonly [string, string])[] = [
  ['core.hooksPath', NO_HOOKS],
  ['core.fsmonitor', 'false'],
  ['protocol.allow', 'never'],
  ['protocol.https.allow', 'always'],
  ['protocol.http.allow', 'always'],
  ['protocol.ssh.allow', 'always'],
  ['protocol.file.allow', 'always'],
  // Output amigo parses is never coloured, and the lead's git never runs a gc or maintenance (its hooks and filters) in a repo a crew member writes.
  ['color.ui', 'never'],
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
];

/** SAFE_GIT_CONFIG without the hooks: for a program that only reads (its git runs no hook) and may start a long-lived daemon that would inherit it. */
export const READ_GIT_CONFIG: readonly (readonly [string, string])[] = SAFE_GIT_CONFIG.filter(([k]) => k !== 'core.hooksPath');

/** The leading arguments that put SAFE_GIT_CONFIG on one git command line. */
export const SAFE_GIT_ARGS: readonly string[] = SAFE_GIT_CONFIG.flatMap(([k, v]) => ['-c', `${k}=${v}`]);

/** `env` plus SAFE_GIT_CONFIG as environment config, for a program that runs git itself (treehouse, no-mistakes); keeps any GIT_CONFIG_* pairs already there. */
export function safeGitEnv(env: NodeJS.ProcessEnv, config: readonly (readonly [string, string])[] = SAFE_GIT_CONFIG): NodeJS.ProcessEnv {
  const have = Number.parseInt(env.GIT_CONFIG_COUNT ?? '', 10);
  const n = Number.isInteger(have) && have > 0 ? have : 0;
  const out: NodeJS.ProcessEnv = { ...env, GIT_ALLOW_PROTOCOL: ALLOW_PROTOCOL, ...NO_PROMPT, GIT_CONFIG_COUNT: String(n + config.length) };
  config.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${n + i}`] = k;
    out[`GIT_CONFIG_VALUE_${n + i}`] = v;
  });
  return out;
}

/** Environment every amigo git call gets: no terminal or credential-manager prompt, so a planted URL cannot pop a dialog or hang a background fetch, and no lazy fetch from a promisor remote. */
const NO_PROMPT = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_NO_LAZY_FETCH: '1' } as const;

/** The transports git may use, as GIT_ALLOW_PROTOCOL: git applies it over any config, so a crew member's protocol.<name>.allow=always changes nothing. */
const ALLOW_PROTOCOL = 'https:http:ssh:file';

const isGit = (cmd: string): boolean => /^git(\.exe)?$/i.test(basename(cmd));

/** The environment a command gets: this process's, plus opts.env, minus opts.unset. */
function commandEnv(opts: RunOptions, git = false): NodeJS.ProcessEnv | undefined {
  if (!opts.env && !opts.unset?.length && !git) return undefined;
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env, ...(git ? { GIT_ALLOW_PROTOCOL: ALLOW_PROTOCOL, ...NO_PROMPT } : {}) };
  for (const k of opts.unset ?? []) delete env[k];
  return env;
}

export function run(cmd: string, args: string[], opts: RunOptions = {}): RunResult {
  const safe = isGit(cmd) && !opts.ownCheckout;
  const r = spawnSync(cmd, safe ? [...SAFE_GIT_ARGS, ...args] : args, {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(commandEnv(opts, safe) ? { env: commandEnv(opts, safe) } : {}),
    ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
    ...(opts.input !== undefined ? { input: opts.input } : {}),
  });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  const error = timedOut ? new Error(`${cmd} ${args[0] ?? ''} timed out after ${(opts.timeoutMs ?? 0) / 1000}s`.replace('  ', ' ')) : r.error;
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error };
}

export function runOrThrow(cmd: string, args: string[], opts: RunOptions = {}): string {
  const r = run(cmd, args, opts);
  if (r.error) throw new Error(`${cmd} failed to start: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited ${r.status}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

/**
 * Stop a crew member's agent and everything it started. Call it only while the crew member's tab is known to be alive (fresh heartbeat),
 * so a recycled pid is never hit. On Windows taskkill /T walks the tree; elsewhere the tree comes from `ps` (the agent
 * shares its tab's process group, so signalling a group would also hit the tab's shell).
 */
export function killTree(pid: number, platform: NodeJS.Platform = process.platform): void {
  // A recorded pid that is now this process's own was reused after its process ended: killing it would end amigo mid-command, silently.
  if (pid === process.pid) return;
  if (platform === 'win32') {
    run('taskkill', ['/PID', String(pid), '/T', '/F']);
    return;
  }
  const pids = [pid, ...descendants(pid, run('ps', ['-A', '-o', 'pid=,ppid=']).stdout)];
  const signal = (sig: NodeJS.Signals | 0): boolean =>
    pids
      .map((p) => {
        try {
          process.kill(p, sig);
          return true;
        } catch {
          return false;
        }
      })
      .some(Boolean);
  if (!signal(0)) return;
  signal('SIGTERM');
  for (let i = 0; i < 20 && signal(0); i++) sleepSync(100);
  signal('SIGKILL');
}

/** Every process below pid, from `ps -A -o pid=,ppid=` output. */
export function descendants(pid: number, psOutput: string): number[] {
  const children = new Map<number, number[]>();
  for (const line of psOutput.split('\n')) {
    const [p, pp] = line.trim().split(/\s+/).map(Number);
    if (!p || pp === undefined || Number.isNaN(pp)) continue;
    children.set(pp, [...(children.get(pp) ?? []), p]);
  }
  const out: number[] = [];
  const queue = [...(children.get(pid) ?? [])];
  while (queue.length) {
    const p = queue.shift()!;
    if (out.includes(p)) continue;
    out.push(p);
    queue.push(...(children.get(p) ?? []));
  }
  return out;
}
